/**
 * Tests for src/bus/session-manager.ts
 *
 * Run with: bun test src/bus/__tests__/session-manager.test.ts
 *
 * Notes on test strategy:
 * - We never spawn the real `claude` binary in unit tests. Instead we use
 *   `/bin/cat` (echoes stdin to stdout — useful for assertions about what
 *   we wrote to slash/stream channels) and `/bin/sh -c "exit 0"` patterns
 *   for lifecycle exercises.
 * - For PTY mode we still go through `bun-pty` — it's the same code path
 *   that ships, just with a different binary. Skipped on non-Unix.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeCwdForProjectsDir } from "../jsonl-line-types";
import type { ReceiptRecord } from "../receipt";
import {
  buildClaudeArgs,
  defaultSupervisionFor,
  detectSessionIdCollision,
  resolveAgentCwd,
  SessionManager,
  type AgentProcess,
} from "../session-manager";
import type { AgentConfig, BusOrigin } from "../types";
import { createBusCore, type BusCore } from "../core";
import { createPromptStreamHandler } from "../receipt-wiring";
import { _setClaudeExecutableForTests } from "../../runner";

const IS_DARWIN = process.platform === "darwin";
const IS_UNIX = process.platform !== "win32";

/* ───────────────────────────────────────────────────────────────────── */
/* defaultSupervisionFor matrix (spec §5.3, Probe 0.6)                   */
/* ───────────────────────────────────────────────────────────────────── */

describe("defaultSupervisionFor", () => {
  it("returns pty-stdin for channel-driven origins", () => {
    const channelOrigins: BusOrigin[] = ["discord", "telegram", "slack", "webui"];
    for (const origin of channelOrigins) {
      expect(defaultSupervisionFor(origin)).toBe("pty-stdin");
    }
  });

  it("returns pty-stdin for non-channel origins", () => {
    const nonChannel: BusOrigin[] = ["cron", "heartbeat", "cli", "rest"];
    for (const origin of nonChannel) {
      expect(defaultSupervisionFor(origin)).toBe("pty-stdin");
    }
  });

  it("win32: non-channel origins keep their pre-#550 process-stream-json (no evidence the PTY path runs there)", () => {
    for (const origin of ["cron", "heartbeat", "cli", "rest"] as BusOrigin[]) {
      expect(defaultSupervisionFor(origin, "win32")).toBe("process-stream-json");
    }
    // channel origins were already pty-stdin before #550, and need the REPL
    for (const origin of ["discord", "telegram", "slack", "webui"] as BusOrigin[]) {
      expect(defaultSupervisionFor(origin, "win32")).toBe("pty-stdin");
    }
    expect(defaultSupervisionFor("cron", "linux")).toBe("pty-stdin");
    expect(defaultSupervisionFor("cron", "darwin")).toBe("pty-stdin");
  });
});

/* ───────────────────────────────────────────────────────────────────── */
/* buildClaudeArgs — native scheduling-tool block (#342)                 */
/* ───────────────────────────────────────────────────────────────────── */

describe("buildClaudeArgs — native scheduling-tool block", () => {
  it("blocks CronCreate/CronDelete/CronList/ScheduleWakeup on every spawned bus agent", () => {
    const agent: AgentConfig = {
      id: "default",
      cwd: "/tmp",
      session_id: "11111111-2222-3333-4444-555555555555",
    };
    const args = buildClaudeArgs(agent, "pty-stdin");
    const idx = args.indexOf("--disallowedTools");
    expect(idx).toBeGreaterThanOrEqual(0);
    const value = args[idx + 1];
    // Comma-joined, matching the neighbouring --allowedTools convention.
    const blocked = value.split(",");
    for (const tool of ["CronCreate", "CronDelete", "CronList", "ScheduleWakeup"]) {
      expect(blocked).toContain(tool);
    }
  });
});

/* ───────────────────────────────────────────────────────────────────── */
/* cwd realpath (Spike 0.5 macOS /tmp → /private/tmp gotcha)             */
/* ───────────────────────────────────────────────────────────────────── */

describe("resolveAgentCwd", () => {
  it("dereferences symlinks via realpath", () => {
    if (!IS_DARWIN) {
      // Spike 0.5 was macOS-specific (/tmp is a symlink there). On Linux
      // /tmp is a real directory, so realpath is a no-op. Still useful to
      // assert the function returns *something* rather than throwing.
      const out = resolveAgentCwd(tmpdir());
      expect(typeof out).toBe("string");
      expect(out.length).toBeGreaterThan(0);
      return;
    }
    // On macOS, mkdtemp under `/tmp/...` should resolve to `/private/tmp/...`.
    const dir = mkdtempSync(join("/tmp", "session-mgr-realpath-"));
    try {
      const resolved = resolveAgentCwd(dir);
      // The naive path will start with /tmp; the resolved one with /private/tmp.
      expect(dir.startsWith("/tmp/")).toBe(true);
      expect(resolved.startsWith("/private/tmp/") || resolved === realpathSync(dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to the input if the path does not exist", () => {
    const bogus = "/nonexistent/no/way/this/exists/xyzzy";
    expect(resolveAgentCwd(bogus)).toBe(bogus);
  });
});

/* ───────────────────────────────────────────────────────────────────── */
/* Helpers + scaffolding                                                 */
/* ───────────────────────────────────────────────────────────────────── */

function mkAgent(overrides: Partial<AgentConfig> = {}): AgentConfig {
  const dir = mkdtempSync(join(tmpdir(), "ccaw-agent-"));
  return {
    id: overrides.id ?? "test-agent",
    cwd: dir,
    session_id: overrides.session_id ?? "11111111-2222-3333-4444-555555555555",
    permission_mode: "plan",
    ...overrides,
  };
}

async function waitForExit(proc: AgentProcess, timeoutMs = 3000): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for exit")), timeoutMs);
    proc.onExit((code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for predicate after ${timeoutMs}ms`);
}

/* ───────────────────────────────────────────────────────────────────── */
/* pty-stdin mode (uses bun-pty; requires Unix)                          */
/* ───────────────────────────────────────────────────────────────────── */

describe("pty-stdin supervision", () => {
  if (!IS_UNIX) {
    it.skip("skipped on non-Unix (no bun-pty)", () => {});
    return;
  }

  let mgr: SessionManager;
  let pmDir: string;
  const spawned: AgentProcess[] = [];

  beforeEach(() => {
    // Use a path well under the 96B UDS cap. `/bin/cat` doesn't accept the
    // claude flag set, so we strip args entirely via the test seam.
    // `persistRotatedSessionId` is a no-op so `restart()`'s fresh-session
    // mint doesn't write into the repo's real `agents/` dir; `postMortemDir`
    // is a temp dir so the post-mortem write stays out of `~/.claude`.
    pmDir = mkdtempSync(join(tmpdir(), "ccaw-pm-"));
    mgr = new SessionManager({
      commandOverride: "/bin/cat",
      argsOverride: [],
      busSocketPath: "/tmp/test-bus.sock",
      persistRotatedSessionId: async () => {},
      postMortemDir: pmDir,
    });
  });

  afterEach(async () => {
    for (const p of spawned) {
      try {
        await mgr.stop(p.agent_id);
      } catch {
        /* ignore */
      }
    }
    spawned.length = 0;
    rmSync(pmDir, { recursive: true, force: true });
  });

  it("spawns under bun-pty with /bin/cat as a stand-in", async () => {
    const agent = mkAgent({ id: "pty-spawn" });
    const proc = await mgr.spawnAgent(agent, "discord");
    spawned.push(proc);
    expect(proc.supervision).toBe("pty-stdin");
    expect(proc.pid).toBeGreaterThan(0);
  });
  it("spawnAgent selects PTY for cron without declared supervision", async () => {
    const proc = await mgr.spawnAgent(mkAgent({ id: "cron-default" }), "cron");
    spawned.push(proc);
    expect(proc.supervision).toBe("pty-stdin");
    expect(proc.pid).toBeGreaterThan(0);
  });

  it("propagates CCAW_AGENT_ID and CCAW_BUS_SOCK via the env", async () => {
    // We can't introspect a foreign process's env directly, but we can
    // capture stdout from /bin/cat after writing a sentinel — that proves
    // the PTY is wired up. Env propagation is exercised separately via
    // the `process-stream-json` test, which can read the env back through
    // `/usr/bin/env`.
    const agent = mkAgent({ id: "pty-env" });
    const proc = await mgr.spawnAgent(agent, "discord");
    spawned.push(proc);
    // Write a sentinel and read it back through the data channel.
    let received = "";
    proc.onData((chunk) => {
      received += chunk;
    });
    await proc.send_slash("compact");
    await waitFor(() => received.includes("/compact"));
    expect(received).toContain("/compact");
  });

  it("send_prompt_stream types the prompt into the pty (pty-stdin mode)", async () => {
    const agent = mkAgent({ id: "pty-prompt" });
    const proc = await mgr.spawnAgent(agent, "discord");
    spawned.push(proc);
    let received = "";
    proc.onData((chunk) => {
      received += chunk;
    });
    // The /bin/cat stand-in echoes whatever is written to its PTY, so the
    // prompt text shows up on the read side. Verifies the text reaches stdin
    // (the CR submit is sent separately to defeat bracketed-paste buffering).
    //
    // Wait on the echo, not on the delivery. After the write, the
    // delivery-confirm loop looks for a REPL footer or transcript that
    // /bin/cat never produces, so it spends every nudge (~3.2s) before it
    // settles; awaiting it put this test within ~0.5s of the 5s limit (#602).
    // Its outcome is not under test here.
    const delivery = proc.send_prompt_stream("hello world");
    delivery.catch(() => {});
    await waitFor(() => received.includes("hello world"));
    expect(received).toContain("hello world");
    // End the process so the confirm loop stops at its next exit check. stop()
    // alone would queue /quit behind that loop; the kill ends it now.
    const stopped = mgr.stop(agent.id);
    process.kill(proc.pid, "SIGTERM");
    await stopped;
  });

  it("emits onExit after the pty exits and clears registry", async () => {
    const agent = mkAgent({ id: "pty-exit" });
    const proc = await mgr.spawnAgent(agent, "discord");
    spawned.push(proc);
    expect(mgr._list()).toContain("pty-exit");

    const stopPromise = mgr.stop("pty-exit");
    // /bin/cat doesn't honour /quit, but the kill() path inside stop()
    // (after the 2s grace window) gets it. Use a generous timeout.
    await stopPromise;
    await waitFor(() => !mgr._list().includes("pty-exit"), 5000);
    expect(mgr._list()).not.toContain("pty-exit");
  }, 10000);

  // Issue #528: a container recreate resets ~/.claude.json, so the agent cwd
  // is untrusted and an interactive claude sits on the trust dialog forever.
  it("pre-accepts the trust dialog for the agent cwd before spawning", async () => {
    const prev = process.env.PLUS_CLAUDE_CONFIG_PATH;
    const cfgDir = mkdtempSync(join(tmpdir(), "ccaw-trust-"));
    const cfgPath = join(cfgDir, "claude.json");
    writeFileSync(cfgPath, JSON.stringify({ projects: {} }));
    process.env.PLUS_CLAUDE_CONFIG_PATH = cfgPath;
    try {
      const agent = mkAgent({ id: "pty-trust" });
      const proc = await mgr.spawnAgent(agent, "discord");
      spawned.push(proc);
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      expect(cfg.projects[realpathSync(agent.cwd)]?.hasTrustDialogAccepted).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.PLUS_CLAUDE_CONFIG_PATH;
      else process.env.PLUS_CLAUDE_CONFIG_PATH = prev;
      rmSync(cfgDir, { recursive: true, force: true });
    }
  });
});

/* ───────────────────────────────────────────────────────────────────── */
/* process-stream-json mode (Probe 0.6)                                  */
/* ───────────────────────────────────────────────────────────────────── */

describe("process-stream-json supervision", () => {
  let mgr: SessionManager;
  const spawned: AgentProcess[] = [];

  beforeEach(() => {
    mgr = new SessionManager({
      commandOverride: "/bin/cat",
      argsOverride: [],
      busSocketPath: "/tmp/test-bus.sock",
    });
  });

  afterEach(async () => {
    for (const p of spawned) {
      try {
        await mgr.stop(p.agent_id);
      } catch {
        /* ignore */
      }
    }
    spawned.length = 0;
  });

  it("keeps explicit process-stream-json for cron origin", async () => {
    const agent = mkAgent({ id: "psj-default", supervision: "process-stream-json" });
    const proc = await mgr.spawnAgent(agent, "cron");
    spawned.push(proc);
    expect(proc.supervision).toBe("process-stream-json");
  });

  // `claude -p --input-format=stream-json` parses every stdin line as JSON and
  // rejects anything else ("Error parsing streaming input line"). /bin/cat
  // echoes stdin back, so each echoed line is what the CLI would have parsed.
  const stdinLines = (captured: string) =>
    captured
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as { type: string; message: { role: string; content: string } });

  it("send_prompt_stream writes the prompt as one stream-json user message", async () => {
    const agent = mkAgent({ id: "psj-stream", supervision: "process-stream-json" });
    const proc = await mgr.spawnAgent(agent, "cron");
    spawned.push(proc);
    let captured = "";
    proc.onData((chunk) => {
      captured += chunk;
    });
    const prompt = 'line one\nline "two" <tag>';
    await proc.send_prompt_stream(prompt);
    await waitFor(() => captured.endsWith("\n"));
    expect(stdinLines(captured)).toEqual([
      { type: "user", message: { role: "user", content: prompt } },
    ]);
  });

  it("a bus prompt reaches a process-stream-json agent as a parseable user message", async () => {
    const bus = createBusCore({ eventLogAppend: (async () => ({})) as never, replyNudge: false });
    const busMgr = new SessionManager({
      commandOverride: "/bin/cat",
      argsOverride: [],
      busSocketPath: "/tmp/test-bus.sock",
      bus,
    });
    bus.setStreamPromptHandler(createPromptStreamHandler((id) => busMgr.getAgent(id)));
    const proc = await busMgr.spawnAgent(
      mkAgent({ id: "psj-bus", supervision: "process-stream-json" }),
      "cron",
    );
    try {
      let captured = "";
      proc.onData((chunk) => {
        captured += chunk;
      });
      await bus.sendPrompt({
        agent_id: "psj-bus",
        origin: "cron",
        origin_id: "job-1",
        user_id: "u1",
        text: "run the nightly report",
      });
      await waitFor(() => captured.endsWith("\n"));
      const lines = stdinLines(captured);
      expect(lines).toHaveLength(1);
      expect(lines[0].type).toBe("user");
      expect(lines[0].message.role).toBe("user");
      expect(lines[0].message.content).toMatch(
        /^<channel source="cron" chat_id="job-1"[^>]*>run the nightly report<\/channel>$/,
      );
    } finally {
      await busMgr.stop("psj-bus");
    }
  });

  it("slash commands are written to stdin (Probe 0.6 Q5)", async () => {
    const agent = mkAgent({ id: "psj-slash", supervision: "process-stream-json" });
    const proc = await mgr.spawnAgent(agent, "cron");
    spawned.push(proc);
    let captured = "";
    proc.onData((chunk) => {
      captured += chunk;
    });
    await proc.send_slash("compact");
    await waitFor(() => captured.endsWith("\n"));
    expect(stdinLines(captured)).toEqual([
      { type: "user", message: { role: "user", content: "/compact" } },
    ]);
  });

  it("stop() ends the agent through /quit, not the 2 s SIGTERM fallback", async () => {
    // `-p` refuses "/quit" and keeps running; /bin/cat, like the CLI, exits on EOF.
    const agent = mkAgent({ id: "psj-quit", supervision: "process-stream-json" });
    const proc = await mgr.spawnAgent(agent, "cron");
    spawned.push(proc);
    let exitCode: number | undefined;
    proc.onExit((code) => {
      exitCode = code;
    });
    const started = Date.now();
    await mgr.stop(agent.id);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(exitCode).toBe(0);
  });

  it("propagates CCAW_AGENT_ID and CCAW_BUS_SOCK to child env", async () => {
    // Use `/usr/bin/env` (no args) to introspect the child env.
    // #304: `env` alone exits before `onData` below is attached, so on a
    // loaded runner the dump was already gone (flaky in CI). The child now
    // waits for a line on stdin; the test attaches its listener, THEN says go.
    const localMgr = new SessionManager({
      commandOverride: "/bin/sh",
      argsOverride: ["-c", "read x; /usr/bin/env"],
      busSocketPath: "/tmp/test-bus-env.sock",
    });
    const agent = mkAgent({ id: "psj-env-prop", supervision: "process-stream-json" });
    const proc = await localMgr.spawnAgent(agent, "cron");
    let captured = "";
    proc.onData((chunk) => {
      captured += chunk;
    });
    await proc.send_slash("go");
    // `env` exits immediately after dumping the environment.
    await waitForExit(proc, 5000);
    expect(captured).toContain("CCAW_AGENT_ID=psj-env-prop");
    expect(captured).toContain("CCAW_BUS_SOCK=/tmp/test-bus-env.sock");
  });

  it("stop() emits onExit AFTER process exit, not before (Spike 0.5)", async () => {
    const agent = mkAgent({ id: "psj-stop-order", supervision: "process-stream-json" });
    const proc = await mgr.spawnAgent(agent, "cron");
    spawned.push(proc);

    const events: string[] = [];
    proc.onExit(() => events.push("exit"));

    // Track the order: stop() must observe process exit before resolving.
    const stopPromise = mgr.stop("psj-stop-order").then(() => {
      events.push("stop-resolved");
    });
    await stopPromise;
    // Allow the exit handler to fire if it hasn't already.
    await waitFor(() => events.includes("exit"), 5000);
    // `exit` must be observed at or before stop-resolved.
    const exitIdx = events.indexOf("exit");
    const stopIdx = events.indexOf("stop-resolved");
    expect(exitIdx).toBeGreaterThanOrEqual(0);
    expect(stopIdx).toBeGreaterThanOrEqual(0);
    expect(exitIdx).toBeLessThanOrEqual(stopIdx);
  }, 10000);

  it("stop() waits for the exit of a child that outlives /quit and dies a while after SIGTERM", async () => {
    // Ignores stdin (so /quit and EOF do nothing) and takes a second to die after SIGTERM: the
    // 2 s fallback's SIGTERM is sent, but the exit event comes later. Only a PTY agent is retired
    // through the OS's word at that point; a plain child is finalised from its exit event.
    const slowMgr = new SessionManager({
      commandOverride: "/bin/sh",
      argsOverride: ["-c", 'trap "sleep 1; exit 0" TERM; while :; do sleep 0.1; done'],
      busSocketPath: "/tmp/test-bus-slow.sock",
    });
    const agent = mkAgent({ id: "psj-slow-term", supervision: "process-stream-json" });
    const proc = await slowMgr.spawnAgent(agent, "cron");
    const events: string[] = [];
    proc.onExit(() => events.push("exit"));
    await slowMgr.stop(agent.id);
    events.push("stop-resolved");
    expect(events).toEqual(["exit", "stop-resolved"]);
  }, 10000);
});

/* ───────────────────────────────────────────────────────────────────── */
/* Registry + restart                                                    */
/* ───────────────────────────────────────────────────────────────────── */

describe("SessionManager registry + restart", () => {
  let mgr: SessionManager;
  const spawned: AgentProcess[] = [];

  beforeEach(() => {
    mgr = new SessionManager({
      commandOverride: "/bin/cat",
      argsOverride: [],
      busSocketPath: "/tmp/test-bus.sock",
    });
  });

  afterEach(async () => {
    for (const p of spawned) {
      try {
        await mgr.stop(p.agent_id);
      } catch {
        /* ignore */
      }
    }
    spawned.length = 0;
  });

  it("rejects double-spawn of the same agent id", async () => {
    const agent = mkAgent({ id: "dup" });
    const a = await mgr.spawnAgent(agent, "cron");
    spawned.push(a);
    await expect(mgr.spawnAgent(agent, "cron")).rejects.toThrow(/already spawned/);
  });

  it("health() reports alive=true while the proc is running", async () => {
    const agent = mkAgent({ id: "health-alive" });
    const proc = await mgr.spawnAgent(agent, "cron");
    spawned.push(proc);
    const h = mgr.health();
    const entry = h["health-alive"];
    expect(entry).toBeDefined();
    expect(entry?.alive).toBe(true);
    // jsonl_recent is stubbed to true in Sprint 1
    expect(entry?.jsonl_recent).toBe(true);
  });

  it("restart() preserves the agent slot", async () => {
    const agent = mkAgent({ id: "restart-me" });
    const a = await mgr.spawnAgent(agent, "cron");
    const oldPid = a.pid;
    const b = await mgr.restart("restart-me");
    spawned.push(b);
    expect(b.agent_id).toBe("restart-me");
    expect(b.pid).not.toBe(oldPid);
    expect(mgr._list()).toContain("restart-me");
  }, 15000);

  it("rejects restart of unknown agent", async () => {
    await expect(mgr.restart("nope")).rejects.toThrow(/unknown agent/);
  });
});

/* ───────────────────────────────────────────────────────────────────── */
/* restart() respawn primitive — fresh session, post-mortem, rate-limit   */
/* (shared mechanism behind rotation + the two wedge triggers)            */
/* ───────────────────────────────────────────────────────────────────── */

describe("restart() respawn primitive", () => {
  if (!IS_UNIX) {
    it.skip("skipped on non-Unix (no bun-pty)", () => {});
    return;
  }

  const tmpDirs: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  function mkTmp(prefix: string): string {
    const d = mkdtempSync(join(tmpdir(), prefix));
    tmpDirs.push(d);
    return d;
  }

  afterEach(async () => {
    for (const fn of cleanups) {
      try {
        await fn();
      } catch {
        /* ignore */
      }
    }
    cleanups.length = 0;
    for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  it("respawns the live PTY and mints a fresh session id", async () => {
    const persisted: Array<[string, string]> = [];
    const mgr = new SessionManager({
      commandOverride: "/bin/cat",
      argsOverride: [],
      busSocketPath: "/tmp/test-bus.sock",
      postMortemDir: mkTmp("ccaw-pm-"),
      persistRotatedSessionId: async (id, sid) => {
        persisted.push([id, sid]);
      },
    });
    cleanups.push(() => mgr.stop("respawn-1"));

    const agent = mkAgent({ id: "respawn-1" });
    const oldSession = agent.session_id;
    const a = await mgr.spawnAgent(agent, "cron");
    const b = await mgr.restart("respawn-1", { reason: "rotation" });

    expect(b.agent_id).toBe("respawn-1");
    expect(b.pid).not.toBe(a.pid); // a genuinely new process
    expect(mgr._list()).toContain("respawn-1");
    // Fresh session id minted + persisted + reflected on the live record.
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.[0]).toBe("respawn-1");
    expect(persisted[0]?.[1]).not.toBe(oldSession);
    expect(agent.session_id).toBe(persisted[0]?.[1]);
  }, 15000);

  it("freshSession:false recycles the process without rotating the id", async () => {
    const persisted: Array<[string, string]> = [];
    const mgr = new SessionManager({
      commandOverride: "/bin/cat",
      argsOverride: [],
      busSocketPath: "/tmp/test-bus.sock",
      postMortemDir: mkTmp("ccaw-pm-"),
      persistRotatedSessionId: async (id, sid) => {
        persisted.push([id, sid]);
      },
    });
    cleanups.push(() => mgr.stop("recycle-1"));

    const agent = mkAgent({ id: "recycle-1" });
    const oldSession = agent.session_id;
    const a = await mgr.spawnAgent(agent, "cron");
    const b = await mgr.restart("recycle-1", { freshSession: false });

    expect(b.pid).not.toBe(a.pid);
    expect(persisted).toHaveLength(0); // no mint
    expect(agent.session_id).toBe(oldSession); // same transcript
  }, 15000);

  it("writes a post-mortem (cwd, jsonl tail, receipt) before the restart", async () => {
    const pmDir = mkTmp("ccaw-pm-");
    const projectsDir = mkTmp("ccaw-proj-");
    const agent = mkAgent({ id: "pm-1" });
    const origSession = agent.session_id;

    // Seed the dying session's JSONL so the tail is non-empty. The encoding
    // must match what `resolveAgentCwd` (realpath) feeds the tailer.
    const enc = encodeCwdForProjectsDir(realpathSync(agent.cwd));
    mkdirSync(join(projectsDir, enc), { recursive: true });
    writeFileSync(join(projectsDir, enc, `${origSession}.jsonl`), "L1\nL2\nL3\n");

    const mgr = new SessionManager({
      commandOverride: "/bin/cat",
      argsOverride: [],
      busSocketPath: "/tmp/test-bus.sock",
      postMortemDir: pmDir,
      postMortemProjectsDir: projectsDir,
      persistRotatedSessionId: async () => {},
    });
    cleanups.push(() => mgr.stop("pm-1"));

    await mgr.spawnAgent(agent, "cron");
    const receipt: ReceiptRecord = {
      message_id: "tg-42",
      received_at: "2026-06-04T00:00:00.000Z",
      agent_id: "pm-1",
      final_state: "wedged_prompt",
    };
    await mgr.restart("pm-1", { reason: "wedge-no-turn", receipt });

    const files = readdirSync(pmDir).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(1);
    const pm = JSON.parse(readFileSync(join(pmDir, files[0] as string), "utf8"));
    expect(pm.agent_id).toBe("pm-1");
    expect(pm.reason).toBe("wedge-no-turn");
    // Captured BEFORE the fresh-session mint → the dying session's id.
    expect(pm.session_id).toBe(origSession);
    expect(pm.jsonl_tail).toEqual(["L1", "L2", "L3"]);
    expect(pm.receipt.final_state).toBe("wedged_prompt");
  }, 15000);

  it("refuses a 4th restart within the hour and logs CRITICAL, recovers after the window", async () => {
    let clock = 1_000_000;
    const errors: string[] = [];
    const mgr = new SessionManager({
      commandOverride: "/bin/cat",
      argsOverride: [],
      busSocketPath: "/tmp/test-bus.sock",
      postMortemDir: mkTmp("ccaw-pm-"),
      persistRotatedSessionId: async () => {},
      now: () => clock,
      logger: {
        warn() {},
        info() {},
        error(msg?: unknown) {
          errors.push(String(msg));
        },
      },
    });
    cleanups.push(() => mgr.stop("rl-1"));

    const agent = mkAgent({ id: "rl-1" });
    await mgr.spawnAgent(agent, "cron");

    // 3 restarts inside the window are allowed.
    for (let i = 0; i < 3; i++) {
      clock += 1000;
      await mgr.restart("rl-1");
    }
    // The 4th trips the rate-limit: throws + CRITICAL, no respawn.
    clock += 1000;
    await expect(mgr.restart("rl-1")).rejects.toThrow(/rate limit/);
    expect(errors.some((e) => e.includes("CRITICAL"))).toBe(true);
    // The refused attempt must leave the agent still registered (we never
    // stopped it — the gate fires before any teardown).
    expect(mgr._list()).toContain("rl-1");

    // Past the 1h window the history prunes and restart works again.
    clock += 60 * 60 * 1000 + 1;
    const recovered = await mgr.restart("rl-1");
    expect(recovered.agent_id).toBe("rl-1");
  }, 30000);

  it("reason='rotation' bypasses the crash-loop budget", async () => {
    const clock = 2_000_000;
    const mgr = new SessionManager({
      commandOverride: "/bin/cat",
      argsOverride: [],
      busSocketPath: "/tmp/test-bus.sock",
      postMortemDir: mkTmp("ccaw-pm-"),
      persistRotatedSessionId: async () => {},
      now: () => clock, // frozen — every restart shares one window
    });
    cleanups.push(() => mgr.stop("rot-budget"));

    const agent = mkAgent({ id: "rot-budget" });
    await mgr.spawnAgent(agent, "cron");

    // Far more than MAX_RESTARTS_PER_WINDOW rotations in one frozen window:
    // rotation has its own backpressure, so it never trips the gate.
    for (let i = 0; i < 6; i++) {
      const r = await mgr.restart("rot-budget", { reason: "rotation" });
      expect(r.agent_id).toBe("rot-budget");
    }
    expect(mgr._list()).toContain("rot-budget");

    // ...and the bypass didn't consume budget: a failure-driven restart still
    // gets its full allowance right after the rotation burst.
    for (let i = 0; i < 3; i++) {
      await mgr.restart("rot-budget", { reason: "wedge" });
    }
    await expect(mgr.restart("rot-budget", { reason: "wedge" })).rejects.toThrow(/rate limit/);
  }, 30000);

  it("serializes concurrent restart() of the same agent (coalesces, counts once)", async () => {
    let clock = 3_000_000;
    let persistCount = 0;
    const mgr = new SessionManager({
      commandOverride: "/bin/cat",
      argsOverride: [],
      busSocketPath: "/tmp/test-bus.sock",
      postMortemDir: mkTmp("ccaw-pm-"),
      persistRotatedSessionId: async () => {
        persistCount++;
      },
      now: () => clock,
    });
    cleanups.push(() => mgr.stop("concur-1"));

    const agent = mkAgent({ id: "concur-1" });
    await mgr.spawnAgent(agent, "cron");

    // Two overlapping restarts fired in the same tick: the second must
    // coalesce onto the first's in-flight promise — same process back, a
    // single mint, and a single budget entry (no undercount, no
    // `already spawned` throw from the loser).
    const [a, b] = await Promise.all([
      mgr.restart("concur-1", { reason: "wedge" }),
      mgr.restart("concur-1", { reason: "wedge" }),
    ]);
    expect(a.pid).toBe(b.pid); // coalesced — one respawn, not two
    expect(persistCount).toBe(1); // single fresh-session mint
    expect(mgr._list()).toContain("concur-1");

    // Exactly one slot of budget was consumed: two more wedge restarts are
    // allowed, the third (4th overall) trips the gate.
    clock += 1000;
    await mgr.restart("concur-1", { reason: "wedge" });
    clock += 1000;
    await mgr.restart("concur-1", { reason: "wedge" });
    clock += 1000;
    await expect(mgr.restart("concur-1", { reason: "wedge" })).rejects.toThrow(/rate limit/);
  }, 30000);

  it("persist failure before stop() leaves the agent live and restartable", async () => {
    let failNext = true;
    const mgr = new SessionManager({
      commandOverride: "/bin/cat",
      argsOverride: [],
      busSocketPath: "/tmp/test-bus.sock",
      postMortemDir: mkTmp("ccaw-pm-"),
      persistRotatedSessionId: async () => {
        if (failNext) throw new Error("EROFS: read-only file system");
      },
    });
    cleanups.push(() => mgr.stop("persist-fail"));

    const agent = mkAgent({ id: "persist-fail" });
    const a = await mgr.spawnAgent(agent, "cron");

    // Persist throws BEFORE stop() — the restart rejects but the live process
    // is untouched and the agent is still registered (no strand-down).
    await expect(mgr.restart("persist-fail", { reason: "wedge" })).rejects.toThrow(/EROFS/);
    // Still registered → not stranded down; recovery through restart() is possible.
    expect(mgr._list()).toContain("persist-fail");

    // Recovery path through restart() works once persistence is healthy again.
    failNext = false;
    const b = await mgr.restart("persist-fail", { reason: "wedge" });
    expect(b.agent_id).toBe("persist-fail");
    expect(b.pid).not.toBe(a.pid);
  }, 15000);
});

/* ───────────────────────────────────────────────────────────────────── */
/* Path-length validation (Spike 0.3, UDS_PATH_MAX_BYTES)                */
/* ───────────────────────────────────────────────────────────────────── */

describe("bus socket path validation", () => {
  it("rejects bus socket paths over the 96-byte cap", async () => {
    const tooLong = `/tmp/${"x".repeat(120)}.sock`;
    const mgr = new SessionManager({
      commandOverride: "/bin/cat",
      argsOverride: [],
      busSocketPath: tooLong,
    });
    const agent = mkAgent({ id: "path-too-long" });
    await expect(mgr.spawnAgent(agent, "cron")).rejects.toThrow(/96-byte cap/);
  });
});

/* ───────────────────────────────────────────────────────────────────── */
/* Session-id collision rotation                                         */
/* ───────────────────────────────────────────────────────────────────── */

describe("session-id collision rotation", () => {
  // Detect: spawn /bin/sh with a small script that mimics claude's
  // "Session ID X is already in use" error on the FIRST spawn (when the
  // injected ENV says STALE_ID==agent.session_id), then exits 1.
  // On subsequent spawns (a fresh UUID from rotation) the script
  // succeeds and stays alive so the manager hands back a normal handle.
  //
  // No real `claude` involvement — we just need to drive the same
  // (data-chunk + non-zero exit) contract the detector listens for.
  if (!IS_UNIX) return;

  it("rotates the session id and respawns once when claude rejects it as in-use", async () => {
    // Counter-driven stand-in: first invocation exits 1 with the
    // session-collision marker, subsequent invocations sleep so the
    // manager sees a healthy process past the detection window.
    const STALE = "00000000-0000-0000-0000-000000000bad";
    const counterFile = `/tmp/test-bus-rotate-${process.pid}.cnt`;
    rmSync(counterFile, { force: true });
    const script = `
      n=$(cat "${counterFile}" 2>/dev/null || echo 0)
      n=$((n+1))
      echo "$n" > "${counterFile}"
      if [ "$n" = "1" ]; then
        echo "Error: Session ID ${STALE} is already in use."
        exit 1
      fi
      sleep 60
    `;
    const persisted: Array<{ agentId: string; sessionId: string }> = [];
    const mgr = new SessionManager({
      commandOverride: "/bin/sh",
      argsOverride: ["-c", script],
      busSocketPath: "/tmp/test-bus-rotate.sock",
      sessionCollisionDetectMs: 500,
      persistRotatedSessionId: async (agentId, sessionId) => {
        persisted.push({ agentId, sessionId });
      },
      logger: { warn: () => {}, info: () => {}, error: () => {} },
    });
    const agent = mkAgent({ id: "rot-test", session_id: STALE });
    const proc = await mgr.spawnAgent(agent, "cron");
    expect(proc).toBeDefined();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]?.agentId).toBe("rot-test");
    expect(persisted[0]?.sessionId).not.toBe(STALE);
    expect(persisted[0]?.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(agent.session_id).toBe(persisted[0]?.sessionId);
    await mgr.stop("rot-test");
    rmSync(counterFile, { force: true });
  });

  it("gives up after one retry if the collision persists", async () => {
    const warned: string[] = [];
    // Always-fail-with-marker stand-in.
    const STALE = "11111111-1111-1111-1111-111111111bad";
    const mgr = new SessionManager({
      commandOverride: "/bin/sh",
      argsOverride: [
        "-c",
        // Pattern must match the detector regex
        // (`Session ID [0-9a-fA-F-]{8,} is already in use`).
        `echo "Error: Session ID 99999999-9999-9999-9999-999999999bad is already in use."; exit 1`,
      ],
      busSocketPath: "/tmp/test-bus-rotate.sock",
      // 2000ms, not 300ms. An UPPER BOUND, not a fixed wait, FOR A STAND-IN
      // THAT EXITS WITHIN IT — the sibling at the top of this describe keeps
      // 500ms deliberately, because its retry stand-in `sleep 60`s and so
      // burns the whole window; do not "fix the inconsistency" by raising it.
      // `detectSessionIdCollision` resolves on `proc.onExit` — at once when
      // the exit is clean or the marker is already seen, after a short drain
      // (250ms, #326) when a non-zero exit arrives ahead of its own marker.
      // Observed: at 300ms these tests flaked under the CPU contention of
      // concurrently running test files; at 2000ms they passed 10/10 in
      // isolation and across repeated full-suite runs. The remaining flake
      // was the marker/exit ordering, closed in #326 (drain + output tail).
      sessionCollisionDetectMs: 2000,
      persistRotatedSessionId: async () => {},
      logger: {
        warn: (...a: unknown[]) => warned.push(a.map(String).join(" ")),
        info: () => {},
        error: () => {},
      },
    });
    const agent = mkAgent({ id: "rot-loop", session_id: STALE });
    await expect(mgr.spawnAgent(agent, "cron")).rejects.toThrow(
      /collision persisted after rotation/,
    );
    // Issue #393: both collision exits are logged, and the verdict tells the
    // first (retried) from the second (given up on) — `retry` is per spawn.
    // The line is written once the detector has spoken (#326), so poll.
    const exitLines = () =>
      warned.filter((l) => l.includes("agent=rot-loop") && l.includes("exited outside stop()"));
    await waitFor(() => exitLines().length === 2);
    const exits = exitLines();
    expect(exits).toHaveLength(2);
    expect(exits[0]).toContain("retried with a fresh id");
    expect(exits[1]).toContain("collision persisted after rotation");
  });

  it("does NOT rotate on non-collision exit-1 (no marker in output)", async () => {
    // Crash without the marker — manager must NOT rotate, treats it as
    // a normal spawn that handed back a process which then exited.
    const persisted: Array<{ agentId: string; sessionId: string }> = [];
    const STALE = "22222222-2222-2222-2222-222222222bad";
    const mgr = new SessionManager({
      commandOverride: "/bin/sh",
      argsOverride: ["-c", "echo unrelated boot error; exit 1"],
      busSocketPath: "/tmp/test-bus-rotate.sock",
      // 2000ms, not 300ms. An UPPER BOUND, not a fixed wait, FOR A STAND-IN
      // THAT EXITS WITHIN IT — the sibling at the top of this describe keeps
      // 500ms deliberately, because its retry stand-in `sleep 60`s and so
      // burns the whole window; do not "fix the inconsistency" by raising it.
      // `detectSessionIdCollision` resolves on `proc.onExit` — at once when
      // the exit is clean or the marker is already seen, after a short drain
      // (250ms, #326) when a non-zero exit arrives ahead of its own marker.
      // Observed: at 300ms these tests flaked under the CPU contention of
      // concurrently running test files; at 2000ms they passed 10/10 in
      // isolation and across repeated full-suite runs. The remaining flake
      // was the marker/exit ordering, closed in #326 (drain + output tail).
      sessionCollisionDetectMs: 2000,
      persistRotatedSessionId: async (agentId, sessionId) => {
        persisted.push({ agentId, sessionId });
      },
      logger: { warn: () => {}, info: () => {}, error: () => {} },
    });
    const agent = mkAgent({ id: "rot-other", session_id: STALE });
    const proc = await mgr.spawnAgent(agent, "cron");
    expect(proc).toBeDefined();
    expect(persisted).toHaveLength(0);
    expect(agent.session_id).toBe(STALE);
  });

  it("releases the registry slot when the proc exits during the detection window for a non-collision reason (Codex P1 on #135)", async () => {
    // Regression for the race Codex flagged: process exits within the
    // detection window for a NON-collision reason (auth fail, missing
    // config, claude crash). If `proc.onExit` cleanup wasn't attached
    // BEFORE the await, the dead entry stays in `this.agents` and the
    // next spawn for the same agent throws "already spawned".
    const STALE = "33333333-3333-3333-3333-333333333bad";
    const mgr = new SessionManager({
      commandOverride: "/bin/sh",
      // Exit fast with no marker — simulates a non-collision crash
      // inside the detection window.
      argsOverride: ["-c", "echo non-collision crash; exit 1"],
      busSocketPath: "/tmp/test-bus-rotate.sock",
      // 2000ms, not 300ms. An UPPER BOUND, not a fixed wait, FOR A STAND-IN
      // THAT EXITS WITHIN IT — the sibling at the top of this describe keeps
      // 500ms deliberately, because its retry stand-in `sleep 60`s and so
      // burns the whole window; do not "fix the inconsistency" by raising it.
      // `detectSessionIdCollision` resolves on `proc.onExit` — at once when
      // the exit is clean or the marker is already seen, after a short drain
      // (250ms, #326) when a non-zero exit arrives ahead of its own marker.
      // Observed: at 300ms these tests flaked under the CPU contention of
      // concurrently running test files; at 2000ms they passed 10/10 in
      // isolation and across repeated full-suite runs. The remaining flake
      // was the marker/exit ordering, closed in #326 (drain + output tail).
      sessionCollisionDetectMs: 2000,
      logger: { warn: () => {}, info: () => {}, error: () => {} },
    });
    const agent = mkAgent({ id: "rot-race", session_id: STALE });
    // First spawn returns the (now-exited) proc — the manager should
    // have cleaned up its registry slot via onExit, so a second call
    // is allowed.
    const proc1 = await mgr.spawnAgent(agent, "cron");
    expect(proc1).toBeDefined();
    // Tiny yield so any pending onExit microtasks settle.
    await new Promise((r) => setTimeout(r, 50));
    // If the registry slot wasn't released, the second spawn throws.
    const proc2 = await mgr.spawnAgent(agent, "cron");
    expect(proc2).toBeDefined();
    await new Promise((r) => setTimeout(r, 50));
  });
});

async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("waitUntil timed out");
}

describe("JSONL tailer wiring (issue #215)", () => {
  if (!IS_UNIX) {
    it.skip("skipped on non-Unix (no bun-pty)", () => {});
    return;
  }

  const SID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  let tempRoot: string;
  let projectsDir: string;
  let agentCwd: string;
  let sessionPath: string;
  let bus: BusCore;
  let mgr: SessionManager;
  const spawned: string[] = [];

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "ccaw-tailer-wire-"));
    projectsDir = join(tempRoot, "projects");
    agentCwd = mkdtempSync(join(tmpdir(), "ccaw-tailer-cwd-"));
    const enc = encodeCwdForProjectsDir(realpathSync(agentCwd));
    mkdirSync(join(projectsDir, enc), { recursive: true });
    sessionPath = join(projectsDir, enc, `${SID}.jsonl`);
    // replyNudge:false: this suite proves the synthesis runtime wiring; the
    // nudge-first path (#215/#240) is exercised in core.test.ts. With the nudge
    // on, a turn_end would inject a reminder to /bin/cat (which never replies)
    // instead of synthesizing, so the wiring assertion must target the fallback.
    bus = createBusCore({
      eventLogAppend: (async () => ({})) as never,
      replyNudge: false,
    });
    mgr = new SessionManager({
      commandOverride: "/bin/cat",
      argsOverride: [],
      busSocketPath: "/tmp/test-bus.sock",
      sessionCollisionDetectMs: 0,
      bus,
      projectsDir,
    });
  });

  afterEach(async () => {
    for (const id of spawned) {
      try {
        await mgr.stop(id);
      } catch {
        /* ignore */
      }
    }
    spawned.length = 0;
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it("synthesizes a reply from a real turn_end JSONL line (proves the runtime wiring)", async () => {
    const replies: { text: string; origin?: string }[] = [];
    bus.subscribe({ agent_id: "wired-agent", topics: ["response.text"] }, (e) => {
      const p = e.payload as { text?: string; intent?: string; origin?: string };
      if (p?.intent === "final") replies.push({ text: p.text ?? "", origin: p.origin });
    });

    const agent = mkAgent({ id: "wired-agent", cwd: agentCwd, session_id: SID });
    const proc = await mgr.spawnAgent(agent, "telegram");
    spawned.push(agent.id);
    expect(proc.agent_id).toBe("wired-agent");

    // A prompt is in flight: origin recorded, reply not yet seen.
    await bus.sendPrompt({
      agent_id: "wired-agent",
      origin: "telegram",
      origin_id: "tg-1",
      user_id: "u1",
      text: "allo",
    });

    // The agent ends its turn with final text but never calls `reply`
    // (issue #215). claude appends the line to the live session JSONL.
    await writeFile(
      sessionPath,
      `${JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          id: "msg1",
          content: [{ type: "text", text: "Allo Simon!" }],
          stop_reason: "end_turn",
        },
        timestamp: new Date().toISOString(),
        sessionId: SID,
      })}\n`,
    );

    await waitUntil(() => replies.length > 0, 2500);
    expect(replies[0].text).toBe("Allo Simon!");
    expect(replies[0].origin).toBe("telegram");
  });

  it("announces the tailer generation to the bus BEFORE the record goes live, with the number the tailer carries (#412 item 1)", async () => {
    // From `agents.set` on, the bus resolves this proc as the delivery target
    // and the collision wait takes 2 s on a healthy spawn: the announce must
    // already have happened, or a prompt typed in that window is tagged with
    // the generation being replaced.
    const calls: Array<{ agent: string; generation: number; recordLive: boolean }> = [];
    const b = bus as unknown as { noteSpawnedGeneration?: (a: string, g: number) => void };
    const original = b.noteSpawnedGeneration?.bind(bus);
    b.noteSpawnedGeneration = (a: string, g: number) => {
      calls.push({ agent: a, generation: g, recordLive: mgr.getAgent(a) !== undefined });
      original?.(a, g);
    };
    try {
      const agent = mkAgent({ id: "gen-agent", cwd: agentCwd, session_id: SID });
      await mgr.spawnAgent(agent, "telegram");
      spawned.push(agent.id);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual({ agent: "gen-agent", generation: 1, recordLive: false });
      const record = (
        mgr as unknown as { agents: Map<string, { tailer?: { generation?: number } }> }
      ).agents.get("gen-agent");
      // the tailer built for this process carries the announced number
      expect(record?.tailer?.generation).toBe(1);
    } finally {
      if (original) b.noteSpawnedGeneration = original;
    }
  });

  it("spawns cleanly when no bus is configured (tailer wiring is opt-in)", async () => {
    const noBus = new SessionManager({
      commandOverride: "/bin/cat",
      argsOverride: [],
      busSocketPath: "/tmp/test-bus.sock",
      sessionCollisionDetectMs: 0,
      projectsDir,
    });
    const agent = mkAgent({ id: "nobus-agent", cwd: agentCwd, session_id: SID });
    const proc = await noBus.spawnAgent(agent, "telegram");
    expect(proc.agent_id).toBe("nobus-agent");
    await noBus.stop(agent.id);
  });
});

/* ───────────────────────────────────────────────────────────────────── */
/* Issue #393 — an exit the daemon did not ask for is logged             */
/* ───────────────────────────────────────────────────────────────────── */

describe("exit outside stop() is logged with code, uptime and the last output (issue #393)", () => {
  let pmDir: string;
  let warned: string[];
  const origWarn = console.warn;

  beforeEach(() => {
    pmDir = mkdtempSync(join(tmpdir(), "ccaw-pm-"));
    warned = [];
    console.warn = (...args: unknown[]) => {
      warned.push(args.map(String).join(" "));
    };
  });

  afterEach(() => {
    console.warn = origWarn;
    rmSync(pmDir, { recursive: true, force: true });
  });

  function mgrRunning(script: string): SessionManager {
    return new SessionManager({
      commandOverride: "/bin/sh",
      argsOverride: ["-c", script],
      busSocketPath: "/tmp/test-bus.sock",
      persistRotatedSessionId: async () => {},
      postMortemDir: pmDir,
    });
  }

  it("a process that dies on its own is reported: agent id, exit code, uptime, boot-failure flag, screen tail", async () => {
    // #390: claude printed its startup screen and went away; before #393 the
    // registry was cleaned up and nothing was written anywhere.
    const mgr = mgrRunning("echo 'Select login method:'; echo '1. Claude account'; exit 3");
    const agent = mkAgent({ id: "dies-at-boot" });
    const proc = await mgr.spawnAgent(agent, "discord");
    await waitForExit(proc);
    await waitFor(() => warned.some((l) => l.includes("[bus-session] agent=dies-at-boot")));
    const line = warned.find((l) => l.includes("[bus-session] agent=dies-at-boot")) ?? "";
    expect(line).toContain("exited outside stop()");
    expect(line).toContain("code=3");
    expect(line).toMatch(/uptime=\d+\.\d+s/);
    expect(line).toContain("startup failure");
    expect(line).toContain("Select login method");
    expect(line).toContain("1. Claude account");
    expect(mgr.getAgent(agent.id)).toBeUndefined();
  });

  it("an exit that stop() asked for stays quiet", async () => {
    const mgr = mgrRunning("cat");
    const agent = mkAgent({ id: "stopped-on-purpose" });
    const proc = await mgr.spawnAgent(agent, "discord");
    const exited = waitForExit(proc, 6000);
    await mgr.stop(agent.id);
    await exited;
    await new Promise((r) => setTimeout(r, 50));
    expect(warned.filter((l) => l.includes("[bus-session] agent=stopped-on-purpose"))).toEqual([]);
  });
});

describe("respawn after an exit outside stop()", () => {
  let pmDir: string;
  let warned: string[];
  let errored: string[];
  const origWarn = console.warn;
  const origError = console.error;

  beforeEach(() => {
    pmDir = mkdtempSync(join(tmpdir(), "ccaw-respawn-"));
    warned = [];
    errored = [];
    console.warn = (...args: unknown[]) => {
      warned.push(args.map(String).join(" "));
    };
    console.error = (...args: unknown[]) => {
      errored.push(args.map(String).join(" "));
    };
  });

  afterEach(() => {
    console.warn = origWarn;
    console.error = origError;
    rmSync(pmDir, { recursive: true, force: true });
  });

  function mgrRunning(script: string, respawn = true): SessionManager {
    return new SessionManager({
      commandOverride: "/bin/sh",
      argsOverride: ["-c", script],
      busSocketPath: "/tmp/test-bus.sock",
      persistRotatedSessionId: async () => {},
      postMortemDir: pmDir,
      respawnOnUnexpectedExit: respawn,
      unexpectedExitRespawnDelayMs: 0,
    });
  }

  const starts = (f: string): number =>
    existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).length : 0;

  it("a crashed agent comes back, and a crash loop stops at the cap with a CRITICAL", async () => {
    const marker = join(pmDir, "starts");
    const mgr = mgrRunning(`echo x >> '${marker}'; sleep 0.3; exit 3`);
    const agent = mkAgent({ id: "crashy" });
    await mgr.spawnAgent(agent, "discord");
    // 1 spawn + 3 respawns (the cap), then the budget refuses the 4th.
    await waitFor(
      () => errored.some((l) => l.includes("agent=crashy") && l.includes("SUSPENDED")),
      15000,
    );
    expect(starts(marker)).toBe(4);
    expect(
      warned.filter((l) => l.includes("agent=crashy") && l.includes("respawning")),
    ).toHaveLength(3);
    await new Promise((r) => setTimeout(r, 600));
    expect(starts(marker)).toBe(4);
    expect(mgr.getAgent(agent.id)).toBeUndefined();
  }, 20000);

  it("a respawned agent is registered and alive again", async () => {
    const marker = join(pmDir, "starts");
    // First start dies, the second one stays up.
    const mgr = mgrRunning(
      `if [ -f '${marker}' ]; then echo y >> '${marker}'; exec cat; else echo x > '${marker}'; sleep 0.3; exit 1; fi`,
    );
    const agent = mkAgent({ id: "comes-back" });
    const first = await mgr.spawnAgent(agent, "discord");
    await waitForExit(first);
    await waitFor(() => starts(marker) === 2 && mgr.getAgent(agent.id) !== undefined, 10000);
    const second = mgr.getAgent(agent.id);
    expect(second).toBeDefined();
    expect(second?.pid).not.toBe(first.pid);
    await mgr.stop(agent.id);
  }, 15000);

  it("an executable missing at the respawn is a failed attempt, not a live agent (child mode)", async () => {
    const bin = join(pmDir, "agent.sh");
    const write = (body: string): void => {
      writeFileSync(bin, `#!/bin/sh\n${body}\n`);
      chmodSync(bin, 0o755);
    };
    write("sleep 0.3; exit 1");
    const mgr = new SessionManager({
      commandOverride: bin,
      argsOverride: [],
      busSocketPath: "/tmp/test-bus.sock",
      respawnOnUnexpectedExit: true,
      unexpectedExitRespawnDelayMs: 0,
      unexpectedExitRespawnRetryMs: 1500,
    });
    const agent = mkAgent({ id: "gone-bin", supervision: "process-stream-json" });
    const first = await mgr.spawnAgent(agent, "discord");
    rmSync(bin);
    await waitForExit(first);
    await waitFor(() => errored.some((l) => l.includes("trying again in 1.5s")), 5000);
    expect(mgr.getAgent(agent.id)).toBeUndefined();
    write("exec cat");
    await waitFor(() => mgr.getAgent(agent.id) !== undefined, 5000);
    expect(mgr.getAgent(agent.id)?.pid).toBeGreaterThan(0);
    await mgr.stop(agent.id);
  }, 15000);

  it("the tmux client's immediate exit is not a crash: no respawn", async () => {
    const calls = join(pmDir, "tmux-calls");
    writeFileSync(join(pmDir, "tmux"), `#!/bin/sh\necho x >> '${calls}'\nexit 0\n`);
    chmodSync(join(pmDir, "tmux"), 0o755);
    const origPath = process.env.PATH;
    process.env.PATH = `${pmDir}:${origPath}`;
    try {
      const mgr = mgrRunning("true");
      const proc = await mgr.spawnAgent(mkAgent({ id: "in-tmux", supervision: "tmux" }), "discord");
      await waitForExit(proc);
      await new Promise((r) => setTimeout(r, 600));
    } finally {
      process.env.PATH = origPath;
    }
    expect(starts(calls)).toBe(1);
    expect(warned.filter((l) => l.includes("respawning"))).toEqual([]);
    expect(errored).toEqual([]);
  });

  it("a respawn that collides twice and fails asks for ONE further respawn, not three", async () => {
    const marker = join(pmDir, "starts");
    const mgr = new SessionManager({
      commandOverride: "/bin/sh",
      argsOverride: [
        "-c",
        `echo x >> '${marker}'; echo "Error: Session ID 00000000-0000-4000-8000-000000000bad is already in use"; sleep 0.2; exit 1`,
      ],
      busSocketPath: "/tmp/test-bus.sock",
      persistRotatedSessionId: async () => {},
      sessionCollisionDetectMs: 1000,
      respawnOnUnexpectedExit: true,
      unexpectedExitRespawnDelayMs: 50,
      unexpectedExitRespawnRetryMs: 50,
    });
    await mgr.spawnAgent(mkAgent({ id: "collides" }), "discord").catch(() => {});
    await waitFor(() => errored.some((l) => l.includes("SUSPENDED")), 15000);
    await new Promise((r) => setTimeout(r, 500));
    expect(errored.filter((l) => l.includes("SUSPENDED"))).toHaveLength(1);
    expect(warned.filter((l) => l.includes("— respawning"))).toHaveLength(3);
  }, 20000);

  it("stop() does not trigger a respawn", async () => {
    const mgr = mgrRunning("cat");
    const agent = mkAgent({ id: "stopped" });
    await mgr.spawnAgent(agent, "discord");
    await mgr.stop(agent.id);
    await new Promise((r) => setTimeout(r, 500));
    expect(mgr.getAgent(agent.id)).toBeUndefined();
    expect(warned.filter((l) => l.includes("respawning"))).toEqual([]);
  });

  it("no respawn once suspended (daemon teardown) or when the option is off", async () => {
    for (const [id, respawn, suspend] of [
      ["suspended", true, true],
      ["opt-off", false, false],
    ] as const) {
      const marker = join(pmDir, `starts-${id}`);
      const mgr = mgrRunning(`echo x >> '${marker}'; sleep 0.2; exit 1`, respawn);
      if (suspend) mgr.suspendAutoRespawn();
      const proc = await mgr.spawnAgent(mkAgent({ id }), "discord");
      await waitForExit(proc);
      await new Promise((r) => setTimeout(r, 600));
      expect(starts(marker)).toBe(1);
      expect(mgr.getAgent(id)).toBeUndefined();
    }
  });
});

// #326: the marker chunk and the exit ride two independent PTY channels; the
// exit may arrive first. These drive the detector with a scripted stand-in so
// the ordering is chosen, not left to the scheduler.
describe("detectSessionIdCollision — exit ahead of its own output (#326)", () => {
  function scripted(opts: { tail?: string; replayExit?: number } = {}) {
    const data: Array<(c: string) => void> = [];
    const exit: Array<(code: number) => void> = [];
    return {
      proc: {
        onData: (h: (c: string) => void) => {
          data.push(h);
        },
        onExit: (h: (code: number) => void) => {
          exit.push(h);
          // #393: a past exit is replayed synchronously at registration.
          if (opts.replayExit !== undefined) h(opts.replayExit);
        },
        recentOutputTail: opts.tail === undefined ? undefined : () => opts.tail as string,
      },
      emitData: (c: string) => {
        for (const h of data) h(c);
      },
      emitExit: (code: number) => {
        for (const h of exit) h(code);
      },
    };
  }
  const MARKER = "Error: Session ID 99999999-9999-9999-9999-999999999bad is already in use.\n";
  // Timing is asserted through the DRAIN ARGUMENT, never the wall clock: a
  // verdict that comes back with a 10s drain still pending proves it was the
  // marker (or the exit) that resolved it, whatever the scheduler did.
  const NEVER = 10_000;
  const settled = (p: Promise<boolean>, ms = 1500) =>
    Promise.race([p, new Promise<"pending">((r) => setTimeout(() => r("pending"), ms))]);

  it("marker then non-zero exit → collision (the ordering the detector always handled)", async () => {
    const s = scripted();
    const verdict = detectSessionIdCollision(s.proc, 20_000, NEVER);
    s.emitData(MARKER);
    s.emitExit(1);
    expect(await settled(verdict)).toBe(true);
  });

  it("non-zero exit then the marker inside the drain → collision, resolved on the marker", async () => {
    const s = scripted();
    const verdict = detectSessionIdCollision(s.proc, 20_000, NEVER);
    s.emitExit(1);
    setTimeout(() => s.emitData(MARKER), 20);
    expect(await settled(verdict)).toBe(true);
  });

  it("non-zero exit with no marker at all → no collision once the drain ends", async () => {
    const s = scripted();
    const verdict = detectSessionIdCollision(s.proc, 20_000, 30);
    s.emitExit(1);
    expect(await settled(verdict)).toBe(false);
  });

  it("clean exit → no collision at once, even if a marker-like line follows", async () => {
    const s = scripted();
    const verdict = detectSessionIdCollision(s.proc, 20_000, NEVER);
    s.emitExit(0);
    s.emitData(MARKER);
    expect(await settled(verdict)).toBe(false);
  });

  it("the drain never outlives the detection window", async () => {
    const s = scripted();
    const verdict = detectSessionIdCollision(s.proc, 60, NEVER);
    setTimeout(() => s.emitExit(1), 10);
    expect(await settled(verdict)).toBe(false);
  });

  it("marker AND exit both delivered before attach: the process's tail carries the marker", async () => {
    // The loaded-host ordering: the child printed and died before the spawn
    // `await` resumed. `onData` cannot replay the chunk; `onExit` replays the
    // code; the tail is the only place the marker still exists.
    const s = scripted({ tail: `boot noise\n${MARKER}`, replayExit: 1 });
    expect(await settled(detectSessionIdCollision(s.proc, 20_000, NEVER))).toBe(true);
  });

  it("a replayed clean exit at attach resolves false immediately (no TDZ, no hang)", async () => {
    const s = scripted({ replayExit: 0 });
    expect(await settled(detectSessionIdCollision(s.proc, 20_000, NEVER))).toBe(false);
  });

  it("a replayed crash at attach with no marker anywhere → false after the drain", async () => {
    const s = scripted({ tail: "segfault\n", replayExit: 1 });
    expect(await settled(detectSessionIdCollision(s.proc, 20_000, 30))).toBe(false);
  });

  it("a marker split across two chunks after the exit still counts (rolling window, not per chunk)", async () => {
    const s = scripted();
    const verdict = detectSessionIdCollision(s.proc, 20_000, NEVER);
    s.emitExit(1);
    const cut = MARKER.indexOf("is already");
    s.emitData(MARKER.slice(0, cut));
    setTimeout(() => s.emitData(MARKER.slice(cut)), 10);
    expect(await settled(verdict)).toBe(true);
  });

  it("windowMs 0 short-circuits to false", async () => {
    const s = scripted();
    expect(await detectSessionIdCollision(s.proc, 0)).toBe(false);
  });
});

/* ───────────────────────────────────────────────────────────────────── */
/* Spawned executable (#573)                                             */
/* ───────────────────────────────────────────────────────────────────── */

describe("spawns the resolved claude executable (#573)", () => {
  if (!IS_UNIX) {
    it.skip("skipped on non-Unix (shell stand-ins)", () => {});
    return;
  }

  // On Windows the resolved executable is claude.exe: neither bun-pty nor
  // node's spawn can start the bare `claude` (a .cmd shim). The seam stands in
  // for the resolver, and a fake `claude` first on PATH catches a spawn of the
  // bare name — the real CLI is never launched, even on a host that has one.
  let dir: string;
  let pmDir: string;
  let savedPath: string | undefined;
  let mgr: SessionManager;
  const spawned: AgentProcess[] = [];

  const script = (name: string, marker: string) => {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\nread line\necho "${marker}:$line"\nexec cat\n`);
    chmodSync(file, 0o755);
    return file;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ccaw-573-"));
    pmDir = mkdtempSync(join(tmpdir(), "ccaw-pm-"));
    script("claude", "BARE_CLAUDE_573");
    _setClaudeExecutableForTests(script("resolved-claude", "RESOLVED_CLAUDE_573"));
    savedPath = process.env.PATH;
    process.env.PATH = `${dir}:${savedPath ?? ""}`;
    mgr = new SessionManager({
      argsOverride: [],
      busSocketPath: "/tmp/test-bus.sock",
      persistRotatedSessionId: async () => {},
      postMortemDir: pmDir,
    });
  });

  afterEach(async () => {
    for (const p of spawned) {
      try {
        await mgr.stop(p.agent_id);
      } catch {
        /* ignore */
      }
    }
    spawned.length = 0;
    _setClaudeExecutableForTests(null);
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
    rmSync(pmDir, { recursive: true, force: true });
  });

  for (const [mode, origin] of [
    ["pty-stdin", "discord"],
    ["process-stream-json", "cron"],
  ] as const) {
    it(`${mode} spawns claudeExecutable() when no commandOverride is given`, async () => {
      // Declared, not defaulted: PTY is the default for every origin here, so cron would
      // otherwise land on pty-stdin and never reach the process-stream-json spawn.
      const proc = await mgr.spawnAgent(
        mkAgent({ id: `exe-573-${origin}`, supervision: mode }),
        origin,
      );
      spawned.push(proc);
      expect(proc.supervision).toBe(mode);
      let received = "";
      proc.onData((chunk) => {
        received += chunk;
      });
      await proc.send_slash("compact");
      await waitFor(() => received.includes("_573:"), 3000).catch(() => {});
      expect(received).toContain("RESOLVED_CLAUDE_573:");
    });
  }
});
