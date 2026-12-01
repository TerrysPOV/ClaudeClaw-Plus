/**
 * Pending proposals expire after `wisecron.proposals.pending_ttl_days` (#620).
 *
 * Before this, a `pending` row only left `pending` when an operator applied or
 * refused it, so stale proposals (pointing at config that has since changed)
 * sat in the pending list for months.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PluginMcpBridge } from "../../../plugins/mcp-bridge.js";
import { WisecronStateDB, isKnownProposalStatus } from "../../wisecron/state-db.js";
import { WisecronSettingsSchema } from "../../wisecron/types.js";
import type { WisecronBundle } from "../../../skills-tuner/cli/wisecron-bootstrap.js";
import type { Proposal } from "../../../skills-tuner/core/types.js";
import {
  registerWisecronGateTools,
  TUNER_PROPOSE_TOOL,
  TUNER_PENDING_TOOL,
  TUNER_LIST_TOOL,
  TUNER_STATUS_TOOL,
  TUNER_APPLY_TOOL,
} from "../../wisecron/gate-mcp.js";

const DAY = 86_400_000;

let tmpDir: string;
let dbPath: string;
let db: WisecronStateDB;
let bridge: PluginMcpBridge;
let auditEvents: Array<{ event: string; subject?: string; detail?: Record<string, unknown> }>;

function proposal(id: number, subject = "fake"): Proposal {
  return {
    id,
    cluster_id: `c${id}`,
    subject,
    kind: "noop",
    target_path: join(tmpDir, `target-${id}.txt`),
    pattern_signature: `sig:${id}`,
    created_at: new Date("2026-01-01T00:00:00Z"),
    alternatives: [{ id: "a1", label: "", diff_or_content: "after", tradeoff: "" }],
    signature: "valid-sig",
  } as Proposal;
}

/** Persist through the real write path, then age the row's stored created_at. */
function seedAged(id: number, ageDays: number, status = "pending", subject = "fake"): void {
  db.persistProposal(proposal(id, subject));
  // Both stamps, as on a real store: an untouched pending row has
  // updated_at == created_at.
  const at = new Date(Date.now() - ageDays * DAY).toISOString();
  const raw = new Database(dbPath);
  raw
    .prepare("UPDATE proposals SET created_at = ?, updated_at = ?, status = ? WHERE id = ?")
    .run(at, at, status, String(id));
  raw.close();
}

function statusOf(id: number): string | undefined {
  const raw = new Database(dbPath);
  const row = raw.prepare("SELECT status FROM proposals WHERE id = ?").get(String(id)) as
    | { status: string }
    | undefined;
  raw.close();
  return row?.status;
}

function makeBundle(ttlDays?: number): WisecronBundle {
  const settings = WisecronSettingsSchema.parse(
    ttlDays === undefined ? {} : { proposals: { pending_ttl_days: ttlDays } },
  );
  return {
    settings,
    db,
    engine: { runCycle: async () => ({ proposals: [], observations: 0, clusters: 0 }) },
    pipeline: { apply: async () => ({}), revert: async () => {} },
    recorder: { snapshotBaseline: async () => {}, runMaturation: async () => [] },
    registry: {
      allSubjects: () => [{ name: "fake" }],
      getSubject: (n: string) => (n === "fake" ? { name: "fake" } : undefined),
    },
    audit: { append: (e: (typeof auditEvents)[number]) => auditEvents.push(e) },
  } as unknown as WisecronBundle;
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "pending-expiry-"));
  dbPath = join(tmpDir, "wisecron.db");
  db = new WisecronStateDB(dbPath);
  bridge = new PluginMcpBridge(join(tmpDir, "plugin-audit.jsonl"));
  auditEvents = [];
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("settings — wisecron.proposals.pending_ttl_days", () => {
  it("defaults to 30 days", () => {
    expect(WisecronSettingsSchema.parse({}).proposals.pending_ttl_days).toBe(30);
  });
  it("accepts 0 (never expire) and refuses a negative value", () => {
    expect(
      WisecronSettingsSchema.parse({ proposals: { pending_ttl_days: 0 } }).proposals
        .pending_ttl_days,
    ).toBe(0);
    expect(() => WisecronSettingsSchema.parse({ proposals: { pending_ttl_days: -1 } })).toThrow();
    expect(() =>
      WisecronSettingsSchema.parse({ proposals: { pending_ttl_days: 100_000 } }),
    ).toThrow();
  });
});

describe("WisecronStateDB.expireStalePending", () => {
  it("expires a pending row older than the TTL and keeps a younger one pending", () => {
    seedAged(1, 31);
    seedAged(2, 29);
    const expired = db.expireStalePending(30);
    expect(expired.map((e) => e.id)).toEqual(["1"]);
    expect(expired[0]?.subject).toBe("fake");
    expect(expired[0]?.age_days).toBe(31);
    expect(statusOf(1)).toBe("expired");
    expect(statusOf(2)).toBe("pending");
  });

  it("TTL 0 expires nothing", () => {
    seedAged(1, 400);
    expect(db.expireStalePending(0)).toEqual([]);
    expect(statusOf(1)).toBe("pending");
  });

  it("never touches applied or refused rows, however old", () => {
    seedAged(1, 200, "applied");
    seedAged(2, 200, "refused");
    expect(db.expireStalePending(30)).toEqual([]);
    expect(statusOf(1)).toBe("applied");
    expect(statusOf(2)).toBe("refused");
  });

  it("never expires a pending row that already has a live revision (apply's recovery path needs it)", () => {
    seedAged(1, 200);
    seedAged(2, 200);
    const raw = new Database(dbPath);
    const ins = raw.prepare(
      "INSERT INTO rollback_history(proposal_id, subject, applied_at, forward_patch_json, inverse_patch_json, applied_by, rolled_back_at) VALUES (?,?,?,?,?,?,?)",
    );
    ins.run("1", "fake", new Date().toISOString(), "{}", "{}", "mcp", null);
    // A revision already rolled back does not hold the row.
    ins.run("2", "fake", new Date().toISOString(), "{}", "{}", "mcp", new Date().toISOString());
    raw.close();
    expect(db.expireStalePending(30).map((e) => e.id)).toEqual(["2"]);
    expect(statusOf(1)).toBe("pending");
  });

  it("a row claimed by an in-flight apply is not expired until the claim window passes", () => {
    seedAged(1, 200);
    expect(db.claimForApply("1")).toBe(true);
    expect(db.expireStalePending(30)).toEqual([]);
    expect(statusOf(1)).toBe("pending");
    // An apply that crashed without a revision does not hold the row for ever.
    const later = new Date(Date.now() + 2 * 3_600_000);
    expect(db.expireStalePending(30, later).map((e) => e.id)).toEqual(["1"]);
  });

  it("claimForApply refuses a row that is not pending", () => {
    seedAged(1, 1, "refused");
    expect(db.claimForApply("1")).toBe(false);
    expect(db.claimForApply("404")).toBe(false);
  });

  it("'expired' is a known status", () => {
    expect(isKnownProposalStatus("expired")).toBe(true);
  });
});

describe("persistProposal after expiry", () => {
  it("an expired proposal can be proposed again (back to pending, fresh created_at)", () => {
    seedAged(1, 31);
    db.expireStalePending(30);
    expect(db.persistProposal(proposal(1))).toBe(true);
    expect(statusOf(1)).toBe("pending");
    // Fresh age: a second expiry pass right away leaves it alone.
    expect(db.expireStalePending(30)).toEqual([]);
  });

  it("a refused proposal is still not resurrected", () => {
    seedAged(1, 1, "refused");
    expect(db.persistProposal(proposal(1))).toBe(false);
    expect(statusOf(1)).toBe("refused");
  });
});

describe("gate tools — expiry is wired into the cycle and the boot", () => {
  it("registration (boot) expires stale pending rows, one audit record each", () => {
    seedAged(1, 146, "pending", "memory");
    seedAged(2, 3);
    registerWisecronGateTools(bridge, makeBundle(30));
    expect(statusOf(1)).toBe("expired");
    expect(statusOf(2)).toBe("pending");
    const recs = auditEvents.filter((e) => e.event === "proposal_expired");
    expect(recs).toHaveLength(1);
    expect(recs[0]?.subject).toBe("memory");
    expect(recs[0]?.detail).toMatchObject({ id: "1", subject: "memory", age_days: 146 });
  });

  it("each propose cycle expires rows that aged past the TTL since boot", async () => {
    registerWisecronGateTools(bridge, makeBundle(30));
    seedAged(1, 31);
    const res = (await bridge.invokeTool(TUNER_PROPOSE_TOOL, {})) as { expired?: number };
    expect(res.expired).toBe(1);
    expect(statusOf(1)).toBe("expired");
    expect(auditEvents.filter((e) => e.event === "proposal_expired")).toHaveLength(1);
  });

  it("an expiry failure neither breaks registration nor aborts the propose cycle", async () => {
    const bundle = makeBundle(30);
    const real = db;
    (bundle as unknown as { db: unknown }).db = Object.assign(Object.create(real), {
      expireStalePending: () => {
        throw null;
      },
    });
    expect(() => registerWisecronGateTools(bridge, bundle)).not.toThrow();
    const res = (await bridge.invokeTool(TUNER_PROPOSE_TOOL, {})) as {
      expired?: number;
      subjects: Array<{ error?: string }>;
    };
    expect(res.expired).toBeUndefined();
    expect(res.subjects[0]?.error).toBeUndefined();
  });

  it("an audit-write failure is reported and does not abort registration or the cycle", async () => {
    seedAged(1, 31);
    const bundle = makeBundle(30);
    (bundle as unknown as { audit: unknown }).audit = {
      // Not an Error: a sink may throw anything, the catch must still hold.
      append: () => {
        throw "ENOSPC";
      },
    };
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (m: string) => warns.push(String(m));
    try {
      expect(() => registerWisecronGateTools(bridge, bundle)).not.toThrow();
    } finally {
      console.warn = orig;
    }
    expect(statusOf(1)).toBe("expired");
    expect(warns.some((w) => w.includes("proposal_expired") && w.includes("1"))).toBe(true);
  });

  it("a propose cycle running while an apply awaits the pipeline cannot expire that proposal", async () => {
    seedAged(1, 200);
    const bundle = makeBundle(0); // no expiry at registration: the row is still pending
    let expiredDuringApply: unknown[] = ["not run"];
    (bundle as unknown as { pipeline: unknown }).pipeline = {
      apply: async () => {
        // What a concurrent cycle (this or another process) would do mid-apply.
        expiredDuringApply = db.expireStalePending(30);
        return { revision: { id: 1 }, observation_window_armed: true };
      },
      revert: async () => {},
    };
    (bundle as unknown as { recorder: unknown }).recorder = {
      snapshotBaseline: async () => {},
      runMaturation: async () => [],
    };
    registerWisecronGateTools(bridge, bundle);
    await bridge.invokeTool(TUNER_APPLY_TOOL, { id: "1" });
    expect(expiredDuringApply).toEqual([]);
    expect(statusOf(1)).toBe("applied");
  });

  it("pending_ttl_days: 0 keeps today's behaviour (nothing expires, no audit)", async () => {
    seedAged(1, 400);
    registerWisecronGateTools(bridge, makeBundle(0));
    const res = (await bridge.invokeTool(TUNER_PROPOSE_TOOL, {})) as { expired?: number };
    expect(res.expired).toBeUndefined();
    expect(statusOf(1)).toBe("pending");
    expect(auditEvents.filter((e) => e.event === "proposal_expired")).toHaveLength(0);
  });

  it("expired rows leave the pending list, show in list(status=expired) and in status counts", async () => {
    seedAged(1, 31);
    seedAged(2, 1);
    registerWisecronGateTools(bridge, makeBundle(30));
    const pending = (await bridge.invokeTool(TUNER_PENDING_TOOL, {})) as {
      proposals: Array<{ id: unknown }>;
    };
    expect(pending.proposals.map((p) => String(p.id))).toEqual(["2"]);
    const listed = (await bridge.invokeTool(TUNER_LIST_TOOL, { status: "expired" })) as {
      proposals: Array<{ id: unknown }>;
    };
    expect(listed.proposals.map((p) => String(p.id))).toEqual(["1"]);
    const counts = (await bridge.invokeTool(TUNER_STATUS_TOOL, {})) as Record<string, number>;
    expect(counts).toEqual({ pending: 1, applied: 0, refused: 0, expired: 1, total: 2 });
  });
});
