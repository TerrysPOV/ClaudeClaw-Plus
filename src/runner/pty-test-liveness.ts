import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * Test helper: true while `pid` is a running process, false once it has exited — reaped or not.
 *
 * A process the tests kill is often not their child: the shell that started it is gone, so it
 * was reparented to the nearest subreaper (init, a service manager, a CI runner's shell), which
 * reaps it when it gets to it, late on a loaded machine or never under one that does not reap.
 * Until then `kill(pid, 0)` still succeeds on the zombie, so existence alone reads a dead process
 * as alive. A zombie counts as exited here.
 */
export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false; // no such pid
  }
  return processState(pid) !== "Z";
}

/** The one-letter state of `pid` (`R`, `S`, `Z`…), or `null` when it cannot be read (gone). */
function processState(pid: number): string | null {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Field 3, after the parenthesised command name (which may itself contain ") ").
      return stat.charAt(stat.lastIndexOf(")") + 2) || null;
    } catch {
      return null;
    }
  }
  try {
    return (
      execFileSync("ps", ["-o", "stat=", "-p", String(pid)])
        .toString()
        .trim()
        .charAt(0) || null
    );
  } catch {
    return null;
  }
}
