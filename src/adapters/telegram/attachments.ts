/**
 * Telegram adapter — inbound voice/audio download + transcription.
 *
 * The bus adapter used to forward voice notes as metadata only
 * (`{ kind: "voice", file_id }`), so the agent received an empty prompt. This
 * module resolves each voice/audio `file_id` via `getFile`, hands the download
 * URL to the shared attachment pipeline (`../attachment-pipeline`) — the same
 * path the Discord adapter uses — and returns the manifest (with transcript)
 * to append to the prompt text.
 *
 * The bot token is part of the Telegram file URL. It never appears in a log
 * line, a manifest note or a thrown error: every string that leaves this
 * module passes through {@link redactToken}.
 *
 * Lives in its own file to keep `index.ts` under the file-size ceiling.
 */

import { join } from "node:path";
import type { AttachmentsConfig } from "../../config";
import {
  buildAttachmentManifest,
  cleanupAttachments,
  DEFAULT_FETCH_TIMEOUT_MS,
  processAttachments,
  type InboundAttachment,
  type ProcessedAttachment,
} from "../attachment-pipeline";
import type { TelegramApi, TelegramMessage } from "./types";

export const TELEGRAM_FILE_HOSTS = ["api.telegram.org"];
const FILE_API_BASE = "https://api.telegram.org/file/bot";

export interface TelegramVoiceDeps {
  api: TelegramApi;
  token: string;
  cfg: AttachmentsConfig;
  agentId: string;
  fetchFn: typeof fetch;
  transcribe: (inputPath: string) => Promise<string>;
  log: (msg: string) => void;
}

/** Replace every occurrence of the bot token with `<token>`. */
export function redactToken(text: string, token: string): string {
  if (!token) return text;
  return text.split(token).join("<token>");
}

/** True when the message carries something this module transcribes. */
export function hasTranscribableAudio(message: TelegramMessage): boolean {
  return Boolean(message.voice || message.audio);
}

/** Extension the whisper path understands (.oga/.ogg/.wav), from the file path. */
function extensionOf(filePath: string | undefined, fallback: string): string {
  const m = filePath?.match(/\.([A-Za-z0-9]{1,5})$/);
  return m?.[1] ? `.${m[1].toLowerCase()}` : fallback;
}

/**
 * Download + transcribe the message's voice/audio and return a manifest block
 * for the prompt text, and whether it holds a transcript. The block is "" when the pipeline is disabled, the message
 * has no voice/audio, or the API client can't resolve files (`getFile`
 * missing). Never throws for a single bad file: failures become manifest notes.
 */
export async function processTelegramVoice(
  message: TelegramMessage,
  deps: TelegramVoiceDeps,
): Promise<{ manifest: string; transcribed: boolean }> {
  const { api, token, cfg, agentId } = deps;
  const nothing = { manifest: "", transcribed: false };
  const log = (m: string) => deps.log(redactToken(m, token));
  if (!cfg.enabled || !hasTranscribableAudio(message)) return nothing;
  if (typeof api.getFile !== "function") return nothing;

  const sources: Array<{ file_id: string; size?: number; mime?: string; name: string }> = [];
  if (message.voice) {
    sources.push({
      file_id: message.voice.file_id,
      size: message.voice.file_size,
      mime: message.voice.mime_type ?? "audio/ogg",
      name: `voice-${message.message_id}`,
    });
  }
  if (message.audio) {
    sources.push({
      file_id: message.audio.file_id,
      size: message.audio.file_size,
      mime: message.audio.mime_type,
      name: message.audio.file_name ?? `audio-${message.message_id}`,
    });
  }

  const inbound: InboundAttachment[] = [];
  const failed: ProcessedAttachment[] = [];
  for (const src of sources) {
    try {
      // Bounded like the download itself (the pipeline aborts that after
      // DEFAULT_FETCH_TIMEOUT_MS): a stalled getFile must not hold the update loop.
      const res = await api.getFile(
        { file_id: src.file_id },
        AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
      );
      const filePath = res.ok ? res.result?.file_path : undefined;
      if (!filePath) throw new Error("getFile returned no file_path");
      const ext = extensionOf(filePath, ".oga");
      const filename = /\.[A-Za-z0-9]{1,5}$/.test(src.name) ? src.name : `${src.name}${ext}`;
      inbound.push({
        id: src.file_id,
        filename,
        url: `${FILE_API_BASE}${token}/${filePath}`,
        contentType: src.mime,
        size: res.result?.file_size ?? src.size ?? 0,
        kind: "voice",
      });
    } catch (err) {
      const msg = redactToken(err instanceof Error ? err.message : String(err), token);
      log(`[telegram-adapter] getFile failed for '${src.name}': ${msg}`);
      failed.push({
        filename: src.name,
        kind: "voice",
        contentType: src.mime,
        size: src.size ?? 0,
        note: `download failed: ${msg}`,
      });
    }
  }

  const baseRoot = cfg.rootDir.trim() || join(process.cwd(), ".claudeclaw", "inbound-attachments");
  const safeSeg = (s: string) => s.replace(/[^0-9A-Za-z._-]/g, "_").slice(0, 64) || "x";
  const rootDir = join(
    baseRoot,
    safeSeg(agentId),
    safeSeg(`tg-${message.chat.id}-${message.message_id}`),
  );

  if (cfg.retentionHours > 0) {
    void cleanupAttachments(baseRoot, cfg.retentionHours * 60 * 60 * 1000, { log }).catch(() => {});
  }

  // A fetch error message may echo the URL (and with it the token): rethrow
  // with the token redacted so neither the pipeline log nor its note leaks it.
  const safeFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    try {
      return await deps.fetchFn(input, init);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(redactToken(msg, token));
    }
  }) as typeof fetch;

  const processed =
    inbound.length === 0
      ? []
      : await processAttachments(
          inbound,
          {
            enabled: cfg.enabled,
            maxBytes: cfg.maxBytes,
            maxInlineTextBytes: cfg.maxInlineTextBytes,
            maxAttachmentsPerMessage: cfg.maxAttachmentsPerMessage,
            maxTranscribeBytes: cfg.maxTranscribeBytes,
            rootDir,
            transcribeVoice: cfg.transcribeVoice,
            allowedHosts: TELEGRAM_FILE_HOSTS,
          },
          { fetchFn: safeFetch, transcribe: deps.transcribe, log },
        );

  const all = [...failed, ...processed].map((p) =>
    p.note ? { ...p, note: redactToken(p.note, token) } : p,
  );
  return {
    manifest: redactToken(buildAttachmentManifest(all), token),
    transcribed: all.some((p) => Boolean(p.transcript)),
  };
}
