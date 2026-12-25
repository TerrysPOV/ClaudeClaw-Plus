/**
 * Streamable HTTP MCP handler for the multiplexer.
 *
 * One handler instance per upstream MCP server (one of the children
 * spawned by the multiplexer at startup — see `./index.ts`). The handler
 * speaks the MCP Streamable HTTP transport (revision 2024-11-05) back
 * out to the per-PTY `claude` clients and proxies every `tools/call`
 * request to the in-process `McpServerProcess.call(tool, args)`.
 *
 * Per-PTY isolation:
 *   - Each (server, ptyId) pair gets its own ephemeral SDK `Server` +
 *     transport pair, lazily created on first request. This holds for
 *     EVERY server, `settings.mcp.stateless` included: a bucket is the
 *     client-facing MCP session, and an MCP session cannot be shared by
 *     two clients. The SDK transport rejects a second `initialize` with
 *     `400 -32600 "Server already initialized"`, which a client reads as
 *     an unreachable server and drops — so collapsing the (ptyId)
 *     dimension made a stateless server single-client in practice.
 *   - `settings.mcp.stateless` therefore scopes DOWNSTREAM state only:
 *     no session binding is persisted and none is replayed at restart
 *     (`installResumedBucket` refuses). The upstream child is a single
 *     shared process for every bucket regardless of the marker, so
 *     per-PTY buckets add no upstream cost — only the facing transport.
 *   - Identity teardown (`McpMultiplexerPlugin.releaseIdentity(ptyId)`)
 *     calls `releasePty(ptyId)` here to tear down the per-PTY transport.
 *
 * Auth model: see `./pty-identity.ts` and `../../planning/mcp-multiplexer/W1-COORD.md`.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import { getMcpBridge } from "../mcp-bridge.js";
import { recordToolCall, recordToolCallIntent } from "../../observability/tool-call-sink.js";
import { getMetricsRegistry } from "./metrics.js";
import { getResponseCache } from "./cache.js";
import type { McpServerProcess } from "../mcp-proxy/server-process.js";
import {
  AUTH_HEADER,
  getIdentity,
  PTY_ID_HEADER,
  PTY_TS_HEADER,
  type PtyIdentity,
  verifyBearer,
} from "./pty-identity.js";
import type { SessionPersistenceStore } from "./session-persistence.js";

/** Pair of objects making up a live MCP session against this server. */
interface ServerBucket {
  /** Owner ptyId. One bucket per client, stateless servers included. */
  bucketKey: string;
  sdkServer: Server;
  transport: WebStandardStreamableHTTPServerTransport;
  /** Last-touched timestamp, for diagnostics. */
  lastUsed: number;
  /**
   * Installed by restart replay and not yet claimed by a request.
   *
   * The identity store is in-memory, so a restart wipes it: a replayed bucket
   * has NO identity until its PTY reconnects and the supervisor issues one.
   * That is indistinguishable, to `sweepOrphanedBuckets`, from a bucket whose
   * PTY was released — so without this flag the sweep destroys exactly the
   * session bindings replay exists to preserve. Cleared on the first
   * authenticated request for the key.
   */
  resumed?: boolean;
  /**
   * #636: the identity whose bearer last verified on a request dispatched to
   * this bucket. `releasePty` keeps a bucket only when this is the identity
   * live at that moment (a replacement that adopted it); a bucket last served
   * by the released identity, or by nobody, is torn down.
   */
  servedBy?: PtyIdentity;
}

export interface McpHttpHandlerOpts {
  /** Server name (matches the key in `mcp-proxy.json`). */
  serverName: string;
  /** Upstream child to which `tools/call` is proxied. */
  proc: McpServerProcess;
  /** When `true`, this server keeps no session binding on disk and none is
   *  replayed at restart. It does NOT change client demultiplexing: buckets
   *  are keyed per-PTY either way, because a bucket is the client-facing MCP
   *  session and two clients cannot share one. Defaults to `false`. */
  stateless?: boolean;
  /** Optional persistence layer. When provided, `_createBucket` records a
   *  (serverName, ptyId, sessionId) tuple on the SDK transport's
   *  `onsessioninitialized` callback; `releasePty` drops it; bucket
   *  reuse touches `lastUsedAt`. Stateless servers are never persisted —
   *  the operator has declared the upstream carries nothing worth rebinding
   *  a session id to, so there is nothing to survive a restart. When
   *  undefined, no on-disk
   *  session-binding state is written — the dispatch path otherwise
   *  honours the issue #68 metrics hook and issue #69 cache hook
   *  (both default-off, opt-in via `settings.mcp.metricsEnabled` /
   *  `settings.mcp.cache.enabled`). */
  persistence?: SessionPersistenceStore;
  /** Optional per-bearer rate limit config (#72 item 1). When omitted or
   *  `maxRequestsPerWindow <= 0`, no limit is enforced. */
  rateLimit?: {
    maxRequestsPerWindow: number;
    windowMs: number;
  };
  /** Injectable clock for tests. Default: `Date.now`. */
  _now?: () => number;
}

/** Maximum request body size accepted by the multiplexer. Matches the
 *  cap on `/api/plugin/*` in the HTTP gateway. Rejects 4 GB POSTs that
 *  would OOM the daemon. */
const MAX_BODY_BYTES = 1_048_576; // 1 MiB

/** Session header minted by the SDK's Streamable HTTP transport. A request
 *  that carries it already completed the handshake, so it can never be the
 *  pre-session discovery probe. */
const SESSION_ID_HEADER = "mcp-session-id";

/**
 * Maximum body size we'll clone + JSON.parse for the audit-log peek
 * (#72 item 11). Above this threshold we skip the peek entirely — the
 * `rpc_method` audit field becomes undefined for that request, which
 * is forensic-only (the auth + rate-limit + per-bucket dispatch paths
 * are unaffected). Saves a full body duplicate + JSON-parse for tool
 * calls with large arguments (file contents, image attachments, etc).
 *
 * 4KB is comfortably above the size of the JSON-RPC envelope for any
 * realistic call (method names + ids + small args). Tool calls with
 * non-trivial inputs cross this threshold quickly — those are the
 * exact cases where the clone+parse matters for peak-memory pressure.
 */
const PEEK_MAX_BYTES = 4096;

/** Fallback grace for a replayed bucket when no persistence store is wired.
 *  Matches `session-persistence.ts`'s own `DEFAULT_MAX_AGE_MS` so the two
 *  clocks agree; it is a floor against an unbounded exemption, not a tuning
 *  knob. */
const DEFAULT_RESUMED_GRACE_MS = 60 * 60 * 1000; // 1 hour

/** How many reclaimed ptyIds the sweep's audit line names before it starts
 *  counting instead. The count is always exact; only the sample is capped. */
const AUDIT_PTY_ID_SAMPLE = 20;

/**
 * Helper: read JSON body for the audit-log peek. The SDK transport
 * reparses the body itself from the original Request — this helper
 * exists only so the audit path can grab `rpc_method` without
 * consuming the body stream.
 *
 * Skip path (#72 item 11): when the declared `Content-Length` exceeds
 * `PEEK_MAX_BYTES`, return `undefined` immediately. We avoid:
 *   - `req.clone()` (full body duplication in memory)
 *   - `cloned.json()` (a second JSON.parse pass over the same bytes
 *     the SDK transport will already parse)
 *
 * The audit row for that request will carry `rpc_method: undefined`,
 * which is fine — operators reading the audit log can still see the
 * server name, ptyId, timestamp, etc. The bulk of multiplexer traffic
 * (tool listings, small dispatches) is well under 4KB and continues
 * to get the peek.
 *
 * `maxBytes` overrides that ceiling for callers that need the method
 * for a *correctness* decision rather than for the audit row — the
 * skip above is a memory optimisation and must never silently change
 * how a request is routed. See the discovery-probe guard in `handle`.
 */
async function _readBody(req: Request, maxBytes: number = PEEK_MAX_BYTES): Promise<unknown> {
  const ct = req.headers.get("content-type") ?? "";
  if (!ct.toLowerCase().includes("json")) return undefined;
  // Skip the clone+parse when the body is big enough to materially
  // matter for peak memory. Without a declared Content-Length we
  // can't cheaply size-check, so we fall through to the clone path
  // — _enforceBodyCap already capped the absolute size at 1 MiB.
  const declared = req.headers.get("content-length");
  if (declared !== null) {
    const n = Number(declared);
    if (Number.isFinite(n) && n > maxBytes) {
      return undefined;
    }
  }
  try {
    const cloned = req.clone();
    return await cloned.json();
  } catch {
    return undefined;
  }
}

/** Check whether a request's declared/streamed body exceeds the cap.
 *  Reads `Content-Length` if provided (rejects oversize before the body is
 *  consumed). For unknown-length requests, materialises into an ArrayBuffer
 *  and rejects if it exceeds the cap. Returns the safe-to-replay Request
 *  on success, or a 413 Response on failure. */
async function _enforceBodyCap(req: Request): Promise<Request | Response> {
  const declared = req.headers.get("content-length");
  if (declared !== null) {
    const n = Number(declared);
    if (Number.isFinite(n) && n > MAX_BODY_BYTES) {
      return _errResponse(
        413,
        "body_too_large",
        `request body ${n}B exceeds ${MAX_BODY_BYTES}B limit`,
      );
    }
    // Content-Length present and within cap → safe to forward.
    return req;
  }
  // No Content-Length (chunked transfer or HTTP/2). Materialise once so we
  // can both enforce the cap and replay to the SDK transport.
  let buf: ArrayBuffer;
  try {
    buf = await req.arrayBuffer();
  } catch {
    return _errResponse(400, "body_read_failed", "could not read request body");
  }
  if (buf.byteLength > MAX_BODY_BYTES) {
    return _errResponse(
      413,
      "body_too_large",
      `request body ${buf.byteLength}B exceeds ${MAX_BODY_BYTES}B limit`,
    );
  }
  // Rebuild a Request the SDK transport can consume. Headers preserved.
  return new Request(req.url, {
    method: req.method,
    headers: req.headers,
    body: buf,
  });
}

/**
 * Per-server HTTP handler. Construct one per upstream MCP child;
 * register on the `PluginHttpGateway` via `registerMcpHandler(name, ...)`.
 */
export class McpHttpHandler {
  readonly serverName: string;
  private readonly proc: McpServerProcess;
  private readonly stateless: boolean;
  private readonly buckets = new Map<string, ServerBucket>();
  private readonly persistence: SessionPersistenceStore | undefined;
  private closed = false;
  /**
   * Per-bearer (= per-`ptyId`) sliding-window request timestamps. Each
   * entry is the list of request-receipt epoch-ms values within the
   * current `windowMs`. `_checkRateLimit` evicts entries older than
   * `now - windowMs` and rejects when the remaining count would exceed
   * `maxRequestsPerWindow`. #72 item 1.
   *
   * Memory is bounded by `maxRequestsPerWindow * ptyCount` numbers. At
   * default 600/PTY and 32 PTYs (settings.pty.maxConcurrent default),
   * that's ~150KB worst case. Acceptable.
   */
  private readonly _rlWindows = new Map<string, number[]>();
  private readonly _rlMax: number;
  private readonly _rlWindowMs: number;
  private readonly _now: () => number;

  constructor(opts: McpHttpHandlerOpts) {
    this.serverName = opts.serverName;
    this.proc = opts.proc;
    this.stateless = opts.stateless === true;
    // `stateless` declares the upstream holds nothing worth rebinding a
    // session id to, so we persist nothing for it even when the operator
    // wires a store. This is the marker's whole remaining job — it does not
    // affect how clients are demultiplexed (see the header note).
    this.persistence = this.stateless ? undefined : opts.persistence;
    this._rlMax = opts.rateLimit?.maxRequestsPerWindow ?? 0;
    this._rlWindowMs = opts.rateLimit?.windowMs ?? 60_000;
    this._now = opts._now ?? (() => Date.now());
  }

  /**
   * Sliding-window check for `/mcp/<server>` requests under a given
   * bearer (`ptyId`). Returns `null` when the request is allowed and
   * records its timestamp; returns a `Retry-After` value (in seconds,
   * rounded up, minimum 1) when the request must be rejected.
   *
   * When `_rlMax <= 0` the limit is disabled and every request is
   * allowed without touching the window state. #72 item 1.
   */
  _checkRateLimit(ptyId: string): { rejected: false } | { rejected: true; retryAfterSec: number } {
    if (this._rlMax <= 0) return { rejected: false };
    const now = this._now();
    const cutoff = now - this._rlWindowMs;
    let win = this._rlWindows.get(ptyId);
    if (!win) {
      win = [];
      this._rlWindows.set(ptyId, win);
    }
    // Evict timestamps outside the window. Cheap on a sorted list.
    while (win.length > 0 && win[0]! < cutoff) win.shift();
    if (win.length >= this._rlMax) {
      // Retry-After = milliseconds until the oldest in-window request
      // ages out, rounded up to seconds and floored at 1.
      const oldest = win[0]!;
      const waitMs = oldest + this._rlWindowMs - now;
      const retryAfterSec = Math.max(1, Math.ceil(waitMs / 1000));
      return { rejected: true, retryAfterSec };
    }
    win.push(now);
    return { rejected: false };
  }

  /**
   * Handle a single inbound HTTP request from a PTY `claude`.
   * Returns a `Response`. Never throws — errors are converted to
   * `Response`s with appropriate status codes and a small JSON body.
   */
  async handle(req: Request): Promise<Response> {
    if (this.closed) {
      return new Response(JSON.stringify({ error: "multiplexer_stopped" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }

    // ── Body cap (Phase D security #2) ────────────────────────────────
    // Enforce before auth so we don't read multi-GB bodies on unauth'd
    // requests. `_enforceBodyCap` returns either a safe-to-forward Request
    // (possibly rebuilt) or a 413 Response.
    const guarded = await _enforceBodyCap(req);
    if (guarded instanceof Response) return guarded;
    const safeReq = guarded;

    // ── Authentication ────────────────────────────────────────────────
    const ptyId = safeReq.headers.get(PTY_ID_HEADER);
    const bearer = safeReq.headers.get(AUTH_HEADER);
    if (!ptyId) {
      return _errResponse(401, "missing_pty_id", `missing ${PTY_ID_HEADER} header`);
    }
    if (!bearer || !verifyBearer(ptyId, bearer)) {
      // Audit, but only the failure event — do not log the bearer itself. The
      // ptyId is attacker-controlled on this pre-auth path: bound its length and
      // strip anything outside the valid charset before it reaches the audit
      // log, so a rejected caller can't inject control chars / newlines or bloat
      // the log with a megabyte header (MCP-bridge security audit).
      const safePtyId = ptyId.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 128);
      getMcpBridge().audit("multiplexer_auth_rejected", {
        server: this.serverName,
        pty_id: safePtyId,
      });
      return _errResponse(401, "invalid_bearer", "HMAC verification failed");
    }

    // ── Per-bearer rate limit (#72 item 1) ────────────────────────────
    // Defense-in-depth: a leaked bearer is bounded by the rate limit
    // even before the issuing PTY respawns and rotates the secret.
    const rl = this._checkRateLimit(ptyId);
    if (rl.rejected) {
      getMcpBridge().audit("multiplexer_rate_limited", {
        server: this.serverName,
        pty_id: ptyId,
        max_per_window: this._rlMax,
        window_ms: this._rlWindowMs,
        retry_after_sec: rl.retryAfterSec,
      });
      return new Response(
        JSON.stringify({
          error: "rate_limited",
          message: `request limit exceeded for pty ${ptyId} on /mcp/${this.serverName}`,
          retry_after_seconds: rl.retryAfterSec,
        }),
        {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": String(rl.retryAfterSec),
          },
        },
      );
    }

    // ── Session-less discovery probe ──────────────────────────────────
    // A client on MCP revision 2026-07-28 opens with `server/discover`
    // BEFORE it has a session id. Our transport is session-ful
    // (`sessionIdGenerator` is always set), so the SDK rejects that probe
    // at the transport layer with `400 Mcp-Session-Id header is required`
    // — a transport-level failure the client reads as "this server is
    // unreachable", so it drops the server entirely instead of falling
    // back to `initialize`.
    //
    // `server/discover` is an optional capability we do not implement.
    // Answer it the way JSON-RPC says an unimplemented method must be
    // answered: a well-formed error, not a broken transport. Clients then
    // fall back to the classic `initialize` handshake and connect.
    // Verified against claude-code 2.1.239: with the 400 the servers are
    // dropped; with this response the same client connects and lists tools.
    //
    // The audit peek below skips any body whose declared Content-Length is
    // over `PEEK_MAX_BYTES` (#72 item 11). That skip is a memory
    // optimisation for large tool calls, and it must not decide whether
    // this probe is answered: a probe over 4 KiB would fall through to the
    // transport and reproduce the exact 400 this guard exists to prevent.
    // So when the cheap peek came back empty and the request carries no
    // session id — the only requests that can be a pre-session probe, and
    // never the large tool-call bodies the skip was written for — re-read
    // with the ceiling lifted to the 1 MiB body cap `_enforceBodyCap`
    // already enforces. The audit row keeps the cheap peek's semantics.
    const peek = await _readBody(safeReq);
    const probePeek =
      peek !== undefined
        ? peek
        : safeReq.headers.get(SESSION_ID_HEADER) === null
          ? await _readBody(safeReq, MAX_BODY_BYTES)
          : undefined;
    if (_peekRpcMethod(probePeek) === "server/discover") {
      const probeId = (probePeek as { id?: unknown } | undefined)?.id ?? null;
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: probeId,
          error: { code: -32601, message: "Method not found: server/discover" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    // ── Upstream readiness ────────────────────────────────────────────
    // If the upstream child is mid-restart we return 503 immediately so
    // the MCP client retries instead of hanging on a dead session.
    if (this.proc.status !== "up") {
      return _errResponse(
        503,
        "upstream_unavailable",
        `server ${this.serverName} status=${this.proc.status}`,
      );
    }

    // ── Dispatch to per-(server, pty) bucket ──────────────────────────
    // Keyed on ptyId for every server. A `stateless` server used to
    // collapse to one shared bucket here; that made its SECOND client
    // fail its `initialize` and drop the server (see the header note).
    const bucketKey = ptyId;
    let bucket = this.buckets.get(bucketKey);

    // A bucket can outlive the client that opened it: the supervisor
    // deliberately keeps the identity across a crash-respawn (`this is a
    // respawn, not a permanent dispose` — pty-supervisor.ts), so no
    // `releasePty` runs and the fresh `claude` arrives at a transport the
    // SDK already marked initialized. Its `initialize` would draw the same
    // `400 -32600 "Server already initialized"` this file exists to prevent,
    // just one ptyId at a time instead of one server at a time.
    //
    // A pre-session `initialize` — no session id header — can only come from
    // a client that has no session here, so an already-initialized bucket
    // under that key belongs to a predecessor. Retire it and build fresh.
    if (bucket && _peekRpcMethod(probePeek) === "initialize") {
      if (
        safeReq.headers.get(SESSION_ID_HEADER) === null &&
        bucket.transport.sessionId !== undefined
      ) {
        this.buckets.delete(bucketKey);
        const retired = bucket;
        bucket = undefined;
        getMcpBridge().audit("multiplexer_bucket_recycled", {
          server: this.serverName,
          pty_id: ptyId,
          reason: "reinitialize_without_session",
        });
        // Teardown is best-effort and must not delay the handshake the new
        // client is waiting on; the map no longer references it either way.
        void Promise.resolve()
          .then(async () => {
            try {
              await retired.transport.close();
            } catch {}
            try {
              await retired.sdkServer.close();
            } catch {}
          })
          .catch(() => {});
      }
    }

    const isNewBucket = !bucket;
    if (!bucket) {
      let fresh: ServerBucket;
      try {
        fresh = await this._createBucket(bucketKey);
      } catch (err) {
        return _errResponse(
          500,
          "bucket_init_failed",
          err instanceof Error ? err.message : String(err),
        );
      }
      // Between the auth check and this line the request yields twice — the
      // audit peek (and its re-read for a session-less body) and the bucket
      // build itself. (The body-cap read yields too, but BEFORE auth, which
      // is why a release landing that early simply 401s.) A `releasePty`
      // landing in the post-auth window deletes by key and finds nothing,
      // because the key is not in the map yet. Inserting now would resurrect the PTY we
      // just tore down, and for a dispatched job — whose ptyId is a
      // one-shot `agent-job-<uuid>` — nothing would ever look it up, hold
      // it, or reap it again.
      //
      // `releaseIdentity` revokes the identity BEFORE it calls
      // `releasePty`, so an identity that no longer honours THIS request's
      // bearer is the signal that teardown started while we were awaiting.
      //
      // Re-run `verifyBearer` rather than asking whether SOME identity
      // exists under this key. Existence is the weaker question and it
      // answers wrong on the sequence this repo actually performs: the bus
      // session manager revokes fire-and-forget and re-issues under the SAME
      // agent id on the collision-retry and respawn paths
      // (`session-manager.ts`), so `getIdentity(ptyId)` is defined again by
      // the time we look — while the bearer in our hands belongs to the PTY
      // that just died. That request would install its bucket under the live
      // key and initialize it with a session id only the dead client holds.
      // `verifyBearer` subsumes the existence check (a revoked identity
      // fails it) and rejects the re-issue case too.
      if (!verifyBearer(ptyId, bearer)) {
        getMcpBridge().audit("multiplexer_bucket_release_raced", {
          server: this.serverName,
          pty_id: ptyId,
        });
        try {
          await fresh.transport.close();
        } catch {}
        try {
          await fresh.sdkServer.close();
        } catch {}
        return _errResponse(401, "pty_released", `pty ${ptyId} was released mid-request`);
      }
      bucket = fresh;
      this.buckets.set(bucketKey, bucket);
    }
    bucket.lastUsed = Date.now();
    // Claimed: this request authenticated, so the PTY is back and the bucket
    // is no longer merely replayed state waiting for its owner.
    bucket.resumed = false;
    // Touch the persisted record on bucket reuse so the GC sweep keeps
    // it. Best-effort, never blocks request dispatch. Skipped on
    // first-create — the `onsessioninitialized` callback handles the
    // initial `record()` once the SDK transport mints the sessionId.
    if (!isNewBucket && this.persistence && !this.stateless) {
      this.persistence.touch(this.serverName, bucketKey).catch(() => {});
    }

    // `peek` was already parsed above for the discovery-probe check; it
    // clones rather than consuming, so the transport can still read the
    // body. Reused here for audit observability instead of parsing twice.

    // #72 item 5: include the client-asserted identity-issuance
    // timestamp (`X-Claudeclaw-Ts`) in the invoke audit so the audit
    // log can correlate calls back to the specific identity-issuance
    // window. Stored as a number when parseable (epoch ms), null when
    // the header is missing or malformed — never throws on bad input.
    const tsRaw = safeReq.headers.get(PTY_TS_HEADER);
    const tsNum = tsRaw != null && /^\d+$/.test(tsRaw) ? Number(tsRaw) : null;

    getMcpBridge().audit("multiplexer_invoke", {
      server: this.serverName,
      pty_id: ptyId,
      stateless: this.stateless,
      rpc_method: _peekRpcMethod(peek),
      client_ts: tsNum,
    });

    // #636: record which identity this request is served under. Checked
    // here, with no await before the hand-off: a request of an identity
    // revoked while it waited does not mark the bucket as its replacement's.
    if (verifyBearer(ptyId, bearer)) bucket.servedBy = getIdentity(ptyId);

    // Hand off to the SDK transport. It will read the body, dispatch
    // to the registered handlers on the SDK Server, and return a
    // Web-Standard Response with framing.
    try {
      return await bucket.transport.handleRequest(safeReq);
    } catch (err) {
      // Ensure the bucket is torn down if the transport itself errored;
      // future calls will lazily reinitialise.
      // #636: only if the map still holds THIS bucket. A reinitialize can
      // have recycled it and installed a replacement under the same key
      // while this request was in flight; evicting by key would drop the
      // replacement (never closed) and its persisted record.
      if (this.buckets.get(bucketKey) === bucket) {
        this.buckets.delete(bucketKey);
        // Drop the persisted record so we don't replay a known-broken
        // sessionId on next daemon start. The new bucket created on next
        // request will record afresh with a new UUID.
        if (this.persistence && !this.stateless) {
          this.persistence.drop(this.serverName, bucketKey).catch(() => {});
        }
      }
      try {
        await bucket.transport.close();
      } catch {}
      try {
        await bucket.sdkServer.close();
      } catch {}
      return _errResponse(500, "transport_error", err instanceof Error ? err.message : String(err));
    }
  }

  /** Tear down a per-PTY bucket. Called by the plugin's
   *  `releaseIdentity(ptyId)`. Idempotent.
   *
   *  Also drops the persisted record for this (server, pty) tuple if a
   *  persistence layer is wired. A reaped/released PTY's binding must
   *  not be replayed on next daemon start — the next time this ptyId
   *  appears the supervisor will mint fresh identity + sessionId. */
  async releasePty(ptyId: string): Promise<void> {
    // Codex PR #91 P2: clear the per-PTY rate-limit window FIRST. When a
    // PTY is reaped and a new identity is issued for the same ptyId
    // (the normal `releaseIdentity` → `issueIdentity` rotation in
    // index.ts), the fresh bearer would otherwise inherit the prior
    // session's timestamps and immediately hit 429s based on traffic
    // it didn't originate.
    this._rlWindows.delete(ptyId);
    // Same hygiene for the cost-tracking metrics (issue #68): drop any
    // tuples scoped to this PTY so stale percentiles from the reaped
    // session don't bleed into the next bucket. 5-agent review on
    // PR #cost-metrics flagged this class from PR #91 P2.
    getMetricsRegistry().releasePty(this.serverName, ptyId);
    // Stateless servers own a per-PTY bucket like every other server and
    // must be torn down here too; only their persistence is skipped
    // (`this.persistence` is undefined for them, so the drop below is a
    // no-op rather than a special case).
    // Drop the persisted record FIRST so that even if the bucket's
    // already gone (race with transport_error path) the disk state is
    // still cleaned up.
    //
    // #636: capture the bucket BEFORE the drop. A new identity for the same
    // ptyId can reach this key while the drop is pending, and a lookup after
    // the await would then close what the new client is using. Two ways it
    // gets there: its `initialize` recycles an initialized bucket and
    // installs a fresh one, or it adopts a bucket that never saw an
    // `initialize`. So tear down only the bucket captured here, only if the
    // map still holds it, and not if it was adopted: last served under an
    // identity issued after this release began (a replacement). A request of
    // the released identity still in flight does not count — its bearer no
    // longer verifies at dispatch. A bucket that left the map meanwhile was
    // closed by whoever removed it.
    const bucket = this.buckets.get(ptyId);
    const identityAtRelease = getIdentity(ptyId);
    if (this.persistence) {
      await this.persistence.drop(this.serverName, ptyId).catch(() => {});
    }
    if (!bucket || this.buckets.get(ptyId) !== bucket) return;
    const live = getIdentity(ptyId);
    if (live !== undefined && live !== identityAtRelease && bucket.servedBy === live) return;
    this.buckets.delete(ptyId);
    try {
      await bucket.transport.close();
    } catch {}
    try {
      await bucket.sdkServer.close();
    } catch {}
  }

  /**
   * Reclaim buckets whose PTY no longer has an issued identity.
   *
   * A bucket can survive its `releasePty` — see the race guarded in
   * `handle()`, and any future caller that reaches `releasePty` without
   * going through `releaseIdentity`. For a long-lived ptyId that is merely
   * untidy: the next request under the same key adopts the orphan. For a
   * dispatched agent job it is permanent, because the ptyId is a one-shot
   * `agent-job-<uuid>` that never recurs — so the orphan is never looked
   * up, never released, and (before this sweep) never reaped.
   *
   * Keyed on identity rather than on an idle TTL deliberately: a bucket
   * whose identity is gone is PROVABLY dead — no caller can ever
   * authenticate to it again — whereas an idle bucket may belong to a
   * healthy long-lived PTY that simply went quiet, and reaping it would
   * force a pointless re-handshake.
   *
   * Returns the number of buckets reclaimed. Never throws: a close that
   * fails still leaves the map entry gone, which is the part that matters.
   */
  /** How long a replayed-but-unclaimed bucket is exempt from the sweep.
   *  Mirrors the persistence TTL so the exemption cannot outlive the record
   *  it protects. Falls back to the store's own default when no store is
   *  wired — a resumed bucket cannot exist without one today
   *  (`installResumedBucket` refuses stateless handlers), but the fallback
   *  keeps the bound finite if that ever changes. */
  private _resumedGraceMs(): number {
    return this.persistence?.maxAge ?? DEFAULT_RESUMED_GRACE_MS;
  }

  async sweepOrphanedBuckets(): Promise<number> {
    const orphans: ServerBucket[] = [];
    for (const [key, bucket] of this.buckets) {
      // A replayed bucket has no identity BY CONSTRUCTION until its PTY
      // reconnects — the identity store does not survive the restart that
      // made replay necessary. Reaping it would throw away the session
      // binding the whole replay path exists to keep.
      //
      // But the grace EXPIRES, and it has to. `resumed` is cleared in
      // exactly one place — the authenticated-request path — so a PTY that
      // never comes back never clears it. An unconditional `continue` would
      // hand a replayed `agent-job-<uuid>` bucket permanent immunity: the
      // persistence layer's own TTL eventually deletes its record from disk,
      // and the ~21 KB of in-memory bucket would survive every tick after
      // that. That is the exact permanent orphan this sweep exists to
      // reclaim, re-created by the guard meant to protect replay.
      //
      // So the grace runs on the SAME clock as the record it protects: once
      // the binding is old enough that `garbageCollect()` would drop it from
      // disk, there is nothing left to preserve and the bucket is reapable.
      // `lastUsed` is the install time until a request claims the bucket.
      if (bucket.resumed && Date.now() - bucket.lastUsed <= this._resumedGraceMs()) continue;
      if (getIdentity(key) === undefined) {
        this.buckets.delete(key);
        // Same per-PTY state `releasePty` clears. A bucket is not the only
        // thing keyed by ptyId: the rate-limit window and the metrics tuples
        // are too, and under one-shot `agent-job-<uuid>` keys they grow
        // without bound exactly like the bucket did. Reclaiming the bucket
        // and leaving those behind would move the leak rather than close it.
        this._rlWindows.delete(key);
        getMetricsRegistry().releasePty(this.serverName, key);
        orphans.push(bucket);
      }
    }
    if (orphans.length === 0) return 0;
    // Symmetric with `releasePty`: a key whose identity is gone must not have
    // its binding replayed at the next start either. The record's own TTL
    // would eventually retire it — `loadAll` drops expired entries — but that
    // leaves a window where a restart replays a binding this sweep has
    // already decided is dead, reinstalling the bucket it just reclaimed.
    // Dropping here closes that window instead of waiting for the TTL to
    // agree. Best-effort; the map entry is already gone, which is the part
    // that bounds memory.
    if (this.persistence) {
      for (const b of orphans) {
        this.persistence.drop(this.serverName, b.bucketKey).catch(() => {});
      }
    }
    // `reclaimed` is the count and is always exact; `pty_ids` is a sample.
    // One sweep can reclaim as many buckets as the daemon has seen PTYs, and
    // an audit line that grows with that is the unbounded-payload defect this
    // series already had to fix once. Cap the names, and say how many were
    // left out so the number is never silently wrong.
    const sampled = orphans.slice(0, AUDIT_PTY_ID_SAMPLE);
    getMcpBridge().audit("multiplexer_buckets_swept", {
      server: this.serverName,
      reclaimed: orphans.length,
      pty_ids: sampled.map((b) => b.bucketKey),
      ...(orphans.length > sampled.length
        ? { pty_ids_omitted: orphans.length - sampled.length }
        : {}),
    });
    await Promise.allSettled(
      orphans.map(async (b) => {
        try {
          await b.transport.close();
        } catch {}
        try {
          await b.sdkServer.close();
        } catch {}
      }),
    );
    return orphans.length;
  }

  /** Tear down every bucket and refuse further requests.
   *
   *  Note: `stop()` is the daemon-shutdown path. We do NOT drop persisted
   *  records here — the whole point of persistence is to survive
   *  shutdown so `start()` can replay them. Records are only dropped on
   *  per-PTY `releasePty()` (operator-initiated identity revocation,
   *  idle-reap, etc) or transport-error cleanup. SPEC §3 frozen
   *  decision #4. */
  async stop(): Promise<void> {
    this.closed = true;
    const buckets = [...this.buckets.values()];
    this.buckets.clear();
    await Promise.allSettled(
      buckets.map(async (b) => {
        try {
          await b.transport.close();
        } catch {}
        try {
          await b.sdkServer.close();
        } catch {}
      }),
    );
  }

  /** Diagnostics snapshot. */
  health(): Record<string, unknown> {
    return {
      server: this.serverName,
      stateless: this.stateless,
      active_buckets: this.buckets.size,
      bucket_keys: [...this.buckets.keys()],
      closed: this.closed,
    };
  }

  /**
   * Public test/replay seam — install a bucket carrying a previously-
   * persisted sessionId. Called from `McpMultiplexerPlugin._replay
   * PersistedSessions()` after `start()` finishes the spawn loop.
   *
   * Per SPEC §4.5: the SDK transport's `sessionIdGenerator` is overridden
   * to return the persisted UUID, then the bucket is inserted into
   * `this.buckets` so the PTY-side claude's first post-restart request
   * (which still carries the OLD `mcp-session-id` header) routes to the
   * pre-installed bucket. Returns the new sessionId for audit payload
   * use; throws if the upstream child is not `up`.
   *
   * **`transport.sessionId` activation lag (Phase C finding):** immediately
   * after this call returns, `bucket.transport.sessionId` is `undefined` —
   * the SDK only materialises it when an `initialize` request actually
   * hits the transport (`webStandardStreamableHttp.js` L433 in the SDK).
   * Production is fine because the PTY-side claude's first request
   * carries the cached `mcp-session-id` header, which triggers init and
   * populates `transport.sessionId` with the persisted UUID via the
   * armed generator. Tests that need to assert the sessionId is wired
   * BEFORE a request lands should invoke `bucket.transport.sessionIdGenerator()`
   * (the generator is pre-armed) rather than read `transport.sessionId`
   * (which only activates on first init).
   */
  async installResumedBucket(ptyId: string, sessionId: string): Promise<string> {
    if (this.closed) {
      throw new Error(`handler ${this.serverName} is closed`);
    }
    if (this.stateless) {
      throw new Error(`server ${this.serverName} is stateless — cannot resume per-PTY`);
    }
    if (this.proc.status !== "up") {
      throw new Error(`upstream ${this.serverName} status=${this.proc.status}`);
    }
    const existing = this.buckets.get(ptyId);
    if (existing) {
      // Already a bucket for this ptyId — nothing to do. The supervisor
      // released identity on shutdown so this shouldn't happen, but be
      // defensive.
      return existing.transport.sessionId ?? sessionId;
    }
    const bucket = await this._createBucket(ptyId, sessionId);
    bucket.resumed = true;
    this.buckets.set(ptyId, bucket);
    return bucket.transport.sessionId ?? sessionId;
  }

  private async _createBucket(bucketKey: string, resumedSessionId?: string): Promise<ServerBucket> {
    // Each bucket gets its own SDK Server + transport pair. The SDK
    // assigns a fresh MCP session ID per bucket via sessionIdGenerator.
    const sdkServer = new Server(
      { name: `mcp-multiplexer/${this.serverName}`, version: "1.0.0" },
      { capabilities: { tools: {} } },
    );

    // tools/list — exposes only the tools the upstream child advertises
    // (already filtered by `allowedTools` in `mcp-proxy.json`).
    sdkServer.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.proc.tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: (t.inputSchema as Record<string, unknown>) ?? {
          type: "object",
        },
      })),
    }));

    // Defense-in-depth (Phase D #6): build the allowed-tool set from the
    // already-filtered `proc.tools`. tools/list returns only this set, and
    // tools/call rejects anything not in it — so a caller forging a non-
    // allowed name fails inside the multiplexer instead of relying on the
    // upstream child's own rejection.
    const allowedNames = new Set(this.proc.tools.map((t) => t.name));

    // tools/call — proxy through to the upstream child after gating.
    sdkServer.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;
      // One `mcp.tool_call` per call, on every terminal path (refused /
      // cache hit / success / error), timed from here. `recordToolCall`
      // only buffers in memory — never awaited, never throws — so it
      // cannot slow or fail the dispatch.
      const ts = new Date().toISOString();
      const t0 = performance.now();
      const emitToolCall = (status: "ok" | "error", error?: string): void => {
        recordToolCall({
          ts,
          plugin: this.serverName,
          tool: name,
          agent_id: bucketKey,
          status,
          duration_ms: performance.now() - t0,
          ...(error !== undefined ? { error } : {}),
        });
      };
      if (!allowedNames.has(name)) {
        getMcpBridge().audit("multiplexer_tool_rejected", {
          server: this.serverName,
          tool: name,
          reason: "not_in_allowed_set",
        });
        emitToolCall("error", "not_in_allowed_set");
        return {
          content: [
            {
              type: "text",
              text: `Error: tool '${name}' is not exposed by server '${this.serverName}'`,
            },
          ],
          isError: true,
        };
      }
      // `settings.mcp.audit: "enforce"`: the intent is appended synchronously
      // before anything is served (cache hit included) and a failed append
      // refuses the call — no log, no action. A no-op under best-effort.
      try {
        recordToolCallIntent({ ts, plugin: this.serverName, tool: name, agent_id: bucketKey });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        getMcpBridge().audit("multiplexer_audit_enforced_reject", {
          server: this.serverName,
          tool: name,
          error: message.slice(0, 2_000),
        });
        emitToolCall("error", "audit_unavailable");
        return {
          content: [
            {
              type: "text",
              text: `Error: tool '${name}' refused — the audit log is unavailable and settings.mcp.audit is "enforce"`,
            },
          ],
          isError: true,
        };
      }
      // Issue #68 + #69: start the metrics timer FIRST so EVERY
      // tools/call dispatch records a sample, including cache hits.
      // 5-agent review on PR #69 Agent 3: PR #147 established the
      // invariant that every call gets a metric; skipping the timer
      // on cache hit silently biased p50/p99 downward when both flags
      // were enabled. The cache hit IS a successful call from the
      // operator's perspective — recording it surfaces "look how fast
      // cached requests are" as a useful operational signal.
      const timer = getMetricsRegistry().record(this.serverName, bucketKey, name);

      // Issue #69: response cache for idempotent tools.
      //
      // Defensive invalidation: if this tool is NOT cacheable but the
      // server HAS cacheable tools, the call might be mutating state
      // those cached entries reflect. Drop the server's cache before
      // dispatching. Conservative but correct: we don't track what
      // each tool touches. Operators with cleanly partitioned tools
      // (mixed-tool servers where non-cacheable calls are still
      // read-only) can disable this via
      // `settings.mcp.cache.defensiveInvalidation: false`.
      const cache = getResponseCache();
      const cacheableCall = cache.isCacheable(this.serverName, name);
      if (cacheableCall) {
        const cached = cache.get(this.serverName, name, args ?? {});
        if (cached !== undefined) {
          const text = typeof cached === "string" ? cached : JSON.stringify(cached);
          timer.end(true);
          emitToolCall("ok");
          return { content: [{ type: "text", text }] };
        }
      } else if (cache.shouldInvalidateOnNonCacheableCall(this.serverName)) {
        cache.invalidateServer(this.serverName);
      }

      // Codex P2 on PR #147: serialize the response FIRST, then
      // `end(true)`. If `JSON.stringify(result)` throws (circular data,
      // BigInt), control falls to the catch and `end(false)` records
      // the error correctly. Calling `end(true)` before serialization
      // would latch the timer as a success before the failure was
      // observable — silently dropping the error increment.
      try {
        const result = await this.proc.call(name, args ?? {});
        const text = typeof result === "string" ? result : JSON.stringify(result);
        timer.end(true);
        emitToolCall("ok");
        // Cache the raw response (not the serialized text) — a later
        // cache hit re-serializes via the same code path, matching
        // upstream's call() return shape.
        if (cacheableCall) cache.set(this.serverName, name, args ?? {}, result);
        return {
          content: [{ type: "text", text }],
        };
      } catch (err) {
        timer.end(false);
        const message = err instanceof Error ? err.message : String(err);
        emitToolCall("error", message);
        return {
          content: [{ type: "text", text: `Error: ${message}` }],
          isError: true,
        };
      }
    });

    // Capture this for the closure — `this.serverName` etc. are read
    // synchronously inside callbacks but TS narrowing through `this` in
    // callbacks is unreliable.
    const serverName = this.serverName;
    const persistence = this.persistence;
    const stateless = this.stateless;
    const this_buckets = this.buckets;

    const transport = new WebStandardStreamableHTTPServerTransport({
      // SPEC §4.5: replay overrides the UUID generator with the
      // persisted sessionId so the SDK transport hands the SAME id back
      // to the PTY-side claude that's still caching the pre-restart
      // value. Fresh buckets use a new UUID.
      sessionIdGenerator: () => resumedSessionId ?? randomUUID(),
      enableJsonResponse: true, // simpler for HTTP-only callers
      // Persist the (server, ptyId, sessionId) binding the moment the
      // SDK transport mints it on first `initialize`. For replayed
      // buckets the callback still fires once the synthetic init runs;
      // re-recording the same tuple is a no-op upsert. Stateless
      // buckets skip persistence entirely.
      onsessioninitialized: (sessionId: string) => {
        if (!persistence || stateless) return;
        // Fire-and-forget; SDK callback is sync-or-async tolerant. We
        // never block initialize on disk I/O.
        persistence.record(serverName, bucketKey, sessionId).catch(() => {
          // Persistence-layer audits surface failures; suppress here to
          // avoid masking the initialize success.
        });
      },
      // Symmetric drop on transport DELETE. The supervisor's
      // releaseIdentity → releasePty path covers the dominant case;
      // this catches a PTY-side claude that DELETEs without supervisor
      // teardown (e.g. claude restarted in-place).
      onsessionclosed: (_sessionId: string) => {
        // The client ended its session (transport DELETE). A bucket IS that
        // session, so it must not outlive it: the SDK's close() leaves
        // `_initialized` and `sessionId` set, so a retained bucket would
        // answer the next client's `initialize` on this ptyId with
        // `400 -32600 "Server already initialized"`. Guard on transport
        // identity so a bucket already replaced by the reinitialize path
        // above is not evicted out from under its successor.
        //
        // The body is wrapped because of WHERE this callback sits, not
        // because of what it does. `handleDeleteRequest` runs
        // `await this._onsessionclosed?.(...)` and only THEN
        // `await this.close()` — so a throw in here skips the SDK's own
        // teardown while the bucket is already out of the map, leaving it
        // unreachable by both `stop()` and `releasePty()`. Nothing below
        // can throw today (`drop()` is `async`, so it rejects rather than
        // throwing), which is exactly how the `audit.append` blocker on
        // the sibling PR looked right up until a signature changed.
        try {
          if (this_buckets.get(bucketKey)?.transport === transport) {
            this_buckets.delete(bucketKey);
          }
          if (!persistence || stateless) return;
          persistence.drop(serverName, bucketKey).catch(() => {});
        } catch {
          // Deliberately swallowed: the caller's `close()` is worth more
          // than this callback's bookkeeping.
        }
      },
    });
    await sdkServer.connect(transport);

    return {
      bucketKey,
      sdkServer,
      transport,
      lastUsed: Date.now(),
    };
  }
}

function _errResponse(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function _peekRpcMethod(body: unknown): string | undefined {
  if (
    body &&
    typeof body === "object" &&
    "method" in body &&
    typeof (body as { method: unknown }).method === "string"
  ) {
    return (body as { method: string }).method;
  }
  return undefined;
}
