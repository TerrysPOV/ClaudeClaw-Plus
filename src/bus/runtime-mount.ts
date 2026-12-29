/**
 * Bus runtime daemon mount.
 *
 * Spec: `docs/ClaudeClaw_Plus_Bus_Architecture_Spec.md` §10 Sprint 5 +
 * §5.3 / §5.4. This is the entrypoint that wires the Sprint 1-4 Bus
 * components into a running daemon when `settings.runtime === "bus"`.
 *
 * Sprint 5.1 (PR #118) shipped the scaffold:
 *   - BusCore with UDS / TCP-fallback IPC server.
 *   - SessionManager (constructed only).
 *   - Slash-command relay via `wireSlashCommands`.
 *   - Teardown handle.
 *
 * Sprint 5.2a adds:
 *   - Auto-spawn of named agents from `settings.agents` (resolved into
 *     `AgentConfig` via `resolveBusAgentConfigs`). Issue #165: this spawn
 *     is now skippable at mount via `deferSpawn: true` — the daemon then
 *     calls `handle.spawnAgents()` after the MCP multiplexer issuer is
 *     wired, so spawned agents get a synthesized `--mcp-config`.
 *   - `BusRuntimeHandle.stop()` now stops every spawned agent in addition
 *     to tearing down BusCore.
 *   - Rollback of partial mounts: if agent N+1 fails to spawn, agents
 *     0..N are stopped before the error is re-thrown. The same batch
 *     rollback backs `handle.spawnAgents()`.
 *
 * Sprint 5.2b will follow with adapter wiring (Discord / Telegram /
 * Slack / WebUi) using a routing-config schema; Sprint 5.2c adds
 * `BusScheduler` integration. This file stays small by keeping
 * routing + scheduling as future responsibilities.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { AgentConfig, BusOrigin } from "./types";
import { BusCoreImpl, type BusCore } from "./core";
import {
  AgentJobRunner,
  DEFAULT_AGENT_JOB_CONFIG,
  type AgentJobConfig,
  type JobView,
} from "./agent-jobs";
import { runAgentJobHeadless } from "../runner";
import { agentExists, loadAgent } from "../agents";
import {
  type BusMcpConfigSynthesizer,
  releaseAgentJobMcpConfig,
  SessionManager,
  type SessionManagerOptions,
  synthesizeAgentJobMcpConfig,
} from "./session-manager";
import { wireSlashCommands } from "./wiring";
import { createMcpReconciler } from "./mcp-reconciler";
import type { MountedAdapter } from "./adapter-wiring";
import { stopBusAdapters } from "./adapter-wiring";
import { detectOrphanAgents, formatOrphanWarnings } from "./orphan-agent-detect";
import { canStreamToAgent, createPromptStreamHandler } from "./receipt-wiring";
import { peekSession } from "../sessions";
import { generateSummary } from "../rotation";
import { getSettings, type BusAgentSettings } from "../config";
import { StallWatchdog, DEFAULT_STALL_CONFIG, type StallWatchdogConfig } from "./stall-watchdog";
import { createStallAlertNotifier } from "./stall-alert-delivery";
import { probeProcessTreeCpu, classifyKill, appendStallKillAudit } from "./stall-forensics";

/**
 * #636: how long stop() waits for a deferred spawn still in flight before it sweeps the agents.
 * Kept inside the 5 s teardown margin the stop commands allow before they escalate to SIGKILL.
 * A spawn that returns later, while the daemon is still up, is stopped by its own batch (see
 * spawnAgentBatch); one still running at process exit is not.
 */
const IN_FLIGHT_SPAWN_WAIT_MS = 3_000;

/**
 * Thrown by a failed spawn batch. `rolledBack` lists the agents of that batch
 * that had started and were stopped again: when it is not empty, a stopped
 * process may not be confirmed gone yet, so a caller must not retry the batch
 * on its own (#634).
 */
export class AgentBatchSpawnError extends Error {
  constructor(
    message: string,
    readonly rolledBack: readonly string[],
    cause: unknown,
  ) {
    super(message, { cause });
    this.name = "AgentBatchSpawnError";
  }
}

export interface BusRuntimeHandle {
  /** The mounted BusCore. Adapters / tests subscribe via this. */
  bus: BusCore;
  /** The mounted SessionManager. Adapters call `getAgent()` etc. on this. */
  sessionManager: SessionManager;
  /** The resolved UDS path the IPC server bound to. Logged at start. */
  socketPath: string;
  /**
   * The list of agents successfully spawned by `mountBusRuntime`. Empty
   * when the caller passed no agents (Sprint 5.1 scaffold mode). The
   * daemon uses this in logs and the order doubles as the stop order
   * (reverse-iterated for symmetry with construction).
   */
  spawnedAgentIds: readonly string[];
  /**
   * The adapters whose lifecycle is owned by this handle. Sprint 5.2b
   * (PR #123) Codex P2 fold-in: the daemon now wires adapters AFTER
   * `mountBusRuntime` returns (so adapters never poll before the bus
   * IPC server + agents are live) and registers them via
   * `attachAdapters` for `stop()` to tear down. Empty until at least
   * one `attachAdapters` call.
   */
  mountedAdapterNames: readonly MountedAdapter["name"][];
  /**
   * Spawn agents after mount (issue #165). Used with `deferSpawn: true`:
   * the daemon mounts the bus, wires the MCP multiplexer identity issuer,
   * then calls this so the spawned `claude` PTYs get a synthesized
   * `--mcp-config` for `mcp.shared` servers.
   *
   * `batch` defaults to the `agents` passed at mount. Spawns sequentially;
   * on the first failure rolls back the agents THIS call spawned and
   * re-throws (the daemon's catch then calls `handle.stop()` + falls back
   * to legacy surfaces). Throws if the handle has already been stopped.
   */
  spawnAgents(batch?: readonly AgentConfig[], spawnOriginOverride?: BusOrigin): Promise<void>;
  /**
   * Restart-based session rotation for one agent (#227). Drops the live PTY,
   * mints a fresh session id, respawns, and best-effort summarizes the old
   * session in the background. Wired into the bridge's post-turn rotation gate
   * (`streamBusPrompt`'s `rotateAgent` option) so a threshold trip actually
   * rotates the live conversation instead of only logging a warning.
   */
  rotateAgent(agentId: string): Promise<void>;
  /**
   * Register adapters with the handle's stop lifecycle. Sprint 5.2b
   * (PR #123) Codex P1/P2 fold-in: callers wire adapters AFTER the
   * bus is mounted; this method lets the handle own teardown even
   * though construction happened outside the mount function.
   *
   * Multiple calls accumulate — operators can register subsets in
   * different phases if needed. Adapters are stopped in reverse
   * REGISTRATION order on stop().
   */
  attachAdapters(adapters: readonly MountedAdapter[]): void;
  /**
   * Register a BusScheduler handle with the stop lifecycle. Sprint
   * 5.2c (PR #125). The scheduler is constructed AFTER mount returns
   * (so it can dispatch through the live bus) and registered here so
   * `handle.stop()` cancels every trigger + stops the scheduler
   * before tearing down agents + bus. Only one scheduler can be
   * attached; subsequent calls overwrite the previous one (and stop
   * the previous one first so timers don't leak).
   */
  attachScheduler(scheduler: AttachedScheduler | null): void;
  /**
   * Tear down adapters + scheduler + agents + bus in reverse-
   * construction order. Idempotent; call as many times as you want.
   */
  stop(): Promise<void>;
}

/**
 * Minimal shape `attachScheduler` expects — the concrete
 * `BusSchedulerHandle` from `scheduler-wiring.ts` satisfies it. Kept
 * minimal here so `runtime-mount` doesn't pull a transitive
 * dependency on the scheduler module (which would cycle if the
 * scheduler ever needs the mount).
 */
export interface AttachedScheduler {
  stop(): Promise<void>;
}

export interface MountBusRuntimeOptions {
  /**
   * Override the IPC socket path. Default resolves via
   * `XDG_RUNTIME_DIR ?? ~/.claudeclaw/run` + `bus.sock` — identical
   * to the path `SessionManager` will tell spawned agents to dial.
   */
  socketPath?: string;
  /**
   * Agents to auto-spawn at mount time. Each entry is the spawnable
   * `AgentConfig` shape (post-resolution). Empty / absent = mount the
   * stack with no agents (Sprint 5.1 scaffold mode).
   *
   * Origin tag: each agent is associated with a `BusOrigin` for the
   * spawn call's supervision-mode default. `"system"` is the most
   * generic — operators can override the supervision mode per-agent if
   * they need to.
   */
  agents?: readonly AgentConfig[];
  /**
   * Defer the eager agent spawn (issue #165). When true, `mountBusRuntime`
   * brings up the bus + slash relay + orphan scan but does NOT spawn the
   * `agents` at mount time — the caller spawns them later via
   * `handle.spawnAgents()`, once the MCP multiplexer issuer is wired.
   *
   * Why this exists: the daemon wires the multiplexer identity issuer
   * AFTER `mountBusRuntime` (it depends on `pluginManager.startServices()`).
   * If agents spawn at mount, their `claude` PTYs are built before the
   * issuer exists, so `buildClaudeArgs` synthesizes no `--mcp-config` and
   * every `mcp.shared` server is unreachable for the agent's whole life.
   * Deferring the spawn lets the daemon wire the issuer first.
   *
   * `agents` is still passed (so the orphan-agent scan + startup log see
   * the full declared set); only the spawn is held back. Backward
   * compatible: callers that don't set this keep the eager-spawn behaviour.
   */
  deferSpawn?: boolean;
  /**
   * `BusOrigin` tag passed to `sessionManager.spawnAgent(agent, origin)`.
   * The agent's resolved `supervision` field takes precedence over the
   * origin-based picker (Codex P1 fold-in from PR #122 — see
   * `resolveBusAgentConfig` for why the resolver now defaults
   * supervision to `pty-stdin` directly).
   *
   * Defaults to `"cli"` — a real `BusOrigin` value that's
   * uncategorised among the channel-driven set, so the picker behaviour
   * stays predictable for agents that DO leave supervision unset.
   */
  spawnOrigin?: BusOrigin;
  /**
   * Project root used by the orphan-agent detector (issue #167) to scan
   * `agents/<name>/jobs/` for directories the operator has populated but
   * not declared in `settings.agents[]`. Defaults to `process.cwd()`.
   * Tests inject a fixture root.
   */
  projectRoot?: string;
  /**
   * Adapters already mounted by the daemon (Sprint 5.2b). The mount
   * function does not construct adapters itself — the daemon wires
   * them via `wireBusAdapters` and passes the result in here so the
   * `BusRuntimeHandle.stop()` lifecycle owns them.
   *
   * Stop ordering on shutdown: adapters first (so live traffic stops
   * reaching the bus), then agents (clean `/quit`), then bus IPC.
   */
  adapters?: readonly MountedAdapter[];
  /**
   * Test seam: inject a pre-built `BusCore` (lets the smoke test exercise
   * the mount path without binding a real UDS).
   */
  bus?: BusCore;
  /**
   * Test seam: inject a pre-built `SessionManager`.
   */
  sessionManager?: SessionManager;
  /** Logger. Defaults to `console`. */
  logger?: Pick<Console, "warn" | "info" | "error">;
}

/**
 * Resolve the daemon-side IPC socket path. The SessionManager mirrors
 * this resolution for child processes (see `resolveBusSocketPath` in
 * `session-manager.ts`); both functions must stay in sync so the
 * spawned `claude` connects to the path the daemon is listening on.
 *
 * Exported so callers that construct `BusCore` + `SessionManager`
 * eagerly (e.g. `start.ts` when wiring adapters before mount) can use
 * the exact same path the mount would have computed. Without this,
 * adapters and agents would dial different sockets.
 */
export function resolveDaemonSocketPath(override?: string): string {
  if (override) return override;
  const fromEnv = process.env.CCAW_BUS_SOCK;
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  const runtimeDir =
    process.env.XDG_RUNTIME_DIR && process.env.XDG_RUNTIME_DIR.length > 0
      ? process.env.XDG_RUNTIME_DIR
      : join(homedir(), ".claudeclaw", "run");
  return join(runtimeDir, "bus.sock");
}

/**
 * The daemon's `SessionManager`: the options every production manager needs, in ONE place.
 *
 * `start.ts` builds its own manager (to wire the bus and the ownership store) and hands it to
 * `mountBusRuntime`, which bypasses the mount's default. An option turned on only in that default
 * is therefore off in the daemon: `respawnOnUnexpectedExit` was, so an agent whose claude was
 * killed or crashed stayed down until the container restarted. Both now build through here.
 */
export function createDaemonSessionManager(
  options: Omit<SessionManagerOptions, "respawnOnUnexpectedExit">,
): SessionManager {
  return new SessionManager({ ...options, respawnOnUnexpectedExit: true });
}

/**
 * Injectable dependencies for {@link createRotateAgent}. Kept narrow so the
 * rotation orchestration is unit-testable without spawning a real PTY, reading
 * settings, or shelling out to the summarizer.
 */
export interface RotateAgentDeps {
  /** Drop the live PTY + mint a fresh session id + respawn (the #226 primitive, with reason "rotation"). */
  restart: (agentId: string) => Promise<unknown>;
  /** The agent's CURRENT (about-to-be-rotated) session id, read BEFORE restart. */
  peekSessionId: (agentId: string) => Promise<string | undefined>;
  /** Summarize a (no-longer-live) session id into the summary dir. */
  summarize: (sessionId: string, summaryPath: string) => Promise<unknown>;
  /** Resolve the configured summary dir, or "" to skip summarization. Must not throw. */
  getSummaryPath: () => string;
  logger: Pick<Console, "warn" | "error">;
}

/**
 * Build the restart-based session-rotation orchestrator (#227).
 *
 * Order matters: capture the OLD session id, then `restart()` (which drops the
 * live PTY, mints+persists a fresh session id, respawns — re-arming the message
 * counter via the new session.json), THEN summarize the OLD id. Summarizing
 * after the restart is what sidesteps claude's locked-`--resume` refusal (the
 * old id is no longer live — #227 critical 3), and it runs in the background so
 * the turn that tripped the threshold isn't blocked on the ~60s summarizer.
 */
export function createRotateAgent(deps: RotateAgentDeps): (agentId: string) => Promise<void> {
  return async (agentId: string): Promise<void> => {
    let oldSessionId: string | undefined;
    try {
      oldSessionId = await deps.peekSessionId(agentId);
    } catch (err) {
      deps.logger.warn(`[bus-runtime] rotation: peek session for ${agentId} failed`, err);
    }

    // A rotation restart drops the live PTY BEFORE respawning. If the respawn
    // throws (spawn-time fault), the agent is left with no live process — worse
    // than the pre-#227 "warn and keep serving". restart() is budget-exempt for
    // rotation so it won't rate-limit-throw, but a genuine spawn fault still can.
    // Surface it as CRITICAL (watchdog-keyable) and rethrow so the caller does
    // NOT mistake a failed rotation for a successful one.
    try {
      await deps.restart(agentId);
    } catch (err) {
      deps.logger.error(
        `[bus-runtime] CRITICAL agent=${agentId} rotation restart failed — ` +
          `the agent may have no live PTY until it is respawned (operator/watchdog action needed)`,
        err,
      );
      throw err;
    }

    const summaryPath = deps.getSummaryPath();
    if (oldSessionId && summaryPath) {
      void deps
        .summarize(oldSessionId, summaryPath)
        .catch((err) =>
          deps.logger.warn(`[bus-runtime] rotation summary for ${agentId} failed`, err),
        );
    }
  };
}

/**
 * Deliver a finished agent job back to its DISPATCHER (decision 1a) as a
 * system-origin prompt, so it can act on / report the result — the loop the
 * `/tmp` fire-scripts faked by tailing a log.
 *
 * Codex review (#296 PR 3): `bus.sendPrompt` overwrites the agent's single-slot
 * prompt-origin bookkeeping. If we delivered while the dispatcher was mid-turn
 * on a channel prompt (Discord/Web/…), its later `reply(final)` would be
 * attributed to this `origin:"cron"` and misrouted/dropped. So we deliver
 * immediately only when the dispatcher is idle; if it's mid-turn we defer to its
 * next `response.turn_end`. Best-effort either way — the result is always
 * queryable via `job_status`, so if the dispatcher never turns again we simply
 * don't push (no clobber, no loss).
 */
export function deliverAgentJobResult(
  bus: Pick<BusCore, "sendPrompt" | "isAgentTurnActive" | "subscribe">,
  job: JobView,
  logger: Pick<Console, "warn">,
): void {
  const detail = job.error ? `Error: ${job.error}` : (job.resultText ?? "(job produced no output)");
  const send = (): void => {
    void bus
      .sendPrompt({
        agent_id: job.dispatcher,
        origin: "cron",
        origin_id: `agent-job:${job.jobId}`,
        user_id: "system",
        text:
          `Agent job ${job.jobId} (agent "${job.agent}") finished with status ` +
          `"${job.status}".\n\n${detail}`,
        metadata: {
          kind: "agent_job_result",
          job_id: job.jobId,
          job_agent: job.agent,
          job_status: job.status,
        },
      })
      .catch((err) =>
        logger.warn(`[bus-runtime] agent-job result delivery for ${job.jobId} failed`, err),
      );
  };

  if (!bus.isAgentTurnActive(job.dispatcher)) {
    send();
    return;
  }
  // Mid-turn: defer to the dispatcher's next turn end so we never clobber the
  // live prompt-origin. One-shot subscription.
  let delivered = false;
  const sub = bus.subscribe({ agent_id: job.dispatcher, topics: ["response.turn_end"] }, () => {
    if (delivered) return;
    delivered = true;
    sub.close();
    send();
  });
  // Race guard: the turn may have ended between the check and the subscribe.
  if (!delivered && !bus.isAgentTurnActive(job.dispatcher)) {
    delivered = true;
    sub.close();
    send();
  }
}

/**
 * Mount the Bus runtime stack and return a teardown handle.
 *
 * Idempotency: each call returns a fresh handle. Callers must invoke
 * `stop()` on the returned handle (or use the test seams) — `mountBusRuntime`
 * does not track previous mounts.
 *
 * Failure semantics: if any step throws, prior steps are rolled back in
 * reverse order so the caller sees a clean failure rather than a
 * half-mounted daemon. This mirrors Sprint 4's `SlackAdapter.start()`
 * rollback pattern (Codex PR #117 P2 fix).
 */
export async function mountBusRuntime(
  opts: MountBusRuntimeOptions = {},
): Promise<BusRuntimeHandle> {
  const logger = opts.logger ?? console;
  const socketPath = resolveDaemonSocketPath(opts.socketPath);
  const origin: BusOrigin = opts.spawnOrigin ?? "cli";

  const bus: BusCore = opts.bus ?? new BusCoreImpl({ socketPath });
  const sessionManager: SessionManager =
    opts.sessionManager ?? createDaemonSessionManager({ busSocketPath: socketPath, bus });

  let busStarted = false;
  const spawned: string[] = [];

  try {
    await bus.start();
    busStarted = true;

    // The slash relay closes the seam Sprint 4 left open: when an adapter
    // invokes `bus.invokeSlashCommand`, the bus now knows how to route it
    // through the SessionManager's per-agent process handle.
    wireSlashCommands(bus, sessionManager);
    // Wire PTY-stdin prompt delivery: route inbound prompts to the agent's
    // REPL so headless claudes (which ignore the MCP channel notification)
    // start a turn. Receipt chain (issue #207): the helper looks up the open
    // receipt by `prompt_hash`, back-fills pid + generation + stamps
    // `stdin_written_at` on success, and closes as `stale_session` if the
    // PTY write fails or no process is registered. The caller (e.g. the
    // webui bridge) still owns the terminal close on observed/timeout.
    bus.setStreamPromptHandler(
      createPromptStreamHandler((agentId) => sessionManager.getAgent(agentId)),
    );
    // #428: deliver each prompt once. An agent the PTY reaches gets no IPC
    // `prompt` frame; a `process` / `tmux` agent (its PTY write only rejects)
    // keeps the frame as its delivery.
    bus.setPtyReachableHandler?.(canStreamToAgent((agentId) => sessionManager.getAgent(agentId)));
    // #595 r5: an agent whose claude is not yet recorded as ours is neither reachable nor
    // unreachable: its prompts wait for the record, on both transports.
    bus.setRecordingPendingHandler?.((agentId) => sessionManager.recordingPending(agentId));

    // #222 reconciliation: when an IPC send fails because the agent's MCP
    // registration is gone but its process is still alive (the recurring
    // deaf-agent wedge), respawn it via the Session Manager. Confirm-delay +
    // cooldown + attempt cap live in the reconciler so this never storms or
    // kills an agent that's merely mid-spawn.
    bus.setMcpSendFailedHandler(
      createMcpReconciler({
        isConnected: (agentId) => bus.isAgentConnected(agentId),
        isProcessAlive: (agentId) => sessionManager.health()[agentId]?.alive ?? false,
        isTurnActive: (agentId) => bus.isAgentTurnActive(agentId),
        restart: (agentId) => sessionManager.restart(agentId),
        log: (msg, fields) => logger.error("[mcp-reconcile]", msg, fields),
      }),
    );

    // #296 PR 3 — agent-job primitive. Gives agents a supported `dispatch_job`
    // instead of hand-rolling `/tmp` fire-scripts + `claude -p` + `nohup … &`
    // (the shape that wedged the daemon for ~11h in #295). The runner lives
    // HERE in the daemon (only it can spawn/track processes); `dispatch_job`
    // etc. route over IPC to `handleJobRequest`. Fire-and-return, capped
    // concurrency, hard timeout cap, dispatcher-validated agent — a job can
    // never block the caller's turn or spawn an unknown agent. Wired BEFORE
    // agent spawn so a just-spawned agent's first dispatch is never dropped.
    let agentJobConfig: AgentJobConfig;
    try {
      agentJobConfig = getSettings().agentJobs;
    } catch {
      agentJobConfig = DEFAULT_AGENT_JOB_CONFIG; // settings not loaded (early boot / tests)
    }
    const jobRunner = new AgentJobRunner(agentJobConfig, {
      // Issue #165 wired `mcp.shared` into the supervisor and then into the
      // bus agent spawn; the agent-job spawn is the third path and was never
      // wired, so a dispatched job ran with no MCP servers while its
      // dispatcher had them all. Mint a job-scoped identity here (the bus
      // owns the synthesizer), hand the path to the runner, and release it
      // when the run ends — a job's identity is per-run, unlike an agent's.
      runAgentJob: async (input) => {
        // Precedence, mirroring `synthesizeBusMcpConfig`: an operator-supplied
        // static `agent.mcp_config` ALWAYS wins. Forward it unchanged and skip
        // synthesis entirely, so the job's MCP surface matches the long-lived
        // agent it runs as and exactly one `--mcp-config` is ever emitted.
        const staticPath = staticAgentMcpConfig(input.agent, readSettingsAgents());
        if (staticPath) {
          return runAgentJobHeadless({ ...input, mcpConfigPath: staticPath });
        }
        const cwd = (await loadAgent(input.agent)).dir;
        return withAgentJobMcpConfig(
          cwd,
          sessionManager.getMcpConfigSynthesizer(),
          (mcpConfigPath) => runAgentJobHeadless({ ...input, mcpConfigPath }),
          logger,
        );
      },
      isKnownAgent: agentExists,
      deliverResult: (job) => deliverAgentJobResult(bus, job, logger),
      now: Date.now,
      genId: () => randomUUID(),
    });
    bus.setJobHandler(jobRunner);

    // #227 restart-based session rotation. The bus PTY is spawned once at boot
    // and kept alive, so the session JSONL grows unbounded and per-prompt
    // latency creeps up (#213). When the per-agent message/age threshold trips,
    // the bridge calls this to actually rotate: restart() drops the live PTY,
    // mints+persists a FRESH session id, and respawns (criticals 1 & 2 — the
    // counter re-arms because a new session.json exists). The summary is the
    // rotation caller's concern per restart()'s contract: generated against the
    // now-freed OLD id (never the live one — critical 3) and in the background
    // so the turn that tripped the threshold isn't blocked on the summarizer.
    // (Injecting that summary into the fresh PTY's bootstrap has no bus consumer
    // yet — the legacy runner consumes loadLatestSummary, the bus spawn path
    // does not — so it stays a follow-up.)
    // Declared before the rotation wiring so `getSummaryPath` can short-circuit
    // once teardown has begun — never start a new ~60s summary subprocess while
    // the handle is stopping (it would outlive stop()). Set true in stop().
    let stopped = false;
    // #636: deferred `spawnAgents()` batches still running; stop() lets them finish (bounded)
    // before it sweeps, so an agent a batch registers during shutdown is stopped too.
    const inFlightBatches = new Set<Promise<void>>();

    const rotateAgent = createRotateAgent({
      restart: (id) => sessionManager.restart(id, { reason: "rotation" }),
      peekSessionId: async (id) => (await peekSession(id))?.sessionId,
      summarize: generateSummary,
      getSummaryPath: () => {
        if (stopped) return ""; // tearing down — don't spawn a new summarizer
        try {
          return getSettings().session.summaryPath ?? "";
        } catch {
          return ""; // settings not loaded (early boot / tests) — skip summary
        }
      },
      logger,
    });

    const declaredAgents = opts.agents ?? [];

    // Spawn a batch of agents sequentially (readable logs + failures
    // surface against a known id rather than an unrelated parallel
    // reject). On the first failure, roll back ONLY the agents this batch
    // spawned (reverse order) and re-throw — agents from an earlier
    // successful batch stay up; the caller decides whether to tear the
    // whole handle down. Shared by the eager mount path and the deferred
    // `handle.spawnAgents()` path (issue #165).
    async function spawnAgentBatch(
      batch: readonly AgentConfig[],
      batchOrigin: BusOrigin,
    ): Promise<void> {
      const spawnedThisBatch: string[] = [];
      for (const agent of batch) {
        // #636: stop() began while this batch was running: spawn no more. The agents this batch
        // already spawned are in `spawned`, and stop() sweeps them once the batch returns.
        if (stopped) throw new Error("[bus-runtime] spawnAgents: handle stopped mid-batch");
        try {
          await sessionManager.spawnAgent(agent, batchOrigin);
          if (stopped) {
            // #636: stop() began during this spawn, and its sweep may already be past (bounded
            // wait). Stop this agent here rather than leave it to the sweep, and report the batch
            // as cut short so the caller does not carry on with the boot.
            await sessionManager
              .stop(agent.id)
              .catch((stopErr) =>
                logger.error(
                  `[bus-runtime] stop during shutdown failed for agent=${agent.id}`,
                  stopErr,
                ),
              );
            throw new Error("[bus-runtime] spawnAgents: handle stopped mid-batch");
          }
          spawned.push(agent.id);
          spawnedThisBatch.push(agent.id);
          logger.info(`[bus-runtime] spawned agent=${agent.id}`);
        } catch (err) {
          for (let i = spawnedThisBatch.length - 1; i >= 0; i--) {
            const id = spawnedThisBatch[i];
            try {
              await sessionManager.stop(id);
            } catch (stopErr) {
              logger.error(`[bus-runtime] rollback: failed to stop agent=${id}`, stopErr);
            }
            const idx = spawned.lastIndexOf(id);
            if (idx >= 0) spawned.splice(idx, 1);
          }
          throw new AgentBatchSpawnError(
            `[bus-runtime] failed to spawn agent="${agent.id}": ${err instanceof Error ? err.message : String(err)}`,
            spawnedThisBatch,
            err,
          );
        }
      }
    }

    // Eager spawn unless the caller deferred it (issue #165). When
    // deferred, the daemon calls `handle.spawnAgents()` after wiring the
    // MCP multiplexer issuer.
    if (!opts.deferSpawn) {
      await spawnAgentBatch(declaredAgents, origin);
    }

    // Adapters list is now MUTABLE — Sprint 5.2b (PR #123) Codex P2
    // fold-in lets the caller register adapters AFTER mount returns via
    // `attachAdapters`. Backwards-compatible: `opts.adapters` still
    // accepted for callers that wired before mount.
    // Issue #167: catch the silent-job-death class (operator has
    // agents/<name>/jobs/* on disk but didn't declare <name> in
    // settings.agents[], so prompts publish with no consumer). Pure scan,
    // fires once at startup.
    const orphanReport = detectOrphanAgents(opts.agents ?? [], opts.projectRoot ?? process.cwd());
    for (const line of formatOrphanWarnings(orphanReport)) {
      logger.warn(line);
    }

    const adapters: MountedAdapter[] = opts.adapters ? [...opts.adapters] : [];
    // Sprint 5.2c (PR #125): the daemon attaches a `BusScheduler`
    // handle after mount so heartbeat + cron triggers are torn down
    // alongside adapters + agents + bus. Only one scheduler can be
    // attached at a time.
    let attachedScheduler: AttachedScheduler | null = null;
    const spawnedLabel = spawned.length === 0 ? "no agents" : `agents=[${spawned.join(", ")}]`;
    const adaptersLabel =
      adapters.length === 0
        ? "no adapters"
        : `adapters=[${adapters.map((a) => a.name).join(", ")}]`;
    logger.info(`[bus-runtime] mounted; socket=${socketPath}; ${spawnedLabel}; ${adaptersLabel}`);

    // #296 PR#1 — Stall watchdog. Detect a bus PTY session wedged mid-tool-call
    // (a `tool_use` with no `tool_result` past its per-tool ceiling) and
    // kill+respawn it so a single hung tool can never take the daemon offline
    // (the #295 outage). Recovery reuses `restart()` (inherits the restart
    // rate-limiter); every kill is audited by the auto-discovery forensic
    // (`stall-forensics`). Started here — after a successful mount — so a failed
    // mount never leaves a dangling sweep timer; torn down in `stop()`.
    let stallConfig: StallWatchdogConfig;
    try {
      stallConfig = getSettings().stallWatchdog;
    } catch {
      stallConfig = DEFAULT_STALL_CONFIG; // settings not loaded (early boot / tests)
    }
    const stallWatchdog = new StallWatchdog(stallConfig, {
      subscribe: (handler) => {
        const sub = bus.subscribe(
          {
            topics: [
              "response.tool_use",
              "tool_result",
              "response.turn_end",
              "session.init",
              "session.end",
            ],
          },
          handler,
        );
        return () => sub.close();
      },
      restart: async (agentId, o) => {
        await sessionManager.restart(agentId, { reason: o.reason });
      },
      captureForensic: async (agentId) => {
        const proc = sessionManager.getAgent(agentId);
        if (!proc) return { cpuAdvancing: null, outputRecencyMs: null };
        const cpuAdvancing = await probeProcessTreeCpu(
          proc.pid,
          stallConfig.autoDiscovery.cpuProbeMs,
        );
        const outputRecencyMs = proc.lastDataAt === null ? null : Date.now() - proc.lastDataAt;
        return { cpuAdvancing, outputRecencyMs };
      },
      recordKill: async (input) => {
        const outcome = classifyKill(input.snapshot, input.outstandingMs, input.ceiling);
        await appendStallKillAudit({
          ts: new Date().toISOString(),
          agentId: input.agentId,
          sessionId: input.sessionId,
          tool: input.tool,
          outstandingMs: input.outstandingMs,
          killSeconds: input.ceiling.killSeconds,
          classification: outcome.classification,
          cpuAdvancing: input.snapshot.cpuAdvancing,
          outputRecencyMs: input.snapshot.outputRecencyMs,
          suggestedKillSeconds: outcome.suggestedKillSeconds,
        });
        return outcome;
      },
      // #301: log AND deliver to the operator's chat surface. A wrong kill
      // (suspected_false_positive) is the case the operator most needs to see
      // — it means a ceiling is too tight — and it previously reached only
      // journalctl + stall-kills.jsonl.
      notify: createStallAlertNotifier({ bus, logger }),
      now: () => Date.now(),
    });
    stallWatchdog.start();

    return {
      bus,
      sessionManager,
      socketPath,
      rotateAgent,
      get spawnedAgentIds() {
        // Snapshot via getter so the handle reflects the current state
        // even after stop() empties the list.
        return [...spawned];
      },
      get mountedAdapterNames() {
        return adapters.map((a) => a.name);
      },
      async spawnAgents(batch, spawnOriginOverride) {
        if (stopped) {
          throw new Error("[bus-runtime] spawnAgents called on a stopped handle");
        }
        const run = spawnAgentBatch(batch ?? declaredAgents, spawnOriginOverride ?? origin);
        inFlightBatches.add(run);
        try {
          await run;
        } finally {
          inFlightBatches.delete(run);
        }
      },
      attachAdapters(more) {
        if (stopped) {
          // The handle has already torn down; tearing down the new
          // adapters immediately is the safest reaction so they don't
          // leak. Schedule on the microtask queue so the call itself
          // stays sync.
          for (const a of more) {
            Promise.resolve()
              .then(() => a.stop())
              .catch((err) => logger.error(`[bus-runtime] post-stop attach: ${a.name}`, err));
          }
          return;
        }
        for (const a of more) adapters.push(a);
      },
      attachScheduler(scheduler) {
        if (stopped) {
          // Same defence as attachAdapters: tear down immediately on
          // microtask so the late scheduler doesn't leak its timers.
          if (scheduler) {
            Promise.resolve()
              .then(() => scheduler.stop())
              .catch((err) => logger.error("[bus-runtime] post-stop attachScheduler", err));
          }
          return;
        }
        // Replacing an existing scheduler stops the previous one
        // first so its timers don't leak.
        if (attachedScheduler && attachedScheduler !== scheduler) {
          const prev = attachedScheduler;
          Promise.resolve()
            .then(() => prev.stop())
            .catch((err) => logger.error("[bus-runtime] previous scheduler.stop()", err));
        }
        attachedScheduler = scheduler;
      },
      async stop() {
        if (stopped) return;
        stopped = true;
        // No auto-respawn from here on: an agent that dies during teardown stays down.
        const respawnsSettled = Promise.resolve(sessionManager.suspendAutoRespawn?.());
        // Agent-job runner: cancel in-flight jobs + clear the queue so no
        // headless claude (PTY by default) outlives the daemon, and detach the handler so
        // a late `job_request` gets a clean "not enabled" error (#296 PR 3).
        try {
          jobRunner.stop();
          bus.setJobHandler(null);
        } catch (err) {
          logger.error("[bus-runtime] jobRunner.stop() failed", err);
        }
        // Stall watchdog next: cancel its sweep timer + bus subscription and
        // await any in-flight kill so it can't respawn a session mid-teardown.
        await stallWatchdog.stop();
        // Adapters first: stop inbound traffic so nothing new hits the
        // bus while we're tearing down agents. Sprint 5.2b.
        await stopBusAdapters(adapters, logger);
        // Scheduler next: cancel every recurring trigger so heartbeats
        // / crons don't fire mid-teardown. Sprint 5.2c.
        if (attachedScheduler) {
          try {
            await attachedScheduler.stop();
          } catch (err) {
            logger.error("[bus-runtime] scheduler.stop() failed", err);
          }
          attachedScheduler = null;
        }
        // Detach the slash handler so any closure in `wireSlashCommands`
        // can't reach a torn-down SessionManager.
        try {
          bus.setSlashCommandHandler(null);
          bus.setStreamPromptHandler(null);
          bus.setPtyReachableHandler?.(null);
          bus.setRecordingPendingHandler?.(null);
          bus.setMcpSendFailedHandler(null);
        } catch (err) {
          logger.error("[bus-runtime] setSlashCommandHandler(null) failed", err);
        }
        // #636: a deferred spawn still in flight (SIGTERM during the collision-detection window or
        // the ownership record), or a respawn, would register its agent after the sweep below. Let it finish
        // first; it spawns no further agent once `stopped` is set. Bounded so a slow spawn cannot
        // push the shutdown past the stop commands' SIGKILL deadline.
        {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const finished = await Promise.race([
            Promise.allSettled([respawnsSettled, ...inFlightBatches]).then(() => true),
            new Promise<boolean>((resolve) => {
              timer = setTimeout(() => resolve(false), IN_FLIGHT_SPAWN_WAIT_MS);
            }),
          ]);
          clearTimeout(timer);
          if (!finished) {
            logger.warn(
              `[bus-runtime] stop(): an agent spawn is still in flight after ${IN_FLIGHT_SPAWN_WAIT_MS} ms — not waiting for it`,
            );
          }
        }
        // Stop every spawned agent BEFORE the bus IPC server closes so
        // claude children get a clean `/quit` rather than an aborted
        // socket. Reverse order mirrors construction.
        for (let i = spawned.length - 1; i >= 0; i--) {
          const id = spawned[i];
          try {
            await sessionManager.stop(id);
          } catch (err) {
            logger.error(`[bus-runtime] sessionManager.stop(${id}) failed`, err);
          }
        }
        spawned.length = 0;
        try {
          await bus.stop();
        } catch (err) {
          logger.error("[bus-runtime] bus.stop() failed", err);
        }
      },
    };
  } catch (err) {
    if (busStarted) {
      // Mirror the happy-path teardown order: detach handler, stop any
      // surviving agents (already cleared above on spawn failure, but
      // belt-and-braces), then stop the bus.
      try {
        bus.setSlashCommandHandler(null);
        bus.setStreamPromptHandler(null);
        bus.setPtyReachableHandler?.(null);
        bus.setRecordingPendingHandler?.(null);
        bus.setMcpSendFailedHandler(null);
      } catch {
        /* ignore — surfacing the original error matters more. */
      }
      for (let i = spawned.length - 1; i >= 0; i--) {
        try {
          await sessionManager.stop(spawned[i]);
        } catch {
          /* ignore */
        }
      }
      try {
        await bus.stop();
      } catch {
        /* ignore — surfacing the original error matters more. */
      }
    }
    throw err;
  }
}

/**
 * The operator's static `agent.mcp_config` for the agent a job was dispatched
 * to, or `undefined` when that agent has none.
 *
 * `settings.agents[].id` and the `agents/<name>` directory `dispatch_job`
 * validates against are the SAME namespace (`id` "becomes … the
 * `agents/<id>/session.json` directory" — see `BusAgentSettings.id`), so an
 * entry carrying `mcp_config` is reachable by name from a dispatch and must
 * be honoured on the job path exactly as `buildClaudeArgs` honours it on the
 * agent path.
 *
 * Pure + exported so the precedence rule is directly assertable without
 * standing up a daemon.
 */
export function staticAgentMcpConfig(
  agentId: string,
  agents: readonly BusAgentSettings[],
): string | undefined {
  return agents.find((a) => a.id === agentId)?.mcp_config;
}

/** `settings.agents`, or `[]` when settings aren't loaded (early boot / tests). */
function readSettingsAgents(): readonly BusAgentSettings[] {
  try {
    return getSettings().agents;
  } catch {
    return [];
  }
}

/**
 * Mint a job-scoped MCP identity, run one agent job with the synthesized
 * `--mcp-config`, and release the identity when the run ends.
 *
 * Scope: `mcp.shared` (multiplexer) servers only. An agent carrying a static
 * `agent.mcp_config` never reaches this function — the caller forwards that
 * path directly (see the `runAgentJob` dep above), matching
 * `synthesizeBusMcpConfig`'s "static ALWAYS wins" rule.
 *
 * Issue #165 wired `mcp.shared` into the legacy PTY supervisor and then into
 * the bus agent spawn. The agent-job spawn (`dispatch_job`) is the third
 * spawn path and was never wired: it builds its argv by hand, so a dispatched
 * job started with no MCP servers at all while the agent that dispatched it —
 * spawned by the same daemon, from the same settings — had every shared
 * server. This closes that gap.
 *
 * A job's identity is per-run, unlike an agent's (one agent = one long-lived
 * PTY = one identity), so it is released in a `finally`: without that, every
 * dispatched job would leak an identity in the multiplexer's registry and a
 * 0600 config file in the agent's directory.
 *
 * Exported for tests — the production caller is the `runAgentJob` dep below.
 */
export async function withAgentJobMcpConfig<T>(
  cwd: string,
  synth: BusMcpConfigSynthesizer | null,
  run: (mcpConfigPath: string | undefined) => Promise<T>,
  logger: Pick<Console, "warn"> = console,
): Promise<T> {
  // Generated, never caller- or model-supplied: the key lands in the
  // synthesized file's name.
  const jobKey = `agent-job-${randomUUID()}`;
  const mcpConfigPath = synthesizeAgentJobMcpConfig(jobKey, synth, cwd);
  try {
    return await run(mcpConfigPath);
  } finally {
    // Not awaited by design — see `releaseAgentJobMcpConfig`. The job's
    // concurrency slot must not be held open by multiplexer teardown.
    releaseAgentJobMcpConfig(jobKey, synth, cwd, logger);
  }
}
