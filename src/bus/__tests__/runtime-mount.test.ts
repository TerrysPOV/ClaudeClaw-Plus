/**
 * Tests for `src/bus/runtime-mount.ts` (Sprint 5.1).
 *
 * Run with: `bun test src/bus/__tests__/runtime-mount.test.ts`
 *
 * Strategy: drive the mount with injected `BusCore` + `SessionManager`
 * fakes so the test never binds a real UDS or spawns a real `claude`.
 * One follow-up test exercises the real UDS path against a temp socket
 * directory to catch framing / chmod regressions.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnWithRetry } from "../deferred-spawn";
import { AgentBatchSpawnError, mountBusRuntime, type BusRuntimeHandle } from "../runtime-mount";
import type { BusCore } from "../core";
import { markSpawnNotStarted, SessionManager, type RestartOptions } from "../session-manager";

/* ────────────────────────────────────────────────────────────────────── */
/* FakeBus — records start/stop + slash-handler installation.             */
/* ────────────────────────────────────────────────────────────────────── */

interface FakeBus extends BusCore {
  /** Test inspection — was the slash handler ever installed? */
  slashHandlerInstalled(): boolean;
  /** Test inspection — was the slash handler later detached (null)? */
  slashHandlerDetached(): boolean;
  /** Test inspection — start/stop call counts. */
  startCalls(): number;
  stopCalls(): number;
  /**
   * Ordered log of lifecycle events. Lets tests assert SEQUENCE, not just
   * that each event happened (PR #118 5-agent review, Agent #5 #1).
   * Values: "start" | "install" | "detach" | "stop".
   */
  events(): readonly string[];
}

interface FakeBusOptions {
  /** When set, `start()` throws on the first call. */
  failStart?: boolean;
  /**
   * When set, the Nth call to `stop()` throws. Use to exercise the
   * idempotency guard's catch block (PR #118 5-agent review, Agent #2 #2).
   */
  failStopOnCall?: number;
  /**
   * When set, the Nth call to `setSlashCommandHandler(null)` throws.
   * Companion to `failStopOnCall` — the handle's stop() routes the
   * detach error to logger.error, which the test then asserts.
   */
  failDetachOnCall?: number;
}

function createFakeBus(opts: FakeBusOptions = {}): FakeBus {
  let starts = 0;
  let stops = 0;
  let detachCalls = 0;
  let installed = false;
  let detached = false;
  let mcpDetached = false;
  const events: string[] = [];
  return {
    async sendPrompt() {
      return { promise_id: "fake" };
    },
    subscribe() {
      return {
        id: "fake",
        close() {},
        get overflowCount() {
          return 0;
        },
        get depth() {
          return 0;
        },
      };
    },
    async invokeSlashCommand() {},
    // setStreamPromptHandler is the PR-#140 contract — runtime-mount
    // attaches it on start and clears on stop. No-op fake; tests that
    // care about ordering observe via the `events` buffer in
    // setSlashCommandHandler.
    setStreamPromptHandler() {},
    // #296 PR 3 contract — runtime-mount installs the agent-job handler on
    // start and detaches it on stop. No-op fake.
    setJobHandler() {},
    // #222 reconciliation contract — runtime-mount installs the reconciler
    // signal handler on start. No-op fake.
    setMcpSendFailedHandler(h) {
      if (h === null) mcpDetached = true;
    },
    isAgentConnected() {
      return false;
    },
    setSlashCommandHandler(h) {
      if (h === null) {
        detachCalls += 1;
        if (opts.failDetachOnCall === detachCalls) {
          throw new Error(`fake detach failure (call #${detachCalls})`);
        }
        detached = true;
        events.push("detach");
      } else {
        installed = true;
        events.push("install");
      }
    },
    ingestReply() {},
    ingestSessionEvent() {},
    ingestPermissionDecision() {},
    ingestAskAnswer() {},
    state() {
      return { subscriberCount: 0, connectedAgents: [], totalOverflows: 0 };
    },
    async start() {
      starts += 1;
      if (opts.failStart) throw new Error("fake bus.start failure");
      events.push("start");
    },
    async stop() {
      stops += 1;
      if (opts.failStopOnCall === stops) {
        throw new Error(`fake bus.stop failure (call #${stops})`);
      }
      events.push("stop");
    },
    slashHandlerInstalled() {
      return installed;
    },
    slashHandlerDetached() {
      return detached;
    },
    mcpHandlerDetached() {
      return mcpDetached;
    },
    startCalls() {
      return starts;
    },
    stopCalls() {
      return stops;
    },
    events() {
      return events;
    },
  } as unknown as FakeBus;
}

const SILENT_LOGGER = {
  warn: () => {},
  info: () => {},
  error: () => {},
};

/* ────────────────────────────────────────────────────────────────────── */
/* Tests                                                                   */
/* ────────────────────────────────────────────────────────────────────── */

describe("mountBusRuntime — happy path (injected fakes)", () => {
  let handle: BusRuntimeHandle | null = null;

  afterEach(async () => {
    if (handle) {
      await handle.stop();
      handle = null;
    }
  });

  it("starts BusCore, wires slash relay, returns a handle", async () => {
    const bus = createFakeBus();
    const sm = new SessionManager();
    handle = await mountBusRuntime({ bus, sessionManager: sm, logger: SILENT_LOGGER });

    expect(bus.startCalls()).toBe(1);
    expect(bus.slashHandlerInstalled()).toBe(true);
    expect(handle.bus).toBe(bus);
    expect(handle.sessionManager).toBe(sm);
    expect(handle.socketPath.length).toBeGreaterThan(0);
  });

  it("stop() detaches the slash handler before tearing down BusCore", async () => {
    const bus = createFakeBus();
    const sm = new SessionManager();
    handle = await mountBusRuntime({ bus, sessionManager: sm, logger: SILENT_LOGGER });

    await handle.stop();
    handle = null;

    // PR #118 5-agent review (Agent #5 #1): assert ORDER, not just that
    // each event happened — reordering production code to call stop()
    // before detach() must fail this test.
    const events = bus.events();
    const detachIdx = events.indexOf("detach");
    const stopIdx = events.indexOf("stop");
    expect(detachIdx).toBeGreaterThanOrEqual(0);
    expect(stopIdx).toBeGreaterThanOrEqual(0);
    expect(detachIdx).toBeLessThan(stopIdx);
    // #237: the reconciler signal handler is detached too (symmetry).
    expect(bus.mcpHandlerDetached()).toBe(true);
  });

  it("stop() swallows errors from bus.stop() and bus.setSlashCommandHandler", async () => {
    // PR #118 5-agent review (Agent #2 #2): exercise the catch blocks
    // in the handle.stop() path. The fake throws on first detach + first
    // stop; the handle must route those to logger.error and continue
    // rather than rejecting.
    const errors: unknown[] = [];
    const noisyLogger = {
      warn: () => {},
      info: () => {},
      error: (...args: unknown[]) => {
        errors.push(args);
      },
    };
    const bus = createFakeBus({ failDetachOnCall: 1, failStopOnCall: 1 });
    const sm = new SessionManager();
    handle = await mountBusRuntime({ bus, sessionManager: sm, logger: noisyLogger });

    // Should NOT reject — both errors swallowed, both logged.
    await handle.stop();
    handle = null;

    expect(bus.startCalls()).toBe(1);
    expect(bus.stopCalls()).toBe(1);
    // Two distinct error log calls (detach failure + stop failure).
    expect(errors.length).toBe(2);
  });

  it("stop() is idempotent — second call is a no-op (handle-level dedupe)", async () => {
    // Sprint 5.2a tightened the idempotency guard: the handle now tracks
    // a `stopped` flag so a second stop() call returns immediately
    // without re-stopping agents or the bus. This protects against
    // double-stop noise in shutdown paths (SIGTERM + SIGINT racing).
    const bus = createFakeBus();
    const sm = new SessionManager();
    const h = await mountBusRuntime({ bus, sessionManager: sm, logger: SILENT_LOGGER });
    await h.stop();
    await h.stop();
    expect(bus.stopCalls()).toBe(1);
  });
});

describe("mountBusRuntime — rollback on failure", () => {
  it("rolls back bus.start() if a step after start() throws", async () => {
    // The rollback contract: once `bus.start()` succeeds, ANY later mount
    // step that throws must trigger `bus.stop()` so the caller sees a
    // clean failure (no orphaned IPC server). We exercise that path by
    // making `bus.setSlashCommandHandler` — the first call after start —
    // throw. `wireSlashCommands` invokes it under the hood.
    const failingBus = createFakeBus();
    failingBus.setSlashCommandHandler = () => {
      throw new Error("wiring step failure");
    };

    await expect(
      mountBusRuntime({
        bus: failingBus,
        sessionManager: new SessionManager(),
        logger: SILENT_LOGGER,
      }),
    ).rejects.toThrow(/wiring step failure/);

    // Catch must have called bus.stop() to release the started bus.
    expect(failingBus.stopCalls()).toBe(1);
    // And `setSlashCommandHandler(null)` to mirror handle.stop()'s order —
    // but our override throws on EVERY call, so this attempt also throws
    // and is swallowed. The detach call count nonetheless reaches 2:
    // once from wireSlashCommands (the install that threw) and once from
    // the catch's defensive detach.
  });

  it("does not call bus.stop() if bus.start() itself throws (nothing to roll back)", async () => {
    const bus = createFakeBus({ failStart: true });
    await expect(
      mountBusRuntime({
        bus,
        sessionManager: new SessionManager(),
        logger: SILENT_LOGGER,
      }),
    ).rejects.toThrow(/fake bus.start failure/);
    expect(bus.stopCalls()).toBe(0);
  });
});

describe("mountBusRuntime — real UDS path", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "ccaw-bus-mount-"));
  });

  afterEach(() => {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore — best-effort cleanup */
    }
  });

  it("binds a real UDS at the given socketPath and cleans up on stop", async () => {
    const socketPath = join(tmpDir, "bus.sock");
    const handle = await mountBusRuntime({ socketPath, logger: SILENT_LOGGER });

    try {
      expect(handle.socketPath).toBe(socketPath);
      // The IPC server should have bound. `existsSync` on a UDS path
      // returns true once `bind()` + `chmod` + `rename` complete.
      expect(existsSync(socketPath)).toBe(true);
    } finally {
      await handle.stop();
    }
  });

  it("returns a handle exposing the mounted BusCore + SessionManager", async () => {
    const socketPath = join(tmpDir, "bus.sock");
    const handle = await mountBusRuntime({ socketPath, logger: SILENT_LOGGER });
    try {
      expect(handle.bus).toBeDefined();
      expect(handle.sessionManager).toBeInstanceOf(SessionManager);
      // BusCore.state() works post-mount. The one subscriber is the stall
      // watchdog's session-event subscription, started by mountBusRuntime (#296).
      expect(handle.bus.state().subscriberCount).toBe(1);
    } finally {
      await handle.stop();
    }
  });
});

/* ────────────────────────────────────────────────────────────────────── */
/* Auto-spawn (Sprint 5.2a)                                                */
/* ────────────────────────────────────────────────────────────────────── */

import type { AgentConfig, BusOrigin } from "../types";
import type { AgentProcess } from "../session-agent-process";

interface FakeSessionManagerOptions {
  /** Index (0-based) at which spawnAgent should throw. */
  failSpawnAtIndex?: number;
}

interface FakeAgentRecord {
  config: AgentConfig;
  origin: BusOrigin;
  stopped: boolean;
}

class FakeSessionManager extends SessionManager {
  public readonly spawnLog: FakeAgentRecord[] = [];
  public readonly stopLog: string[] = [];
  private spawnIndex = 0;
  constructor(private fakeOpts: FakeSessionManagerOptions = {}) {
    super();
  }
  async spawnAgent(agent: AgentConfig, origin: BusOrigin): Promise<AgentProcess> {
    const i = this.spawnIndex++;
    if (this.fakeOpts.failSpawnAtIndex === i) {
      throw new Error(`fake spawn failure at index ${i}`);
    }
    const record: FakeAgentRecord = { config: agent, origin, stopped: false };
    this.spawnLog.push(record);
    return {
      onData: () => () => {},
      onExit: () => () => {},
      send_prompt: async () => {},
      send_slash: async () => {},
      kill: async () => {},
    } as unknown as AgentProcess;
  }
  async stop(agent_id: string): Promise<void> {
    this.stopLog.push(agent_id);
    const rec = this.spawnLog.find((r) => r.config.id === agent_id);
    if (rec) rec.stopped = true;
  }
  getAgent(): undefined {
    return undefined;
  }
}

function cfg(id: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id,
    cwd: "/tmp/proj",
    session_id: `sess-${id}`,
    permission_mode: "plan",
    ...overrides,
  };
}

/** Captures the (id, opts) every restart() call receives. */
class RestartSpySessionManager extends FakeSessionManager {
  public readonly restartLog: Array<{ id: string; opts: RestartOptions }> = [];
  async restart(id: string, opts: RestartOptions = {}): Promise<AgentProcess> {
    this.restartLog.push({ id, opts });
    return {
      onData: () => () => {},
      onExit: () => () => {},
      send_prompt: async () => {},
      send_slash: async () => {},
      kill: async () => {},
    } as unknown as AgentProcess;
  }
}

describe("mountBusRuntime — rotateAgent wiring (#227)", () => {
  it("forwards reason:'rotation' to sessionManager.restart (crash-loop budget exemption)", async () => {
    const bus = createFakeBus();
    const sm = new RestartSpySessionManager();
    const handle = await mountBusRuntime({ bus, sessionManager: sm, logger: SILENT_LOGGER });
    try {
      await handle.rotateAgent("agent-x");
      // The load-bearing literal: rotation must be budget-exempt, which depends
      // entirely on restart() receiving { reason: "rotation" }.
      expect(sm.restartLog).toEqual([{ id: "agent-x", opts: { reason: "rotation" } }]);
    } finally {
      await handle.stop();
    }
  });
});

describe("mountBusRuntime — auto-spawn happy path", () => {
  let handle: BusRuntimeHandle | null = null;

  afterEach(async () => {
    if (handle) {
      await handle.stop();
      handle = null;
    }
  });

  it("spawns every declared agent in order and reports them on the handle", async () => {
    const bus = createFakeBus();
    const sm = new FakeSessionManager();
    handle = await mountBusRuntime({
      bus,
      sessionManager: sm,
      agents: [cfg("triage"), cfg("research"), cfg("ops")],
      logger: SILENT_LOGGER,
    });
    expect(sm.spawnLog.map((r) => r.config.id)).toEqual(["triage", "research", "ops"]);
    expect(handle.spawnedAgentIds).toEqual(["triage", "research", "ops"]);
  });

  it("defaults spawnOrigin to 'cli' — a real BusOrigin (Codex P1 fold-in from PR #122)", async () => {
    // PR #122 Codex review caught that the previous default "system" is
    // NOT a valid BusOrigin. Beyond the type lie, it also broke the
    // channel-notification path because `defaultSupervisionFor` falls
    // through to `process-stream-json` for unknown origins. We now
    // default to "cli" (valid BusOrigin) AND default `supervision:
    // "pty-stdin"` at resolve time so the picker is origin-independent.
    const bus = createFakeBus();
    const sm = new FakeSessionManager();
    handle = await mountBusRuntime({
      bus,
      sessionManager: sm,
      agents: [cfg("triage")],
      logger: SILENT_LOGGER,
    });
    expect(sm.spawnLog[0]?.origin).toBe("cli");
  });

  it("honours spawnOrigin override", async () => {
    const bus = createFakeBus();
    const sm = new FakeSessionManager();
    handle = await mountBusRuntime({
      bus,
      sessionManager: sm,
      agents: [cfg("discord-agent")],
      spawnOrigin: "discord",
      logger: SILENT_LOGGER,
    });
    expect(sm.spawnLog[0]?.origin).toBe("discord");
  });

  it("scaffold mode (no agents) leaves spawnedAgentIds empty", async () => {
    const bus = createFakeBus();
    const sm = new FakeSessionManager();
    handle = await mountBusRuntime({ bus, sessionManager: sm, logger: SILENT_LOGGER });
    expect(handle.spawnedAgentIds).toEqual([]);
    expect(sm.spawnLog).toEqual([]);
  });
});

describe("mountBusRuntime — auto-spawn rollback", () => {
  it("stops successfully-spawned agents in reverse order when a later spawn throws", async () => {
    const bus = createFakeBus();
    // Fail the THIRD spawn — agents 0 + 1 should be stopped on the way out.
    const sm = new FakeSessionManager({ failSpawnAtIndex: 2 });
    await expect(
      mountBusRuntime({
        bus,
        sessionManager: sm,
        agents: [cfg("a"), cfg("b"), cfg("c"), cfg("d")],
        logger: SILENT_LOGGER,
      }),
    ).rejects.toThrow(/failed to spawn agent="c"/);
    // Rollback order is reverse-construction.
    expect(sm.stopLog).toEqual(["b", "a"]);
    // Bus was started, then torn down via the outer catch.
    expect(bus.startCalls()).toBe(1);
    expect(bus.stopCalls()).toBe(1);
  });

  it("does not call sessionManager.stop when the first spawn fails immediately", async () => {
    const bus = createFakeBus();
    const sm = new FakeSessionManager({ failSpawnAtIndex: 0 });
    await expect(
      mountBusRuntime({
        bus,
        sessionManager: sm,
        agents: [cfg("only")],
        logger: SILENT_LOGGER,
      }),
    ).rejects.toThrow(/failed to spawn agent="only"/);
    expect(sm.stopLog).toEqual([]);
    // Bus still has to be stopped — it was started before the spawn loop.
    expect(bus.stopCalls()).toBe(1);
  });
});

describe("mountBusRuntime — deferred spawn (issue #165)", () => {
  let handle: BusRuntimeHandle | null = null;

  afterEach(async () => {
    if (handle) {
      await handle.stop();
      handle = null;
    }
  });

  it("deferSpawn: true mounts the bus but does NOT spawn any agent", async () => {
    const bus = createFakeBus();
    const sm = new FakeSessionManager();
    handle = await mountBusRuntime({
      bus,
      sessionManager: sm,
      agents: [cfg("triage"), cfg("research")],
      deferSpawn: true,
      logger: SILENT_LOGGER,
    });
    // The bus is live...
    expect(bus.startCalls()).toBe(1);
    // ...but the issuer-before-spawn guarantee means nothing spawned yet.
    expect(sm.spawnLog).toEqual([]);
    expect(handle.spawnedAgentIds).toEqual([]);
  });

  it("handle.spawnAgents() spawns the declared agents in order after mount", async () => {
    const bus = createFakeBus();
    const sm = new FakeSessionManager();
    handle = await mountBusRuntime({
      bus,
      sessionManager: sm,
      agents: [cfg("triage"), cfg("research"), cfg("ops")],
      deferSpawn: true,
      logger: SILENT_LOGGER,
    });
    expect(sm.spawnLog).toEqual([]);

    await handle.spawnAgents();

    expect(sm.spawnLog.map((r) => r.config.id)).toEqual(["triage", "research", "ops"]);
    expect(handle.spawnedAgentIds).toEqual(["triage", "research", "ops"]);
  });

  it("handle.spawnAgents(batch) spawns an explicit batch with an origin override", async () => {
    const bus = createFakeBus();
    const sm = new FakeSessionManager();
    handle = await mountBusRuntime({
      bus,
      sessionManager: sm,
      agents: [cfg("declared")],
      deferSpawn: true,
      logger: SILENT_LOGGER,
    });
    await handle.spawnAgents([cfg("explicit")], "discord");
    expect(sm.spawnLog.map((r) => r.config.id)).toEqual(["explicit"]);
    expect(sm.spawnLog[0]?.origin).toBe("discord");
  });

  it("handle.spawnAgents() rolls back this batch (reverse order) when a spawn throws", async () => {
    const bus = createFakeBus();
    const sm = new FakeSessionManager({ failSpawnAtIndex: 2 });
    handle = await mountBusRuntime({
      bus,
      sessionManager: sm,
      agents: [cfg("a"), cfg("b"), cfg("c"), cfg("d")],
      deferSpawn: true,
      logger: SILENT_LOGGER,
    });
    await expect(handle.spawnAgents()).rejects.toThrow(/failed to spawn agent="c"/);
    // Agents a + b were rolled back in reverse order; none remain registered.
    expect(sm.stopLog).toEqual(["b", "a"]);
    expect(handle.spawnedAgentIds).toEqual([]);
    // The bus is still up — the daemon decides whether to tear it down.
    expect(bus.stopCalls()).toBe(0);
  });

  it("handle.spawnAgents() throws once the handle has been stopped", async () => {
    const bus = createFakeBus();
    const sm = new FakeSessionManager();
    handle = await mountBusRuntime({
      bus,
      sessionManager: sm,
      agents: [cfg("a")],
      deferSpawn: true,
      logger: SILENT_LOGGER,
    });
    await handle.stop();
    await expect(handle.spawnAgents()).rejects.toThrow(/stopped handle/);
    handle = null; // already stopped
  });

  it("stop() during an in-flight deferred spawn stops the agent it registers, and spawns no more (#636)", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    class GatedSessionManager extends FakeSessionManager {
      async spawnAgent(agent: AgentConfig, origin: BusOrigin): Promise<AgentProcess> {
        // The first spawn is still inside spawnAgent when the shutdown starts.
        if (agent.id === "a") await gate;
        return super.spawnAgent(agent, origin);
      }
    }
    const bus = createFakeBus();
    const sm = new GatedSessionManager();
    const h = await mountBusRuntime({
      bus,
      sessionManager: sm,
      agents: [cfg("a"), cfg("b")],
      deferSpawn: true,
      logger: SILENT_LOGGER,
    });
    const spawning = h.spawnAgents();
    spawning.catch(() => {});
    await new Promise((r) => setTimeout(r, 0));
    const stopping = h.stop();
    await new Promise((r) => setTimeout(r, 10));
    // stop() waits for the batch before it sweeps and closes the bus.
    expect(bus.stopCalls()).toBe(0);
    release();
    await stopping;
    await expect(spawning).rejects.toThrow(/stopped mid-batch/);
    expect(sm.spawnLog.map((r) => r.config.id)).toEqual(["a"]);
    expect(sm.stopLog).toEqual(["a"]);
    expect(h.spawnedAgentIds).toEqual([]);
    expect(bus.stopCalls()).toBe(1);
  });

  it("a one-agent deferred spawn cut short by stop() rejects instead of resolving (#636)", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    class GatedSessionManager extends FakeSessionManager {
      async spawnAgent(agent: AgentConfig, origin: BusOrigin): Promise<AgentProcess> {
        await gate;
        return super.spawnAgent(agent, origin);
      }
    }
    const bus = createFakeBus();
    const sm = new GatedSessionManager();
    const h = await mountBusRuntime({
      bus,
      sessionManager: sm,
      agents: [cfg("solo")],
      deferSpawn: true,
      logger: SILENT_LOGGER,
    });
    const spawning = h.spawnAgents();
    spawning.catch(() => {});
    await new Promise((r) => setTimeout(r, 0));
    const stopping = h.stop();
    release();
    await stopping;
    // The caller must not go on wiring adapters onto a handle that is stopping.
    await expect(spawning).rejects.toThrow(/stopped mid-batch/);
    expect(sm.stopLog).toEqual(["solo"]);
    expect(h.spawnedAgentIds).toEqual([]);
  });

  it("a retried spawnAgents() brings the agent up when the failed batch started nothing (#634)", async () => {
    const bus = createFakeBus();
    // First attempt: the only agent fails before any process exists (marked like the
    // real session manager marks it). Second attempt starts clean.
    class NotStartedOnce extends FakeSessionManager {
      private failed = false;
      async spawnAgent(agent: AgentConfig, origin: BusOrigin): Promise<AgentProcess> {
        if (!this.failed) {
          this.failed = true;
          const e = new Error("PTY spawn failed");
          markSpawnNotStarted(e);
          throw e;
        }
        return super.spawnAgent(agent, origin);
      }
    }
    const sm = new NotStartedOnce();
    handle = await mountBusRuntime({
      bus,
      sessionManager: sm,
      agents: [cfg("only")],
      deferSpawn: true,
      logger: SILENT_LOGGER,
    });
    const h = handle;
    const warns: string[] = [];
    const r = await spawnWithRetry(() => h.spawnAgents(), {
      delaysMs: [0],
      sleep: async () => {},
      warn: (l) => void warns.push(l),
    });
    expect(r.attempts).toBe(2);
    expect(warns[0]).toContain('failed to spawn agent="only"');
    expect(handle.spawnedAgentIds).toEqual(["only"]);
    expect(bus.stopCalls()).toBe(0);
  });

  it("a failure after the process existed is not retried (#634)", async () => {
    const bus = createFakeBus();
    // FakeSessionManager throws an unmarked error, standing in for a spawn that failed after
    // its process started (unrecorded ownership, persisted collision).
    const sm = new FakeSessionManager({ failSpawnAtIndex: 0 });
    handle = await mountBusRuntime({
      bus,
      sessionManager: sm,
      agents: [cfg("only")],
      deferSpawn: true,
      logger: SILENT_LOGGER,
    });
    const h = handle;
    let calls = 0;
    await expect(
      spawnWithRetry(
        () => {
          calls++;
          return h.spawnAgents();
        },
        { delaysMs: [0, 0], sleep: async () => {}, warn: () => {} },
      ),
    ).rejects.toThrow(/failed to spawn agent="only"/);
    expect(calls).toBe(1);
  });

  it("a failed batch that had to roll agents back is not retried (#634)", async () => {
    const bus = createFakeBus();
    // a spawns, b throws → a is stopped; its exit may not be confirmed, so no second attempt.
    const sm = new FakeSessionManager({ failSpawnAtIndex: 1 });
    handle = await mountBusRuntime({
      bus,
      sessionManager: sm,
      agents: [cfg("a"), cfg("b")],
      deferSpawn: true,
      logger: SILENT_LOGGER,
    });
    const h = handle;
    let calls = 0;
    let caught: unknown;
    try {
      await spawnWithRetry(
        () => {
          calls++;
          return h.spawnAgents();
        },
        { delaysMs: [0, 0], sleep: async () => {}, warn: () => {} },
      );
    } catch (err) {
      caught = err;
    }
    expect(calls).toBe(1);
    expect(caught).toBeInstanceOf(AgentBatchSpawnError);
    expect((caught as AgentBatchSpawnError).rolledBack).toEqual(["a"]);
    expect(sm.stopLog).toEqual(["a"]);
    expect(handle.spawnedAgentIds).toEqual([]);
  });
});

describe("mountBusRuntime — stop() with agents", () => {
  it("stops every spawned agent in reverse order before bus.stop", async () => {
    const bus = createFakeBus();
    const sm = new FakeSessionManager();
    const h = await mountBusRuntime({
      bus,
      sessionManager: sm,
      agents: [cfg("a"), cfg("b"), cfg("c")],
      logger: SILENT_LOGGER,
    });
    await h.stop();
    expect(sm.stopLog).toEqual(["c", "b", "a"]);
    expect(bus.stopCalls()).toBe(1);
  });

  it("stop() is idempotent — second call is a no-op", async () => {
    const bus = createFakeBus();
    const sm = new FakeSessionManager();
    const h = await mountBusRuntime({
      bus,
      sessionManager: sm,
      agents: [cfg("a")],
      logger: SILENT_LOGGER,
    });
    await h.stop();
    await h.stop();
    expect(sm.stopLog).toEqual(["a"]); // stopped exactly once
    expect(bus.stopCalls()).toBe(1);
  });
});

/* ────────────────────────────────────────────────────────────────────── */
/* attachAdapters — PR #123 Codex P1+P2 fold-in                            */
/* ────────────────────────────────────────────────────────────────────── */

describe("mountBusRuntime — attachAdapters", () => {
  it("attached adapters are stopped on handle.stop in reverse registration order", async () => {
    const bus = createFakeBus();
    const sm = new FakeSessionManager();
    const stopOrder: string[] = [];
    const mk = (name: "discord" | "telegram" | "slack" | "webui") => ({
      name,
      stop: async () => {
        stopOrder.push(name);
      },
    });
    const handle = await mountBusRuntime({
      bus,
      sessionManager: sm,
      logger: SILENT_LOGGER,
    });
    handle.attachAdapters([mk("discord"), mk("telegram")]);
    handle.attachAdapters([mk("slack")]);
    expect(handle.mountedAdapterNames).toEqual(["discord", "telegram", "slack"]);
    await handle.stop();
    // Reverse registration order: slack first, then telegram, then discord.
    expect(stopOrder).toEqual(["slack", "telegram", "discord"]);
  });

  it("mixes opts.adapters with attachAdapters cleanly", async () => {
    const bus = createFakeBus();
    const sm = new FakeSessionManager();
    const stopOrder: string[] = [];
    const mk = (name: "discord" | "telegram" | "slack" | "webui") => ({
      name,
      stop: async () => {
        stopOrder.push(name);
      },
    });
    const handle = await mountBusRuntime({
      bus,
      sessionManager: sm,
      adapters: [mk("discord")],
      logger: SILENT_LOGGER,
    });
    handle.attachAdapters([mk("telegram")]);
    expect(handle.mountedAdapterNames).toEqual(["discord", "telegram"]);
    await handle.stop();
    expect(stopOrder).toEqual(["telegram", "discord"]);
  });

  it("attachScheduler is torn down on handle.stop (Sprint 5.2c)", async () => {
    const bus = createFakeBus();
    const sm = new FakeSessionManager();
    let schedulerStopped = false;
    const fakeScheduler = {
      stop: async () => {
        schedulerStopped = true;
      },
    };
    const handle = await mountBusRuntime({
      bus,
      sessionManager: sm,
      logger: SILENT_LOGGER,
    });
    handle.attachScheduler(fakeScheduler);
    await handle.stop();
    expect(schedulerStopped).toBe(true);
  });

  it("attachScheduler(null) when no scheduler is attached is safe", async () => {
    const bus = createFakeBus();
    const sm = new FakeSessionManager();
    const handle = await mountBusRuntime({
      bus,
      sessionManager: sm,
      logger: SILENT_LOGGER,
    });
    handle.attachScheduler(null);
    await handle.stop();
  });

  it("replacing the scheduler stops the previous one to avoid timer leaks", async () => {
    const bus = createFakeBus();
    const sm = new FakeSessionManager();
    let firstStopped = false;
    let secondStopped = false;
    const first = {
      stop: async () => {
        firstStopped = true;
      },
    };
    const second = {
      stop: async () => {
        secondStopped = true;
      },
    };
    const handle = await mountBusRuntime({
      bus,
      sessionManager: sm,
      logger: SILENT_LOGGER,
    });
    handle.attachScheduler(first);
    handle.attachScheduler(second);
    // First scheduler's stop is scheduled on microtask queue.
    await new Promise((r) => setTimeout(r, 0));
    expect(firstStopped).toBe(true);
    await handle.stop();
    expect(secondStopped).toBe(true);
  });

  it("attachScheduler after stop() schedules teardown so the scheduler doesn't leak", async () => {
    const bus = createFakeBus();
    const sm = new FakeSessionManager();
    let stopped = false;
    const fakeScheduler = {
      stop: async () => {
        stopped = true;
      },
    };
    const handle = await mountBusRuntime({
      bus,
      sessionManager: sm,
      logger: SILENT_LOGGER,
    });
    await handle.stop();
    handle.attachScheduler(fakeScheduler);
    await new Promise((r) => setTimeout(r, 0));
    expect(stopped).toBe(true);
  });

  it("attachAdapters after stop() schedules teardown so adapters don't leak", async () => {
    const bus = createFakeBus();
    const sm = new FakeSessionManager();
    const stopped: string[] = [];
    const mk = (name: "discord" | "telegram" | "slack" | "webui") => ({
      name,
      stop: async () => {
        stopped.push(name);
      },
    });
    const handle = await mountBusRuntime({
      bus,
      sessionManager: sm,
      logger: SILENT_LOGGER,
    });
    await handle.stop();
    // Now attach AFTER stop — the handle isn't tracking lifecycles
    // anymore, but it must still avoid leaking the late adapter.
    handle.attachAdapters([mk("discord"), mk("telegram")]);
    // Stop is scheduled on microtask queue; flush.
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(stopped.sort()).toEqual(["discord", "telegram"]);
  });
});
