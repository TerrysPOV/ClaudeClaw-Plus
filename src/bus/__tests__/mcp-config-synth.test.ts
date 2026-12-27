/**
 * Issue #165 — the bus spawn path must synthesize a per-agent
 * `--mcp-config` for `mcp.shared` servers (the legacy PTY supervisor
 * already does; the bus's own `buildClaudeArgs` never did).
 *
 * Two layers of coverage:
 *   1. `synthesizeBusMcpConfig` (pure): precedence + dormancy + the
 *      synthesized JSON shape (shared servers, bridge URLs, identity
 *      headers).
 *   2. `SessionManager.spawnAgent` integration: the synthesized
 *      `--mcp-config <path>` actually lands in the spawned process's argv
 *      (graceful-degradation + regression branches included), and
 *      `stop()` revokes the identity + deletes the 0600 config file.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PtyIdentity } from "../../runner/pty-mcp-config-writer";
import { configPathFor } from "../../runner/pty-mcp-config-writer";
import {
  type BusMcpConfigSynthesizer,
  executableMissing,
  isSpawnNotStarted,
  SessionManager,
  synthesizeBusMcpConfig,
} from "../session-manager";
import type { AgentConfig } from "../types";

function makeSynth(overrides: Partial<BusMcpConfigSynthesizer> = {}): {
  synth: BusMcpConfigSynthesizer;
  issued: string[];
  revoked: string[];
} {
  const issued: string[] = [];
  const revoked: string[] = [];
  const synth: BusMcpConfigSynthesizer = {
    sharedServers: ["alpha", "beta"],
    bridgeBaseUrl: () => "http://127.0.0.1:4632",
    issue: (ptyId): PtyIdentity => {
      issued.push(ptyId);
      return {
        ptyId,
        issuedAt: 1234,
        headers: {
          Authorization: `Bearer secret-${ptyId}`,
          "X-Claudeclaw-Pty-Id": ptyId,
          "X-Claudeclaw-Ts": "1234",
        },
      };
    },
    revoke: (ptyId) => {
      revoked.push(ptyId);
    },
    ...overrides,
  };
  return { synth, issued, revoked };
}

function agentCfg(id: string, cwd: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id,
    cwd,
    session_id: `sess-${id}`,
    permission_mode: "bypassPermissions",
    ...overrides,
  };
}

describe("synthesizeBusMcpConfig (issue #165)", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "ccaw-synth-"));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("returns undefined and writes nothing when the agent has a static mcp_config", () => {
    const { synth, issued } = makeSynth();
    const out = synthesizeBusMcpConfig(
      agentCfg("a", cwd, { mcp_config: "/operator/mcp.json" }),
      synth,
      cwd,
    );
    expect(out).toBeUndefined();
    expect(issued).toEqual([]); // operator's static config wins; no identity minted
    expect(existsSync(configPathFor(cwd, "a"))).toBe(false);
  });

  it("returns undefined when no synthesizer is wired (dormant multiplexer)", () => {
    const out = synthesizeBusMcpConfig(agentCfg("a", cwd), null, cwd);
    expect(out).toBeUndefined();
    expect(existsSync(configPathFor(cwd, "a"))).toBe(false);
  });

  it("returns undefined when there are zero shared servers", () => {
    const { synth, issued } = makeSynth({ sharedServers: [] });
    const out = synthesizeBusMcpConfig(agentCfg("a", cwd), synth, cwd);
    expect(out).toBeUndefined();
    expect(issued).toEqual([]);
    expect(existsSync(configPathFor(cwd, "a"))).toBe(false);
  });

  it("revokes the just-minted identity when writeConfigForPty throws", async () => {
    // Maintainer follow-up on the PR #184 third re-review: synth.issue
    // happens BEFORE writeConfigForPty, and the outer try/catch in
    // spawnAgentInternal can't see the cwd because mcpConfigCwd is
    // only assigned AFTER synthesizeBusMcpConfig returns. Without the
    // inner rollback, an EACCES/ENOSPC during the file write leaks the
    // multiplexer identity in the issuer's registry forever.
    const { synth, issued, revoked } = makeSynth();
    // Make the cwd read-only so writeConfigForPty hits EACCES on its
    // internal writeFileSync.
    chmodSync(cwd, 0o500);
    try {
      expect(() => synthesizeBusMcpConfig(agentCfg("triage", cwd), synth, cwd)).toThrow();
    } finally {
      // Restore for afterEach cleanup.
      chmodSync(cwd, 0o700);
    }
    expect(issued).toEqual(["triage"]);
    // `revoke` is fire-and-forget — give the microtask queue a tick.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(revoked).toEqual(["triage"]);
  });

  it("writes a per-agent config listing the shared servers with bridge URLs + identity headers", () => {
    const { synth, issued } = makeSynth();
    const out = synthesizeBusMcpConfig(agentCfg("triage", cwd), synth, cwd);

    expect(out).toBe(configPathFor(cwd, "triage"));
    expect(issued).toEqual(["triage"]); // keyed on the STABLE agent id
    const json = JSON.parse(readFileSync(out as string, "utf8"));
    expect(Object.keys(json.mcpServers).sort()).toEqual(["alpha", "beta"]);
    expect(json.mcpServers.alpha).toMatchObject({
      type: "http",
      url: "http://127.0.0.1:4632/mcp/alpha",
      headers: {
        Authorization: "Bearer secret-triage",
        "X-Claudeclaw-Pty-Id": "triage",
      },
    });
    expect(json.mcpServers.beta.url).toBe("http://127.0.0.1:4632/mcp/beta");
  });
});

/* ───────────────────────────────────────────────────────────────────── */
/* Spawn integration: the synthesized flag lands in the child's argv.     */
/* ───────────────────────────────────────────────────────────────────── */

/**
 * A stand-in for `claude` that records the argv it was launched with into
 * `<cwd>/argv.txt`, then blocks on stdin so the PTY stays alive (mirrors a
 * live REPL). `claude`'s flags are harmless to it — it ignores everything
 * but recording them, which is exactly what we assert against.
 */
function writeArgvRecorder(dir: string): string {
  const path = join(dir, "argv-recorder.sh");
  writeFileSync(path, '#!/bin/sh\nprintf "%s\\n" "$@" > "$(pwd)/argv.txt"\ncat >/dev/null\n', {
    mode: 0o755,
  });
  chmodSync(path, 0o755);
  return path;
}

async function readArgvWhenReady(dir: string, timeoutMs = 8000): Promise<string[]> {
  const path = join(dir, "argv.txt");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
      if (lines.length > 0) return lines;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`argv recorder never wrote ${path}`);
}

describe("SessionManager spawn → synthesized --mcp-config in argv (issue #165)", () => {
  let cwd: string;
  let mgr: SessionManager;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "ccaw-spawn-"));
  });
  afterEach(async () => {
    try {
      await mgr?.stop("a");
    } catch {
      /* ignore */
    }
    rmSync(cwd, { recursive: true, force: true });
  });

  it("appends --mcp-config <synth path> when the multiplexer synthesizer is active", async () => {
    const recorder = writeArgvRecorder(cwd);
    const { synth, issued } = makeSynth();
    mgr = new SessionManager({ commandOverride: recorder, sessionCollisionDetectMs: 0 });
    mgr.setMcpConfigSynthesizer(synth);

    await mgr.spawnAgent(agentCfg("a", cwd, { supervision: "pty-stdin" }), "cli");
    const argv = await readArgvWhenReady(cwd);

    const idx = argv.indexOf("--mcp-config");
    expect(idx).toBeGreaterThanOrEqual(0);
    // SessionManager resolves `cwd` through realpathSync, so on macOS the
    // synthesized argv path is under `/private/var/...` while `cwd` itself
    // is `/var/...`. Compare against the resolved-path variant.
    expect(argv[idx + 1]).toBe(configPathFor(realpathSync(cwd), "a"));
    expect(issued).toEqual(["a"]);
    expect(existsSync(configPathFor(cwd, "a"))).toBe(true);
  });

  it("graceful degradation: no synthesizer wired → no --mcp-config", async () => {
    const recorder = writeArgvRecorder(cwd);
    mgr = new SessionManager({ commandOverride: recorder, sessionCollisionDetectMs: 0 });
    // No setMcpConfigSynthesizer call — multiplexer dormant / inactive.

    await mgr.spawnAgent(agentCfg("a", cwd, { supervision: "pty-stdin" }), "cli");
    const argv = await readArgvWhenReady(cwd);

    expect(argv).not.toContain("--mcp-config");
    expect(existsSync(configPathFor(cwd, "a"))).toBe(false);
  });

  it("regression: synthesizer with zero shared servers → no --mcp-config (byte-identical to dormant)", async () => {
    const recorder = writeArgvRecorder(cwd);
    const { synth } = makeSynth({ sharedServers: [] });
    mgr = new SessionManager({ commandOverride: recorder, sessionCollisionDetectMs: 0 });
    mgr.setMcpConfigSynthesizer(synth);

    await mgr.spawnAgent(agentCfg("a", cwd, { supervision: "pty-stdin" }), "cli");
    const argv = await readArgvWhenReady(cwd);

    expect(argv).not.toContain("--mcp-config");
    expect(existsSync(configPathFor(cwd, "a"))).toBe(false);
  });

  it("stop() revokes the identity and deletes the synthesized config file", async () => {
    const recorder = writeArgvRecorder(cwd);
    const { synth, revoked } = makeSynth();
    mgr = new SessionManager({ commandOverride: recorder, sessionCollisionDetectMs: 0 });
    mgr.setMcpConfigSynthesizer(synth);

    await mgr.spawnAgent(agentCfg("a", cwd, { supervision: "pty-stdin" }), "cli");
    await readArgvWhenReady(cwd);
    expect(existsSync(configPathFor(cwd, "a"))).toBe(true);

    await mgr.stop("a");

    expect(existsSync(configPathFor(cwd, "a"))).toBe(false);
    // revoke is fire-and-forget on a microtask; let it settle.
    await new Promise((r) => setTimeout(r, 25));
    // PR #184 re-review (commit df52157) added cleanup-in-onExit alongside
    // the pre-existing stop()-path cleanup, so a clean stop() observes
    // both paths firing. The double-call is documented as safe per the
    // idempotency contract on `cleanupAgentMcpConfig`; assert the agent
    // appears in the revoked list rather than that it appears exactly
    // once.
    expect(revoked).toContain("a");
  });
});

/* ───────────────────────────────────────────────────────────────────── */
/* #634: what a deferred-spawn retry may rely on.                          */
/* ───────────────────────────────────────────────────────────────────── */

describe("SessionManager spawn failures a retry may rely on (#634)", () => {
  let cwd: string;
  let mgr: SessionManager;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "ccaw-634-"));
  });
  afterEach(async () => {
    try {
      await mgr?.stop("a");
    } catch {
      /* ignore */
    }
    rmSync(cwd, { recursive: true, force: true });
  });

  it("a missing executable fails as not started and leaves no identity file", async () => {
    const { synth, revoked } = makeSynth();
    mgr = new SessionManager({
      commandOverride: join(cwd, "no-such-claude"),
      sessionCollisionDetectMs: 0,
    });
    mgr.setMcpConfigSynthesizer(synth);
    let caught: unknown;
    try {
      await mgr.spawnAgent(agentCfg("a", cwd, { supervision: "pty-stdin" }), "cli");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(isSpawnNotStarted(caught)).toBe(true);
    expect(revoked).toEqual(["a"]);
    expect(existsSync(configPathFor(cwd, "a"))).toBe(false);
  });

  it("a primitive failure with a resolvable executable is not marked (a child may exist)", async () => {
    // bun-pty can throw "PTY spawn failed" after the child exists (cloning the master reader).
    // Stand in for that: the executable resolves, the primitive throws anyway.
    mgr = new SessionManager({ commandOverride: "/bin/sh", sessionCollisionDetectMs: 0 });
    (mgr as unknown as { spawnPty: () => Promise<never> }).spawnPty = async () => {
      throw new Error("PTY spawn failed");
    };
    let caught: unknown;
    try {
      await mgr.spawnAgent(agentCfg("a", cwd, { supervision: "pty-stdin" }), "cli");
    } catch (err) {
      caught = err;
    }
    expect((caught as Error).message).toBe("PTY spawn failed");
    expect(isSpawnNotStarted(caught)).toBe(false);
  });

  it("the next spawn issues its identity only after the previous revoke settled", async () => {
    const events: string[] = [];
    let release: () => void = () => {};
    const { synth } = makeSynth({
      issue: (ptyId): PtyIdentity => {
        events.push(`issue:${ptyId}`);
        return { ptyId, issuedAt: 1, headers: { Authorization: "Bearer x" } };
      },
      revoke: (ptyId) => {
        events.push(`revoke-start:${ptyId}`);
        return new Promise<void>((r) => {
          release = () => {
            events.push(`revoke-done:${ptyId}`);
            r();
          };
        });
      },
    });
    const missing = join(cwd, "claude");
    mgr = new SessionManager({ commandOverride: missing, sessionCollisionDetectMs: 0 });
    mgr.setMcpConfigSynthesizer(synth);
    await expect(
      mgr.spawnAgent(agentCfg("a", cwd, { supervision: "pty-stdin" }), "cli"),
    ).rejects.toThrow();
    // The executable comes back; the second attempt must wait for the first revoke.
    writeFileSync(missing, "#!/bin/sh\ncat >/dev/null\n", { mode: 0o755 });
    chmodSync(missing, 0o755);
    const second = mgr.spawnAgent(agentCfg("a", cwd, { supervision: "pty-stdin" }), "cli");
    await new Promise((r) => setTimeout(r, 50));
    expect(events).toEqual(["issue:a", "revoke-start:a"]);
    release();
    await second;
    expect(events).toEqual(["issue:a", "revoke-start:a", "revoke-done:a", "issue:a"]);
  });

  it("a revoke that never settles holds only itself; the ones after it leave the set (#636)", async () => {
    let calls = 0;
    const { synth } = makeSynth({
      // The first revoke hangs for good; the ones after it settle at once.
      revoke: () => (++calls === 1 ? new Promise<void>(() => {}) : undefined),
    });
    mgr = new SessionManager({
      commandOverride: join(cwd, "no-such-claude"),
      sessionCollisionDetectMs: 0,
    });
    mgr.setMcpConfigSynthesizer(synth);
    const internals = mgr as unknown as {
      cleanupAgentMcpConfig(cwd: string, id: string): void;
      pendingRevokes: Map<string, Set<Promise<void>>>;
    };
    for (let i = 0; i < 5; i++) internals.cleanupAgentMcpConfig(cwd, "a");
    expect(internals.pendingRevokes.get("a")?.size).toBe(5);
    await new Promise((r) => setTimeout(r, 20));
    expect(internals.pendingRevokes.get("a")?.size).toBe(1);
  });

  it("a hung revoke costs one bounded wait, not one per later spawn (#636)", async () => {
    let calls = 0;
    const { synth } = makeSynth({
      revoke: () => (++calls === 1 ? new Promise<void>(() => {}) : undefined),
    });
    mgr = new SessionManager({
      commandOverride: join(cwd, "no-such-claude"),
      sessionCollisionDetectMs: 0,
      logger: { ...console, warn: () => {} } as unknown as Console,
    });
    mgr.setMcpConfigSynthesizer(synth);
    (
      mgr as unknown as { cleanupAgentMcpConfig(cwd: string, id: string): void }
    ).cleanupAgentMcpConfig(cwd, "a");
    const timed = async () => {
      const t0 = Date.now();
      await mgr?.spawnAgent(agentCfg("a", cwd), "cli").catch(() => {});
      return Date.now() - t0;
    };
    expect(await timed()).toBeGreaterThanOrEqual(4_900);
    expect(await timed()).toBeLessThan(2_000);
  }, 15_000);

  it("a spawn started more than the bound after the cleanup still waits for the revoke (#636)", async () => {
    // The wait is bounded from the spawn, not from the cleanup: a revoke that is slow but lands
    // must still land before the next identity is issued, however late the spawn starts.
    const events: string[] = [];
    let release: () => void = () => {};
    const { synth } = makeSynth({
      issue: (ptyId): PtyIdentity => {
        events.push(`issue:${ptyId}`);
        return { ptyId, issuedAt: 1, headers: { Authorization: "Bearer x" } };
      },
      revoke: (ptyId) =>
        new Promise<void>((r) => {
          release = () => {
            events.push(`revoke-done:${ptyId}`);
            r();
          };
        }),
    });
    const claude = join(cwd, "claude");
    writeFileSync(claude, "#!/bin/sh\ncat >/dev/null\n", { mode: 0o755 });
    chmodSync(claude, 0o755);
    mgr = new SessionManager({ commandOverride: claude, sessionCollisionDetectMs: 0 });
    mgr.setMcpConfigSynthesizer(synth);
    (
      mgr as unknown as { cleanupAgentMcpConfig(cwd: string, id: string): void }
    ).cleanupAgentMcpConfig(cwd, "a");
    await new Promise((r) => setTimeout(r, 5_500));
    const spawn = mgr.spawnAgent(agentCfg("a", cwd, { supervision: "pty-stdin" }), "cli");
    try {
      await new Promise((r) => setTimeout(r, 1_500));
      expect(events).toEqual([]);
      release();
      await spawn;
      expect(events).toEqual(["revoke-done:a", "issue:a"]);
    } finally {
      release();
      await spawn.catch(() => {});
    }
  }, 15_000);

  for (const first of [1, 0] as const) {
    const label =
      first === 1 ? "the later revoke settles first" : "the earlier revoke settles first";
    it(`the next spawn waits for every revoke still in flight, not only the latest (#636): ${label}`, async () => {
      // Two revokes of the same agent can overlap: a first one outlives the bounded wait and the
      // attempt after it fails too, or stop() races the exit cleanup.
      const events: string[] = [];
      const releases: Array<() => void> = [];
      const { synth } = makeSynth({
        issue: (ptyId): PtyIdentity => {
          events.push(`issue:${ptyId}`);
          return { ptyId, issuedAt: 1, headers: { Authorization: "Bearer x" } };
        },
        revoke: (ptyId) => {
          const n = releases.length + 1;
          events.push(`revoke-start:${ptyId}#${n}`);
          return new Promise<void>((r) => {
            releases.push(() => {
              events.push(`revoke-done:${ptyId}#${n}`);
              r();
            });
          });
        },
      });
      const claude = join(cwd, "claude");
      writeFileSync(claude, "#!/bin/sh\ncat >/dev/null\n", { mode: 0o755 });
      chmodSync(claude, 0o755);
      mgr = new SessionManager({ commandOverride: claude, sessionCollisionDetectMs: 0 });
      mgr.setMcpConfigSynthesizer(synth);
      const cleanup = (mgr as unknown as { cleanupAgentMcpConfig(cwd: string, id: string): void })
        .cleanupAgentMcpConfig;
      cleanup.call(mgr, cwd, "a");
      cleanup.call(mgr, cwd, "a");
      const second = 1 - first;
      releases[first]?.();
      const spawn = mgr.spawnAgent(agentCfg("a", cwd, { supervision: "pty-stdin" }), "cli");
      try {
        await new Promise((r) => setTimeout(r, 50));
        expect(events).toEqual([
          "revoke-start:a#1",
          "revoke-start:a#2",
          `revoke-done:a#${first + 1}`,
        ]);
        releases[second]?.();
        await spawn;
        expect(events).toEqual([
          "revoke-start:a#1",
          "revoke-start:a#2",
          `revoke-done:a#${first + 1}`,
          `revoke-done:a#${second + 1}`,
          "issue:a",
        ]);
      } finally {
        // On a failed expectation the spawn is still waiting: let it finish here, so it cannot
        // land in the next test's directory.
        for (const release of releases) release();
        await spawn.catch(() => {});
      }
    });
  }
});

describe("executableMissing (#634)", () => {
  it("checks an explicit path for an executable file, relative ones against the cwd", () => {
    expect(executableMissing("/bin/sh", undefined, "/")).toBe(false);
    expect(executableMissing("/nonexistent/claude", undefined, "/")).toBe(true);
    expect(executableMissing("bin/sh", undefined, "/")).toBe(false);
    expect(executableMissing("bin/no-such-634", undefined, "/")).toBe(true);
  });
  it("searches a bare name in the cwd, then on the child's PATH, then the daemon's", () => {
    expect(executableMissing("sh", "/bin", "/")).toBe(false);
    expect(executableMissing("no-such-binary-634", "/bin", "/")).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "ccaw-634-cwd-"));
    try {
      writeFileSync(join(dir, "zz634"), "#!/bin/sh\n", { mode: 0o755 });
      expect(executableMissing("zz634", "/nonexistent", dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
