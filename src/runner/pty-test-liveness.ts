import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * Test helper: true while `pid` is a running process, false once it has exited — reaped or not.
 *
 * A process the tests kill is often not their child: the shell that started it is gone, so it
 * was reparented to the nearest subreaper (init, a service manager, a CI runner's shell), which
 * reaps it when it gets to it, late on a loaded machine or never under one that does not reap.
 * Until then `kill(pid, 0)` still succeeds on the zombie, so existence alone reads a dead process
 * as alive. A zombie (`Z`, or `X` while it is being reaped) counts as exited here, as it does in
 * `procLiveMembers`.
 */
export function isRunning(pid: number): boolean {
  let foreign = false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false; // no such pid
    foreign = true; // another user's: `/proc` may hide it (hidepid) while it runs
  }
  const state = processState(pid);
  if (state === "gone") return foreign; // ours: reaped between the two looks
  return state !== "Z" && state !== "X"; // unreadable (`null`): it exists, so count it running
}

/**
 * The one-letter state of `pid` (`R`, `S`, `Z`…), `"gone"` once no process has the pid, or `null`
 * when it exists but its state cannot be read.
 */
function processState(pid: number): string | null {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Field 3, after the parenthesised command name (which may itself contain ") ").
      return stat.charAt(stat.lastIndexOf(")") + 2) || null;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ESRCH" ? "gone" : null;
    }
  }
  try {
    const state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)])
      .toString()
      .trim()
      .charAt(0);
    return state || "gone";
  } catch {
    // `ps -p` exits 1 when no process has the pid; anything else leaves it unknown.
    try {
      process.kill(pid, 0);
      return null;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM" ? null : "gone";
    }
  }
}
