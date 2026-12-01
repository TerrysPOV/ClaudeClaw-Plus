/**
 * OutcomeLoop audit log — the commercial-auditability deliverable.
 *
 * Every proposal, activation, baseline, verdict, approval and revert is an
 * immutable, attributable, exportable record an external auditor can inspect:
 * *why was X changed, did it measurably help, who approved it, how was it
 * reverted?* Append-only JSONL with a SHA-256 hash chain → tamper-evident
 * (any edit to an earlier line breaks every subsequent `hash`). One certifiable
 * surface, pairing with the single `TelemetryProvider`.
 *
 * Phase 1 emits: fitness_active / fitness_inactive (activation gate),
 * baseline_snapshot (at apply), verdict (maturation), revert (defensive close).
 * telemetry_query records each fitness measurement served over the MCP bridge,
 * so the provenance of every number that fed a verdict is itself in the chain.
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { homedir } from "node:os";

export type AuditEvent =
  | "fitness_active"
  | "fitness_inactive"
  | "baseline_snapshot"
  | "verdict"
  | "revert"
  | "proposal"
  | "telemetry_query"
  // Proposal-gate lifecycle over the MCP bridge (gate-mcp.ts). detail carries
  // source (cron|research|mcp) so an auditor reads which surface drove the call.
  | "gate_propose"
  | "gate_apply"
  | "gate_refuse"
  // A pending proposal closed by age (wisecron.proposals.pending_ttl_days).
  // detail: id, subject, age_days. Not a refusal: the signal may re-propose it.
  | "proposal_expired"
  | "gate_mature"
  // Store degradation observed while serving a listing: rows whose stored JSON
  // no longer parses, or whose status column holds a value outside the
  // lifecycle union. Those rows are isolated rather than allowed to abort the
  // query, so without this record a store rotting is discoverable only by a
  // human happening to read past `count` in a live tool response. detail
  // carries source, the unreadable ids, and the unknown status values + counts.
  | "gate_store_degraded"
  // Provenance: the active global + per-subject tuning scope at boot/registration.
  // An auditor reads "the tuner operated at scope=X" from one immutable record.
  | "scope_registration"
  // Phase A observability hub: one tamper-evident record per MCP tool call,
  // emitted by the gateway (mcp-multiplexer) onto a DEDICATED tool-call chain
  // (never the tuner's outcome chain). subject=plugin; detail carries tool,
  // status, duration_ms, agent_id (no args — not even a hash).
  | "mcp.tool_call"
  // Mandatory-audit Phase 1: the INTENT record written synchronously at the
  // gateway BEFORE a tool dispatches, under `audit: "enforce"`. Distinct event
  // name (not `mcp.tool_call`) so the metrics producer — which filters on
  // `mcp.tool_call` — never counts an intent as a completed call. subject=plugin;
  // detail carries tool, agent_id, event_ts (no status/duration — the call
  // hasn't run yet; no args). Pairs with the later `mcp.tool_call` result record.
  | "mcp.tool_call_intent"
  // Boot provenance: the active mandatory-audit policy (enforce|best-effort)
  // recorded once at multiplexer start under enforce, so an auditor reads
  // "the gateway operated fail-closed" from the chain itself.
  | "mcp.audit_policy";

/** The author-supplied content of an audit record (everything but the chain fields). */
export interface AuditEntry {
  event: AuditEvent;
  subject?: string;
  metric?: string;
  proposal_id?: string;
  commit_sha?: string;
  /** Attribution: `system` for automated steps, `human:<id>` for gated approvals. */
  actor?: string;
  detail?: Record<string, unknown>;
}

/** A persisted record: the entry plus immutable chain metadata. */
export interface AuditRecord extends AuditEntry {
  seq: number;
  ts: string; // ISO-8601
  prev_hash: string;
  hash: string;
}

const GENESIS_HASH = "0".repeat(64);

/** True when a parsed line carries the chain fields an append can link to. */
function isChained(rec: AuditRecord | null): rec is AuditRecord {
  // A line can parse to any JSON value (`null`, a number); only an object can be
  // chained, and only a positive safe-integer seq can be continued (`1e999 + 1`
  // is Infinity, which serializes as null — the same break as #472).
  return (
    typeof rec === "object" &&
    rec !== null &&
    Number.isSafeInteger(rec.seq) &&
    rec.seq > 0 &&
    typeof rec.hash === "string"
  );
}

/** Canonical, stable serialization of the chained fields (key order fixed). */
function canonical(seq: number, ts: string, prevHash: string, entry: AuditEntry): string {
  return JSON.stringify({
    seq,
    ts,
    prev_hash: prevHash,
    event: entry.event,
    subject: entry.subject ?? null,
    metric: entry.metric ?? null,
    proposal_id: entry.proposal_id ?? null,
    commit_sha: entry.commit_sha ?? null,
    actor: entry.actor ?? "system",
    detail: entry.detail ?? {},
  });
}

function hashRecord(seq: number, ts: string, prevHash: string, entry: AuditEntry): string {
  return createHash("sha256")
    .update(canonical(seq, ts, prevHash, entry))
    .digest("hex");
}

/** Tuning knobs for a file-backed chain. Both default to "off", which preserves
 *  the original unbounded, non-rotating outcome-chain behaviour byte-for-byte. */
export interface AuditLogOptions {
  /** Ring-buffer cap on the in-memory `records[]` window. Omit for unbounded
   *  (the low-volume outcome chain, which is queried via `.all()`). The
   *  high-volume tool-call chain sets this so a process-lifetime singleton can't
   *  leak memory — its reads go through the file-based producer, not `.all()`. */
  maxRecords?: number;
  /** Rotate the active file to `<path>.1` once it exceeds this many bytes. Omit
   *  to never rotate (the outcome chain must stay one continuous, verifiable
   *  file). Rotation restarts the on-disk chain segment; each segment is
   *  independently `verifyChain()`-able — intended for the high-volume tool-call
   *  chain where bounded files matter more than one cross-rotation chain. */
  rotateBytes?: number;
}

/**
 * Append-only audit log. File-backed (JSONL) when given a path; in-memory when
 * `path` is omitted or `":memory:"` (tests). Reads existing tail to continue
 * the chain across process restarts.
 */
export class AuditLog {
  private readonly path: string | null;
  private readonly maxRecords?: number;
  private readonly rotateBytes?: number;
  private records: AuditRecord[] = [];
  private lastHash = GENESIS_HASH;
  private seq = 0;

  constructor(path?: string, opts: AuditLogOptions = {}) {
    this.path = path && path !== ":memory:" ? path.replace(/^~/, homedir()) : null;
    this.maxRecords = opts.maxRecords;
    this.rotateBytes = opts.rotateBytes;
    if (this.path && existsSync(this.path)) this.loadTail();
  }

  /** Drop the oldest retained records once the in-memory window exceeds the cap.
   *  Chain fields (`seq`/`lastHash`) live outside `records[]`, so trimming the
   *  window never disturbs chain continuity for subsequent appends. */
  private trimWindow(): void {
    if (this.maxRecords === undefined) return;
    while (this.records.length > this.maxRecords) this.records.shift();
  }

  private loadTail(): void {
    let text: string;
    try {
      text = readFileSync(this.path as string, "utf8");
    } catch {
      // Unreadable existing file must not brick construction — start a fresh
      // chain segment rather than throw on the call path that lazily builds us.
      return;
    }
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let rec: AuditRecord;
      try {
        rec = JSON.parse(trimmed) as AuditRecord;
      } catch {
        // A torn/partial final line (crash or full disk mid-appendFileSync) or a
        // corrupt entry must NEVER throw here: under `audit: "enforce"` the first
        // tool call lazily constructs this log, and a throw would fail the whole
        // MCP gateway closed and permanently (see ToolCallSink.recordIntent). The
        // producer already tolerates such lines; the writer now does too. Skip
        // and continue from the valid records — verifyChain() still surfaces any
        // real mid-chain tampering.
        continue;
      }
      this.records.push(rec);
      this.trimWindow();
    }
    // The chain head is the last record that carries chain fields. The same file
    // also holds plain `auditLog()` lines ({ts, event, ...} — core/security.ts)
    // and records an earlier writer left with `seq: null`; adopting one of those
    // makes the next append write `seq: null` with no `prev_hash` (#472).
    const last = this.records.findLast(isChained);
    if (last) {
      this.lastHash = last.hash;
      this.seq = last.seq;
    }
  }

  /** Re-read the actual on-disk tail and resync `seq`/`lastHash` to it. Closes
   *  the multi-writer chain-fork window: if another process (e.g. the CLI `apply`
   *  alongside the served daemon) appended since we last wrote, we chain off that
   *  real last record instead of forking a duplicate `seq` off stale in-memory
   *  state. Best-effort and never throws — on any read error we keep our own
   *  state. */
  private resyncFromDisk(): void {
    if (!this.path || !existsSync(this.path)) return;
    // Read only the end of the file: this runs on every append, and a full read
    // made each append O(file size) — tens of ms per record near `rotateBytes`
    // on a high-volume chain. Start with one window and double it until the
    // tail and its predecessor are both in it, or the window covers the file.
    let size: number;
    try {
      size = statSync(this.path).size;
    } catch {
      return;
    }
    for (let window = AuditLog.RESYNC_WINDOW; ; window *= 2) {
      const start = Math.max(0, size - window);
      let text: string;
      try {
        text = AuditLog.readRange(this.path, start, size - start);
      } catch {
        return;
      }
      const lines = text.split("\n");
      // A window that starts mid-file starts mid-line: drop that fragment.
      if (start > 0) lines.shift();
      if (this.resyncFromLines(lines, start === 0)) return;
    }
  }

  /** Initial read window for `resyncFromDisk`, in bytes. */
  private static readonly RESYNC_WINDOW = 64 * 1024;

  private static readRange(path: string, start: number, length: number): string {
    const buf = Buffer.alloc(length);
    const fd = openSync(path, "r");
    try {
      let read = 0;
      while (read < length) {
        const n = readSync(fd, buf, read, length - read, start + read);
        if (n === 0) break;
        read += n;
      }
      return buf.subarray(0, read).toString("utf8");
    } finally {
      closeSync(fd);
    }
  }

  /** Walk `lines` backwards for the tail record and its predecessor; adopt the
   *  tail as chain head when its last link verifies. `wholeFile` says the lines
   *  start at the top of the file. Returns false when they ran out before the
   *  predecessor was found and more of the file exists — the caller widens the
   *  window — and true once the walk reached the same decision a full read would. */
  private resyncFromLines(lines: string[], wholeFile: boolean): boolean {
    // Collect the on-disk tail and its immediate predecessor so we can verify
    // the final link before trusting the tail as our new chain head.
    let tail: AuditRecord | undefined;
    let prev: AuditRecord | undefined;
    let stopped = false;
    for (let i = lines.length - 1; i >= 0 && prev === undefined; i--) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      let rec: AuditRecord;
      try {
        rec = JSON.parse(trimmed) as AuditRecord;
      } catch {
        // Only the very last line can be torn by a concurrent append; skip it
        // to find the tail, but an earlier torn line ends the walk safely.
        if (tail === undefined) continue;
        stopped = true;
        break;
      }
      // A record without chain fields (a plain `auditLog()` line, or a
      // `seq: null` record) is not part of the chain: step over it wherever it
      // sits, so it neither becomes the tail nor hides the tail's predecessor.
      if (!isChained(rec)) continue;
      if (tail === undefined) tail = rec;
      else prev = rec;
    }
    if (!wholeFile && !prev && !stopped) return false;
    if (!tail || tail.seq < this.seq) return true;
    // Verify the last link before adopting, so a forged tail record can't become
    // our chain head. Two checks: (a) the tail's stored hash matches a recompute
    // over its own content (self-consistent), and (b) its prev_hash chains from
    // the real predecessor — or GENESIS if it's the first record. If either
    // fails we keep our own state rather than trust a fabricated head.
    const selfConsistent =
      typeof tail.ts === "string" &&
      typeof tail.prev_hash === "string" &&
      hashRecord(tail.seq, tail.ts, tail.prev_hash, tail) === tail.hash;
    const expectedPrevHash =
      prev?.seq === tail.seq - 1 ? prev.hash : tail.seq === 1 ? GENESIS_HASH : undefined;
    if (!selfConsistent || expectedPrevHash === undefined || tail.prev_hash !== expectedPrevHash) {
      return true;
    }
    this.seq = tail.seq;
    this.lastHash = tail.hash;
    return true;
  }

  /** Rotate the active file to `<path>.1` once it grows past `rotateBytes`. The
   *  new segment restarts from an empty file; in-process `seq`/`lastHash` stay
   *  monotonic for the current run. Best-effort — a rotation failure must not
   *  break the append. */
  private maybeRotate(): void {
    if (this.rotateBytes === undefined || !this.path) return;
    try {
      if (!existsSync(this.path)) return;
      if (statSync(this.path).size < this.rotateBytes) return;
      renameSync(this.path, `${this.path}.1`);
      // Start a fresh, independently-verifiable segment: the new file begins at
      // GENESIS so a reader of the active file alone sees an intact chain.
      this.seq = 0;
      this.lastHash = GENESIS_HASH;
      this.records = [];
    } catch {
      // Keep appending to the current file if rotation can't proceed.
    }
  }

  append(entry: AuditEntry): AuditRecord {
    if (this.path) {
      // Chain off the real on-disk tail (multi-writer safety) and rotate an
      // oversized segment before deciding this record's seq/prev_hash.
      this.resyncFromDisk();
      this.maybeRotate();
    }
    const seq = this.seq + 1;
    const ts = new Date().toISOString();
    const prev_hash = this.lastHash;
    const hash = hashRecord(seq, ts, prev_hash, entry);
    const record: AuditRecord = {
      seq,
      ts,
      prev_hash,
      hash,
      event: entry.event,
      ...(entry.subject !== undefined ? { subject: entry.subject } : {}),
      ...(entry.metric !== undefined ? { metric: entry.metric } : {}),
      ...(entry.proposal_id !== undefined ? { proposal_id: entry.proposal_id } : {}),
      ...(entry.commit_sha !== undefined ? { commit_sha: entry.commit_sha } : {}),
      actor: entry.actor ?? "system",
      ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
    };
    if (this.path) {
      mkdirSync(dirname(this.path), { recursive: true });
      appendFileSync(this.path, `${JSON.stringify(record)}\n`);
    }
    this.records.push(record);
    this.trimWindow();
    this.lastHash = hash;
    this.seq = seq;
    return record;
  }

  all(): readonly AuditRecord[] {
    return this.records;
  }

  /** Re-derive the chain and report the first index where it breaks, if any. */
  verifyChain(): { ok: boolean; brokenAtSeq?: number } {
    let prev = GENESIS_HASH;
    for (const r of this.records) {
      const expected = hashRecord(r.seq, r.ts, prev, r);
      if (expected !== r.hash) return { ok: false, brokenAtSeq: r.seq };
      prev = r.hash;
    }
    return { ok: true };
  }

  /** Exportable JSONL snapshot for an external auditor. */
  exportJsonl(): string {
    return this.records.map((r) => JSON.stringify(r)).join("\n");
  }
}
