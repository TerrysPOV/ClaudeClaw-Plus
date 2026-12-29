import { execSync } from "node:child_process";
import { chmod, mkdir, rename, rm, stat, access, readdir, open, readFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { basename, extname, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { getSettings } from "./config";

const DEFAULT_WHISPER_MODEL = "base.en";
const WHISPER_ROOT = join(process.cwd(), ".claude", "claudeclaw", "whisper");
const BIN_DIR = join(WHISPER_ROOT, "bin");
const LIB_DIR = join(WHISPER_ROOT, "lib");
const MODEL_FOLDER = join(WHISPER_ROOT, "models");
const TMP_FOLDER = join(WHISPER_ROOT, "tmp");
const OGG_MJS_CONVERTER = fileURLToPath(new URL("./ogg.mjs", import.meta.url));
const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));

function getWhisperModel(): string {
  try {
    const m = getSettings().telegram.whisperModel?.trim();
    return m || DEFAULT_WHISPER_MODEL;
  } catch {
    return DEFAULT_WHISPER_MODEL;
  }
}

function getWhisperLanguage(): string | undefined {
  try {
    return getSettings().telegram.whisperLanguage?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Argument vector for a whisper-cli run. `language` (e.g. "de" or "auto") is
 * passed as `-l <lang>`; unset keeps whisper.cpp's own default ("en").
 * Exported for tests.
 */
export function buildWhisperArgs(
  binaryPath: string,
  modelPath: string,
  wavPath: string,
  language?: string,
): string[] {
  const args = [binaryPath, "-m", modelPath, "-f", wavPath, "--no-timestamps"];
  const lang = language?.trim();
  if (lang) args.push("-l", lang);
  return args;
}

function getModelUrl(model: string): string {
  return `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${model}.bin`;
}

interface BinarySource {
  url: string;
  format: "tar.gz" | "zip";
  /**
   * Hex sha256 of the archive. Required wherever the URL is not itself
   * content-addressed: a release asset is name-addressed and mutable, so
   * without this the bytes we execute are whatever the tag currently points at.
   */
  sha256?: string;
  /**
   * The archive's binary is statically linked, so it legitimately ships no
   * shared libraries. Exempts it from the zero-library guard; leave unset for
   * any dynamically linked build, where zero libraries means a broken archive.
   */
  staticBinary?: boolean;
  headers?: Record<string, string>;
}

/** Exported for tests — see `src/__tests__/whisper-binary-source.test.ts`. */
export const BINARY_SOURCES: Readonly<Record<string, Readonly<BinarySource>>> = {
  // Third-party personal repo — the weakest provenance in this table, so the
  // digest pin matters most here.
  "linux-x64": {
    url: "https://github.com/dscripka/whisper.cpp_binaries/releases/download/commit_3d42463/whisper-bin-linux-x64.tar.gz",
    format: "tar.gz",
    sha256: "63f69d39d3ec56a1f6828055d56f0625e0c5871c55578a141090a678c0b9383e",
    // The archive holds only main/server/quantize/bench and no shared objects.
    staticBinary: true,
  },
  // The two darwin entries are content-addressed (the sha256 is in the URL
  // path), so a conforming registry can only ever serve those exact bytes —
  // no separate pin needed. They remain Homebrew bottles because Mach-O
  // relocation differs from ELF and does not hit the interpreter bug above.
  "darwin-arm64": {
    url: "https://ghcr.io/v2/homebrew/core/whisper-cpp/blobs/sha256:f0901568c7babbd3022a043887007400e4b57a22d3a90b9c0824d01fa3a77270",
    format: "tar.gz",
    headers: { Authorization: "Bearer QQ==" },
  },
  "darwin-x64": {
    url: "https://ghcr.io/v2/homebrew/core/whisper-cpp/blobs/sha256:e6c2f78cbc5d6b311dfe24d8c5d4ffc68a634465c5e35ed11746068583d273c4",
    format: "tar.gz",
    headers: { Authorization: "Bearer QQ==" },
  },
  // Upstream's official Linux arm64 build. Previously pointed at a Homebrew
  // bottle, whose ELF interpreter is a literal "@@HOMEBREW_PREFIX@@/lib/ld.so"
  // placeholder that only `brew` rewrites on install — extracting the raw
  // tarball leaves an unrunnable binary that fails with a misleading ENOENT.
  "linux-arm64": {
    url: "https://github.com/ggml-org/whisper.cpp/releases/download/b4938/whisper-bin-ubuntu-arm64.tar.gz",
    format: "tar.gz",
    sha256: "94a33318650c57cc3d9a91439e0e3f0b94ba96bacd34203a06db395cf9204e40",
  },
  "win32-x64": {
    url: "https://github.com/ggml-org/whisper.cpp/releases/download/v1.7.6/whisper-bin-x64.zip",
    format: "zip",
    sha256: "0d2eca299c248f965bd0341bcb219db4b433c7f0c0ce2200d4df85765e8156a9",
  },
};

let warmupPromise: Promise<void> | null = null;

/**
 * Set when a freshly downloaded binary still will not run — i.e. this
 * platform's BINARY_SOURCES entry is wrong. warmupPromise is cleared on
 * failure and re-awaited per voice message, so without this latch every
 * inbound message would re-download the whole archive before failing again.
 */
let unsupportedPlatform: string | null = null;

type WhisperDebugLog = (message: string) => void;

function noopLog(): void {}

function getWhisperBinaryPath(): string {
  const suffix = process.platform === "win32" ? ".exe" : "";
  return join(BIN_DIR, `whisper-cli${suffix}`);
}

/** Runtime lib lookup path for the bundled whisper shared objects. */
function withLibraryPath(env: NodeJS.ProcessEnv): Record<string, string> {
  return {
    ...(env as Record<string, string>),
    LD_LIBRARY_PATH: [BIN_DIR, LIB_DIR, env.LD_LIBRARY_PATH].filter(Boolean).join(":"),
    DYLD_LIBRARY_PATH: [BIN_DIR, LIB_DIR, env.DYLD_LIBRARY_PATH].filter(Boolean).join(":"),
  };
}

function getModelPath(): string {
  return join(MODEL_FOLDER, `ggml-${getWhisperModel()}.bin`);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Shared objects whisper-cli needs at runtime.
 *
 * Matching on "whisper" alone silently drops libggml and leaves the binary
 * unloadable, which is how the linux-arm64 install stayed broken.
 */
export function isWhisperSharedLib(name: string): boolean {
  const isSharedLib =
    name.endsWith(".so") ||
    name.endsWith(".dylib") ||
    name.toLowerCase().endsWith(".dll") ||
    /\.so\.\d/.test(name);
  return isSharedLib && (name.includes("whisper") || name.includes("ggml"));
}

/**
 * Every runtime shared object in an extracted archive, by the name the loader asks for.
 *
 * Symlinks count. The linux-arm64 tarball ships `libggml.so.0 -> libggml.so.0.20.2`
 * and `libwhisper.so.1 -> libwhisper.so.1.9.3`, and `whisper-cli` is linked
 * against the SONAME names, not the fully versioned files. Dirent.isFile() is
 * false for a symlink, so filtering on it stages only the versioned targets and
 * leaves a binary that cannot find its libraries. A symlink is staged under its
 * own name; Bun.write(dest, Bun.file(src)) copies the target's bytes.
 *
 * Deliberately NOT wrapped in .catch(() => []). Swallowing a readdir failure
 * would stage zero libraries; combined with the binary write that yields an
 * install which passes every `--help` probe (which does not exercise ggml's
 * dlopen) while failing every real transcription. A throw is recoverable; a
 * silent empty copy is not. A dangling symlink throws from stat() for the same reason.
 */
export async function collectSharedLibs(
  extractDir: string,
): Promise<Array<{ name: string; srcPath: string }>> {
  const entries = await readdir(extractDir, { withFileTypes: true, recursive: true });
  const libs: Array<{ name: string; srcPath: string }> = [];
  for (const entry of entries) {
    const name = entry.name;
    if (!isWhisperSharedLib(name)) continue;
    const srcPath = join(entry.parentPath ?? entry.path ?? "", name);
    if (entry.isSymbolicLink()) {
      if (!(await stat(srcPath)).isFile()) continue;
    } else if (!entry.isFile()) {
      continue;
    }
    libs.push({ name, srcPath });
  }
  return libs;
}

/**
 * Refuse to install a dynamically linked binary from an archive that yielded no
 * libraries: the layout changed, and the `--help` probe would certify an install
 * that fails every real transcription. A source flagged `staticBinary` is exempt,
 * because it legitimately has none.
 */
export function assertSharedLibsStaged(
  platformKey: string,
  source: Readonly<BinarySource>,
  libCount: number,
): void {
  if (libCount > 0 || source.staticBinary) return;
  throw new Error(
    `whisper: no shared libraries found in the ${platformKey} archive — ` +
      `refusing to install a binary that cannot load its backend.`,
  );
}

/**
 * Where a runtime shared object must be written.
 *
 * BIN_DIR is not redundant: ggml dlopens its compute backend by searching
 * alongside the executable, a lookup no library-path variable affects. Drop
 * BIN_DIR and the binary still loads — `--help` exits 0 — but every
 * transcription fails with whisper-cli reporting `backends   = 0` at runtime.
 */
export function sharedLibTargets(name: string): string[] {
  return [join(LIB_DIR, name), join(BIN_DIR, name)];
}

/**
 * A binary that exists is not necessarily a binary that runs. A partial extract,
 * a missing `libggml`, or an archive whose ELF interpreter was never relocated
 * all leave a plausible-looking file on disk that dies at exec time — and an
 * existence check happily accepts it forever, so every transcription fails while
 * warmup reports success. Probe it instead: `--help` exits 0 when the loader can
 * resolve everything, and 127 when it cannot.
 */
export async function binaryIsRunnable(binaryPath: string): Promise<boolean> {
  if (!(await fileExists(binaryPath))) return false;
  try {
    // Async so the probe never stalls the event loop: warmup runs on the first
    // voice message and again on the ENOENT retry, both on the live message path.
    const proc = await spawnCaptured([binaryPath, "--help"], withLibraryPath(process.env));
    return proc.exitCode === 0;
  } catch {
    return false;
  }
}

/**
 * First file named after `names[0]`, else `names[1]`, ... anywhere under `dir`.
 * Names are tried in order over the whole tree, never "first listed wins": the
 * v1.7.6 Windows zip ships `Release/main.exe`, a deprecation stub that exits 1,
 * next to `whisper-cli.exe`, and NTFS lists `main.exe` first. Exported for tests.
 */
export async function findExecutable(
  dir: string,
  names: string[],
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  const suffix = platform === "win32" ? ".exe" : "";

  async function search(current: string, targets: string[]): Promise<string | null> {
    let entries: Awaited<ReturnType<typeof readdir>>;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      if (entry.isFile() && targets.includes(entry.name)) return fullPath;
      if (entry.isDirectory()) {
        const found = await search(fullPath, targets);
        if (found) return found;
      }
    }
    return null;
  }

  for (const name of names) {
    const found = await search(dir, suffix ? [name + suffix, name] : [name]);
    if (found) return found;
  }
  return null;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

async function downloadFile(
  url: string,
  destPath: string,
  headers?: Record<string, string>,
): Promise<void> {
  const tmpPath = destPath + ".tmp";
  let existingBytes = 0;

  try {
    existingBytes = (await stat(tmpPath)).size;
  } catch {}

  const reqHeaders: Record<string, string> = { ...headers };
  if (existingBytes > 0) {
    reqHeaders["Range"] = `bytes=${existingBytes}-`;
    console.log(`whisper: resuming download from ${formatBytes(existingBytes)}`);
  }

  const response = await fetch(url, { redirect: "follow", headers: reqHeaders });

  const isResume = response.status === 206 && existingBytes > 0;
  if (!isResume && !response.ok) {
    throw new Error(`Download failed (${response.status}): ${url}`);
  }

  // If server ignored Range and sent full file, start over
  if (existingBytes > 0 && response.status === 200) {
    existingBytes = 0;
    await rm(tmpPath, { force: true });
  }

  const contentLength = Number(response.headers.get("content-length") || 0);
  const totalSize = isResume ? existingBytes + contentLength : contentLength;
  const body = response.body;
  if (!body) throw new Error("No response body");

  // Stream to file with progress, appending if resuming
  const fh = await open(tmpPath, isResume ? "a" : "w");
  let received = isResume ? existingBytes : 0;
  let lastLog = Date.now();

  try {
    for await (const chunk of body) {
      await fh.write(new Uint8Array(chunk));
      received += chunk.byteLength;
      if (totalSize > 0 && Date.now() - lastLog > 2000) {
        const pct = Math.round((received / totalSize) * 100);
        console.log(
          `whisper: downloading ${formatBytes(received)} / ${formatBytes(totalSize)} (${pct}%)`,
        );
        lastLog = Date.now();
      }
    }
  } finally {
    await fh.close();
  }

  await rename(tmpPath, destPath);
}

/**
 * Argv that extracts a zip archive. `unzip` is not on a stock Windows; the
 * bsdtar in System32 (Windows 10 1803+) reads zip. Called by absolute path:
 * a Git for Windows GNU `tar` earlier on PATH cannot read zip and treats
 * `C:` as a remote host. Exported for tests.
 */
export function zipExtractCommand(
  archivePath: string,
  extractDir: string,
  platform: NodeJS.Platform = process.platform,
  systemRoot: string = process.env.SystemRoot ?? "C:\\Windows",
): string[] {
  if (platform === "win32") {
    const tar = win32.join(systemRoot, "System32", "tar.exe");
    return [tar, "-xf", archivePath, "-C", extractDir];
  }
  return ["unzip", "-o", archivePath, "-d", extractDir];
}

async function downloadAndExtractBinary(): Promise<void> {
  const platformKey = `${process.platform}-${process.arch}`;
  const source = BINARY_SOURCES[platformKey];
  if (!source) {
    throw new Error(
      `No pre-built whisper binary for ${platformKey}. Supported: ${Object.keys(BINARY_SOURCES).join(", ")}`,
    );
  }

  const extractDir = join(TMP_FOLDER, "extract");
  await rm(extractDir, { recursive: true, force: true });
  await mkdir(extractDir, { recursive: true });

  const archiveExt = source.format === "tar.gz" ? "tar.gz" : "zip";
  const archivePath = join(TMP_FOLDER, `whisper-bin.${archiveExt}`);

  console.log(`whisper: downloading binary for ${platformKey}...`);
  await downloadFile(source.url, archivePath, source.headers);

  // These bytes get chmod 0755'd and executed with the daemon's full
  // environment, so verify them before we ever reach that point.
  if (source.sha256) {
    const digest = new Bun.CryptoHasher("sha256")
      .update(await Bun.file(archivePath).arrayBuffer())
      .digest("hex");
    if (digest !== source.sha256) {
      await rm(archivePath, { force: true });
      throw new Error(
        `whisper: archive digest mismatch for ${platformKey} — expected ${source.sha256}, got ${digest}`,
      );
    }
  }
  console.log("whisper: extracting...");
  if (source.format === "tar.gz") {
    const proc = Bun.spawnSync(["tar", "xzf", archivePath, "-C", extractDir]);
    if (proc.exitCode !== 0) {
      throw new Error(`Failed to extract tar.gz: ${proc.stderr.toString()}`);
    }
  } else {
    const proc = Bun.spawnSync(zipExtractCommand(archivePath, extractDir));
    if (proc.exitCode !== 0) {
      throw new Error(`Failed to extract zip: ${proc.stderr.toString()}`);
    }
  }

  // Find the whisper binary (could be named whisper-cli or main)
  const found = await findExecutable(extractDir, ["whisper-cli", "main"]);
  if (!found) {
    throw new Error("Could not find whisper-cli or main binary in downloaded archive");
  }

  // Everything above is staging. Only now, with a verified archive, a located
  // binary and a non-empty library set in hand, do we touch the live install.
  //
  // Ordering matters: this runs on the repair path too, and binaryIsRunnable()
  // cannot distinguish a permanently broken binary from a transient spawn
  // failure (memory pressure, fd exhaustion). Wiping before the replacement is
  // proven good would turn a bad probe plus an unreachable download host into a
  // destroyed install, where previously a failed download was a harmless no-op.
  const stagedLibs = await collectSharedLibs(extractDir);

  assertSharedLibsStaged(platformKey, source, stagedLibs.length);

  // Replace rather than overwrite: a library present in the previous archive but
  // absent from this one would otherwise survive, and both dirs are on the
  // loader path (BIN_DIR is also ggml's dlopen search dir). That matters right
  // now — existing arm64 installs hold objects from the old Homebrew source.
  await rm(BIN_DIR, { recursive: true, force: true });
  await rm(LIB_DIR, { recursive: true, force: true });
  await mkdir(BIN_DIR, { recursive: true });
  await mkdir(LIB_DIR, { recursive: true });

  const destBinary = getWhisperBinaryPath();
  await Bun.write(destBinary, Bun.file(found));
  await chmod(destBinary, 0o755);

  for (const { name, srcPath } of stagedLibs) {
    // Written to BOTH dirs on purpose — see sharedLibTargets().
    for (const destPath of sharedLibTargets(name)) {
      await Bun.write(destPath, Bun.file(srcPath));
    }
  }

  // Cleanup
  await rm(extractDir, { recursive: true, force: true });
  await rm(archivePath, { force: true });
  console.log("whisper: binary ready");
}

async function downloadModel(): Promise<void> {
  const model = getWhisperModel();
  const modelPath = getModelPath();
  if (await fileExists(modelPath)) return;

  await mkdir(MODEL_FOLDER, { recursive: true });
  console.log(`whisper: downloading model ${model}...`);
  await downloadFile(getModelUrl(model), modelPath);
  console.log("whisper: model ready");
}

/**
 * What warmup must do about the installed binary.
 *
 * The distinction that matters is "repair": a binary that is present but will
 * not run. Deciding on presence alone is the bug that left linux-arm64 silently
 * broken for months — the file was there, so warmup reported success forever
 * and every transcription failed.
 */
export type WarmupAction = "ok" | "install" | "repair";

export async function decideWarmupAction(binaryPath: string): Promise<WarmupAction> {
  if (await binaryIsRunnable(binaryPath)) return "ok";
  return (await fileExists(binaryPath)) ? "repair" : "install";
}

/**
 * Whether the "this platform's binary will not run" latch still holds.
 *
 * One failed probe cannot tell a wrong BINARY_SOURCES entry from a transient
 * spawn failure (memory pressure, descriptor exhaustion). Latching for the life
 * of the daemon would keep voice transcription off after the condition clears,
 * so each warmup re-probes the binary that is already on disk. The probe is cheap
 * and never downloads; the latch only exists to stop re-downloading per message.
 */
export async function reprobeUnsupportedLatch(
  latch: string | null,
  binaryPath: string,
): Promise<string | null> {
  if (!latch) return null;
  return (await binaryIsRunnable(binaryPath)) ? null : latch;
}

async function prepareWhisperAssets(printOutput: boolean): Promise<void> {
  const startedAt = Date.now();
  const binaryPath = getWhisperBinaryPath();
  // Fail fast instead of re-downloading a known-bad archive on every message.
  unsupportedPlatform = await reprobeUnsupportedLatch(unsupportedPlatform, binaryPath);
  if (unsupportedPlatform) throw new Error(unsupportedPlatform);
  console.log(`whisper warmup: start root=${WHISPER_ROOT} model=${getWhisperModel()}`);
  await mkdir(WHISPER_ROOT, { recursive: true });
  await mkdir(TMP_FOLDER, { recursive: true });

  const action = await decideWarmupAction(binaryPath);
  if (action === "ok") {
    console.log("whisper warmup: binary exists");
  } else {
    if (action === "repair") {
      console.log("whisper warmup: existing binary is not runnable, re-downloading");
    }
    await downloadAndExtractBinary();
    // One retry only — if a freshly downloaded binary still will not exec, the
    // platform source is wrong and silently looping would hide that.
    if (!(await binaryIsRunnable(binaryPath))) {
      unsupportedPlatform =
        `whisper: downloaded binary for ${process.platform}-${process.arch} is not runnable ` +
        `(${binaryPath}). The platform's BINARY_SOURCES entry is likely wrong for this system.`;
      throw new Error(unsupportedPlatform);
    }
  }

  await downloadModel();
  console.log(`whisper warmup: complete in ${Date.now() - startedAt}ms`);
}

function ensureOggDeps(): void {
  const marker = join(PLUGIN_ROOT, "node_modules", "ogg-opus-decoder");
  try {
    statSync(marker);
  } catch {
    console.log("whisper: installing ogg-opus-decoder...");
    const pkgMgr = (() => {
      try {
        execSync("bun --version", { stdio: "ignore" });
        return "bun";
      } catch {}
      return "npm";
    })();
    execSync(`${pkgMgr} install`, { cwd: PLUGIN_ROOT, stdio: "inherit" });
  }
}

/**
 * Longest a decode, a whisper run or an STT request may take. Generous, since a long recording on
 * a slow CPU is legitimate: it is there so that a hung one cannot block `transcribeQueue` for good.
 */
const TRANSCRIBE_TIMEOUT_MS = 15 * 60_000;

/**
 * Run a command off the event loop. stdout and stderr are drained concurrently
 * with the wait for exit, so a full pipe cannot deadlock the child. A command
 * still running after `timeoutMs` is killed, and the call throws.
 */
export async function spawnCaptured(
  cmd: string[],
  env?: Record<string, string | undefined>,
  timeoutMs = TRANSCRIBE_TIMEOUT_MS,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", env });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, timeoutMs);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).finally(() => clearTimeout(timer));
  if (timedOut) throw new Error(`${basename(cmd[0] ?? "")} killed after ${timeoutMs / 1000}s`);
  return { exitCode, stdout, stderr };
}

/** Concurrency-1 queue: one local transcription at a time, other traffic keeps flowing. */
let transcribeQueue: Promise<unknown> = Promise.resolve();

function runExclusive<T>(task: () => Promise<T>): Promise<T> {
  const run = transcribeQueue.then(task, task);
  transcribeQueue = run.catch(() => {});
  return run;
}

async function decodeOggOpusToWavViaNode(
  inputPath: string,
  wavPath: string,
  log: WhisperDebugLog,
): Promise<void> {
  ensureOggDeps();
  log(`voice decode: running node converter`);
  const result = await spawnCaptured(["node", OGG_MJS_CONVERTER, inputPath, wavPath]).catch(
    (err: unknown) => ({ exitCode: null, stdout: "", stderr: String(err) }),
  );

  if (result.exitCode !== 0) {
    const stderr = result.stderr.trim();
    const stdout = result.stdout.trim();
    throw new Error(
      `node decode failed (exit ${result.exitCode ?? "unknown"})${stderr ? `: ${stderr}` : stdout ? `: ${stdout}` : ""}`,
    );
  }

  if (result.stderr.trim()) log(`voice decode(node): ${result.stderr.trim()}`);
  log(`voice decode: node converter completed`);
}

async function ensureWavInput(inputPath: string, log: WhisperDebugLog): Promise<string> {
  const ext = extname(inputPath).toLowerCase();
  log(`voice input: path=${inputPath} ext=${ext || "(none)"}`);
  if (ext === ".wav") return inputPath;

  if (ext !== ".ogg" && ext !== ".oga") {
    throw new Error(
      `unsupported audio format "${ext || "(none)"}" without ffmpeg; supported: .oga, .ogg, .wav`,
    );
  }

  const wavPath = join(TMP_FOLDER, `${basename(inputPath, extname(inputPath))}-${Date.now()}.wav`);
  await decodeOggOpusToWavViaNode(inputPath, wavPath, log);
  return wavPath;
}

export function warmupWhisperAssets(options?: { printOutput?: boolean }): Promise<void> {
  const printOutput = options?.printOutput ?? false;
  if (!warmupPromise) {
    console.log(`whisper warmup: creating warmup promise printOutput=${printOutput}`);
    warmupPromise = prepareWhisperAssets(printOutput).catch((err) => {
      console.error(`whisper warmup: failed - ${err instanceof Error ? err.message : String(err)}`);
      warmupPromise = null;
      throw err;
    });
  } else {
    console.log("whisper warmup: reusing in-flight warmup promise");
  }
  return warmupPromise;
}

async function transcribeViaApi(
  inputPath: string,
  baseUrl: string,
  model: string,
  log: WhisperDebugLog,
): Promise<string> {
  const apiModel = model || "Systran/faster-whisper-large-v3";
  const url = `${baseUrl}/v1/audio/transcriptions`;
  log(`voice transcribe: using STT API url=${url} model=${apiModel}`);

  const audioBytes = await readFile(inputPath);
  const ext = extname(inputPath).toLowerCase().replace(".", "") || "ogg";
  const mimeMap: Record<string, string> = {
    ogg: "audio/ogg",
    oga: "audio/ogg",
    wav: "audio/wav",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    webm: "audio/webm",
  };
  const mimeType = mimeMap[ext] ?? "audio/ogg";

  const form = new FormData();
  form.append("file", new Blob([audioBytes], { type: mimeType }), `audio.${ext}`);
  form.append("model", apiModel);

  const response = await fetch(url, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`STT API error (${response.status}): ${body}`);
  }

  const data = (await response.json()) as { text?: string };
  const transcript = (data.text ?? "").trim();
  log(`voice transcribe: API transcript chars=${transcript.length}`);
  return transcript;
}

export async function transcribeAudioToText(
  inputPath: string,
  options?: { debug?: boolean; log?: WhisperDebugLog },
): Promise<string> {
  const log = options?.debug ? (options?.log ?? console.log) : noopLog;

  const stt = getSettings().stt;
  if (stt?.baseUrl) {
    return transcribeViaApi(inputPath, stt.baseUrl, stt.model, log);
  }
  return runExclusive(() => transcribeLocal(inputPath, log));
}

async function transcribeLocal(inputPath: string, log: WhisperDebugLog): Promise<string> {
  await warmupWhisperAssets();
  log(`voice transcribe: warmup ready cwd=${process.cwd()} input=${inputPath}`);
  try {
    const inputStat = await stat(inputPath);
    log(`voice transcribe: input size=${inputStat.size} bytes`);
  } catch (err) {
    log(
      `voice transcribe: failed to stat input - ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const wavPath = await ensureWavInput(inputPath, log);
  const shouldCleanup = wavPath !== inputPath;
  log(`voice transcribe: using wav=${wavPath} cleanup=${shouldCleanup}`);

  const binaryPath = getWhisperBinaryPath();
  const modelPath = getModelPath();
  const language = getWhisperLanguage();
  log(`voice transcribe: language=${language ?? "(whisper default)"}`);

  const runTranscription = async () => {
    const proc = await spawnCaptured(
      buildWhisperArgs(binaryPath, modelPath, wavPath, language),
      withLibraryPath(process.env),
    );

    if (proc.exitCode !== 0) {
      throw new Error(
        `whisper transcription failed (exit ${proc.exitCode}): ${proc.stderr.trim()}`,
      );
    }

    return proc.stdout;
  };

  try {
    let rawOutput: string;
    try {
      rawOutput = await runTranscription();
    } catch (err) {
      if (!(err instanceof Error) || !err.message.includes("ENOENT")) throw err;
      log("voice transcribe: missing whisper executable, forcing re-download and retry");
      warmupPromise = null;
      await rm(BIN_DIR, { recursive: true, force: true });
      await warmupWhisperAssets();
      rawOutput = await runTranscription();
    }

    const transcript = rawOutput
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && line !== "[BLANK_AUDIO]")
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();

    log(`voice transcribe: transcript chars=${transcript.length}`);
    return transcript;
  } finally {
    if (shouldCleanup) {
      log(`voice transcribe: cleanup wav=${wavPath}`);
      await rm(wavPath, { force: true }).catch(() => {});
    }
  }
}
