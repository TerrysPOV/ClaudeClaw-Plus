/**
 * Telegram Bot adapter (Sprint 3 Agent B). Spec §5.5.2; coordination
 * `src/bus/SPRINT_3_PLAN.md`. Mirrors `src/commands/telegram.ts` (legacy
 * PTY listener) but speaks only to `BusCore`. The legacy file stays;
 * Sprint 5 flips `runtime: bus` and retires it. Out of scope: file-bytes
 * upload pipeline (file_ids only). Agent-reply text is converted to Telegram
 * HTML (see {@link sendHtml} / `./format`) so Claude's markdown renders.
 */

import type { BusCore, Subscription } from "../../bus/core";
import { type AllowlistState, isAllowedBy } from "../../allowlist";
import { openInboundReceipt } from "../../bus/receipt-wiring";
import { getDefaultReceiptStore, type OpenReceipt, type ReceiptStore } from "../../bus/receipt";
import {
  CHANNEL_DRIVEN_ORIGINS,
  type BusEvent,
  type BusOrigin,
  type PermissionRequest,
  isTailerOriginEvent,
  withSynthesizedNotice,
} from "../../bus/types";
import {
  defaultOutboxPath,
  getTelegramOutbox,
  type OutboxChunk,
  type TelegramOutbox,
} from "../../telegram-outbox";
import { quietHoldUntil, type QuietHoursState } from "../../quiet-hours";
import { createTelegramApi } from "./api";
import { extractReactionDirectives } from "./directives";
import { markdownToTelegramHtml, isTelegramHtmlParseError } from "./format";
import { buildPromptMetadata } from "./metadata";
import { hasTranscribableAudio, processTelegramVoice, redactToken } from "./attachments";
import { getSettings, type AttachmentsConfig } from "../../config";
import { transcribeAudioToText } from "../../whisper";
import {
  ackForResolution,
  decisionStripsKeyboard,
  describeResolverFailure,
  parseResolverVerdict,
  redactResolverDiagnostics,
  runPendingResolver,
} from "./pending-resolver";
import type {
  TelegramApi,
  TelegramCallbackQuery,
  TelegramInlineKeyboardButton,
  TelegramMessage,
  TelegramUpdate,
} from "./types";

export interface TelegramAdapterOptions {
  bus: BusCore;
  /** Bot token (`123:abc…`). Used for the default HTTP API client. */
  token: string;
  /**
   * Numeric user IDs allowed to talk to the bot. Empty list rejects all
   * unless `allowAllUsers` is set — see `src/allowlist.ts`.
   */
  allowedUserIds: number[];
  /** Accept every user regardless of `allowedUserIds`. Default false. */
  allowAllUsers?: boolean;
  /**
   * Current allow-list, read on every inbound event so a settings reload
   * applies without a restart (#520). Absent = `allowedUserIds` /
   * `allowAllUsers` above, fixed at construction.
   */
  allowlist?: () => AllowlistState<number>;
  /** chat-id → agent_id routing. `defaultAgentId` covers fall-through. */
  routing: {
    chats: Record<string, string>;
    defaultAgentId?: string;
  };
  /** Poll interval ms between successive `getUpdates` calls. Default 1000. */
  pollIntervalMs?: number;
  /**
   * When false, the adapter wires outbound (`response.text` → send) but never
   * starts the inbound `getUpdates` long-poll — a send-only deployment. Mirrors
   * the legacy pty path (`if (receiveEnabled) startPolling()` in
   * `start.ts` initTelegram). Defaults to true. See #201.
   */
  receiveEnabled?: boolean;
  /** Milliseconds before an unanswered turn's receipt (#211) auto-closes as
   *  `timeout`. Defaults to 5 min (RECEIPT_TIMEOUT_MS). Lowered in tests. */
  receiptTimeoutMs?: number;
  /** Override the absolute-ceiling multiple of receiptTimeoutMs (default 12). */
  receiptMaxBudgetMultiplier?: number;
  /** Receipt store (#211). Defaults to the process-wide singleton; tests
   *  inject an isolated store so they never touch the real receipts.jsonl. */
  receiptStore?: ReceiptStore;
  /** Override the API client (tests inject a fake). */
  api?: TelegramApi;
  /**
   * Durable retry for lost proactive sends (final replies, operator alerts).
   * Defaults to the process-wide outbox in the daemon's state dir when the
   * real API client is used, and to none when `api` is injected, so tests
   * never write to the working directory unless they pass one.
   */
  outbox?: TelegramOutbox | null;
  /**
   * Quiet hours (#512), read on every proactive send so a settings reload
   * applies without a restart. Absent, or no windows = nothing is held.
   */
  quietHours?: () => QuietHoursState | undefined;
  /** Optional structured logger; defaults to `console`. */
  logger?: Pick<Console, "warn" | "info" | "error">;
  /** Attachment pipeline config; defaults to live `settings.attachments`. */
  attachments?: AttachmentsConfig;
  /** Voice transcriber; defaults to `transcribeAudioToText` (whisper / STT API). */
  transcribe?: (inputPath: string) => Promise<string>;
  /** Fetch used to download files; defaults to global `fetch` (tests inject). */
  fetchFn?: typeof fetch;
}

/**
 * Per-agent target context. `[react:<emoji>]` UX needs the originating
 * message id, so we hold the last inbound per agent. One slot per agent
 * is enough for Sprint 3's single-user-bot pattern.
 */
interface PendingPrompt {
  chat_id: number;
  /** Telegram message id of the inbound user message — reaction target. */
  source_message_id: number;
  /** Optional forum-topic thread id, propagated to outbound sends. */
  message_thread_id?: number;
  /**
   * Sender of the inbound that set this entry. Re-checked against the live
   * allow-list before chat-less output reuses the entry (#521).
   */
  user_id?: number;
}

/** In-flight `system.request_human` correlation; next chat reply answers it. */
interface PendingHumanAsk {
  ask_id: string;
  agent_id: string;
}

/**
 * #512: a reply to a scheduled turn (cron / heartbeat) is unprompted, so quiet
 * hours hold it. Every other origin may be answering the user and is never held.
 */
function isProactiveReply(event: BusEvent): boolean {
  const origin = (event.payload as { origin?: string } | undefined)?.origin;
  return origin === "cron" || origin === "heartbeat";
}

/**
 * Reject bus events owned by a DIFFERENT channel-driven adapter.
 *
 * Post-#137 prod incident: webui-originated replies (`origin: "webui"`)
 * were leaking into Telegram (and Discord, Slack) because the adapters
 * only checked their own origin tag and otherwise fell back to fan-out.
 *
 * Codex P1 on #138: scheduler emits prompts with explicit
 * `origin: "cron" | "heartbeat"`, so a blunt "drop if origin is set"
 * rule would silently stop scheduler replies reaching any channel.
 * Only FOREIGN CHANNEL-DRIVEN origins (discord / slack / webui) drop;
 * non-channel origins (cron / heartbeat / cli / rest) fall through to
 * the normal fan-out path.
 */
function eventBelongsToTelegram(event: BusEvent): boolean {
  const origin = (event.payload as { origin?: string } | undefined)?.origin;
  if (origin === undefined || origin === "telegram") return true;
  return !CHANNEL_DRIVEN_ORIGINS.has(origin as BusOrigin);
}

/** How long `stop()` waits for the notices about messages it drops. */
const VOICE_DROP_NOTICE_WAIT_MS = 2000;

export class TelegramAdapter {
  private readonly bus: BusCore;
  private readonly api: TelegramApi;
  private readonly outbox: TelegramOutbox | null;
  /** Read on every inbound event so a settings reload applies (#520). */
  private readonly allowlist: () => AllowlistState<number>;
  private readonly routingChats: Record<string, string>;
  private readonly defaultAgentId: string | undefined;
  private readonly pollIntervalMs: number;
  /** When false, skip the inbound long-poll (send-only). See #201. */
  private readonly receiveEnabled: boolean;
  private readonly receiptTimeoutMs: number;
  private readonly receiptMaxBudgetMultiplier: number;
  private readonly receiptStore: ReceiptStore;
  private readonly logger: Pick<Console, "warn" | "info" | "error">;
  private readonly quietHours: (() => QuietHoursState | undefined) | undefined;

  /** getUpdates offset cursor — bumped past the highest processed update_id. */
  private nextOffset = 0;
  /** Generation counter — bumped by `stop()` to abort the long-poll loop. */
  private generation = 0;
  /** Chats with a voice message in work, and the messages waiting behind it, in arrival order. */
  private readonly voiceQueues = new Map<
    number,
    { tail: Promise<void>; waiting: Set<TelegramMessage> }
  >();
  private running = false;
  /** AbortController for the in-flight `getUpdates` call. */
  private inflightAbort: AbortController | null = null;

  /** Live subscriptions keyed by agent_id. Cleaned up by `stop()`. */
  private readonly subscriptions = new Map<string, Subscription[]>();

  /** Last inbound per agent — target for outbound + reaction message id. */
  private readonly lastChatPerAgent = new Map<string, PendingPrompt>();
  /**
   * Last-known forum-topic id per chat. Codex review on #139: when chat A
   * (forum topic 5) and chat B share the same agent and prompts interleave,
   * `lastChatPerAgent` only holds one chat at a time, so the origin_id route
   * for the OTHER chat would drop its `message_thread_id` and reply to the
   * supergroup's general topic instead of the originating thread. Populated
   * on every inbound; read by {@link targetForOriginOrAgent} when the cache
   * doesn't match the origin_id chat. Holds `undefined` for non-forum chats
   * so the difference between "never seen" and "non-threaded" is observable.
   */
  private readonly lastTopicPerChat = new Map<number, number | undefined>();
  /** Last outbound bot message per agent — target for edit_message + spinner. */
  private readonly lastBotMessage = new Map<
    string,
    { chat_id: number; message_id: number; message_thread_id?: number }
  >();
  /** Active spinner animation per agent. */
  private readonly spinnerState = new Map<
    string,
    {
      baseText: string;
      frame: number;
      chat_id: number;
      message_id: number;
      timer: ReturnType<typeof setInterval>;
    }
  >();
  /** Agents with a live turn message (placeholder/progress) the next reply edits in place. */
  private readonly turnActive = new Set<string>();
  /** Text the agent put in the live turn message (progress / edit_message).
   *  Absent while it is still the bare placeholder. A silent final keeps a
   *  message that carries text and only deletes the bare placeholder. */
  private readonly liveText = new Map<string, string>();

  /** Open per-message receipts (#211) keyed by convKey. Closed on the
   *  first final reply (`turn_observed`) or by timeout (`timeout`), so an
   *  unanswered Telegram turn becomes legible in receipts.jsonl instead of
   *  the opaque silence that motivated #207. */
  private readonly openReceipts = new Map<
    string,
    { receipt: OpenReceipt; timer: ReturnType<typeof setTimeout> }
  >();

  /** Mirror of webui-bridge's DEFAULT_PROMPT_TIMEOUT_MS — a turn that never
   *  produces a final reply closes its receipt as `timeout` after this. */
  private static readonly RECEIPT_TIMEOUT_MS = 5 * 60 * 1000;
  /** Default multiple of `receiptTimeoutMs` (from a receipt's `received_at`) at
   *  which the inactivity rearm hits an ABSOLUTE ceiling and closes with the
   *  DISTINCT reason `max_turn_budget_exceeded` (kept apart from a genuine
   *  no-reply timeout). This is a COARSE safety-valve for deployments WITHOUT
   *  external monitoring: it bounds an otherwise never-closing receipt without
   *  dropping the turn (a still-running turn still delivers via the reply tool,
   *  and the distinct reason means a wedge watchdog does not treat it as a
   *  no-reply wedge). Precise stuck-vs-slow detection belongs to an operator
   *  liveness probe gated on real API-token flow, not a wall-clock cap — so the
   *  default is deliberately generous. Override via `receiptMaxBudgetMultiplier`. */
  private static readonly DEFAULT_MAX_TURN_BUDGET_MULTIPLIER = 12;
  /** request_id → context; callback_query routes back to `ingestPermissionDecision`. */
  private readonly pendingPermissions = new Map<string, { agent_id: string; chat_id: number }>();
  /** chat_id → pending ask. The next plain-text reply resolves it. */
  /**
   * Pending `request_human` keyed by `${agentId}:${chatId}` so multi-agent
   * configs sharing a chat don't collide. PR #113 review (agent #2):
   * earlier chat-id-only keying matched Telegram's documented single-user
   * pattern, but breaks the moment `routing.chats` maps multiple chats to
   * different agents AND the operator shares one chat across them. Discord
   * adapter already uses the composite key — symmetry restored.
   */
  private readonly pendingHumanAsks = new Map<string, PendingHumanAsk>();

  /** Loop promise so `stop()` can await graceful exit. */
  private loopPromise: Promise<void> | null = null;

  /** Bot token — only for file downloads; always redacted from logs. */
  private readonly token: string;
  private readonly attachmentsCfg?: AttachmentsConfig;
  private readonly transcribeFn: (inputPath: string) => Promise<string>;
  private readonly fetchFn: typeof fetch;

  constructor(opts: TelegramAdapterOptions) {
    if (!opts.bus) throw new Error("TelegramAdapter: `bus` is required");
    if (!opts.token) throw new Error("TelegramAdapter: `token` is required");
    if (!opts.routing) throw new Error("TelegramAdapter: `routing` is required");

    this.bus = opts.bus;
    this.token = opts.token;
    this.attachmentsCfg = opts.attachments;
    this.transcribeFn = opts.transcribe ?? transcribeAudioToText;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.api = opts.api ?? createTelegramApi(opts.token);
    const outboxSender = (chatId: number, chunk: OutboxChunk, threadId?: number) =>
      this.sendOutboxChunk(chatId, chunk, threadId);
    if (opts.outbox !== undefined) {
      this.outbox = opts.outbox;
      this.outbox?.setSender(outboxSender);
    } else {
      this.outbox = opts.api ? null : getTelegramOutbox(defaultOutboxPath(), outboxSender);
    }
    const mounted = { allowedUserIds: opts.allowedUserIds, allowAllUsers: opts.allowAllUsers };
    this.allowlist = opts.allowlist ?? (() => mounted);
    // #525: output held or queued for retry is re-checked when it drains, with
    // the same live list as targetForAgent (#521) and the inbound gates (#520).
    this.outbox?.setRecipientCheck((userId) => isAllowedBy(this.allowlist(), userId));
    this.routingChats = { ...opts.routing.chats };
    this.defaultAgentId = opts.routing.defaultAgentId;
    this.pollIntervalMs = opts.pollIntervalMs ?? 1000;
    this.receiveEnabled = opts.receiveEnabled ?? true;
    this.receiptTimeoutMs = opts.receiptTimeoutMs ?? TelegramAdapter.RECEIPT_TIMEOUT_MS;
    this.receiptMaxBudgetMultiplier =
      opts.receiptMaxBudgetMultiplier ?? TelegramAdapter.DEFAULT_MAX_TURN_BUDGET_MULTIPLIER;
    this.receiptStore = opts.receiptStore ?? getDefaultReceiptStore();
    this.logger = opts.logger ?? console;
    this.quietHours = opts.quietHours;
    const quietHours = opts.quietHours;
    if (quietHours) this.outbox?.setQuietHours((now) => quietHoldUntil(quietHours(), now));
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.generation += 1;
    this.outbox?.start();

    // Subscribe for every routed agent + the default, so fallback-only
    // agents still receive `response.text`.
    const agentIds = new Set<string>(Object.values(this.routingChats));
    if (this.defaultAgentId) agentIds.add(this.defaultAgentId);
    for (const agentId of agentIds) {
      this.subscribeForAgent(agentId);
    }

    // Send-only (#201): outbound subscriptions are wired above, but a config
    // with receiveEnabled:false explicitly opted out of consuming inbound, so
    // never start the long-poll. Mirrors the legacy pty gate.
    if (!this.receiveEnabled) {
      this.logger.info(
        "[telegram-adapter] receiveEnabled=false — outbound only, not polling for inbound updates.",
      );
      return;
    }

    const gen = this.generation;
    this.loopPromise = this.pollLoop(gen).catch((err) => {
      this.logger.error("[telegram-adapter] poll loop crashed", err);
    });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.generation += 1; // signal the loop to exit on next iteration
    // In the same tick: a transcription that ends from here on discards its message, so the queues
    // must be read (and reported) before anything below waits.
    const dropsReported = this.dropVoiceQueues();
    this.outbox?.stop();

    // Abort the long-poll so stop() returns promptly (legacy waits 30s).
    if (this.inflightAbort) {
      try {
        this.inflightAbort.abort();
      } catch {
        // already aborted — fine.
      }
    }

    for (const subs of this.subscriptions.values()) {
      for (const sub of subs) {
        try {
          sub.close();
        } catch (err) {
          this.logger.error("[telegram-adapter] subscription.close failed", err);
        }
      }
    }
    this.subscriptions.clear();

    // Clear correlation maps so stop→start cycles don't reuse stale
    // request_id / ask_id / per-agent target state. PR #113 review
    // (agent #2): Discord adapter clears these; Telegram was missing
    // the symmetric cleanup.
    this.pendingPermissions.clear();
    this.pendingHumanAsks.clear();
    this.lastChatPerAgent.clear();
    this.lastBotMessage.clear();
    this.liveText.clear();
    for (const id of Array.from(this.spinnerState.keys())) this.stopSpinner(id);
    this.turnActive.clear();
    // Receipt (#211): close any still-open receipts so their watchdog
    // timers do not leak across a stop->start cycle; the log records the
    // turn was cut short by adapter shutdown, not a silent hang.
    for (const key of Array.from(this.openReceipts.keys())) {
      this.closeTelegramReceipt(key, "timeout", { reason: "adapter_stopped" });
    }

    if (this.loopPromise) {
      try {
        await this.loopPromise;
      } catch (err) {
        this.logger.error("[telegram-adapter] loop await failed", err);
      }
      this.loopPromise = null;
    }
    await dropsReported;
  }

  /**
   * Long-poll loop — `getUpdates` → dispatch → repeat. Mirrors
   * `src/commands/telegram.ts:2172-2218`. Generation token (instead of
   * the legacy `running` boolean) cleanly aborts after rapid stop/start.
   */
  private async pollLoop(gen: number): Promise<void> {
    while (this.running && this.generation === gen) {
      const ac = new AbortController();
      this.inflightAbort = ac;
      try {
        const data = await this.api.getUpdates(this.nextOffset, 30, ac.signal);
        if (this.generation !== gen) break;
        if (!data.ok) {
          await this.sleep(this.pollIntervalMs);
          continue;
        }
        for (const update of data.result) {
          // Stopped mid-batch: leave the rest unacknowledged, Telegram delivers it again.
          if (this.generation !== gen) break;
          this.nextOffset = update.update_id + 1;
          try {
            await this.dispatchUpdate(update);
          } catch (err) {
            this.logger.error("[telegram-adapter] dispatch failed", err);
          }
        }
      } catch (err) {
        if (this.generation !== gen || !this.running) break;
        if ((err as { name?: string })?.name === "AbortError") break;
        this.logger.error("[telegram-adapter] getUpdates failed", err);
        await this.sleep(this.pollIntervalMs);
      } finally {
        this.inflightAbort = null;
      }
    }
  }

  /** Fan out by update kind. Edited messages reuse the message path (parity). */
  private async dispatchUpdate(update: TelegramUpdate): Promise<void> {
    const message = update.message ?? update.edited_message;
    if (message) {
      // A transcription can take minutes. It runs outside the poll loop, so other chats and
      // permission buttons keep working; later messages of the SAME chat wait to stay in order.
      const chatId = message.chat.id;
      if (hasTranscribableAudio(message) || this.voiceQueues.has(chatId)) {
        this.enqueueBehindVoice(chatId, message, update.update_id);
      } else {
        await this.handleMessage(message, update.update_id);
      }
    }
    if (update.callback_query) {
      await this.handleCallbackQuery(update.callback_query);
    }
  }

  private enqueueBehindVoice(chatId: number, message: TelegramMessage, updateId: number): void {
    const gen = this.generation;
    const queue = this.voiceQueues.get(chatId) ?? { tail: Promise.resolve(), waiting: new Set() };
    this.voiceQueues.set(chatId, queue);
    queue.waiting.add(message);
    const run = queue.tail
      .then(async () => {
        // Stopped meanwhile: `dropVoiceQueues` has already reported this message.
        if (this.generation === gen) await this.handleMessage(message, updateId);
      })
      .catch((err) => this.logger.error("[telegram-adapter] dispatch failed", err))
      .then(() => {
        queue.waiting.delete(message);
        if (queue.tail === run && this.voiceQueues.get(chatId) === queue) {
          this.voiceQueues.delete(chatId);
        }
      });
    queue.tail = run;
  }

  /**
   * The adapter stops with messages still waiting for a transcription. Telegram counts them as
   * delivered and will not send them again, so say so, in the log and to the sender. Bounded: a
   * stalled API must not hold up the shutdown.
   */
  private async dropVoiceQueues(): Promise<void> {
    const notices: Promise<unknown>[] = [];
    for (const [chatId, { waiting }] of this.voiceQueues) {
      const dropped = [...waiting].filter((m) => isAllowedBy(this.allowlist(), m.from?.id));
      if (dropped.length === 0) continue;
      this.logger.warn(
        `[telegram-adapter] chat ${chatId}: ${dropped.length} message(s) dropped, the adapter ` +
          `stopped during a transcription (message ids ${dropped.map((m) => m.message_id).join(", ")})`,
      );
      notices.push(
        this.safeSendMessage({
          chat_id: chatId,
          text: `Restarting: your last ${dropped.length === 1 ? "message was" : `${dropped.length} messages were`} not processed. Please send again.`,
          message_thread_id: dropped[0]?.message_thread_id,
        }),
      );
    }
    this.voiceQueues.clear();
    if (notices.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(notices),
      new Promise<void>((r) => {
        timer = setTimeout(r, VOICE_DROP_NOTICE_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  private async handleMessage(message: TelegramMessage, updateId: number): Promise<void> {
    const gen = this.generation;
    const chatId = message.chat.id;
    const userId = message.from?.id;

    // Drop bot-to-bot echoes (legacy gating + spec allow-list semantics).
    if (message.from?.is_bot) return;

    // Allow-list (src/allowlist.ts): empty list = nobody unless
    // `allowAllUsers`; no match = named rejection in private chats / silent
    // skip in group chats.
    const isPrivate = message.chat.type === "private";
    if (!isAllowedBy(this.allowlist(), userId)) {
      if (isPrivate) {
        await this.safeSendMessage({
          chat_id: chatId,
          text: "Unauthorized.",
          message_thread_id: message.message_thread_id,
        });
      }
      return;
    }

    // TODO(sprint-4): port the legacy 30 msg/min per-user rate limit
    // (`src/commands/telegram.ts:264-275`). The Bus runtime hasn't settled
    // where rate limiting lives (per-adapter vs central Bus middleware),
    // so this adapter is currently unrate-limited. PR #113 review agent
    // #3 flagged the missing TODO marker — adding here so a future
    // operator grepping finds it.
    // TODO(sprint-4): port `[buttons:...]` directive + `buttonLabelMap`
    // TTL eviction from legacy (`telegram.ts` commits d845e02, a6c45aa).
    // Currently agent-emitted inline buttons UX is gone in Bus runtime.

    const agentId = this.resolveAgent(chatId);
    if (!agentId) return;

    // Telegram puts captioned-photo text in `caption` — accept either.
    const rawText = (message.text ?? message.caption ?? "").trim();
    const metadata = buildPromptMetadata(message);
    // Voice/audio: download + transcribe and append the manifest to the prompt
    // text (the PTY path can't carry object metadata). Fail-soft.
    const { text, transcribed } = await this.appendVoiceManifest(agentId, message, rawText);
    if (this.generation !== gen) return; // reported by `dropVoiceQueues`
    this.voiceQueues.get(chatId)?.waiting.delete(message); // from here on it is being delivered

    // Pending `request_human` for this (agent, chat)? Route the text-bearing
    // reply as ask_answer. Per PR #113 agent #5 finding: this path GATES
    // on `text.length > 0` — photo-only / document-only replies do NOT
    // resolve the pending ask. That's intentional (an ask needs prose) but
    // documented here so it's not a surprise. A voice reply counts once it has a
    // transcript. Without one the ask stays open and the user is told: the agent is blocked
    // waiting for the answer, so a prompt with the failure note would reach nobody.
    const pendingAskKey = `${agentId}:${chatId}`;
    const pendingAsk = this.pendingHumanAsks.get(pendingAskKey);
    if (pendingAsk && (rawText.length > 0 || transcribed)) {
      this.pendingHumanAsks.delete(pendingAskKey);
      this.bus.ingestAskAnswer({
        agent_id: pendingAsk.agent_id,
        ask_id: pendingAsk.ask_id,
        answer: text,
      });
      return;
    }

    if (pendingAsk && hasTranscribableAudio(message)) {
      await this.safeSendMessage({
        chat_id: chatId,
        text: "I could not transcribe your voice message. Please repeat it or type your answer.",
        message_thread_id: message.message_thread_id,
      });
      return;
    }

    // Empty payload with no attachments — nothing to do.
    const attachments = metadata.attachments as unknown[] | undefined;
    if (text.length === 0 && (!attachments || attachments.length === 0)) {
      return;
    }

    // Receipt (#211): open at the adapter boundary BEFORE delegating to the
    // bus. hashPrompt runs on the raw `text` (pre-<channel> wrapper) so the
    // bus -> PTY seam's findByPromptHash still hits the same receipt.
    this.openTelegramReceipt(agentId, chatId, updateId, text);

    await this.bus.sendPrompt({
      agent_id: agentId,
      origin: "telegram",
      origin_id: String(chatId),
      user_id: String(userId),
      text,
      metadata,
    });

    const pending: PendingPrompt = {
      chat_id: chatId,
      source_message_id: message.message_id,
      message_thread_id: message.message_thread_id,
      user_id: userId,
    };
    this.lastChatPerAgent.set(agentId, pending);
    this.lastTopicPerChat.set(chatId, message.message_thread_id);

    // Typing indicator + auto-spinner: the instant a message arrives, post a
    // braille placeholder and animate it so the user sees activity before
    // claude emits its first reply. The first reply edits this message in place
    // (see handleResponseText). Guarantees visible feedback regardless of
    // whether claude takes the DIRECT or PROGRESSIVE pattern.
    const key = this.convKey(agentId, chatId);
    void this.api.sendChatAction({ chat_id: chatId, action: "typing" }).catch(() => {});
    this.stopSpinner(key);
    const FRAMES = TelegramAdapter.SPINNER_FRAMES;
    try {
      const res = await this.api.sendMessage({
        chat_id: chatId,
        text: `${FRAMES[0]} ...`,
        message_thread_id: message.message_thread_id,
      });
      const id = res?.ok && res.result ? res.result.message_id : null;
      if (id != null) {
        this.lastBotMessage.set(key, {
          chat_id: chatId,
          message_id: id,
          message_thread_id: message.message_thread_id,
        });
        this.turnActive.add(key);
        this.liveText.delete(key);
        this.startSpinner(key, "...", chatId, id);
      }
    } catch (err) {
      this.logger.error(`[telegram-adapter] placeholder sendMessage failed`, err);
    }
  }

  /** Subscribe to the §5.5.2 topics for `agentId` (response, edit, perm, ask). */
  private subscribeForAgent(agentId: string): void {
    if (this.subscriptions.has(agentId)) return;
    const subs: Subscription[] = [];
    subs.push(
      this.bus.subscribe(
        { agent_id: agentId, topics: ["response.text"] },
        (event) => void this.handleResponseText(agentId, event),
      ),
      this.bus.subscribe(
        { agent_id: agentId, topics: ["response.edit_text"] },
        (event) => void this.handleResponseEditText(agentId, event),
      ),
      this.bus.subscribe(
        { agent_id: agentId, topics: ["channel.permission_request"] },
        (event) => void this.handlePermissionRequest(agentId, event),
      ),
      this.bus.subscribe(
        { agent_id: agentId, topics: ["system.request_human"] },
        (event) => void this.handleRequestHuman(agentId, event),
      ),
      // #301: out-of-band operator alerts. Deliberately its own topic and its
      // own handler — routing it through `handleResponseText` would apply turn
      // semantics to a non-reply (close the receipt as `turn_observed` and
      // edit the alert over the agent's live reply message).
      this.bus.subscribe(
        { agent_id: agentId, topics: ["system.operator_alert"] },
        (event) => void this.handleOperatorAlert(agentId, event),
      ),
    );
    this.subscriptions.set(agentId, subs);
  }

  /**
   * #301 — deliver an out-of-band operator alert as a NEW message.
   *
   * Contrast with `handleResponseText`: this deliberately does not
   * `armReceiptTimeout`, `stopSpinner`, `closeTelegramReceipt`, or edit
   * `lastBotMessage`. An alert is not turn output, so applying turn semantics
   * to it would corrupt the receipt of — and overwrite the visible reply of —
   * the very turn the watchdog is reporting on.
   */
  private async handleOperatorAlert(agentId: string, event: BusEvent): Promise<void> {
    if (!eventBelongsToTelegram(event)) return;
    const payload = event.payload as { text?: string };
    const text = typeof payload.text === "string" ? payload.text : "";
    if (!text) return;
    const target = this.targetForAgent(agentId);
    if (!target) {
      // Never drop an operator alert silently. In send-only mode
      // (`telegram.receiveEnabled: false`, #260) `lastChatPerAgent` is never
      // populated, so an agent reachable only via `defaultAgentId` lands
      // here — and an alert that reaches neither chat nor a greppable log
      // line defeats the point of #301. Matches the sibling handlers.
      this.logger.warn(`[telegram-adapter] no target chat for operator_alert on agent ${agentId}`);
      return;
    }
    // Via sendHtml, not safeSendMessage: the alert text carries markdown
    // (the `**stall-watchdog**` prefix), which Telegram renders as literal
    // asterisks without the markdown→HTML conversion. sendHtml is a pure
    // send wrapper and touches no turn state.
    //
    // `message_thread_id` is forwarded like every other send in this file:
    // without it a forum-group alert lands in General instead of the topic
    // the operator actually watches (and General is often closed, which then
    // 400s).
    //
    // The plain-text fallback is sendHtml's documented caller contract (see
    // its JSDoc). The alert interpolates an arbitrary `err.message` from
    // SessionManager.restart, making it the least predictable input to
    // markdownToTelegramHtml in this file — so a malformed-markup 400 must
    // degrade to unformatted text, not vanish. Dropping it here would
    // contradict the no-silent-drop rule enforced just above.
    const send = { chat_id: target.chat_id, text, message_thread_id: target.message_thread_id };
    // #512: an alert is never a reply; quiet hours hold it, unless it is
    // `critical` and the operator let critical alerts through, or the user is
    // waiting on an answer in that chat (a stall alert about their own turn).
    const urgent =
      ((payload as { level?: string }).level === "critical" &&
        this.quietHours?.()?.urgentBypass === true) ||
      this.openReceipts.has(this.convKey(agentId, target.chat_id));
    if (!urgent) {
      if (this.holdForQuietHours(send, this.recipientOf(target))) return;
      await this.outbox?.releaseHeld(send.chat_id);
    }
    try {
      try {
        await this.sendHtml(send);
      } catch (err) {
        // Only a malformed-HTML 400 warrants raw text; anything else (429,
        // network, benign 400) rethrows to the outer catch.
        if (!isTelegramHtmlParseError(err)) throw err;
        await this.api.sendMessage(send);
      }
    } catch (err) {
      // Logged, then handed to the durable outbox instead of dropped.
      this.logger.error("[telegram-adapter] sendMessage failed", err);
      this.queueForRetry(send, err, !urgent, this.recipientOf(target));
    }
  }

  private async handleResponseText(agentId: string, event: BusEvent): Promise<void> {
    if (!eventBelongsToTelegram(event)) return;
    // Skip the JSONL tailer's per-block observability echo (#217): the
    // real delivery comes from the agent's `reply` tool (ingestReply),
    // which carries no tailer source marker. Delivering both double-posts.
    if (isTailerOriginEvent(event)) return;
    const payload = event.payload as { text?: string; silent?: boolean };
    if (payload?.silent === true) {
      await this.closeSilentTurn(agentId, event);
      return;
    }
    const rawText = typeof payload?.text === "string" ? payload.text : "";
    if (rawText.length === 0) return;

    const target = this.targetForOriginOrAgent(agentId, event);
    if (!target) {
      this.logger.warn(
        `[telegram-adapter] no target chat for agent ${agentId}; dropping response.text`,
      );
      return;
    }

    const { cleanedText, emojis } = extractReactionDirectives(rawText);

    const intent = (event.payload as { intent?: string })?.intent;
    const isProgress = intent === "progress";
    const key = this.convKey(agentId, target.chat_id);
    // #512: a user waiting on an answer in this chat (open receipt) is awake;
    // nothing for it is held. Also covers a late user reply whose origin slot a
    // queued cron prompt already took over.
    const proactive = isProactiveReply(event) && !this.openReceipts.has(key);
    const FRAMES = TelegramAdapter.SPINNER_FRAMES;
    // #240: a synthesized (silent-drop safety-net) final carries raw, uncurated
    // turn output — prefix the shared notice so it is not mistaken for a curated
    // reply. No-op for curated replies and empty text; only the non-progress
    // arms below use displayText, so progress frames are untouched.
    const displayText = withSynthesizedNotice(cleanedText, event.payload);
    // Receipt timeout is INACTIVITY-based, not a wall-clock budget: any assistant
    // output for this turn — progress OR final — proves the turn is alive, so
    // rearm the timeout. A long, actively-working turn (subagents, tool calls)
    // is never closed as a false no-reply timeout; only a genuinely silent turn
    // (deaf agent / model hang) lets it fire.
    this.armReceiptTimeout(key);
    // Every new reply replaces the active animated message — stop any prior spinner.
    this.stopSpinner(key);
    // Receipt (#211): a non-progress response.text is the turn-final
    // delivery — close as `turn_observed`. Closed even when cleanedText is
    // empty (a reaction-only final), since the turn WAS observed; the empty
    // rawText case already returned above. Idempotent (second final no-op);
    // progress replies leave it open; unprompted replies (cron/heartbeat)
    // with no open receipt no-op.
    if (intent !== "progress") {
      this.closeTelegramReceipt(key, "turn_observed");
    }
    if (cleanedText.length === 0) {
      // nothing textual; fall through to reactions.
    } else if (!isProgress) {
      await this.deliverFinal(key, target, displayText, proactive);
    } else if (this.turnActive.has(key)) {
      // Progress with a live turn message (placeholder or earlier progress) —
      // edit in place. Edits never notify, which is what a progress update
      // wants; the final goes out as a new message (see deliverFinal).
      const live = this.lastBotMessage.get(key);
      if (live) {
        this.liveText.set(key, cleanedText);
        const editText = `${FRAMES[0]} ${cleanedText}`;
        try {
          await this.editHtml({
            chat_id: live.chat_id,
            message_id: live.message_id,
            text: editText,
          });
        } catch (err) {
          if (isTelegramHtmlParseError(err)) {
            // Malformed HTML → retry as plain text so the edit still lands
            // (unformatted) rather than being dropped.
            try {
              await this.api.editMessageText({
                chat_id: live.chat_id,
                message_id: live.message_id,
                text: editText,
              });
            } catch (err2) {
              this.logger.error(`[telegram-adapter] turn edit failed`, err2);
            }
          } else {
            // A benign/non-format error (e.g. "message is not modified",
            // "message to edit not found", 429) — leave the formatted message
            // as is; do NOT resend raw markdown (that would downgrade it). Log
            // it so a lost update is visible.
            this.logger.warn(`[telegram-adapter] progress edit failed; message left as is`, err);
          }
        }
        // Restart the spinner only if this is still the live turn message. A
        // final that landed while the edit above was in flight has already
        // evicted it; restarting here would animate stale progress text.
        if (
          this.turnActive.has(key) &&
          this.lastBotMessage.get(key)?.message_id === live.message_id
        ) {
          this.startSpinner(key, cleanedText, live.chat_id, live.message_id);
        }
      }
    } else if (proactive && this.outbox?.quietEndsAt() != null) {
      // #512: progress of a scheduled turn inside quiet hours would notify;
      // nothing is shown, and the turn's final is held for the window's end.
    } else {
      // Progress with no live turn — send fresh and keep it for later edits.
      const sendText = `${FRAMES[0]} ${cleanedText}`;
      try {
        let res: { ok: boolean; result?: { message_id: number } };
        try {
          res = await this.sendHtml({
            chat_id: target.chat_id,
            text: sendText,
            message_thread_id: target.message_thread_id,
          });
        } catch (err) {
          // Only a malformed-HTML 400 warrants sending raw text; for anything
          // else (429 flood, network, benign 400) rethrow to the outer catch
          // instead of silently shipping unformatted markdown.
          if (!isTelegramHtmlParseError(err)) throw err;
          res = await this.api.sendMessage({
            chat_id: target.chat_id,
            text: sendText,
            message_thread_id: target.message_thread_id,
          });
        }
        const id = res?.ok && res.result ? res.result.message_id : null;
        if (id != null) {
          this.lastBotMessage.set(key, {
            chat_id: target.chat_id,
            message_id: id,
            message_thread_id: target.message_thread_id,
          });
          this.turnActive.add(key);
          this.liveText.set(key, cleanedText);
          this.startSpinner(key, cleanedText, target.chat_id, id);
        }
      } catch (err) {
        this.logger.error(`[telegram-adapter] sendMessage failed`, err);
      }
    }

    // Reactions target the inbound user message (CLAUDE.md UX). No source
    // message → nothing to react to.
    if (emojis.length > 0 && target.source_message_id) {
      for (const emoji of emojis) {
        await this.safeSetReaction({
          chat_id: target.chat_id,
          message_id: target.source_message_id,
          emoji,
        });
      }
    }
  }

  /**
   * Close a turn the bus ended with a silent final (the prompt was a bare
   * acknowledgement or an answered repeat, so silence is the answer): stop the
   * spinner, close the receipt as observed, and delete the placeholder. Nothing
   * is sent to the chat. A live message the agent already wrote into
   * (progress / edit_message) is its answer: it stays, without the spinner.
   */
  private async closeSilentTurn(agentId: string, event: BusEvent): Promise<void> {
    const target = this.targetForOriginOrAgent(agentId, event);
    if (!target) return;
    const key = this.convKey(agentId, target.chat_id);
    const spinning = this.spinnerState.has(key);
    this.stopSpinner(key);
    this.closeTelegramReceipt(key, "turn_observed", { silent: true });
    const live = this.turnActive.has(key) ? this.lastBotMessage.get(key) : undefined;
    const text = this.liveText.get(key);
    this.turnActive.delete(key);
    this.lastBotMessage.delete(key);
    this.liveText.delete(key);
    if (!live) return;
    if (text !== undefined) {
      if (!spinning) return;
      try {
        await this.editHtml({ chat_id: live.chat_id, message_id: live.message_id, text });
      } catch (err) {
        this.logger.warn(
          `[telegram-adapter] could not clear the spinner from the turn message after a silent final; leaving it`,
          err,
        );
      }
      return;
    }
    try {
      await this.api.deleteMessage({ chat_id: live.chat_id, message_id: live.message_id });
    } catch (err) {
      this.logger.warn(
        `[telegram-adapter] could not delete the turn placeholder after a silent final; leaving it`,
        err,
      );
    }
  }

  /**
   * Deliver a turn-final reply as a NEW message, then clean up the turn's live
   * placeholder/progress message.
   *
   * Editing the live message in place (the previous behaviour) never notifies:
   * Telegram only pushes a notification for a new message, so a final that
   * replaced a "working on it…" progress line reached the chat silently and the
   * user never saw the answer. A non-format edit error was also swallowed, which
   * lost the final with no log line.
   *
   * Order matters:
   *   1. The live entry is evicted synchronously, before any await, so a
   *      progress or edit_message handler whose edit is still in flight does
   *      not restart the spinner on the old message once it settles (see the
   *      guards in handleResponseText and handleResponseEditText). The spinner
   *      itself is already stopped at the top of handleResponseText.
   *   2. Send the final (HTML, plain-text fallback on a malformed-HTML 400 —
   *      same contract as the fresh-send path).
   *   3. Only once the final is out, delete the live message. A failed delete
   *      is logged and the message left in place: cleanup must never cost the
   *      final.
   *   4. If the send itself fails, log it and fall back to editing the live
   *      message (silent, but visible in the chat — better than nothing).
   * Every failure branch on this path logs.
   */
  private async deliverFinal(
    key: string,
    target: PendingPrompt,
    text: string,
    proactive = false,
  ): Promise<void> {
    const live = this.turnActive.has(key) ? this.lastBotMessage.get(key) : undefined;
    // Turn done — evict so a later unprompted reply (cron / heartbeat) or
    // edit_message doesn't target this now-stale message id. A fresh final is
    // never retained for follow-up edits (avoids the stale-message_id edit bug).
    this.turnActive.delete(key);
    this.lastBotMessage.delete(key);
    this.liveText.delete(key);

    const send = {
      chat_id: target.chat_id,
      text,
      message_thread_id: target.message_thread_id,
    };
    // #512: a scheduled turn's final inside quiet hours waits for the window's
    // end. A progress message left from before the window is removed, as after
    // a delivered final (a delete never notifies).
    if (proactive) {
      if (this.holdForQuietHours(send, this.recipientOf(target))) {
        if (live) await this.deleteLiveMessage(live);
        return;
      }
      await this.outbox?.releaseHeld(send.chat_id);
    }
    let delivered = false;
    let sendError: unknown;
    try {
      try {
        await this.sendHtml(send);
      } catch (err) {
        // Only a malformed-HTML 400 warrants sending raw text; anything else
        // (429 flood, network, benign 400) goes to the outer catch.
        if (!isTelegramHtmlParseError(err)) throw err;
        await this.api.sendMessage(send);
      }
      delivered = true;
    } catch (err) {
      sendError = err;
      this.logger.error(
        live
          ? `[telegram-adapter] final sendMessage failed; falling back to editing the live turn message`
          : `[telegram-adapter] sendMessage failed`,
        err,
      );
    }

    if (!live) {
      // No live turn message to fall back on (cron / heartbeat reply, or a
      // turn whose placeholder is gone): queue it for a later retry.
      if (!delivered) this.queueForRetry(send, sendError, proactive, this.recipientOf(target));
      return;
    }
    if (delivered) {
      await this.deleteLiveMessage(live);
      return;
    }
    try {
      try {
        await this.editHtml({ chat_id: live.chat_id, message_id: live.message_id, text });
      } catch (err) {
        if (!isTelegramHtmlParseError(err)) throw err;
        await this.api.editMessageText({
          chat_id: live.chat_id,
          message_id: live.message_id,
          text,
        });
      }
    } catch (err) {
      this.logger.error(
        `[telegram-adapter] final reply lost: send and edit fallback both failed`,
        err,
      );
      this.queueForRetry(send, sendError ?? err, proactive, this.recipientOf(target));
    }
  }

  private async deleteLiveMessage(live: { chat_id: number; message_id: number }): Promise<void> {
    try {
      await this.api.deleteMessage({ chat_id: live.chat_id, message_id: live.message_id });
    } catch (err) {
      this.logger.warn(
        `[telegram-adapter] could not delete the turn placeholder after the final reply; leaving it`,
        err,
      );
    }
  }

  private async handleResponseEditText(agentId: string, event: BusEvent): Promise<void> {
    const payload = event.payload as { text?: string };
    const newText = typeof payload?.text === "string" ? payload.text : "";
    if (newText.length === 0) return;

    // edit_message carries no chat id — it targets the agent's current
    // conversation, i.e. the last chat it was talking to.
    const target = this.targetForAgent(agentId);
    if (!target) {
      this.logger.warn(`[telegram-adapter] edit_message with no target for ${agentId}`);
      return;
    }
    const key = this.convKey(agentId, target.chat_id);
    // Streamed edit output is also turn activity — rearm the inactivity timeout
    // (mirrors handleResponseText) so an edit-only turn still proves liveness.
    this.armReceiptTimeout(key);
    const FRAMES = TelegramAdapter.SPINNER_FRAMES;
    const last = this.lastBotMessage.get(key);
    if (!last) {
      // No prior outbound for this conversation — fall back to a new message.
      try {
        let res: { ok: boolean; result?: { message_id: number } };
        try {
          res = await this.sendHtml({
            chat_id: target.chat_id,
            text: newText,
            message_thread_id: target.message_thread_id,
          });
        } catch (err) {
          // Only a malformed-HTML 400 warrants sending raw text; rethrow the
          // rest to the outer catch rather than shipping unformatted markdown.
          if (!isTelegramHtmlParseError(err)) throw err;
          res = await this.api.sendMessage({
            chat_id: target.chat_id,
            text: newText,
            message_thread_id: target.message_thread_id,
          });
        }
        const id = res?.ok && res.result ? res.result.message_id : null;
        if (id != null) {
          this.lastBotMessage.set(key, {
            chat_id: target.chat_id,
            message_id: id,
            message_thread_id: target.message_thread_id,
          });
        }
      } catch (err) {
        this.logger.error(`[telegram-adapter] edit_message fallback send failed`, err);
      }
      return;
    }
    // Edit the live message; keep animating if a spinner was running.
    const wasSpinning = this.spinnerState.has(key);
    this.stopSpinner(key);
    this.liveText.set(key, newText);
    const sendText = wasSpinning ? `${FRAMES[0]} ${newText}` : newText;
    try {
      try {
        await this.editHtml({
          chat_id: last.chat_id,
          message_id: last.message_id,
          text: sendText,
        });
      } catch (err) {
        // Only retry as plain text on a malformed-HTML 400; a benign 400
        // ("message is not modified" / "to edit not found") must NOT resend raw
        // markdown over the already-formatted live message.
        if (isTelegramHtmlParseError(err)) {
          await this.api.editMessageText({
            chat_id: last.chat_id,
            message_id: last.message_id,
            text: sendText,
          });
        } else {
          // Same contract as the progress path: leave the formatted message
          // as is, but log it so a lost update is visible.
          this.logger.warn(`[telegram-adapter] edit_message edit failed; message left as is`, err);
        }
      }
      // Same guard as the progress path: a final that landed while this edit
      // was in flight has evicted (and deleted) the message; do not animate it.
      if (wasSpinning && this.lastBotMessage.get(key)?.message_id === last.message_id) {
        this.startSpinner(key, newText, last.chat_id, last.message_id);
      }
    } catch (err) {
      this.logger.error(`[telegram-adapter] editMessageText failed`, err);
    }
  }

  /** Braille spinner frames — classic CLI animation. */
  private static readonly SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  private static readonly SPINNER_INTERVAL_MS = 2500;
  /**
   * Max animation ticks per turn. Bounds total `editMessageText` calls so a
   * long claude turn can't fire an unbounded edit stream. At 1.1s/edit with no
   * cap, a multi-minute turn issued ~100+ edits and triggered an escalated
   * Telegram flood-ban (`retry_after` ~1730s) that blocked ALL replies. With
   * a 2.5s interval and a 12-tick cap the spinner animates for ~30s then goes
   * static; real text still arrives via `response.text` / `edit_message`.
   */
  private static readonly SPINNER_MAX_TICKS = 12;

  private stopSpinner(key: string): void {
    const s = this.spinnerState.get(key);
    if (s) {
      clearInterval(s.timer);
      this.spinnerState.delete(key);
    }
  }

  private startSpinner(key: string, baseText: string, chat_id: number, message_id: number): void {
    this.stopSpinner(key);
    const FRAMES = TelegramAdapter.SPINNER_FRAMES;
    let ticks = 0;
    this.spinnerState.set(key, {
      baseText,
      frame: 0,
      chat_id,
      message_id,
      timer: setInterval(() => {
        const cur = this.spinnerState.get(key);
        if (!cur) return;
        // Cap total animation so a long turn can't fire an unbounded edit
        // stream (Telegram flood-ban risk). After the cap the message stays
        // static; real text still arrives via response.text / edit_message.
        ticks += 1;
        if (ticks > TelegramAdapter.SPINNER_MAX_TICKS) {
          this.stopSpinner(key);
          return;
        }
        cur.frame = (cur.frame + 1) % FRAMES.length;
        void this.api
          .editMessageText({
            chat_id: cur.chat_id,
            message_id: cur.message_id,
            text: `${FRAMES[cur.frame]} ${cur.baseText}`,
          })
          .catch(() => {
            // Stop the spinner on ANY API error, 429 included. A periodic edit
            // loop on a rate-limited chat self-sustains the 429 and starves the
            // real reply; the per-chat flood cooldown in `createTelegramApi`
            // then short-circuits further sends until it clears.
            this.stopSpinner(key);
          });
      }, TelegramAdapter.SPINNER_INTERVAL_MS),
    });
  }

  /**
   * Conversation key for the per-turn outbound maps. Telegram routing can map
   * multiple chats to one agent (issue #139), so keying `lastBotMessage` /
   * `spinnerState` / `turnActive` by `agentId` alone lets chat B's reply edit
   * chat A's placeholder. Compose with `chat_id` so each conversation tracks
   * its own outbound message.
   */
  /**
   * Append the voice/audio manifest (with transcript) to `text`. Returns
   * `text` unchanged when there is nothing to transcribe or the pipeline is
   * off; on a pipeline crash appends a notice so the upload isn't silently lost.
   * `transcribed` is true when the text now holds what the user said.
   */
  private async appendVoiceManifest(
    agentId: string,
    message: TelegramMessage,
    text: string,
  ): Promise<{ text: string; transcribed: boolean }> {
    const unchanged = { text, transcribed: false };
    // No `getFile` on the client (test fakes): keep the metadata-only behaviour.
    if (!hasTranscribableAudio(message) || typeof this.api.getFile !== "function") return unchanged;
    const withBlock = (block: string) => (text ? `${text}\n\n${block}` : block);
    try {
      let cfg = this.attachmentsCfg;
      if (!cfg) {
        try {
          cfg = getSettings().attachments;
        } catch {
          return unchanged;
        }
      }
      if (!cfg?.enabled) return unchanged;
      // Transcription can take a while — show activity before the spinner exists.
      try {
        void this.api
          .sendChatAction({ chat_id: message.chat.id, action: "typing" })
          .catch(() => {});
      } catch {
        /* client without sendChatAction */
      }
      const { manifest, transcribed } = await processTelegramVoice(message, {
        api: this.api,
        token: this.token,
        cfg,
        agentId,
        fetchFn: this.fetchFn,
        transcribe: this.transcribeFn,
        log: (m) => this.logger.warn(m),
      });
      return manifest ? { text: withBlock(manifest), transcribed } : unchanged;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `[telegram-adapter] voice pipeline failed: ${redactToken(msg, this.token)}`,
      );
      return {
        text: withBlock("[Attachments: voice message could not be processed — pipeline error]"),
        transcribed: false,
      };
    }
  }

  /** Open an inbound receipt for a Telegram turn and arm its timeout. */
  private openTelegramReceipt(
    agentId: string,
    chatId: number,
    updateId: number,
    rawText: string,
  ): void {
    const key = this.convKey(agentId, chatId);
    // A new prompt arrived before the previous turn replied — close the
    // stale receipt as `timeout` (note `superseded`) so it doesn't leak,
    // distinct from a genuine no-reply timeout.
    this.closeTelegramReceipt(key, "timeout", { superseded: true, reason: "superseded" });
    const receipt = openInboundReceipt({
      store: this.receiptStore,
      messageId: `tg-${updateId}`,
      agentId,
      rawText,
      origin: "telegram",
      originId: String(chatId),
    });
    const timer = setTimeout(() => {
      this.closeTelegramReceipt(key, "timeout", {
        reason: "no_final_reply_within_timeout",
      });
    }, this.receiptTimeoutMs);
    // Never keep the event loop alive solely for this watchdog timer.
    if (typeof timer.unref === "function") timer.unref();
    this.openReceipts.set(key, { receipt, timer });
  }

  /** (Re)arm the inactivity timeout for an open receipt. Called on every
   *  observed turn output so the receipt closes as `timeout` only after
   *  `receiptTimeoutMs` of NO activity — not a fixed wall-clock budget from
   *  prompt arrival, which would falsely time out a long but actively-working
   *  turn. No-op when no receipt is open.
   *
   *  The inactivity rearm still has an ABSOLUTE ceiling at
   *  `received_at + MAX_TURN_BUDGET_MULTIPLIER × receiptTimeoutMs`: a turn that
   *  keeps emitting progress forever would otherwise never close as `timeout`,
   *  blinding the Layer-2 wedge watchdog (which detects a wedge solely via a
   *  closed `timeout` receipt). When the ceiling is hit the receipt closes with
   *  the DISTINCT reason `max_turn_budget_exceeded`, so the watchdog still sees
   *  the wedge while it stays distinguishable from a silent no-reply. */
  private armReceiptTimeout(key: string): void {
    const entry = this.openReceipts.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    const now = Date.now();
    const receivedAt = Date.parse(entry.receipt.record.received_at);
    // Absolute ceiling anchored at received_at. NaN (unparseable timestamp)
    // degrades gracefully to a plain inactivity rearm.
    const ceiling = Number.isNaN(receivedAt)
      ? Number.POSITIVE_INFINITY
      : receivedAt + this.receiptMaxBudgetMultiplier * this.receiptTimeoutMs;
    if (now >= ceiling) {
      // Already over budget — close now rather than rearm.
      this.closeTelegramReceipt(key, "timeout", {
        reason: "max_turn_budget_exceeded",
      });
      return;
    }
    // Inactivity deadline, capped so it never overshoots the absolute ceiling.
    const inactivityDeadline = now + this.receiptTimeoutMs;
    const deadline = Math.min(inactivityDeadline, ceiling);
    const hitsCeiling = deadline === ceiling && deadline < inactivityDeadline;
    const timer = setTimeout(() => {
      this.closeTelegramReceipt(key, "timeout", {
        reason: hitsCeiling ? "max_turn_budget_exceeded" : "no_final_reply_within_timeout",
      });
    }, deadline - now);
    if (typeof timer.unref === "function") timer.unref();
    entry.timer = timer;
  }

  /** Close (idempotently) the open receipt for a conversation, if any. */
  private closeTelegramReceipt(
    key: string,
    state: "turn_observed" | "timeout",
    notes?: Record<string, unknown>,
  ): void {
    const entry = this.openReceipts.get(key);
    if (!entry) return;
    this.openReceipts.delete(key);
    clearTimeout(entry.timer);
    void entry.receipt.close(state, notes);
  }

  private convKey(agentId: string, chatId: number): string {
    return `${agentId}:${chatId}`;
  }

  private async handlePermissionRequest(agentId: string, event: BusEvent): Promise<void> {
    if (!eventBelongsToTelegram(event)) return;
    const req = event.payload as PermissionRequest | undefined;
    if (!req || typeof req.request_id !== "string") return;

    const target = this.targetForOriginOrAgent(agentId, event);
    if (!target) {
      this.logger.warn(
        `[telegram-adapter] no target chat for permission_request on agent ${agentId}`,
      );
      return;
    }

    this.pendingPermissions.set(req.request_id, { agent_id: agentId, chat_id: target.chat_id });

    const text = [
      `🔒 *Permission request*`,
      `Tool: ${req.tool_name}`,
      req.description ? req.description : "",
      req.input_preview ? `\n\`\`\`\n${req.input_preview}\n\`\`\`` : "",
    ]
      .filter(Boolean)
      .join("\n");

    // callback_data shape `perm:<allow|deny>:<request_id>` — legacy "type:id" pattern.
    const keyboard: TelegramInlineKeyboardButton[][] = [
      [
        { text: "✅ Allow", callback_data: `perm:allow:${req.request_id}` },
        { text: "❌ Deny", callback_data: `perm:deny:${req.request_id}` },
      ],
    ];

    await this.safeSendMessage({
      chat_id: target.chat_id,
      text,
      message_thread_id: target.message_thread_id,
      reply_markup: { inline_keyboard: keyboard },
    });
  }

  private async handleRequestHuman(agentId: string, event: BusEvent): Promise<void> {
    if (!eventBelongsToTelegram(event)) return;
    const payload = event.payload as { ask_id?: string; question?: string };
    if (typeof payload?.ask_id !== "string" || typeof payload?.question !== "string") {
      return;
    }
    const target = this.targetForOriginOrAgent(agentId, event);
    if (!target) {
      this.logger.warn(`[telegram-adapter] no target chat for request_human on agent ${agentId}`);
      return;
    }

    // One pending ask per chat; newer supersedes older (spec §5.4 flow).
    // Composite key: agent + chat. PR #113 review (agent #2).
    this.pendingHumanAsks.set(`${agentId}:${target.chat_id}`, {
      ask_id: payload.ask_id,
      agent_id: agentId,
    });

    await this.safeSendMessage({
      chat_id: target.chat_id,
      text: `🤔 ${payload.question}`,
      message_thread_id: target.message_thread_id,
    });
  }

  /**
   * Handle the two button shapes that reach a Bus deployment:
   * `perm:<allow|deny>:<id>` (emitted by this adapter) and
   * `pending:<id>:<value>` (emitted by the operator's `pending.py`, the same
   * contract the legacy path honours). Any other shape is acked and dropped.
   */
  private async handleCallbackQuery(query: TelegramCallbackQuery): Promise<void> {
    const data = query.data ?? "";
    const userId = query.from?.id;
    // Allow-list — same rule as the message path (src/allowlist.ts).
    if (!isAllowedBy(this.allowlist(), userId)) {
      await this.safeAnswerCallback({
        callback_query_id: query.id,
        text: "Unauthorized.",
      });
      return;
    }

    const pendingMatch = data.match(/^pending:(\d+):(.+)$/);
    if (pendingMatch) {
      const [, pendingId = "", pendingValue = ""] = pendingMatch;
      // Not awaited: the resolver is a subprocess with a 5 s budget that may
      // itself call the Bot API. Awaiting it here would pin the poll loop —
      // every other update in the batch, and every later tap, would queue
      // behind it. The legacy path fires and forgets too.
      void this.handlePendingCallback(query, pendingId, pendingValue).catch((err) => {
        this.logger.error("[telegram-adapter] pending callback failed", err);
      });
      return;
    }

    const match = data.match(/^perm:(allow|deny):(.+)$/);
    if (!match) {
      // Unknown callback shape — ack so the spinner clears, then drop.
      await this.safeAnswerCallback({ callback_query_id: query.id });
      return;
    }

    const behavior = match[1] as "allow" | "deny";
    const requestId = match[2];
    if (!requestId) {
      await this.safeAnswerCallback({ callback_query_id: query.id });
      return;
    }
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      // Likely expired (daemon restart). Tell the user instead of silently
      // dropping — they'd otherwise wait forever for the underlying tool.
      await this.safeAnswerCallback({
        callback_query_id: query.id,
        text: "This permission request has expired.",
      });
      return;
    }
    this.pendingPermissions.delete(requestId);
    this.bus.ingestPermissionDecision({
      agent_id: pending.agent_id,
      request_id: requestId,
      behavior,
    });
    await this.safeAnswerCallback({
      callback_query_id: query.id,
      text: behavior === "allow" ? "✅ Allowed" : "❌ Denied",
    });
  }

  /**
   * A `pending:<id>:<value>` tap. The verdict comes from the operator's
   * resolver; the ack and the message edit follow it. Mirrors the legacy path
   * (`commands/telegram.ts`) so a deployment that moved to the Bus keeps its
   * pending-action buttons working — before this, every tap was acked and
   * silently dropped, and the operator's queue never saw a decision.
   */
  private async handlePendingCallback(
    query: TelegramCallbackQuery,
    actionId: string,
    decision: string,
  ): Promise<void> {
    const pendingLibPath = process.env.CLAUDECLAW_PENDING_LIB_PATH;
    if (!pendingLibPath) {
      this.logger.warn(
        "[Telegram] CLAUDECLAW_PENDING_LIB_PATH not set; cannot resolve pending action. " +
          "Set it to the directory containing pending.py (e.g. export CLAUDECLAW_PENDING_LIB_PATH=/path/to/agent/lib).",
      );
      await this.safeAnswerCallback({
        callback_query_id: query.id,
        text: "⚠️ Pending action handler not configured",
      });
      return;
    }

    const result = await runPendingResolver(pendingLibPath, actionId, decision);
    const { verdict } = parseResolverVerdict(result.stdout);
    const ackText = ackForResolution(result.stdout, decision);
    if (verdict === "no_answer") {
      // No verdict: the ack cannot say whether the decision was applied, so
      // the operator needs the reason it failed.
      const how = describeResolverFailure(result);
      const why = redactResolverDiagnostics(result.stderr).trim().slice(0, 200) || "no stderr";
      this.logger.warn(
        `[Telegram] pending resolver reported no verdict for action ${actionId} (${how}): ${why}`,
      );
    }

    // Record the decision on the message — but only once the action is no
    // longer waiting on the operator (#375). Editing strips the keyboard: an
    // ack that asks the user to retry must not delete the buttons it points
    // them at, and neither must `details` (the action stays pending) or `skip`
    // (the resolver re-sent its own keyboard).
    // Acknowledge first: the tap shows a spinner in the client until the
    // callback query is answered, and the edit below is an unbounded fetch —
    // a slow one would hold the spinner until Telegram times the query out.
    // The edit is a best-effort follow-up (CodeRabbit on the PR).
    await this.safeAnswerCallback({ callback_query_id: query.id, text: ackText });

    const message = query.message;
    if (message && decisionStripsKeyboard(verdict, decision)) {
      const originalText = message.text ?? "";
      await this.safe("editMessageText", () =>
        this.api.editMessageText({
          chat_id: message.chat.id,
          message_id: message.message_id,
          text: `${originalText}\n\n› ${ackText}`,
          reply_markup: { inline_keyboard: [] },
        }),
      );
    }
  }

  private resolveAgent(chatId: number): string | undefined {
    const explicit = this.routingChats[String(chatId)];
    if (explicit) return explicit;
    return this.defaultAgentId;
  }

  /**
   * Pick an outbound chat for the agent honoring the event's
   * `origin_id` when `origin === "telegram"` (issue #139). We always
   * zero out `source_message_id` because the cache tracks the *most
   * recent* inbound, not the one this reply corresponds to — letting it
   * leak would react on a newer (unrelated) message when two prompts
   * arrive from the same chat before the first response lands.
   *
   * For `message_thread_id`: prefer the cached `lastChatPerAgent[agent]`
   * value when its chat_id matches the origin_id (most accurate — same
   * agent, same chat, last inbound). Otherwise fall back to
   * `lastTopicPerChat[origin_id]` so forum threading still works when
   * two chats sharing the same agent interleave prompts (Codex P2 on
   * the original #139 commit). A perfect fix would carry the originating
   * thread id through the bus payload as `origin_thread_id`; that's
   * upstream work in BusCore + every adapter, and this two-level cache
   * covers the common-case routing without it.
   *
   * Falls back to {@link targetForAgent} for events without an origin
   * (cron / heartbeat / cli / rest) or when the origin isn't telegram.
   *
   * Mirrors Discord (`src/adapters/discord/index.ts` ~L411) and Slack
   * (`src/adapters/slack/index.ts` ~L615) — see issue #139 for context.
   */
  private targetForOriginOrAgent(agentId: string, event: BusEvent): PendingPrompt | null {
    const payloadWithOrigin = event.payload as { origin?: string; origin_id?: string } | undefined;
    const origin = payloadWithOrigin?.origin;
    const originId = payloadWithOrigin?.origin_id;
    if (origin === "telegram" && typeof originId === "string" && originId.length > 0) {
      const chatId = Number(originId);
      // Telegram chat ids are always integers (and can be negative for
      // groups/channels). `Number.isInteger` rejects NaN, floats, and
      // Infinity in one check — tighter than `isFinite`.
      if (Number.isInteger(chatId)) {
        const cached = this.lastChatPerAgent.get(agentId);
        const threadId =
          cached && cached.chat_id === chatId
            ? cached.message_thread_id
            : this.lastTopicPerChat.get(chatId);
        return {
          chat_id: chatId,
          source_message_id: 0,
          ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
        };
      }
    }
    return this.targetForAgent(agentId);
  }

  /**
   * Pick an outbound chat for the agent based purely on routing —
   * used as the fallback when an event has no origin (cron, heartbeat,
   * cli, rest) or when origin-derived routing can't pin a chat.
   *
   * Prefers the last inbound for the agent (so replies thread back);
   * otherwise the first routed chat so spontaneous events still reach
   * a surface. Issue #139: outbound `response.text` /
   * `channel.permission_request` / `system.request_human` with
   * `origin === "telegram"` now route via {@link targetForOriginOrAgent}
   * which prefers `origin_id` over this fan-out cache, so two chats
   * routed to the same agent no longer cross-wire on interleaved
   * prompts.
   *
   * #521: the cached last chat is only reused while the user who set it is
   * still allowed by the live allow-list. A user removed from
   * `telegram.allowedUserIds` (or an `allowAllUsers` switched off) would
   * otherwise keep reading cron / heartbeat / alert output until someone
   * else wrote. The entry is dropped and routing falls back to the
   * configured chats. In a group the entry is dropped the same way: the
   * group was only targeted because that user wrote there, while a group
   * the operator maps in `routing.chats` is still reached below.
   */
  private targetForAgent(agentId: string): PendingPrompt | null {
    const last = this.lastChatPerAgent.get(agentId);
    if (last) {
      if (isAllowedBy(this.allowlist(), last.user_id)) return last;
      this.lastChatPerAgent.delete(agentId);
      this.logger.warn(
        `[telegram-adapter] dropped last chat ${last.chat_id} of agent ${agentId}: ` +
          `user ${last.user_id} is no longer in telegram.allowedUserIds`,
      );
    }
    for (const [chatIdStr, mappedAgent] of Object.entries(this.routingChats)) {
      if (mappedAgent === agentId) {
        const chatId = Number(chatIdStr);
        if (Number.isFinite(chatId)) {
          return { chat_id: chatId, source_message_id: 0 };
        }
      }
    }
    return null;
  }

  /**
   * #525: the user a queued message to `target` is re-checked against when it
   * drains: the sender of the cached last chat, unless that chat is listed in
   * `routing.chats` — configuration, which keeps receiving after its last
   * writer is removed, as in {@link targetForAgent} (#542). Origin-bound
   * targets carry no `user_id`.
   */
  private recipientOf(target: PendingPrompt): number | undefined {
    return Object.hasOwn(this.routingChats, String(target.chat_id)) ? undefined : target.user_id;
  }

  /**
   * Hand a message whose send failed to the durable outbox (if any), so it is
   * retried with backoff instead of dropped. The first attempt already ran.
   *
   * `userId` comes from {@link recipientOf}; the drain re-checks it (#525).
   * Configured chats and origin-bound replies carry none and drain as before.
   */
  private queueForRetry(
    send: { chat_id: number; text: string; message_thread_id?: number },
    err: unknown,
    proactive = false,
    userId?: number,
  ): void {
    if (!this.outbox) return;
    this.outbox.enqueueFailed(this.outboxMessage(send, userId), err, { proactive });
  }

  /**
   * #512: hold an unprompted message in the outbox while a quiet window is
   * open. True when held; false when not quiet (or no outbox), send it now.
   * `userId` as in {@link queueForRetry}.
   */
  private holdForQuietHours(
    send: { chat_id: number; text: string; message_thread_id?: number },
    userId?: number,
  ): boolean {
    return this.outbox?.hold(this.outboxMessage(send, userId)) ?? false;
  }

  private outboxMessage(
    send: { chat_id: number; text: string; message_thread_id?: number },
    userId?: number,
  ) {
    return {
      chatId: send.chat_id,
      threadId: send.message_thread_id,
      ...(userId !== undefined ? { userId } : {}),
      chunks: [
        { text: markdownToTelegramHtml(send.text), parseMode: "HTML" as const, plain: send.text },
      ],
    };
  }

  /** Outbox sender: one chunk as HTML, raw text on a malformed-HTML 400. */
  private async sendOutboxChunk(
    chatId: number,
    chunk: OutboxChunk,
    threadId?: number,
  ): Promise<void> {
    const base = { chat_id: chatId, message_thread_id: threadId };
    if (chunk.parseMode !== "HTML") {
      await this.api.sendMessage({ ...base, text: chunk.text });
      return;
    }
    try {
      await this.api.sendMessage({ ...base, text: chunk.text, parse_mode: "HTML" });
    } catch (err) {
      if (!isTelegramHtmlParseError(err) || chunk.plain === undefined) throw err;
      await this.api.sendMessage({ ...base, text: chunk.plain });
    }
  }

  /** Best-effort API call — any throw is logged, never propagated. */
  private async safe(label: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.logger.error(`[telegram-adapter] ${label} failed`, err);
    }
  }

  /**
   * Send agent-reply content as Telegram HTML. Claude emits markdown, which
   * Telegram renders raw unless converted and sent with `parse_mode: "HTML"`.
   * (Mirrors the legacy `commands/telegram.ts` path; both share the converter
   * in `./format`.)
   *
   * Deliberately NOT `async` and free of `.then`/`.catch`: it returns the
   * underlying API promise unwrapped, so `await this.sendHtml(x)` settles in
   * exactly one microtask hop — identical to `await this.api.sendMessage(x)`.
   * An extra hop would defer the caller's post-send bookkeeping (`turnActive` /
   * `lastBotMessage`) past a back-to-back follow-up event, making a follow-up
   * progress reply fresh-send instead of editing the live message in place, and
   * a final miss the live message it should clean up (regresses #141).
   * The plain-text fallback for malformed-markup 400s lives in each caller's
   * `catch` (error path only, so it never affects success-path timing).
   */
  private sendHtml(params: {
    chat_id: number;
    text: string;
    message_thread_id?: number;
  }): Promise<{ ok: boolean; result?: { message_id: number } }> {
    return this.api.sendMessage({
      ...params,
      text: markdownToTelegramHtml(params.text),
      parse_mode: "HTML",
    });
  }

  /** Edit-in-place counterpart of {@link sendHtml}; same single-hop contract. */
  private editHtml(params: {
    chat_id: number;
    message_id: number;
    text: string;
  }): Promise<{ ok: boolean; result?: { message_id: number } | true }> {
    return this.api.editMessageText({
      ...params,
      text: markdownToTelegramHtml(params.text),
      parse_mode: "HTML",
    });
  }

  private safeSendMessage(params: {
    chat_id: number;
    text: string;
    message_thread_id?: number;
    reply_markup?: { inline_keyboard: TelegramInlineKeyboardButton[][] };
  }): Promise<void> {
    return this.safe("sendMessage", () => this.api.sendMessage(params));
  }

  private safeSetReaction(params: {
    chat_id: number;
    message_id: number;
    emoji: string;
  }): Promise<void> {
    return this.safe("setMessageReaction", () => this.api.setMessageReaction(params));
  }

  private safeAnswerCallback(params: { callback_query_id: string; text?: string }): Promise<void> {
    return this.safe("answerCallbackQuery", () => this.api.answerCallbackQuery(params));
  }

  private async sleep(ms: number): Promise<void> {
    if (ms <= 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
  }
}

// Re-exports so test files don't need to dig through the helper modules.
export { extractReactionDirectives } from "./directives";
export type { TelegramApi } from "./types";
