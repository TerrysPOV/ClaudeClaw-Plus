/**
 * Bounded retry for the deferred bus agent spawn (issue #634).
 *
 * The daemon spawns bus agents after the MCP multiplexer issuer is wired
 * (#165). A single throw used to send the daemon to the legacy surfaces for
 * its whole life, even when the cause was a short blip (bun-pty reports a
 * missing `claude` executable as "PTY spawn failed", e.g. while the CLI is
 * being replaced). The retry covers seconds, not a long outage; past it the
 * fallback is announced on stdout instead of only on stderr. Retrying is safe:
 * `spawnAgentBatch` rolls back the agents of a failed batch, and a failed PTY
 * spawn is never registered in the session manager.
 */

/** Waits between attempts: 3 attempts in total, ~20 s worst case at boot. */
export const DEFERRED_SPAWN_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000];

export interface DeferredSpawnRetryOptions {
  /** Delay before each retry; its length + 1 is the number of attempts. */
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  /** Checked before each retry: true (e.g. the daemon is shutting down) stops retrying. */
  shouldStop?: () => boolean;
  /** Where each failed attempt is reported. Defaults to `console.log` (stdout, beside the banner). */
  warn?: (line: string) => void;
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Run `spawn` until it resolves or the attempts run out. Each failure is
 * logged with its reason; the last error is re-thrown unchanged so the caller
 * keeps its rollback path.
 */
export async function spawnWithRetry(
  spawn: () => Promise<void>,
  opts: DeferredSpawnRetryOptions = {},
): Promise<{ attempts: number }> {
  const delays = opts.delaysMs ?? DEFERRED_SPAWN_RETRY_DELAYS_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const warn = opts.warn ?? ((line: string) => console.log(line));
  const total = delays.length + 1;
  for (let attempt = 1; ; attempt++) {
    try {
      await spawn();
      return { attempts: attempt };
    } catch (err) {
      if (attempt >= total || opts.shouldStop?.()) throw err;
      const wait = delays[attempt - 1] ?? 0;
      warn(
        `[bus-runtime] deferred agent spawn failed (attempt ${attempt}/${total}): ${reason(err)} — retrying in ${Math.round(wait / 1000)}s`,
      );
      await sleep(wait);
      if (opts.shouldStop?.()) throw err;
    }
  }
}

/**
 * The one line printed on stdout when the bus could not come up (every spawn
 * attempt failed, or a later boot step threw), so a log that only captures
 * stdout still says the daemon is on the legacy surfaces, and why.
 */
export function legacyFallbackNotice(err: unknown): string {
  const why = reason(err).replace(/\s*\n\s*/g, " ");
  return `[bus-runtime] FALLBACK: bus runtime did not come up (${why}) — bus torn down, chat adapters now run on the legacy surfaces until the daemon restarts`;
}
