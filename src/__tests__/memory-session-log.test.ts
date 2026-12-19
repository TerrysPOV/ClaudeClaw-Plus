import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendSessionLogEntry } from "../memory-session-log";

let dir: string;
let mem: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "memlog-"));
  mem = join(dir, "MEMORY.md");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const mtime = () => statSync(mem).mtimeMs;
const BASE = "# Memory\n\n## Session Log\n- Session started\n";

describe("appendSessionLogEntry", () => {
  test("inserts the entry right under the marker", () => {
    writeFileSync(mem, BASE);
    expect(appendSessionLogEntry(mem, "- one", 200, mtime())).toBe("written");
    expect(readFileSync(mem, "utf8")).toBe(
      "# Memory\n\n## Session Log\n- one\n- Session started\n",
    );
  });

  test("two back-to-back runs keep both entries (no lost update)", async () => {
    writeFileSync(mem, BASE);
    const past = new Date(Date.now() - 60_000);
    utimesSync(mem, past, past);
    const before = mtime();
    // Both runs started before either fallback wrote, so both carry the same start mtime.
    const results = await Promise.all([
      Promise.resolve().then(() => appendSessionLogEntry(mem, "- one", 200, before)),
      Promise.resolve().then(() => appendSessionLogEntry(mem, "- two", 200, before)),
    ]);
    expect(results).toEqual(["written", "written"]);
    const out = readFileSync(mem, "utf8");
    expect(out).toContain("- one");
    expect(out).toContain("- two");
    expect(out).toContain("- Session started");
  });

  test("the 200-line cap trims the log, never the section after it", () => {
    const log = Array.from({ length: 150 }, (_, i) => `- old ${i}`).join("\n");
    const notes = Array.from({ length: 60 }, (_, i) => `- note ${i}`).join("\n");
    writeFileSync(mem, `# Memory\n\n## Session Log\n${log}\n\n## Notes\n${notes}\n`);
    appendSessionLogEntry(mem, "- fresh", 200, mtime());
    const out = readFileSync(mem, "utf8");
    expect(out).toContain("- note 59");
    expect(out).toContain("- fresh");
    expect(out).toContain("- old 0");
    expect(out).not.toContain("- old 149");
    expect(out.replace(/\n$/, "").split("\n").length).toBeLessThanOrEqual(200);
  });

  test("a file already under the cap is not trimmed", () => {
    writeFileSync(mem, BASE);
    appendSessionLogEntry(mem, "- one", 200, mtime());
    expect(readFileSync(mem, "utf8")).toContain("- Session started");
  });

  test("skips when the file changed since the run started", () => {
    writeFileSync(mem, BASE);
    const before = mtime();
    writeFileSync(mem, `${BASE}- model wrote this\n`);
    utimesSync(mem, new Date(before + 5000), new Date(before + 5000));
    expect(appendSessionLogEntry(mem, "- one", 200, before)).toBe("changed-since-start");
    expect(readFileSync(mem, "utf8")).toBe(`${BASE}- model wrote this\n`);
  });

  test("skips when the model wrote after another run's fallback", () => {
    writeFileSync(mem, BASE);
    const before = mtime();
    appendSessionLogEntry(mem, "- one", 200, before);
    writeFileSync(mem, "# Memory\n\n## Session Log\n- model rewrite\n");
    const later = new Date(statSync(mem).mtimeMs + 5000);
    utimesSync(mem, later, later);
    expect(appendSessionLogEntry(mem, "- two", 200, before)).toBe("changed-since-start");
    expect(readFileSync(mem, "utf8")).toBe("# Memory\n\n## Session Log\n- model rewrite\n");
  });

  test("no marker: file untouched", () => {
    writeFileSync(mem, "# Memory\n- x\n");
    expect(appendSessionLogEntry(mem, "- one", 200, mtime())).toBe("no-marker");
    expect(readFileSync(mem, "utf8")).toBe("# Memory\n- x\n");
  });

  test("replaces the file by rename, so a reader never sees a partial file", () => {
    writeFileSync(mem, BASE);
    const inode = statSync(mem).ino;
    appendSessionLogEntry(mem, "- one", 200, mtime());
    expect(statSync(mem).ino).not.toBe(inode);
  });

  test("leaves no temp file behind", () => {
    writeFileSync(mem, BASE);
    appendSessionLogEntry(mem, "- one", 200, mtime());
    expect(readdirSync(dir)).toEqual(["MEMORY.md"]);
    expect(existsSync(`${mem}.${process.pid}.tmp`)).toBe(false);
  });

  test("keeps the file mode", () => {
    writeFileSync(mem, BASE);
    chmodSync(mem, 0o600);
    appendSessionLogEntry(mem, "- one", 200, mtime());
    expect(statSync(mem).mode & 0o777).toBe(0o600);
  });

  test("a symlinked MEMORY.md is written through, the link stays", () => {
    const real = join(dir, "real.md");
    writeFileSync(real, BASE);
    symlinkSync(real, mem);
    appendSessionLogEntry(mem, "- one", 200, statSync(real).mtimeMs);
    expect(lstatSync(mem).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toContain("- one");
  });

  test("only a whole-line heading is the marker", () => {
    writeFileSync(
      mem,
      "# Memory\n## Session Logger\nsee ## Session Log below\n\n## Session Log\n- a\n",
    );
    appendSessionLogEntry(mem, "- x", 200, mtime());
    expect(readFileSync(mem, "utf8")).toBe(
      "# Memory\n## Session Logger\nsee ## Session Log below\n\n## Session Log\n- x\n- a\n",
    );
  });

  test("CRLF files keep CRLF endings", () => {
    writeFileSync(mem, "# Memory\r\n\r\n## Session Log\r\n- a\r\n");
    appendSessionLogEntry(mem, "- x", 200, mtime());
    expect(readFileSync(mem, "utf8")).toBe("# Memory\r\n\r\n## Session Log\r\n- x\r\n- a\r\n");
  });

  test.skipIf(process.getuid?.() === 0)(
    "a failed write throws and leaves the original untouched",
    () => {
      writeFileSync(mem, BASE);
      chmodSync(dir, 0o500);
      try {
        expect(() => appendSessionLogEntry(mem, "- one", 200, mtime())).toThrow();
      } finally {
        chmodSync(dir, 0o700);
      }
      expect(readFileSync(mem, "utf8")).toBe(BASE);
    },
  );

  test("the cap stops at a tab-separated or top-level heading too", () => {
    const log = Array.from({ length: 150 }, (_, i) => `- old ${i}`).join("\n");
    const notes = Array.from({ length: 60 }, (_, i) => `- note ${i}`).join("\n");
    for (const head of ["##\tNotes", "# Notes", "   ## Notes"]) {
      writeFileSync(mem, `# Memory\n\n## Session Log\n${log}\n\n${head}\n${notes}\n`);
      appendSessionLogEntry(mem, "- fresh", 200, mtime());
      expect(readFileSync(mem, "utf8")).toContain("- note 59");
    }
  });

  test("a temp file never exposes a 0600 memory to the group", () => {
    writeFileSync(mem, BASE);
    chmodSync(mem, 0o600);
    const before = process.umask(0o022);
    try {
      appendSessionLogEntry(mem, "- one", 200, mtime());
    } finally {
      process.umask(before);
    }
    expect(statSync(mem).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["MEMORY.md"]);
  });

  test("a 199-line-plus-entry file with a final newline keeps all its lines", () => {
    const log = Array.from({ length: 197 }, (_, i) => `- old ${i}`).join("\n");
    writeFileSync(mem, `# Memory\n## Session Log\n${log}\n`);
    appendSessionLogEntry(mem, "- fresh", 200, mtime());
    expect(readFileSync(mem, "utf8")).toContain("- old 196");
  });

  test("an indented heading is still the marker", () => {
    writeFileSync(mem, "# Memory\n  ## Session Log\n- a\n");
    expect(appendSessionLogEntry(mem, "- x", 200, mtime())).toBe("written");
  });
});
