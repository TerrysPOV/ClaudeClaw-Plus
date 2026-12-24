/**
 * Tests for `src/bus/deferred-spawn.ts` (issue #634).
 *
 * Run with: `bun test src/bus/__tests__/deferred-spawn.test.ts`
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFERRED_SPAWN_RETRY_DELAYS_MS,
  legacyFallbackNotice,
  spawnWithRetry,
} from "../deferred-spawn";

function flaky(failures: number, message = 'failed to spawn agent="default": PTY spawn failed') {
  let calls = 0;
  const spawn = async () => {
    calls++;
    if (calls <= failures) throw new Error(message);
  };
  return { spawn, calls: () => calls };
}

describe("spawnWithRetry", () => {
  it("does not wait or warn when the first attempt succeeds", async () => {
    const f = flaky(0);
    const sleeps: number[] = [];
    const warns: string[] = [];
    const r = await spawnWithRetry(f.spawn, {
      sleep: async (ms) => void sleeps.push(ms),
      warn: (l) => void warns.push(l),
    });
    expect(r.attempts).toBe(1);
    expect(f.calls()).toBe(1);
    expect(sleeps).toEqual([]);
    expect(warns).toEqual([]);
  });

  it("recovers from a transient failure and logs each failed attempt with its reason", async () => {
    const f = flaky(2);
    const sleeps: number[] = [];
    const warns: string[] = [];
    const r = await spawnWithRetry(f.spawn, {
      delaysMs: [5, 15],
      sleep: async (ms) => void sleeps.push(ms),
      warn: (l) => void warns.push(l),
    });
    expect(r.attempts).toBe(3);
    expect(f.calls()).toBe(3);
    expect(sleeps).toEqual([5, 15]);
    expect(warns).toHaveLength(2);
    expect(warns[0]).toContain("attempt 1/3");
    expect(warns[0]).toContain("PTY spawn failed");
  });

  it("is bounded: re-throws the last error after the last attempt", async () => {
    const f = flaky(99, "PTY spawn failed");
    const warns: string[] = [];
    let caught: unknown;
    try {
      await spawnWithRetry(f.spawn, {
        delaysMs: [1, 1],
        sleep: async () => {},
        warn: (l) => void warns.push(l),
      });
    } catch (err) {
      caught = err;
    }
    expect((caught as Error).message).toBe("PTY spawn failed");
    expect(f.calls()).toBe(3);
    expect(warns).toHaveLength(2);
  });

  it("stops retrying once shouldStop() is true (daemon shutting down)", async () => {
    const f = flaky(99);
    let stopping = false;
    let caught: unknown;
    try {
      await spawnWithRetry(f.spawn, {
        delaysMs: [1, 1],
        sleep: async () => {
          stopping = true; // SIGTERM lands during the wait
        },
        warn: () => {},
        shouldStop: () => stopping,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(f.calls()).toBe(1);
  });

  it("defaults to three attempts", () => {
    expect(DEFERRED_SPAWN_RETRY_DELAYS_MS.length + 1).toBe(3);
  });
});

describe("legacyFallbackNotice", () => {
  it("names the fallback and the reason in one line", () => {
    const line = legacyFallbackNotice(new Error("PTY spawn failed\n  at spawn"));
    expect(line).toContain("FALLBACK");
    expect(line).toContain("PTY spawn failed");
    expect(line).toContain("legacy surfaces");
    expect(line).not.toContain("\n");
  });
});

// The daemon is the only caller; a helper nobody calls fixes nothing.
describe("start.ts wiring", () => {
  const src = readFileSync(join(import.meta.dir, "..", "..", "commands", "start.ts"), "utf8");

  it("retries the deferred spawn instead of calling spawnAgents() once", () => {
    expect(src).toMatch(/spawnWithRetry\(\s*\(\)\s*=>\s*handle\.spawnAgents\(\)/);
    expect(src).toMatch(/shouldStop:\s*\(\)\s*=>\s*shutdownCtl\.requested/);
    expect(src).not.toMatch(/await\s+busRuntimeHandle!?\.spawnAgents\(\s*\)/);
  });

  it("announces the legacy fallback on stdout", () => {
    expect(src).toMatch(/console\.log\([^;]*legacyFallbackNotice\(spawnErr\)/);
  });
});
