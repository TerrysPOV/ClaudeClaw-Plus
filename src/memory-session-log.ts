/**
 * Append one line to the "## Session Log" section of a MEMORY.md, safely.
 *
 * The read-splice-write is synchronous (no await between read and write), so runs
 * in the same process cannot interleave and lose an entry. The file is replaced
 * with a rename, so a reader sees the old or the new file, never a partial one;
 * its mode is kept and a symlinked MEMORY.md is written through. The cap trims
 * only the log section, from its oldest end; other sections stay.
 */
import {
  chmodSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";

const LOG_HEADING = /^## Session Log[ \t]*\r?$/;

// mtime of our own last write per file: a run that started before another run's
// fallback must not mistake that write for the model's and drop its entry.
const ownWrites = new Map<string, number>();

export type SessionLogResult = "written" | "no-marker" | "changed-since-start";

export function appendSessionLogEntry(
  memPath: string,
  entry: string,
  maxLines: number,
  mtimeBefore: number,
): SessionLogResult {
  const target = realpathSync(memPath);
  const { mtimeMs, mode } = statSync(target);
  // The model (or anything but this module) wrote the file since this run started.
  if (mtimeMs > Math.max(mtimeBefore, ownWrites.get(target) ?? 0)) return "changed-since-start";
  const content = readFileSync(target, "utf8");
  const lines = content.split("\n");
  const start = lines.findIndex((l) => LOG_HEADING.test(l));
  if (start === -1) return "no-marker";
  lines.splice(start + 1, 0, content.includes("\r\n") ? `${entry}\r` : entry);

  // Section = heading line .. next "## " heading (or end of file). Over the cap, drop
  // the oldest (last) log lines; keep the heading, the new entry and blank separators.
  let end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  if (end === -1) end = lines.length;
  for (let i = end - 1; i > start + 1 && lines.length > maxLines; i--) {
    if (lines[i].trim() !== "") lines.splice(i, 1);
  }

  const tmp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, lines.join("\n"), "utf8");
    chmodSync(tmp, mode);
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw err;
  }
  ownWrites.set(target, statSync(target).mtimeMs);
  return "written";
}
