/**
 * The daemon's agent comes back after its claude is killed from outside.
 *
 * Regression: `respawnOnUnexpectedExit` was turned on only in `mountBusRuntime`'s default manager,
 * and `start.ts` hands the mount a manager of its own, so the daemon ran with it OFF. A SIGTERM to
 * the agent's claude (or a crash) logged "exited outside stop()" and nothing else: no respawn, and
 * every later prompt went unanswered until the container restarted.
 *
 * This runs the production path as far as it can without a real claude: a real PTY (bun-pty), the
 * real /proc probe for the retirement, a real file ownership store, the real resume decision, and
 * a stand-in claude that writes its transcript, paints the idle footer and exits cleanly on SIGTERM.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeCwdForProjectsDir } from "../jsonl-line-types";
import { quarantineSession } from "../../runner/pty-quarantine";
import type { PtyProcess } from "../../runner/pty-process";
import { createDaemonSessionManager } from "../runtime-mount";
import type { SessionManager } from "../session-manager";
import {
  createFileOwnershipStore,
  createSystemProbe,
  type ProcessProbe,
} from "../session-ownership";
import type { AgentConfig } from "../types";

/** A stand-in for the claude CLI. Paths are baked in, so nothing is read from the environment. */
function writeFakeClaude(path: string, transcriptDir: string, startsFile: string): void {
  writeFileSync(
    path,
    `#!/bin/bash
sid=""; mode=""
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id) sid="$2"; mode=new; shift 2;;
    --resume) sid="$2"; mode=resume; shift 2;;
    *) shift;;
  esac
done
mkdir -p '${transcriptDir}'
t='${transcriptDir}'/"$sid.jsonl"
echo "$$ $mode $sid" >> '${startsFile}'
printf '{"type":"system","subtype":"init","sessionId":"%s"}\\n' "$sid" >> "$t"
# An MCP-server-like child in the claude's process group.
sleep 30 &
child=$!
trap 'printf "{\\"type\\":\\"system\\",\\"subtype\\":\\"cost\\"}\\n" >> "$t"; kill $child 2>/dev/null; exit 0' TERM
printf '\\r\\n> \\r\\n  ? for shortcuts            shift+tab to cycle\\r\\n'
while true; do read -r -t 1 line && printf '%s\\r\\n' "$line"; done
`,
  );
  chmodSync(path, 0o755);
}

describe("the daemon's session manager respawns an agent killed from outside", () => {
  let root: string;
  let mgr: SessionManager | undefined;
  let warned: string[];
  let errored: string[];
  const origWarn = console.warn;
  const origError = console.error;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ccaw-daemon-respawn-"));
    warned = [];
    errored = [];
    console.warn = (...a: unknown[]) => {
      warned.push(a.map(String).join(" "));
    };
    console.error = (...a: unknown[]) => {
      errored.push(a.map(String).join(" "));
    };
  });

  afterEach(async () => {
    if (mgr) {
      mgr.suspendAutoRespawn();
      for (const id of ["killed", "quarantined", "teardown"]) {
        if (mgr.getAgent(id)) {
          await mgr
            .stop(id)
            .catch((e) => origError(`[daemon-respawn test] cleanup stop(${id}) failed`, e));
        }
      }
      mgr = undefined;
    }
    console.warn = origWarn;
    console.error = origError;
    rmSync(root, { recursive: true, force: true });
  });

  function setup(
    id: string,
    sessionId: string,
    extra: { retryMs?: number; probe?: ProcessProbe } = {},
  ) {
    const cwd = join(root, `work-${id}`);
    const agentsDir = join(root, `agents-${id}`);
    const projectsDir = join(root, "projects");
    mkdirSync(cwd);
    mkdirSync(agentsDir);
    const transcriptDir = join(projectsDir, encodeCwdForProjectsDir(cwd));
    const startsFile = join(root, `starts-${id}`);
    const fake = join(root, `fake-claude-${id}.sh`);
    writeFakeClaude(fake, transcriptDir, startsFile);
    // As start.ts builds it (ownership store, no `respawnOnUnexpectedExit` of its own), plus seams.
    mgr = createDaemonSessionManager({
      busSocketPath: join(root, "bus.sock"),
      ownershipStore: createFileOwnershipStore(() => agentsDir),
      commandOverride: fake,
      projectsDir,
      unexpectedExitRespawnDelayMs: 100,
      unexpectedExitRespawnRetryMs: extra.retryMs,
      processProbe: extra.probe,
    });
    const agent: AgentConfig = {
      id,
      cwd,
      session_id: sessionId,
      supervision: "pty-stdin",
      permission_mode: "bypassPermissions",
    };
    const starts = (): string[] =>
      existsSync(startsFile) ? readFileSync(startsFile, "utf8").trim().split("\n") : [];
    return { mgr, agent, starts };
  }

  /** Until the agent is registered under a new pid AND that claude has logged its start (the
   *  registry holds the process from the spawn on, before the script has run a line). */
  async function waitForNewPid(
    m: SessionManager,
    id: string,
    oldPid: number,
    starts: () => string[],
  ): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const cur = m.getAgent(id);
      if (cur && cur.pid !== oldPid && starts().some((l) => l.startsWith(`${cur.pid} `))) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  it("SIGTERM to the agent's claude: a new claude resumes the SAME session", async () => {
    const { mgr: m, agent, starts } = setup("killed", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    const first = await m.spawnAgent(agent, "telegram");
    for (let i = 0; i < 200 && starts().length === 0; i++)
      await new Promise((r) => setTimeout(r, 25));
    expect(starts()).toEqual([`${first.pid} new ${agent.session_id}`]);

    process.kill(first.pid, "SIGTERM"); // from outside, as an operator's kill or the OOM killer

    await waitForNewPid(m, agent.id, first.pid, starts);
    const second = m.getAgent(agent.id);
    expect(second).toBeDefined();
    expect(second?.pid).not.toBe(first.pid);
    // The same session, resumed: the conversation survives.
    expect(starts()).toEqual([
      `${first.pid} new ${agent.session_id}`,
      `${second?.pid} resume ${agent.session_id}`,
    ]);
    expect(agent.session_id).toBe("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    expect(warned.some((l) => l.includes("agent=killed") && l.includes("respawning (1/3"))).toBe(
      true,
    );
    expect(errored.filter((l) => l.includes("agent=killed"))).toEqual([]);
  }, 30_000);

  it("a respawn refused by a quarantined session is tried again, and succeeds once the OS confirms", async () => {
    const sessionId = "aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff";
    // The agent's own claude stays visible after its exit event (a D-state one, say): the ownership
    // guard would read it as a live owner and rotate the session, losing the conversation.
    let stillThere = true;
    const system = createSystemProbe();
    const seen = new Map<number, Awaited<ReturnType<ProcessProbe["read"]>>>();
    const probe: ProcessProbe = {
      async read(pid, timeoutMs) {
        const now = await system.read(pid, timeoutMs);
        if (now) seen.set(pid, now);
        return now ?? (stillThere ? (seen.get(pid) ?? null) : null);
      },
      kill: (pid, signal) => system.kill(pid, signal),
    };
    const { mgr: m, agent, starts } = setup("quarantined", sessionId, { retryMs: 300, probe });
    const first = await m.spawnAgent(agent, "telegram");
    // Every spawn on the session is refused until its exit is confirmed.
    const confirm = async (): Promise<void> => {
      if (stillThere) throw new Error("still there");
    };
    quarantineSession(
      `test:${agent.id}`,
      {
        label: "stand-in",
        pid: 999_999,
        sessionId,
        dispose: confirm,
        confirmExit: confirm,
      } as unknown as PtyProcess,
      "test-unconfirmed",
    );

    process.kill(first.pid, "SIGTERM");
    const failedAt = Date.now() + 10_000;
    while (Date.now() < failedAt && !errored.some((l) => l.includes("is DOWN"))) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(
      errored.some((l) => l.includes("agent=quarantined") && l.includes("asking again every 0.3s")),
    ).toBe(true);
    // Longer than the budget of 3 would last: a refusal starts nothing, so it must cost nothing.
    await new Promise((r) => setTimeout(r, 2000));
    expect(m.getAgent(agent.id)).toBeUndefined();
    expect(agent.session_id).toBe(sessionId);
    expect(errored.filter((l) => l.includes("agent=quarantined"))).toHaveLength(1);

    stillThere = false; // the OS confirms the exit: the next attempt gets through the gate
    await waitForNewPid(m, agent.id, first.pid, starts);
    const second = m.getAgent(agent.id);
    expect(second).toBeDefined();
    expect(starts().at(-1)).toBe(`${second?.pid} resume ${sessionId}`);
    expect(warned.some((l) => l.includes("agent=quarantined") && l.includes("(1/3"))).toBe(true);
  }, 30_000);

  it("a respawn overtaken by the teardown starts no claude", async () => {
    const sessionId = "aaaaaaaa-bbbb-4ccc-8ddd-000000000000";
    const { mgr: m, agent, starts } = setup("teardown", sessionId);
    const first = await m.spawnAgent(agent, "telegram");
    // Hold the respawn at the gate before the spawn: the OS's answer comes only when released.
    let release!: () => void;
    let asked = false;
    const answer = new Promise<void>((r) => {
      release = r;
    });
    const confirm = (): Promise<void> => {
      asked = true;
      return answer;
    };
    quarantineSession(
      `test:${agent.id}`,
      {
        label: "stand-in",
        pid: 999_998,
        sessionId,
        dispose: confirm,
        confirmExit: confirm,
      } as unknown as PtyProcess,
      "test-unconfirmed",
    );
    asked = false;
    process.kill(first.pid, "SIGTERM");
    const deadline = Date.now() + 10_000;
    while (
      Date.now() < deadline &&
      !(asked && warned.some((l) => l.includes("agent=teardown") && l.includes("respawning (1/3")))
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(asked).toBe(true);

    const settled = m.suspendAutoRespawn();
    release();
    await settled;

    expect(warned.some((l) => l.includes("agent=teardown") && l.includes("not respawned"))).toBe(
      true,
    );
    await new Promise((r) => setTimeout(r, 300));
    expect(m.getAgent(agent.id)).toBeUndefined();
    expect(starts().length).toBe(1);
  }, 30_000);

  it("start.ts builds the daemon's manager through createDaemonSessionManager", () => {
    // start.ts is a monolith with no seam for this, so pin the wiring: a `new SessionManager` there
    // bypasses the daemon's options (the respawn was off in production because of exactly that).
    const src = readFileSync(join(import.meta.dir, "../../commands/start.ts"), "utf-8");
    expect(src).toContain("const sessionManager = createDaemonSessionManager({");
    expect(src).not.toMatch(/new SessionManager\s*\(/);
  });
});
