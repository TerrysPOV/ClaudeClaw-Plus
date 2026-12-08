import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _setSettingsFileForTests, reloadSettings } from "../config";
import { buildWhisperArgs } from "../whisper";

/**
 * `telegram.whisperLanguage`: without `-l`, whisper.cpp assumes English and a
 * German voice note comes back as a (bad) English translation.
 */
describe("buildWhisperArgs", () => {
  it("omits -l when no language is set (whisper.cpp default)", () => {
    const args = buildWhisperArgs("/bin/whisper-cli", "/m/ggml-small.bin", "/t/a.wav");
    expect(args).toEqual([
      "/bin/whisper-cli",
      "-m",
      "/m/ggml-small.bin",
      "-f",
      "/t/a.wav",
      "--no-timestamps",
    ]);
    expect(args).not.toContain("-l");
  });

  it("passes the language as -l <lang>", () => {
    const args = buildWhisperArgs("/bin/whisper-cli", "/m/ggml-small.bin", "/t/a.wav", "de");
    const i = args.indexOf("-l");
    expect(i).toBeGreaterThan(0);
    expect(args[i + 1]).toBe("de");
  });

  it("passes auto through and ignores a blank value", () => {
    expect(buildWhisperArgs("b", "m", "w", "auto").slice(-2)).toEqual(["-l", "auto"]);
    expect(buildWhisperArgs("b", "m", "w", "   ")).not.toContain("-l");
  });
});

describe("settings loader — telegram.whisperLanguage", () => {
  let dir: string | null = null;

  afterEach(() => {
    _setSettingsFileForTests(undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  async function loadWith(telegram: Record<string, unknown>) {
    dir = mkdtempSync(join(tmpdir(), "ccplus-settings-whisper-lang-"));
    const file = join(dir, "settings.json");
    writeFileSync(file, JSON.stringify({ telegram: { token: "t", ...telegram } }));
    _setSettingsFileForTests(file);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      return (await reloadSettings()).telegram;
    } finally {
      warn.mockRestore();
    }
  }

  it("reads and trims whisperLanguage", async () => {
    const tg = await loadWith({ whisperModel: "small", whisperLanguage: " de " });
    expect(tg.whisperLanguage).toBe("de");
    expect(tg.whisperModel).toBe("small");
  });

  it("leaves it unset when absent, blank or not a string", async () => {
    expect((await loadWith({})).whisperLanguage).toBeUndefined();
    expect((await loadWith({ whisperLanguage: "  " })).whisperLanguage).toBeUndefined();
    expect((await loadWith({ whisperLanguage: 7 })).whisperLanguage).toBeUndefined();
  });
});
