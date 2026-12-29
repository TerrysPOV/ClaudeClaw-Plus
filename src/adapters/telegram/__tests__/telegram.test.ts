/**
 * Tests for `src/adapters/telegram/index.ts` (Sprint 3 Agent B).
 *
 * Run with: `bun test src/adapters/telegram/__tests__/telegram.test.ts`
 *
 * Strategy mirrors the WebUI adapter suite:
 *   - `FakeBus` implements the public `BusCore` interface so we can assert
 *     on `sendPrompt` / `ingestPermissionDecision` / `ingestAskAnswer`
 *     calls without spinning up the real IPC stack.
 *   - `FakeTelegramApi` implements the `TelegramApi` seam — never touches
 *     `api.telegram.org`. `getUpdates` blocks on an internal queue so we
 *     can deterministically feed updates into the long-poll loop.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { randomUUID } from "node:crypto";
import { TelegramAdapter, extractReactionDirectives } from "../index";
import { TelegramOutbox } from "../../../telegram-outbox";
import type { QuietHoursState } from "../../../quiet-hours";
import type { BusCore, SendPromptRequest } from "../../../bus/core";
import type {
  Subscription,
  SubscriptionFilter,
  SubscriptionHandler,
} from "../../../bus/core-subscription";
import { type BusEvent, type BusEventTopic, TAILER_EVENT_SOURCE } from "../../../bus/types";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createReceiptStore,
  hashPrompt,
  type ReceiptRecord,
  type ReceiptStore,
} from "../../../bus/receipt";
import type {
  TelegramApi,
  TelegramGetUpdatesResult,
  TelegramInlineKeyboardButton,
  TelegramUpdate,
} from "../types";

/* ────────────────────────────────────────────────────────────────────── */
/* FakeBus                                                                  */
/* ────────────────────────────────────────────────────────────────────── */

interface FakeSubscription extends Subscription {
  filter: SubscriptionFilter;
  handler: SubscriptionHandler;
  closedFlag: boolean;
}

class FakeBus implements BusCore {
  public readonly prompts: SendPromptRequest[] = [];
  public readonly permissionDecisions: Array<{
    agent_id: string;
    request_id: string;
    behavior: "allow" | "deny";
  }> = [];
  public readonly askAnswers: Array<{ agent_id: string; ask_id: string; answer: string }> = [];
  public readonly subscriptions = new Map<string, FakeSubscription>();

  async sendPrompt(req: SendPromptRequest): Promise<{ promise_id: string }> {
    this.prompts.push(req);
    return { promise_id: randomUUID() };
  }

  subscribe(filter: SubscriptionFilter, handler: SubscriptionHandler): Subscription {
    const id = randomUUID();
    const record: FakeSubscription = {
      id,
      filter,
      handler,
      closedFlag: false,
      close: () => {
        record.closedFlag = true;
        this.subscriptions.delete(id);
      },
      get overflowCount() {
        return 0;
      },
      get depth() {
        return 0;
      },
    };
    this.subscriptions.set(id, record);
    return record;
  }

  /** Push a synthetic event to every matching live subscription. */
  emit(event: BusEvent): void {
    for (const sub of this.subscriptions.values()) {
      if (sub.closedFlag) continue;
      if (sub.filter.agent_id && sub.filter.agent_id !== event.agent_id) continue;
      if (sub.filter.topics && sub.filter.topics.length > 0) {
        if (!sub.filter.topics.includes(event.topic)) continue;
      }
      sub.handler(event);
    }
  }

  async invokeSlashCommand(): Promise<void> {}
  ingestReply(): void {}
  ingestSessionEvent(): void {}
  ingestPermissionDecision(req: {
    agent_id: string;
    request_id: string;
    behavior: "allow" | "deny";
  }): void {
    this.permissionDecisions.push(req);
  }
  ingestAskAnswer(req: { agent_id: string; ask_id: string; answer: string }): void {
    this.askAnswers.push(req);
  }
  state() {
    return {
      subscriberCount: this.subscriptions.size,
      connectedAgents: [],
      totalOverflows: 0,
    };
  }
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
}

/* ────────────────────────────────────────────────────────────────────── */
/* FakeTelegramApi                                                          */
/* ────────────────────────────────────────────────────────────────────── */

interface SendMessageCall {
  chat_id: number;
  text: string;
  message_thread_id?: number;
  reply_markup?: { inline_keyboard: TelegramInlineKeyboardButton[][] };
  parse_mode?: "HTML";
}

interface SetReactionCall {
  chat_id: number;
  message_id: number;
  emoji: string;
}

interface AnswerCallbackCall {
  callback_query_id: string;
  text?: string;
}

/**
 * Drives the adapter's long-poll without hitting the network. `getUpdates`
 * resolves to whatever batch is queued; if the queue is empty the call
 * waits on `signal` aborting (which `stop()` triggers) or a tiny tick so
 * tests can pump updates with `enqueueUpdates(...)`.
 */
class FakeTelegramApi implements TelegramApi {
  public readonly sendMessages: SendMessageCall[] = [];
  public readonly editMessages: Array<{
    chat_id: number;
    message_id: number;
    text: string;
    parse_mode?: "HTML";
    reply_markup?: { inline_keyboard: TelegramInlineKeyboardButton[][] };
  }> = [];
  public readonly deletes: Array<{ chat_id: number; message_id: number }> = [];
  public readonly reactions: SetReactionCall[] = [];
  public readonly callbackAcks: AnswerCallbackCall[] = [];
  /** #201: count inbound polls so send-only configs can assert zero. */
  public getUpdatesCalls = 0;

  private nextUpdateId = 1;
  private readonly pending: TelegramUpdate[][] = [];
  /** Resolver for the in-flight `getUpdates` waiter (single-flight). */
  private waiter: ((batch: TelegramUpdate[]) => void) | null = null;

  async getUpdates(
    _offset: number,
    _timeoutSeconds: number,
    signal: AbortSignal,
  ): Promise<TelegramGetUpdatesResult> {
    this.getUpdatesCalls += 1;
    const batch = this.pending.shift();
    if (batch !== undefined) {
      return { ok: true, result: batch };
    }
    // No batch ready — wait until either a batch is enqueued or the
    // adapter aborts the call from `stop()`.
    return new Promise<TelegramGetUpdatesResult>((resolve, reject) => {
      const onAbort = (): void => {
        signal.removeEventListener("abort", onAbort);
        this.waiter = null;
        const err = new Error("aborted");
        (err as Error & { name: string }).name = "AbortError";
        reject(err);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiter = (delivered: TelegramUpdate[]) => {
        signal.removeEventListener("abort", onAbort);
        this.waiter = null;
        resolve({ ok: true, result: delivered });
      };
    });
  }

  async sendMessage(
    params: SendMessageCall,
  ): Promise<{ ok: boolean; result?: { message_id: number } }> {
    this.sendMessages.push(params);
    return { ok: true, result: { message_id: 1000 + this.sendMessages.length } };
  }

  async editMessageText(params: {
    chat_id: number;
    message_id: number;
    text: string;
    parse_mode?: "HTML";
    reply_markup?: { inline_keyboard: TelegramInlineKeyboardButton[][] };
  }): Promise<{ ok: boolean; result?: { message_id: number } | true }> {
    this.editMessages.push(params);
    return { ok: true, result: true };
  }

  async deleteMessage(params: { chat_id: number; message_id: number }): Promise<{ ok: boolean }> {
    this.deletes.push(params);
    return { ok: true };
  }

  async setMessageReaction(params: SetReactionCall): Promise<{ ok: boolean }> {
    this.reactions.push(params);
    return { ok: true };
  }

  async answerCallbackQuery(params: AnswerCallbackCall): Promise<{ ok: boolean }> {
    this.callbackAcks.push(params);
    return { ok: true };
  }

  /**
   * Push a batch of updates into the queue. If a `getUpdates` call is
   * waiting, deliver to it immediately so the adapter loop unblocks.
   */
  enqueueUpdates(updates: Array<Omit<TelegramUpdate, "update_id">>): void {
    const stamped: TelegramUpdate[] = updates.map((u) => ({
      ...u,
      update_id: this.nextUpdateId++,
    }));
    if (this.waiter) {
      const w = this.waiter;
      w(stamped);
      return;
    }
    this.pending.push(stamped);
  }
}

const SILENT_LOGGER = {
  warn: () => {},
  info: () => {},
  error: () => {},
};

/* ────────────────────────────────────────────────────────────────────── */
/* Test harness                                                             */
/* ────────────────────────────────────────────────────────────────────── */

let bus: FakeBus;
let api: FakeTelegramApi;
let adapter: TelegramAdapter | null = null;
let receiptStore: ReceiptStore;
let receiptDir: string;
let receiptPath: string;

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`waitFor: condition not met within ${timeoutMs}ms`);
}

async function startAdapter(
  opts: Partial<ConstructorParameters<typeof TelegramAdapter>[0]> = {},
): Promise<TelegramAdapter> {
  const a = new TelegramAdapter({
    bus,
    token: "test-token",
    allowedUserIds: [42],
    routing: { chats: { "100": "triage" } },
    api,
    logger: SILENT_LOGGER,
    pollIntervalMs: 5,
    receiptStore,
    ...opts,
  });
  await a.start();
  return a;
}

beforeEach(() => {
  bus = new FakeBus();
  api = new FakeTelegramApi();
  // Isolated receipt store per test — keeps every adapter test (these and
  // the pre-existing ones that exercise handleMessage) off the real
  // ~/.claude/claudeclaw/receipts.jsonl.
  receiptDir = mkdtempSync(join(tmpdir(), "cc-rcpt-"));
  receiptPath = join(receiptDir, "receipts.jsonl");
  receiptStore = createReceiptStore({ path: receiptPath });
});

afterEach(async () => {
  if (adapter) {
    await adapter.stop();
    adapter = null;
  }
  rmSync(receiptDir, { recursive: true, force: true });
});

/* ────────────────────────────────────────────────────────────────────── */
/* Pure helper                                                              */
/* ────────────────────────────────────────────────────────────────────── */

describe("extractReactionDirectives", () => {
  it("strips a single tag and surfaces the emoji", () => {
    const { cleanedText, emojis } = extractReactionDirectives("hello [react:👍] world");
    expect(cleanedText).toBe("hello  world");
    expect(emojis).toEqual(["👍"]);
  });

  it("strips multiple tags and surfaces every emoji", () => {
    const { cleanedText, emojis } = extractReactionDirectives(
      "[react:🦅]first line\nsecond [react:🪶]line",
    );
    expect(cleanedText).toBe("first line\nsecond line");
    expect(emojis).toEqual(["🦅", "🪶"]);
  });

  it("returns empty emojis array when no tag present", () => {
    const { cleanedText, emojis } = extractReactionDirectives("plain text");
    expect(cleanedText).toBe("plain text");
    expect(emojis).toEqual([]);
  });

  it("collapses runs of blank lines after tag removal", () => {
    const { cleanedText } = extractReactionDirectives("a\n\n\n\nb [react:👌]");
    expect(cleanedText).toBe("a\n\nb");
  });
});

/* ────────────────────────────────────────────────────────────────────── */
/* Allow-list + routing                                                     */
/* ────────────────────────────────────────────────────────────────────── */

describe("TelegramAdapter — allow-list", () => {
  it("replies 'Unauthorized.' on private chat when sender is not allow-listed", async () => {
    adapter = await startAdapter();
    api.enqueueUpdates([
      {
        message: {
          message_id: 1,
          from: { id: 999, is_bot: false },
          chat: { id: 100, type: "private" },
          text: "hi",
        },
      },
    ]);
    await waitFor(() => api.sendMessages.length > 0);
    const sent = api.sendMessages[0];
    expect(sent).toBeDefined();
    expect(sent?.text).toBe("Unauthorized.");
    expect(bus.prompts).toHaveLength(0);
  });

  it("silently drops messages from non-allow-listed users in non-private chats", async () => {
    adapter = await startAdapter();
    api.enqueueUpdates([
      {
        message: {
          message_id: 2,
          from: { id: 999, is_bot: false },
          chat: { id: 100, type: "group" },
          text: "hi",
        },
      },
    ]);
    // Give the loop time to process — no reply should appear.
    await new Promise((r) => setTimeout(r, 50));
    expect(api.sendMessages).toHaveLength(0);
    expect(bus.prompts).toHaveLength(0);
  });

  it("drops bot messages", async () => {
    adapter = await startAdapter();
    api.enqueueUpdates([
      {
        message: {
          message_id: 3,
          from: { id: 42, is_bot: true },
          chat: { id: 100, type: "private" },
          text: "hi",
        },
      },
    ]);
    await new Promise((r) => setTimeout(r, 50));
    expect(bus.prompts).toHaveLength(0);
    expect(api.sendMessages).toHaveLength(0);
  });
});

describe("TelegramAdapter — routing", () => {
  it("uses chats[<chat_id>] when configured", async () => {
    adapter = await startAdapter({
      routing: { chats: { "100": "triage", "200": "research" } },
    });
    api.enqueueUpdates([
      {
        message: {
          message_id: 1,
          from: { id: 42 },
          chat: { id: 200, type: "private" },
          text: "ping",
        },
      },
    ]);
    await waitFor(() => bus.prompts.length > 0);
    expect(bus.prompts[0]?.agent_id).toBe("research");
  });

  it("falls back to defaultAgentId for unmapped chats", async () => {
    adapter = await startAdapter({
      routing: { chats: { "100": "triage" }, defaultAgentId: "global" },
    });
    api.enqueueUpdates([
      {
        message: {
          message_id: 1,
          from: { id: 42 },
          chat: { id: 999, type: "private" },
          text: "ping",
        },
      },
    ]);
    await waitFor(() => bus.prompts.length > 0);
    expect(bus.prompts[0]?.agent_id).toBe("global");
  });

  it("silent-drops when no route matches and no default agent set", async () => {
    adapter = await startAdapter({ routing: { chats: { "100": "triage" } } });
    api.enqueueUpdates([
      {
        message: {
          message_id: 1,
          from: { id: 42 },
          chat: { id: 999, type: "private" },
          text: "ping",
        },
      },
    ]);
    await new Promise((r) => setTimeout(r, 50));
    expect(bus.prompts).toHaveLength(0);
    expect(api.sendMessages).toHaveLength(0);
  });
});

/* ────────────────────────────────────────────────────────────────────── */
/* sendPrompt shape                                                         */
/* ────────────────────────────────────────────────────────────────────── */

describe("TelegramAdapter — bus.sendPrompt shape", () => {
  it("forwards origin, ids, text and metadata", async () => {
    adapter = await startAdapter();
    api.enqueueUpdates([
      {
        message: {
          message_id: 77,
          from: { id: 42, username: "terry" },
          chat: { id: 100, type: "private" },
          message_thread_id: 5,
          text: "  please help  ",
        },
      },
    ]);
    await waitFor(() => bus.prompts.length > 0);
    const sent = bus.prompts[0];
    expect(sent).toBeDefined();
    if (!sent) throw new Error("expected prompt captured");
    expect(sent.origin).toBe("telegram");
    expect(sent.origin_id).toBe("100");
    expect(sent.user_id).toBe("42");
    expect(sent.text).toBe("please help");
    expect(sent.agent_id).toBe("triage");
    expect(sent.metadata).toBeDefined();
    const meta = sent.metadata as Record<string, unknown>;
    expect(meta.message_id).toBe(77);
    expect(meta.message_thread_id).toBe(5);
  });

  it("carries photo + document + voice attachments in metadata", async () => {
    adapter = await startAdapter();
    api.enqueueUpdates([
      {
        message: {
          message_id: 1,
          from: { id: 42 },
          chat: { id: 100, type: "private" },
          caption: "look at this",
          photo: [
            { file_id: "small", width: 100, height: 100, file_size: 1000 },
            { file_id: "big", width: 1000, height: 1000, file_size: 100_000 },
          ],
        },
      },
    ]);
    await waitFor(() => bus.prompts.length > 0);
    const meta = bus.prompts[0]?.metadata as Record<string, unknown>;
    const attachments = meta.attachments as Array<Record<string, unknown>>;
    expect(attachments).toBeDefined();
    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.kind).toBe("photo");
    expect(attachments[0]?.file_id).toBe("big");
  });
});

/* ────────────────────────────────────────────────────────────────────── */
/* response.text → sendMessage                                              */
/* ────────────────────────────────────────────────────────────────────── */

describe("TelegramAdapter — receiveEnabled:false (send-only, #201)", () => {
  it("never polls getUpdates and drops enqueued inbound when receiveEnabled is false", async () => {
    adapter = await startAdapter({ receiveEnabled: false });
    // Structural guarantee: an inbound update that IS waiting is never consumed
    // (the long-poll loop was never started), so it never reaches the bus. This
    // asserts the real "inbound ignored" contract rather than a wall-clock proxy.
    api.enqueueUpdates([
      {
        message: {
          message_id: 50,
          from: { id: 42 },
          chat: { id: 100, type: "private" },
          text: "should be ignored",
        },
      },
    ]);
    // A started poll loop calls getUpdates synchronously on its first iteration;
    // a short tick gives any erroneously-started loop room to consume + route.
    await new Promise((r) => setTimeout(r, 30));
    expect(api.getUpdatesCalls).toBe(0);
    expect(bus.prompts).toHaveLength(0);
  });

  it("polls getUpdates by default (receiveEnabled omitted)", async () => {
    adapter = await startAdapter();
    await waitFor(() => api.getUpdatesCalls > 0);
    expect(api.getUpdatesCalls).toBeGreaterThan(0);
  });

  it("still delivers outbound response.text via origin_id while send-only", async () => {
    // No inbound is ever consumed, but a reply routed by origin_id (e.g. a
    // cron/heartbeat-driven notification) must still reach the chat.
    adapter = await startAdapter({
      receiveEnabled: false,
      routing: { chats: { "100": "triage" } },
    });
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "send-only ping", origin: "telegram", origin_id: "100" },
    });
    await waitFor(() => api.sendMessages.length > 0);
    expect(api.getUpdatesCalls).toBe(0);
    expect(api.sendMessages[0]?.chat_id).toBe(100);
    expect(api.sendMessages[0]?.text).toBe("send-only ping");
  });

  it("stop() cleanly tears down a send-only start (subscriptions closed)", async () => {
    adapter = await startAdapter({
      receiveEnabled: false,
      routing: { chats: { "100": "triage" } },
    });
    const reply = (text: string) =>
      bus.emit({
        ts: Date.now(),
        agent_id: "triage",
        session_id: "s1",
        topic: "response.text",
        payload: { text, origin: "telegram", origin_id: "100" },
      });
    reply("first");
    await waitFor(() => api.sendMessages.length === 1);
    // The send-only branch never set loopPromise/inflightAbort; stop() must
    // still resolve and close the outbound subscriptions symmetrically.
    await adapter.stop();
    adapter = null; // afterEach already stopped — avoid a double stop()
    reply("second");
    await new Promise((r) => setTimeout(r, 20));
    expect(api.sendMessages).toHaveLength(1);
  });
});

describe("TelegramAdapter — response.text outbound", () => {
  async function feedInbound(): Promise<void> {
    api.enqueueUpdates([
      {
        message: {
          message_id: 50,
          from: { id: 42 },
          chat: { id: 100, type: "private" },
          text: "hello",
        },
      },
    ]);
    await waitFor(() => bus.prompts.length > 0);
  }

  it("posts plain text via sendMessage", async () => {
    adapter = await startAdapter();
    await feedInbound();

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "hi there" },
    });
    await waitFor(() => api.sendMessages.length > 0);
    const sent = api.sendMessages[0];
    expect(sent).toBeDefined();
    expect(sent?.text).toBe("hi there");
    expect(sent?.chat_id).toBe(100);
  });

  it("renders markdown as Telegram HTML with parse_mode (raw-markdown bug)", async () => {
    // Regression: the bus adapter sent agent replies as plain text with no
    // parse_mode, so Claude's markdown arrived as literal `**bold**` etc.
    // Replies now convert to Telegram HTML and set parse_mode: "HTML".
    adapter = await startAdapter();
    await feedInbound();

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: {
        text: "**bold** and *italic* and `code` and [link](https://example.com)",
      },
    });
    await waitFor(() => api.sendMessages.length > 0);
    const sent = api.sendMessages[0];
    expect(sent?.parse_mode).toBe("HTML");
    expect(sent?.text).toBe(
      '<b>bold</b> and <i>italic</i> and <code>code</code> and <a href="https://example.com">link</a>',
    );
  });

  it("converts markdown on a final that follows a progress reply too", async () => {
    adapter = await startAdapter();
    await feedInbound();

    // Progress opens a live turn (fresh send); the final goes out as a new
    // message (so it notifies) and the progress message is deleted.
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "working", intent: "progress" },
    });
    await waitFor(() => api.sendMessages.length === 1);
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "**done**", intent: "final" },
    });
    await waitFor(() => api.sendMessages.length === 2);
    expect(api.sendMessages[1]?.text).toBe("<b>done</b>");
    expect(api.sendMessages[1]?.parse_mode).toBe("HTML");
  });

  it("prefixes a synthesized (safety-net) final with the uncurated-output notice (#240)", async () => {
    adapter = await startAdapter();
    await feedInbound();

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "raw turn output", intent: "final", synthesized: true },
    });
    await waitFor(() => api.sendMessages.length > 0);
    const sent = api.sendMessages[0];
    expect(sent?.text.startsWith("⚠️")).toBe(true);
    expect(sent?.text).toContain("without sending a reply");
    // The full uncurated text is preserved (the safety net's whole point).
    expect(sent?.text).toContain("raw turn output");
  });

  it("does NOT prefix a normal curated final (#240)", async () => {
    adapter = await startAdapter();
    await feedInbound();

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "curated answer", intent: "final" },
    });
    await waitFor(() => api.sendMessages.length > 0);
    expect(api.sendMessages[0]?.text).toBe("curated answer");
  });

  it("prefixes the notice on a final that closes a live turn (#240)", async () => {
    adapter = await startAdapter();
    await feedInbound();

    // Progress reply opens a live turn (fresh message + spinner); the final
    // then replaces it as a new message — the dominant path for a normal
    // prompted turn, distinct from the no-live-turn tests above.
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "working", intent: "progress" },
    });
    await waitFor(() => api.sendMessages.length === 1);

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "raw turn output", intent: "final", synthesized: true },
    });
    await waitFor(() => api.sendMessages.length === 2);
    const sent = api.sendMessages[1];
    expect(sent?.text.startsWith("⚠️")).toBe(true);
    expect(sent?.text).toContain("without sending a reply");
    expect(sent?.text).toContain("raw turn output");
  });

  it("does not emit a lone notice for a reaction-only synthesized final (#240)", async () => {
    adapter = await startAdapter();
    await feedInbound();

    // Text is non-empty but becomes empty after reaction directives are
    // stripped — the cleanedText.length>0 gate must suppress a bare notice.
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "[react:🪶]", intent: "final", synthesized: true },
    });
    await waitFor(() => api.reactions.length > 0);
    expect(api.sendMessages).toHaveLength(0);
    expect(api.editMessages).toHaveLength(0);
  });

  it("IGNORES the JSONL tailer observability echo so replies are not double-posted (#217)", async () => {
    // The tailer re-emits a raw per-block response.text stamped with
    // _meta.source = "jsonl-tailer"; the real delivery comes from ingestReply
    // (no marker). Delivering both double-posts — assert the echo sends nothing.
    adapter = await startAdapter();
    await feedInbound();
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "echo", _meta: { source: TAILER_EVENT_SOURCE } },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(api.sendMessages).toHaveLength(0);
  });

  it("STILL delivers a non-tailer response.text exactly once (#217)", async () => {
    adapter = await startAdapter();
    await feedInbound();
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "recovered" },
    });
    await waitFor(() => api.sendMessages.length > 0);
    expect(api.sendMessages).toHaveLength(1);
    expect(api.sendMessages[0]?.text).toBe("recovered");
  });

  it("strips [react:<emoji>] tags and applies them via setMessageReaction", async () => {
    adapter = await startAdapter();
    await feedInbound();

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "on it [react:🪶]" },
    });
    await waitFor(() => api.sendMessages.length > 0 && api.reactions.length > 0);
    expect(api.sendMessages[0]?.text).toBe("on it");
    const reaction = api.reactions[0];
    expect(reaction).toBeDefined();
    expect(reaction?.emoji).toBe("🪶");
    expect(reaction?.message_id).toBe(50);
    expect(reaction?.chat_id).toBe(100);
  });

  it("ignores response.text for an unrelated agent", async () => {
    adapter = await startAdapter();
    await feedInbound();
    bus.emit({
      ts: Date.now(),
      agent_id: "other-agent",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "should not surface" },
    });
    // Tiny tick; the bus shouldn't deliver to our adapter's filter.
    await new Promise((r) => setTimeout(r, 30));
    expect(api.sendMessages).toHaveLength(0);
  });

  it("evicts the per-turn message after a final reply so a later edit_message sends fresh (#141 review)", async () => {
    adapter = await startAdapter();
    await feedInbound();

    // Progress reply opens a live turn: a fresh message + spinner.
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "working", intent: "progress" },
    });
    await waitFor(() => api.sendMessages.length === 1);

    // Final reply goes out as a new message and evicts the live entry.
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "done", intent: "final" },
    });
    await waitFor(() => api.sendMessages.length === 2 && api.deletes.length === 1);
    const editsAfterFinal = api.editMessages.length;

    // edit_message now: the entry was evicted, so it must NOT edit a stale
    // message — it falls back to a fresh send.
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.edit_text",
      payload: { text: "afterthought" },
    });
    await waitFor(() => api.sendMessages.length === 3);
    expect(api.editMessages.length).toBe(editsAfterFinal);
    expect(api.sendMessages[2]?.text).toBe("afterthought");
  });

  it("routes response.text to origin_id when origin is telegram (issue #139)", async () => {
    adapter = await startAdapter({
      routing: { chats: { "100": "triage", "200": "triage" } },
    });
    // Prime the per-agent cache from chat 100 first — the bug this guards
    // against is the cache leaking across chats sharing one agent.
    api.enqueueUpdates([
      {
        message: {
          message_id: 50,
          from: { id: 42 },
          chat: { id: 100, type: "private" },
          text: "from chat 100",
        },
      },
    ]);
    await waitFor(() => bus.prompts.length === 1);

    // Interleave: chat 200 sends a prompt. Now lastChatPerAgent[triage] = 200.
    api.enqueueUpdates([
      {
        message: {
          message_id: 51,
          from: { id: 42 },
          chat: { id: 200, type: "private" },
          text: "from chat 200",
        },
      },
    ]);
    await waitFor(() => bus.prompts.length === 2);

    // The reply to chat 100's prompt arrives. Without origin_id routing,
    // targetForAgent would return the cached 200 entry and misroute.
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "reply for 100", origin: "telegram", origin_id: "100" },
    });
    await waitFor(() => api.sendMessages.length > 0);
    expect(api.sendMessages[0]?.chat_id).toBe(100);
    expect(api.sendMessages[0]?.text).toBe("reply for 100");
  });

  it("preserves message_thread_id for the origin chat via lastTopicPerChat (Codex P2)", async () => {
    // Codex review on the original #139 commit: when chat A (forum topic 5)
    // and chat B share the same agent and prompts interleave, lastChatPerAgent
    // only holds one chat at a time. The origin_id route for the OTHER chat
    // would drop its message_thread_id and reply to the supergroup's general
    // topic instead of the originating thread.
    adapter = await startAdapter({
      routing: { chats: { "100": "triage", "200": "triage" } },
    });
    // Prime chat 100 inside forum topic 5.
    api.enqueueUpdates([
      {
        message: {
          message_id: 50,
          from: { id: 42 },
          chat: { id: 100, type: "supergroup" },
          message_thread_id: 5,
          text: "from chat 100 topic 5",
        },
      },
    ]);
    await waitFor(() => bus.prompts.length === 1);

    // Interleave: chat 200 (no thread) sends a prompt. Cache now points at
    // 200 with NO thread — exactly the scenario Codex flagged.
    api.enqueueUpdates([
      {
        message: {
          message_id: 51,
          from: { id: 42 },
          chat: { id: 200, type: "private" },
          text: "from chat 200",
        },
      },
    ]);
    await waitFor(() => bus.prompts.length === 2);

    // Reply to chat 100's prompt. Without the lastTopicPerChat fallback,
    // message_thread_id would be undefined.
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "reply for 100 topic 5", origin: "telegram", origin_id: "100" },
    });
    await waitFor(() => api.sendMessages.length > 0);
    expect(api.sendMessages[0]?.chat_id).toBe(100);
    expect(api.sendMessages[0]?.message_thread_id).toBe(5);
  });

  it("falls back to targetForAgent when origin is absent (cron/heartbeat)", async () => {
    adapter = await startAdapter();
    await feedInbound();

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "heartbeat tick", origin: "heartbeat", origin_id: "hb" },
    });
    await waitFor(() => api.sendMessages.length > 0);
    // No telegram origin → fall through to cached last inbound (chat 100).
    expect(api.sendMessages[0]?.chat_id).toBe(100);
  });
});

/* ────────────────────────────────────────────────────────────────────── */
/* Permission flow                                                          */
/* ────────────────────────────────────────────────────────────────────── */

describe("TelegramAdapter — permission flow", () => {
  it("sends an inline keyboard for channel.permission_request", async () => {
    adapter = await startAdapter();
    // Seed a chat target so the adapter knows where to render the prompt.
    api.enqueueUpdates([
      {
        message: {
          message_id: 1,
          from: { id: 42 },
          chat: { id: 100, type: "private" },
          text: "ping",
        },
      },
    ]);
    await waitFor(() => bus.prompts.length > 0);

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "channel.permission_request",
      payload: {
        request_id: "abcde",
        tool_name: "bash",
        description: "run `ls`",
        input_preview: "ls -la",
      },
    });
    await waitFor(() => api.sendMessages.length >= 1);
    const prompt = api.sendMessages[0];
    expect(prompt).toBeDefined();
    expect(prompt?.reply_markup?.inline_keyboard).toBeDefined();
    const buttons = prompt?.reply_markup?.inline_keyboard.flat() ?? [];
    expect(buttons).toHaveLength(2);
    expect(buttons[0]?.callback_data).toBe("perm:allow:abcde");
    expect(buttons[1]?.callback_data).toBe("perm:deny:abcde");
  });

  it("routes callback_query through bus.ingestPermissionDecision", async () => {
    adapter = await startAdapter();
    // Inbound prompt to anchor target chat.
    api.enqueueUpdates([
      {
        message: {
          message_id: 1,
          from: { id: 42 },
          chat: { id: 100, type: "private" },
          text: "ping",
        },
      },
    ]);
    await waitFor(() => bus.prompts.length > 0);

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "channel.permission_request",
      payload: {
        request_id: "qwert",
        tool_name: "bash",
        description: "",
        input_preview: "",
      },
    });
    await waitFor(() => api.sendMessages.length >= 1);

    api.enqueueUpdates([
      {
        callback_query: {
          id: "cb1",
          from: { id: 42 },
          data: "perm:allow:qwert",
          message: {
            message_id: 9999,
            chat: { id: 100, type: "private" },
          },
        },
      },
    ]);
    await waitFor(() => bus.permissionDecisions.length > 0);
    const decision = bus.permissionDecisions[0];
    expect(decision).toBeDefined();
    expect(decision?.agent_id).toBe("triage");
    expect(decision?.request_id).toBe("qwert");
    expect(decision?.behavior).toBe("allow");

    // Confirm the spinner was answered.
    expect(api.callbackAcks).toHaveLength(1);
    expect(api.callbackAcks[0]?.callback_query_id).toBe("cb1");
  });

  it("rejects callback_query from non-allow-listed users", async () => {
    adapter = await startAdapter();
    api.enqueueUpdates([
      {
        callback_query: {
          id: "cb2",
          from: { id: 999 },
          data: "perm:allow:qwert",
        },
      },
    ]);
    await waitFor(() => api.callbackAcks.length > 0);
    expect(api.callbackAcks[0]?.text).toBe("Unauthorized.");
    expect(bus.permissionDecisions).toHaveLength(0);
  });

  it("rejects a permission button from anyone when allowedUserIds is empty", async () => {
    adapter = await startAdapter({ allowedUserIds: [] });
    api.enqueueUpdates([
      {
        callback_query: {
          id: "cb3",
          from: { id: 42 },
          data: "perm:allow:qwert",
        },
      },
    ]);
    await waitFor(() => api.callbackAcks.length > 0);
    expect(api.callbackAcks[0]?.text).toBe("Unauthorized.");
    expect(bus.permissionDecisions).toHaveLength(0);
  });
});

/* ────────────────────────────────────────────────────────────────────── */
/* pending-action buttons (pending:<id>:<value> from the operator's pending.py) */
/* ────────────────────────────────────────────────────────────────────── */

describe("TelegramAdapter — pending-action buttons", () => {
  let libDir: string;
  let savedLibPath: string | undefined;

  beforeEach(() => {
    savedLibPath = process.env.CLAUDECLAW_PENDING_LIB_PATH;
    libDir = mkdtempSync(join(tmpdir(), "cc-pending-lib-"));
    // A stand-in for the operator's pending.py: records the call, answers "ok".
    writeFileSync(
      join(libDir, "pending.py"),
      [
        "import os, sys",
        "def resolve_pending_ex(action_id, decision):",
        "    with open(os.path.join(os.path.dirname(__file__), 'calls.txt'), 'a') as f:",
        "        f.write(f'{action_id} {decision}\\n')",
        "    return 'ok'",
        "",
      ].join("\n"),
    );
  });

  afterEach(() => {
    if (savedLibPath === undefined) delete process.env.CLAUDECLAW_PENDING_LIB_PATH;
    else process.env.CLAUDECLAW_PENDING_LIB_PATH = savedLibPath;
    rmSync(libDir, { recursive: true, force: true });
  });

  it("hands a pending:<id>:<value> tap to the resolver, acks, and strips the keyboard", async () => {
    process.env.CLAUDECLAW_PENDING_LIB_PATH = libDir;
    adapter = await startAdapter();
    api.enqueueUpdates([
      {
        callback_query: {
          id: "cb-pending",
          from: { id: 42 },
          data: "pending:2623:pay",
          message: {
            message_id: 19090,
            chat: { id: 100, type: "private" },
            text: "Avis de jugement — 154 $",
          },
        },
      },
    ]);
    await waitFor(() => api.callbackAcks.length > 0);

    // The operator's resolver saw exactly the id and value from the button.
    const calls = readFileSync(join(libDir, "calls.txt"), "utf8").trim();
    expect(calls).toBe("2623 pay");

    // The ack names the decision instead of a spinner-only silent drop.
    expect(api.callbackAcks[0]?.callback_query_id).toBe("cb-pending");
    expect(api.callbackAcks[0]?.text).toBe("↩︎ Décision enregistrée — pay");

    // The message records the decision and loses its buttons.
    const edit = api.editMessages[0];
    expect(edit?.message_id).toBe(19090);
    expect(edit?.text).toBe("Avis de jugement — 154 $\n\n› ↩︎ Décision enregistrée — pay");
    expect(edit?.reply_markup?.inline_keyboard).toEqual([]);
    // And it never masquerades as a permission decision.
    expect(bus.permissionDecisions).toHaveLength(0);
  });

  it("acks `not_found` and strips the keyboard — the buttons point at nothing", async () => {
    writeFileSync(
      join(libDir, "pending.py"),
      "def resolve_pending_ex(action_id, decision):\n    return 'not_found'\n",
    );
    process.env.CLAUDECLAW_PENDING_LIB_PATH = libDir;
    adapter = await startAdapter();
    api.enqueueUpdates([
      {
        callback_query: {
          id: "cb-gone",
          from: { id: 42 },
          data: "pending:99999:approve",
          message: { message_id: 7, chat: { id: 100, type: "private" }, text: "old" },
        },
      },
    ]);
    await waitFor(() => api.callbackAcks.length > 0);
    expect(api.callbackAcks[0]?.text).toBe("⚠️ Action introuvable");
    expect(api.editMessages[0]?.text).toBe("old\n\n› ⚠️ Action introuvable");
    expect(api.editMessages[0]?.reply_markup?.inline_keyboard).toEqual([]);
  });

  it("asks for a retry and keeps the buttons when the resolver crashes (no verdict)", async () => {
    writeFileSync(
      join(libDir, "pending.py"),
      "def resolve_pending_ex(action_id, decision):\n    raise RuntimeError('database is locked')\n",
    );
    process.env.CLAUDECLAW_PENDING_LIB_PATH = libDir;
    adapter = await startAdapter();
    api.enqueueUpdates([
      {
        callback_query: {
          id: "cb-crash",
          from: { id: 42 },
          data: "pending:2623:approve",
          message: { message_id: 7, chat: { id: 100, type: "private" }, text: "x" },
        },
      },
    ]);
    await waitFor(() => api.callbackAcks.length > 0);
    expect(api.callbackAcks[0]?.text).toBe("⚠️ Erreur — réessaie");
    // No verdict → no edit: the retry ack must not delete the buttons it points at.
    expect(api.editMessages).toHaveLength(0);
  });

  it("keeps the keyboard on a `details` tap — the action stays pending (#375)", async () => {
    process.env.CLAUDECLAW_PENDING_LIB_PATH = libDir;
    adapter = await startAdapter();
    api.enqueueUpdates([
      {
        callback_query: {
          id: "cb-details",
          from: { id: 42 },
          data: "pending:2623:details",
          message: {
            message_id: 19090,
            chat: { id: 100, type: "private" },
            text: "Avis de jugement — 154 $",
          },
        },
      },
    ]);
    await waitFor(() => api.callbackAcks.length > 0);

    // The resolver still ran and answered ok …
    expect(readFileSync(join(libDir, "calls.txt"), "utf8").trim()).toBe("2623 details");
    expect(api.callbackAcks[0]?.text).toBe("👀 Consulté");
    // … but the message is not edited: editing would strip the buttons and
    // strand an action the resolver deliberately left pending.
    expect(api.editMessages).toHaveLength(0);
  });

  it("acks with a configuration error and keeps the buttons when no resolver is configured", async () => {
    delete process.env.CLAUDECLAW_PENDING_LIB_PATH;
    adapter = await startAdapter();
    api.enqueueUpdates([
      {
        callback_query: {
          id: "cb-noconf",
          from: { id: 42 },
          data: "pending:1:approve",
          message: { message_id: 5, chat: { id: 100, type: "private" }, text: "x" },
        },
      },
    ]);
    await waitFor(() => api.callbackAcks.length > 0);
    expect(api.callbackAcks[0]?.text).toBe("⚠️ Pending action handler not configured");
    expect(api.editMessages).toHaveLength(0);
  });
});

/* ────────────────────────────────────────────────────────────────────── */
/* request_human flow                                                       */
/* ────────────────────────────────────────────────────────────────────── */

describe("TelegramAdapter — allow-list semantics (PR #113 review)", () => {
  it("empty allowedUserIds = refuse everyone", async () => {
    adapter = await startAdapter({ allowedUserIds: [] });
    api.enqueueUpdates([
      {
        message: {
          message_id: 1,
          from: { id: 9999 },
          chat: { id: 100, type: "private" },
          text: "anyone home?",
        },
      },
    ]);
    await waitFor(() => api.sendMessages.some((m) => m.text === "Unauthorized."));
    expect(bus.prompts).toHaveLength(0);
  });

  it("allowAllUsers = accept anyone, even with an empty list", async () => {
    adapter = await startAdapter({ allowedUserIds: [], allowAllUsers: true });
    api.enqueueUpdates([
      {
        message: {
          message_id: 1,
          from: { id: 9999 }, // not in any list
          chat: { id: 100, type: "private" },
          text: "anyone home?",
        },
      },
    ]);
    // Should reach the bus (allowAllUsers), NOT bounce
    // with "Unauthorized.".
    await waitFor(() => bus.prompts.length > 0);
    expect(bus.prompts).toHaveLength(1);
    const unauthorisedReplies = api.sendMessages.filter((m) => m.text === "Unauthorized.");
    expect(unauthorisedReplies).toHaveLength(0);
  });

  it("non-empty allowedUserIds with no match still rejects", async () => {
    adapter = await startAdapter({ allowedUserIds: [42] });
    api.enqueueUpdates([
      {
        message: {
          message_id: 1,
          from: { id: 9999 },
          chat: { id: 100, type: "private" },
          text: "trying again",
        },
      },
    ]);
    await waitFor(() => api.sendMessages.length > 0);
    expect(api.sendMessages[0]?.text).toBe("Unauthorized.");
    expect(bus.prompts).toHaveLength(0);
  });
});

describe("TelegramAdapter — allow-list follows a settings reload (#520)", () => {
  const dm = (message_id: number, from: number) => ({
    message: { message_id, from: { id: from }, chat: { id: 100, type: "private" }, text: "hi" },
  });

  it("refuses a user removed from the list after mount, without a restart", async () => {
    const live = { allowedUserIds: [42, 7], allowAllUsers: false };
    adapter = await startAdapter({ allowedUserIds: [42, 7], allowlist: () => live });
    api.enqueueUpdates([dm(1, 7)]);
    await waitFor(() => bus.prompts.length === 1);

    live.allowedUserIds = [42];
    api.enqueueUpdates([dm(2, 7)]);
    await waitFor(() => api.sendMessages.some((m) => m.text === "Unauthorized."));
    expect(bus.prompts).toHaveLength(1);
  });

  it("accepts a user added to the list after mount, without a restart", async () => {
    const live = { allowedUserIds: [42] };
    adapter = await startAdapter({ allowedUserIds: [42], allowlist: () => live });
    live.allowedUserIds = [42, 7];
    api.enqueueUpdates([dm(1, 7)]);
    await waitFor(() => bus.prompts.length === 1);
    expect(api.sendMessages.filter((m) => m.text === "Unauthorized.")).toHaveLength(0);
  });

  it("refuses everyone once allowAllUsers is switched back off", async () => {
    const live = { allowedUserIds: [] as number[], allowAllUsers: true };
    adapter = await startAdapter({
      allowedUserIds: [],
      allowAllUsers: true,
      allowlist: () => live,
    });
    live.allowAllUsers = false;
    api.enqueueUpdates([dm(1, 9999)]);
    await waitFor(() => api.sendMessages.some((m) => m.text === "Unauthorized."));
    expect(bus.prompts).toHaveLength(0);
  });

  it("refuses a permission button from a user removed after mount", async () => {
    const live = { allowedUserIds: [42] };
    adapter = await startAdapter({ allowlist: () => live });
    live.allowedUserIds = [];
    api.enqueueUpdates([
      { callback_query: { id: "cb4", from: { id: 42 }, data: "perm:allow:qwert" } },
    ]);
    await waitFor(() => api.callbackAcks.length > 0);
    expect(api.callbackAcks[0]?.text).toBe("Unauthorized.");
    expect(bus.permissionDecisions).toHaveLength(0);
  });
});

describe("TelegramAdapter — chat-less output re-checks the allow-list (#521)", () => {
  // Chat 500 is not in routing.chats: it reaches "triage" through
  // defaultAgentId, so only the last-chat cache can send there. Chat 100 is
  // the configured fallback.
  const routing = { chats: { "100": "triage" }, defaultAgentId: "triage" };
  const msg = (from: number, chat: { id: number; type: string }) => ({
    message: { message_id: 1, from: { id: from }, chat, text: "hi" },
  });
  const cronReply = (text: string) =>
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text, origin: "cron", origin_id: "nightly" },
    });
  const sentTo = (chatId: number, text: string) =>
    api.sendMessages.some((m) => m.chat_id === chatId && m.text.includes(text)) ||
    api.editMessages.some((m) => m.chat_id === chatId && m.text.includes(text));

  it("stops sending cron output to the last chat once its user is removed", async () => {
    const warnings: string[] = [];
    const live = { allowedUserIds: [42, 7] };
    adapter = await startAdapter({
      routing,
      allowlist: () => live,
      logger: { ...SILENT_LOGGER, warn: (m: string) => warnings.push(m) },
    });
    const dropLogs = () =>
      warnings.filter((w) => w.includes("no longer in telegram.allowedUserIds")).length;
    api.enqueueUpdates([msg(7, { id: 500, type: "private" })]);
    await waitFor(() => bus.prompts.length === 1);

    live.allowedUserIds = [42];
    cronReply("tick one");
    await waitFor(() => sentTo(100, "tick one"));
    expect(sentTo(500, "tick one")).toBe(false);
    expect(dropLogs()).toBe(1);

    // The entry is purged: re-adding the user does not bring the chat back
    // until they write again, and the drop is logged once.
    live.allowedUserIds = [42, 7];
    cronReply("tick two");
    await waitFor(() => sentTo(100, "tick two"));
    expect(sentTo(500, "tick two")).toBe(false);
    expect(dropLogs()).toBe(1);
  });

  it("keeps sending cron output to the last chat while its user is allowed", async () => {
    const live = { allowedUserIds: [42, 7] };
    adapter = await startAdapter({ routing, allowlist: () => live });
    api.enqueueUpdates([msg(7, { id: 500, type: "private" })]);
    await waitFor(() => bus.prompts.length === 1);
    cronReply("tick kept");
    await waitFor(() => sentTo(500, "tick kept"));
    expect(sentTo(100, "tick kept")).toBe(false);
  });

  it("stops once allowAllUsers is switched off (operator alert)", async () => {
    const live = { allowedUserIds: [42], allowAllUsers: true };
    adapter = await startAdapter({ routing, allowlist: () => live });
    api.enqueueUpdates([msg(9999, { id: 500, type: "private" })]);
    await waitFor(() => bus.prompts.length === 1);

    live.allowAllUsers = false;
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "",
      topic: "system.operator_alert",
      payload: { level: "critical", text: "watchdog: stalled", source: "stall-watchdog" },
    });
    await waitFor(() => sentTo(100, "stalled"));
    expect(sentTo(500, "stalled")).toBe(false);
  });

  it("drops a group cached by a removed user, falling back to routed chats", async () => {
    const live = { allowedUserIds: [42, 7] };
    adapter = await startAdapter({ routing, allowlist: () => live });
    api.enqueueUpdates([msg(7, { id: -300, type: "group" })]);
    await waitFor(() => bus.prompts.length === 1);

    live.allowedUserIds = [42];
    cronReply("group tick");
    await waitFor(() => sentTo(100, "group tick"));
    expect(sentTo(-300, "group tick")).toBe(false);
  });
});

describe("TelegramAdapter — request_human keying (PR #113 review)", () => {
  it("uses composite (agent_id, chat_id) key so multi-agent doesn't collide", async () => {
    // Two agents routed to two different chats. Each agent gets its own
    // pending ask; resolving one doesn't clear the other.
    adapter = await startAdapter({
      routing: { chats: { "100": "triage", "200": "research" } },
    });
    // Seed a prompt for each agent so `lastChatPerAgent` is populated.
    api.enqueueUpdates([
      {
        message: {
          message_id: 1,
          from: { id: 42 },
          chat: { id: 100, type: "private" },
          text: "p1",
        },
      },
      {
        message: {
          message_id: 2,
          from: { id: 42 },
          chat: { id: 200, type: "private" },
          text: "p2",
        },
      },
    ]);
    await waitFor(() => bus.prompts.length >= 2);

    // Two simultaneous request_human, one per agent, both visible at the
    // same time — keying by chat_id alone would clobber one of them.
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "system.request_human",
      payload: { ask_id: "ask-triage", question: "Q1?" },
    });
    bus.emit({
      ts: Date.now(),
      agent_id: "research",
      session_id: "s2",
      topic: "system.request_human",
      payload: { ask_id: "ask-research", question: "Q2?" },
    });
    await waitFor(() => api.sendMessages.length >= 2);

    // Resolve triage's ask via chat 100 — research's ask should remain.
    api.enqueueUpdates([
      {
        message: {
          message_id: 3,
          from: { id: 42 },
          chat: { id: 100, type: "private" },
          text: "triage-answer",
        },
      },
    ]);
    await waitFor(() => bus.askAnswers.length >= 1);
    expect(bus.askAnswers[0]).toEqual({
      agent_id: "triage",
      ask_id: "ask-triage",
      answer: "triage-answer",
    });

    // Now resolve research's ask via chat 200.
    api.enqueueUpdates([
      {
        message: {
          message_id: 4,
          from: { id: 42 },
          chat: { id: 200, type: "private" },
          text: "research-answer",
        },
      },
    ]);
    await waitFor(() => bus.askAnswers.length >= 2);
    expect(bus.askAnswers[1]).toEqual({
      agent_id: "research",
      ask_id: "ask-research",
      answer: "research-answer",
    });
  });
});

describe("TelegramAdapter — request_human flow", () => {
  it("emits a question message and routes the next operator reply via ingestAskAnswer", async () => {
    adapter = await startAdapter();
    // Anchor a target chat for the agent.
    api.enqueueUpdates([
      {
        message: {
          message_id: 1,
          from: { id: 42 },
          chat: { id: 100, type: "private" },
          text: "ping",
        },
      },
    ]);
    await waitFor(() => bus.prompts.length > 0);
    const initialPromptCount = bus.prompts.length;

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "system.request_human",
      payload: { ask_id: "ask-1", question: "Which env?" },
    });
    await waitFor(() => api.sendMessages.length >= 1);
    expect(api.sendMessages[0]?.text).toContain("Which env?");

    // Operator replies — should resolve the ask, NOT spawn a new prompt.
    api.enqueueUpdates([
      {
        message: {
          message_id: 2,
          from: { id: 42 },
          chat: { id: 100, type: "private" },
          text: "production",
        },
      },
    ]);
    await waitFor(() => bus.askAnswers.length > 0);
    expect(bus.askAnswers[0]).toEqual({
      agent_id: "triage",
      ask_id: "ask-1",
      answer: "production",
    });
    // No new sendPrompt was issued (still at the seed count).
    expect(bus.prompts.length).toBe(initialPromptCount);
  });
});

/* ────────────────────────────────────────────────────────────────────── */
/* #301 — out-of-band operator alerts                                       */
/* ────────────────────────────────────────────────────────────────────── */

describe("TelegramAdapter — system.operator_alert (#301)", () => {
  /** Drive one inbound prompt so the agent has a live chat + turn. */
  async function feedInbound(): Promise<void> {
    api.enqueueUpdates([
      {
        message: {
          message_id: 50,
          from: { id: 42 },
          chat: { id: 100, type: "private" },
          text: "hello",
        },
      },
    ]);
    await waitFor(() => bus.prompts.length > 0);
  }

  it("delivers the alert as a NEW message", async () => {
    adapter = await startAdapter();
    await feedInbound();

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "",
      topic: "system.operator_alert",
      payload: {
        level: "critical",
        text: "stall-watchdog: looked ALIVE",
        source: "stall-watchdog",
      },
    });

    await waitFor(() => api.sendMessages.length === 1);
    expect(api.sendMessages[0]?.chat_id).toBe(100);
    expect(api.sendMessages[0]?.text).toContain("looked ALIVE");
  });

  it("does NOT overwrite the agent's live reply message", async () => {
    // The bug this guards: routing the alert through `handleResponseText`
    // would take the edit-in-place branch and replace the in-flight reply of
    // the very agent the watchdog is reporting on.
    adapter = await startAdapter();
    await feedInbound();

    // Open a live turn.
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "working", intent: "progress" },
    });
    await waitFor(() => api.sendMessages.length === 1);
    const editsBefore = api.editMessages.length;

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "",
      topic: "system.operator_alert",
      payload: { level: "critical", text: "watchdog alert", source: "stall-watchdog" },
    });

    // Fresh send, and the live turn message is untouched.
    await waitFor(() => api.sendMessages.length === 2);
    expect(api.editMessages.length).toBe(editsBefore);
    expect(api.sendMessages[1]?.text).toContain("watchdog alert");
  });

  it("drops an alert with no text rather than posting an empty message", async () => {
    adapter = await startAdapter();
    await feedInbound();
    const before = api.sendMessages.length;

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "",
      topic: "system.operator_alert",
      payload: { level: "warn", source: "stall-watchdog" },
    });

    await new Promise((r) => setTimeout(r, 30));
    expect(api.sendMessages.length).toBe(before);
  });

  it("converts the markdown prefix to HTML rather than sending literal asterisks", async () => {
    adapter = await startAdapter();
    await feedInbound();

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "",
      topic: "system.operator_alert",
      payload: {
        level: "critical",
        text: "**stall-watchdog** looked ALIVE",
        source: "stall-watchdog",
      },
    });

    await waitFor(() => api.sendMessages.length === 1);
    const sent = api.sendMessages[0];
    expect(sent?.parse_mode).toBe("HTML");
    expect(sent?.text).toContain("<b>stall-watchdog</b>");
    expect(sent?.text).not.toContain("**");
  });

  it("WARNS instead of dropping silently when the agent has no known chat", async () => {
    // Send-only deployments (telegram.receiveEnabled:false, #260) never
    // populate lastChatPerAgent, so an agent with no static routing.chats
    // entry lands here. An alert that reaches neither chat nor a greppable
    // log line would defeat the point of #301.
    const warnings: string[] = [];
    // `global` is subscribed (defaultAgentId) but has NO routing.chats entry,
    // so targetForAgent falls through to null once lastChatPerAgent is empty.
    adapter = await startAdapter({
      routing: { chats: { "100": "triage" }, defaultAgentId: "global" },
      receiveEnabled: false,
      logger: { ...SILENT_LOGGER, warn: (m: string) => warnings.push(m) },
    });
    // NOTE: deliberately no feedInbound() — lastChatPerAgent stays empty.

    bus.emit({
      ts: Date.now(),
      agent_id: "global",
      session_id: "",
      topic: "system.operator_alert",
      payload: { level: "critical", text: "alert for an unrouted agent", source: "stall-watchdog" },
    });

    await waitFor(() => warnings.length > 0);
    expect(warnings.some((w) => w.includes("operator_alert"))).toBe(true);
    expect(warnings.some((w) => w.includes("global"))).toBe(true);
    expect(api.sendMessages).toHaveLength(0);
  });

  it("forwards message_thread_id so a forum alert lands in the watched topic", async () => {
    adapter = await startAdapter();
    // Inbound from a forum topic → lastChatPerAgent carries the thread id.
    api.enqueueUpdates([
      {
        message: {
          message_id: 51,
          from: { id: 42 },
          chat: { id: 100, type: "supergroup" },
          message_thread_id: 5,
          text: "hello",
        },
      },
    ]);
    await waitFor(() => bus.prompts.length > 0);
    const before = api.sendMessages.length;

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "",
      topic: "system.operator_alert",
      payload: { level: "critical", text: "forum alert", source: "stall-watchdog" },
    });

    await waitFor(() => api.sendMessages.length === before + 1);
    // Without this the alert posts to General, not the topic being watched.
    expect(api.sendMessages[before]?.message_thread_id).toBe(5);
  });

  it("falls back to plain text when the HTML send 400s on malformed markup", async () => {
    // sendHtml's documented caller contract. The alert interpolates an
    // arbitrary err.message, so a parse 400 must degrade to unformatted
    // text rather than vanish — dropping it would defeat #301.
    adapter = await startAdapter();
    await feedInbound();
    const before = api.sendMessages.length;

    let firstCall = true;
    const realSend = api.sendMessage.bind(api);
    api.sendMessage = async (params) => {
      if (firstCall && params.parse_mode === "HTML") {
        firstCall = false;
        throw new Error("Telegram API 400: can't parse entities: unmatched tag");
      }
      return realSend(params);
    };

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "",
      topic: "system.operator_alert",
      payload: { level: "critical", text: "**alert** with bad markup", source: "stall-watchdog" },
    });

    await waitFor(() => api.sendMessages.length === before + 1);
    const sent = api.sendMessages[before];
    // Delivered, and as plain text (no parse_mode) rather than dropped.
    expect(sent?.parse_mode).toBeUndefined();
    expect(sent?.text).toContain("alert");
  });

  it("still delivers via the static routing.chats fallback with no inbound message", async () => {
    adapter = await startAdapter({ routing: { chats: { "100": "triage" } } });
    // No feedInbound() — must resolve the target from routing.chats alone.

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "",
      topic: "system.operator_alert",
      payload: { level: "warn", text: "static-route alert", source: "stall-watchdog" },
    });

    await waitFor(() => api.sendMessages.length === 1);
    expect(api.sendMessages[0]?.chat_id).toBe(100);
  });
});

/* ────────────────────────────────────────────────────────────────────── */
/* stop() cleanup                                                           */
/* ────────────────────────────────────────────────────────────────────── */

describe("TelegramAdapter — stop()", () => {
  it("closes every subscription so bus.state().subscriberCount returns to 0", async () => {
    adapter = await startAdapter({
      routing: { chats: { "100": "triage", "200": "research" } },
    });
    // Two agents × five topics (text, edit_text, permission, request_human,
    // operator_alert — the last added by #301) = ten.
    expect(bus.state().subscriberCount).toBe(10);
    await adapter.stop();
    adapter = null;
    expect(bus.state().subscriberCount).toBe(0);
  });

  it("does not throw when stop() is called twice", async () => {
    adapter = await startAdapter();
    await adapter.stop();
    await adapter.stop();
    adapter = null;
  });

  it("aborts an in-flight long-poll so stop() returns promptly", async () => {
    adapter = await startAdapter({ pollIntervalMs: 50 });
    // No updates queued — the loop is now parked in `getUpdates`.
    const start = Date.now();
    await adapter.stop();
    const elapsed = Date.now() - start;
    adapter = null;
    expect(elapsed).toBeLessThan(500);
  });
});

/* ────────────────────────────────────────────────────────────────────── */
/* poll loop recovery from a hung / timed-out getUpdates                    */
/* ────────────────────────────────────────────────────────────────────── */

describe("TelegramAdapter — poll loop recovers from a timed-out getUpdates", () => {
  it("logs the failure and keeps polling after a non-abort rejection", async () => {
    // A getUpdates that rejects its FIRST call with a TimeoutError — exactly
    // what the client-side hard-timeout throws when a long-poll hangs half-open
    // — then delegates to the normal fake. A TimeoutError is NOT an AbortError,
    // so the loop's catch must log + sleep + retry (self-heal) rather than
    // break (which is reserved for stop()). Before the api.ts fix, the await
    // simply never settled and the loop froze silently.
    const inner = new FakeTelegramApi();
    let calls = 0;
    const flaky: TelegramApi = {
      getUpdates: (offset, timeoutSeconds, signal) => {
        calls += 1;
        if (calls === 1) {
          const err = new Error("The operation timed out.");
          (err as Error & { name: string }).name = "TimeoutError";
          return Promise.reject(err);
        }
        return inner.getUpdates(offset, timeoutSeconds, signal);
      },
      sendMessage: (p) => inner.sendMessage(p),
      editMessageText: (p) => inner.editMessageText(p),
      deleteMessage: (p) => inner.deleteMessage(p),
      setMessageReaction: (p) => inner.setMessageReaction(p),
      answerCallbackQuery: (p) => inner.answerCallbackQuery(p),
    };

    const errors: unknown[][] = [];
    const logger = {
      warn: () => {},
      info: () => {},
      error: (...a: unknown[]) => {
        errors.push(a);
      },
    };

    adapter = await startAdapter({ api: flaky, logger, pollIntervalMs: 5 });

    // Loop must get past the first (rejected) call — proof it didn't freeze.
    await waitFor(() => calls >= 2);

    // And it dispatches a normal inbound update after recovering.
    inner.enqueueUpdates([
      {
        message: {
          message_id: 1,
          from: { id: 42 },
          chat: { id: 100, type: "private" },
          text: "after recovery",
        },
      },
    ]);
    await waitFor(() => bus.prompts.length > 0);

    expect(bus.prompts[0]?.text).toBe("after recovery");
    // The timeout surfaced in the logs (observability), it wasn't swallowed.
    expect(errors.some((a) => String(a[0]).includes("getUpdates failed"))).toBe(true);
  });
});

/* ────────────────────────────────────────────────────────────────────── */
/* Inbound receipts (#211)                                                  */
/* ────────────────────────────────────────────────────────────────────── */

describe("TelegramAdapter — inbound receipts (#211)", () => {
  // Store + cleanup come from the top-level harness (isolated temp store
  // per test); closedReceipts reads the lines flushed to that store.
  function closedReceipts(): ReceiptRecord[] {
    if (!existsSync(receiptPath)) return [];
    return readFileSync(receiptPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as ReceiptRecord);
  }

  async function feed(text: string, messageId = 50): Promise<number> {
    const before = bus.prompts.length;
    api.enqueueUpdates([
      {
        message: {
          message_id: messageId,
          from: { id: 42 },
          chat: { id: 100, type: "private" },
          text,
        },
      },
    ]);
    await waitFor(() => bus.prompts.length > before);
    return bus.prompts.length;
  }

  it("opens a tg-<update_id> receipt at message_polled with the raw prompt_hash", async () => {
    adapter = await startAdapter();
    await feed("hello world"); // first update_id === 1 → tg-1, still open (no reply yet)
    const open = receiptStore.find("tg-1");
    expect(open).toBeDefined();
    expect(open?.record.agent_id).toBe("triage");
    expect(open?.record.prompt_hash).toBe(hashPrompt("hello world"));
    expect(open?.record.notes).toMatchObject({ origin: "telegram", origin_id: "100" });
  });

  it("closes the receipt turn_observed on a final reply", async () => {
    adapter = await startAdapter();
    await feed("ping");
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "pong", intent: "final" },
    });
    await waitFor(() => closedReceipts().some((r) => r.message_id === "tg-1"));
    expect(closedReceipts().find((r) => r.message_id === "tg-1")?.final_state).toBe(
      "turn_observed",
    );
  });

  it("auto-closes the receipt as timeout when no reply arrives", async () => {
    adapter = await startAdapter({ receiptTimeoutMs: 15 });
    await feed("are you there");
    await waitFor(() =>
      closedReceipts().some((r) => r.message_id === "tg-1" && r.final_state === "timeout"),
    );
    expect(closedReceipts().find((r) => r.message_id === "tg-1")?.notes?.reason).toBe(
      "no_final_reply_within_timeout",
    );
  });

  it("rearms the inactivity timeout on every turn activity — a long working turn is not falsely timed out", async () => {
    adapter = await startAdapter({ receiptTimeoutMs: 100 });
    await feed("long agentic task");
    // Emit progress activity every 25ms (well under the 100ms inactivity budget)
    // for ~150ms total — longer than the budget, so a fixed wall-clock timer
    // armed at prompt arrival would already have fired. Each progress rearms it.
    for (let i = 0; i < 6; i++) {
      bus.emit({
        ts: Date.now(),
        agent_id: "triage",
        session_id: "s1",
        topic: "response.text",
        payload: { text: `working ${i}...`, intent: "progress" },
      });
      await new Promise((r) => setTimeout(r, 25));
    }
    // Activity kept rearming: still open though elapsed (~150ms) > budget (100ms).
    expect(closedReceipts().some((r) => r.message_id === "tg-1")).toBe(false);
    // Once silent, it closes as a genuine inactivity timeout.
    await waitFor(() =>
      closedReceipts().some((r) => r.message_id === "tg-1" && r.final_state === "timeout"),
    );
    expect(closedReceipts().find((r) => r.message_id === "tg-1")?.notes?.reason).toBe(
      "no_final_reply_within_timeout",
    );
  });

  it("closes as timeout(max_turn_budget_exceeded) when activity never stops past the absolute ceiling", async () => {
    // Ceiling = receiptMaxBudgetMultiplier * receiptTimeoutMs. Pin both small
    // (4 * 30ms = ~120ms from received_at) so the test is deterministic under
    // the generous production default. Emit progress every 20ms (always under
    // the inactivity budget) for longer than the ceiling: the inactivity rearm
    // alone would keep the receipt open forever, but the ceiling forces a close
    // with a DISTINCT reason so a chatty-but-wedged agent stays visible.
    adapter = await startAdapter({ receiptTimeoutMs: 30, receiptMaxBudgetMultiplier: 4 });
    await feed("forever-chatty wedge");
    const stop = Date.now() + 220;
    while (Date.now() < stop && !closedReceipts().some((r) => r.message_id === "tg-1")) {
      bus.emit({
        ts: Date.now(),
        agent_id: "triage",
        session_id: "s1",
        topic: "response.text",
        payload: { text: "still working...", intent: "progress" },
      });
      await new Promise((r) => setTimeout(r, 20));
    }
    await waitFor(() =>
      closedReceipts().some((r) => r.message_id === "tg-1" && r.final_state === "timeout"),
    );
    expect(closedReceipts().find((r) => r.message_id === "tg-1")?.notes?.reason).toBe(
      "max_turn_budget_exceeded",
    );
  });

  it("supersedes a still-open receipt when a new prompt arrives first", async () => {
    adapter = await startAdapter();
    await feed("first", 50); // tg-1
    await feed("second", 51); // tg-2 — supersedes tg-1
    await waitFor(() => closedReceipts().some((r) => r.message_id === "tg-1"));
    const r = closedReceipts().find((r) => r.message_id === "tg-1");
    expect(r?.final_state).toBe("timeout");
    expect(r?.notes?.superseded).toBe(true);
    // A timeout always says why: `superseded` is a reason, not only a flag.
    expect(r?.notes?.reason).toBe("superseded");
  });

  it("drains open receipts as timeout(adapter_stopped) on stop()", async () => {
    adapter = await startAdapter();
    await feed("lingering");
    const a = adapter;
    await a.stop();
    await waitFor(() => closedReceipts().some((r) => r.message_id === "tg-1"));
    const r = closedReceipts().find((r) => r.message_id === "tg-1");
    expect(r?.final_state).toBe("timeout");
    expect(r?.notes?.reason).toBe("adapter_stopped");
    // adapter already stopped; null it so afterEach doesn't re-stop.
    adapter = null;
  });

  it("closes turn_observed on a reaction-only final (empty cleanedText)", async () => {
    adapter = await startAdapter();
    await feed("react please");
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "[react:\u{1F44D}]", intent: "final" },
    });
    await waitFor(() => closedReceipts().some((r) => r.message_id === "tg-1"));
    expect(closedReceipts().find((r) => r.message_id === "tg-1")?.final_state).toBe(
      "turn_observed",
    );
  });
});

/* ────────────────────────────────────────────────────────────────────── */
/* Final reply after a live turn message: new message, not an edit          */
/* ────────────────────────────────────────────────────────────────────── */

/**
 * The base fake has no `sendChatAction`, so `handleMessage` throws before it
 * posts the per-turn placeholder and every older test runs without one. This
 * subclass completes the real interface (still nothing beyond it) so the
 * production flow — placeholder → progress edit → final — runs end to end, and
 * lets a test make one API method reject for chosen calls.
 */
class TurnApi extends FakeTelegramApi {
  failSend: ((p: SendMessageCall) => Error | undefined) | null = null;
  failEdit: ((p: { message_id: number; text: string }) => Error | undefined) | null = null;
  failDelete: Error | null = null;
  /** While set, every editMessageText waits on it — holds an edit in flight. */
  gateEdit: Promise<void> | null = null;

  async sendChatAction(_p: { chat_id: number; action: "typing" }): Promise<{ ok: boolean }> {
    return { ok: true };
  }

  override async sendMessage(
    params: SendMessageCall,
  ): Promise<{ ok: boolean; result?: { message_id: number } }> {
    const err = this.failSend?.(params);
    if (err) throw err;
    return super.sendMessage(params);
  }

  override async editMessageText(params: {
    chat_id: number;
    message_id: number;
    text: string;
    parse_mode?: "HTML";
    reply_markup?: { inline_keyboard: TelegramInlineKeyboardButton[][] };
  }): Promise<{ ok: boolean; result?: { message_id: number } | true }> {
    if (this.gateEdit) await this.gateEdit;
    const err = this.failEdit?.(params);
    if (err) throw err;
    return super.editMessageText(params);
  }

  override async deleteMessage(params: {
    chat_id: number;
    message_id: number;
  }): Promise<{ ok: boolean }> {
    if (this.failDelete) throw this.failDelete;
    return super.deleteMessage(params);
  }
}

describe("TelegramAdapter — final reply is a new message (notifies), placeholder cleaned up", () => {
  let turnApi: TurnApi;
  let logs: { warn: string[]; error: string[] };

  function recordingLogger() {
    return {
      info: () => {},
      warn: (...a: unknown[]) => void logs.warn.push(a.map(String).join(" ")),
      error: (...a: unknown[]) => void logs.error.push(a.map(String).join(" ")),
    };
  }

  function emitReply(text: string, intent: "progress" | "final"): void {
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text, intent, origin: "telegram", origin_id: "100" },
    });
  }

  /** Inbound in forum topic 7 → the adapter posts its placeholder (id 1001). */
  async function startTurn(): Promise<number> {
    turnApi = new TurnApi();
    api = turnApi;
    logs = { warn: [], error: [] };
    adapter = await startAdapter({ api: turnApi, logger: recordingLogger() });
    turnApi.enqueueUpdates([
      {
        message: {
          message_id: 50,
          from: { id: 42 },
          chat: { id: 100, type: "supergroup" },
          message_thread_id: 7,
          text: "check my mail",
        },
      },
    ]);
    await waitFor(() => turnApi.sendMessages.length === 1);
    const placeholder = turnApi.sendMessages[0];
    expect(placeholder?.text.endsWith("...")).toBe(true);
    // Let handleMessage finish its post-send bookkeeping (turnActive + spinner).
    await new Promise((r) => setTimeout(r, 10));
    return 1001;
  }

  const parseError = () =>
    new Error("Telegram API sendMessage: 400 Bad Request: can't parse entities: unsupported tag");

  it("progress edits the placeholder; the final is SENT as a new message in the thread, placeholder deleted", async () => {
    const placeholderId = await startTurn();

    emitReply("Looking at your mail…", "progress");
    await waitFor(() => turnApi.editMessages.length === 1);
    expect(turnApi.editMessages[0]?.message_id).toBe(placeholderId);

    emitReply("**3 new mails**", "final");
    await waitFor(() => turnApi.deletes.length === 1);

    expect(turnApi.sendMessages).toHaveLength(2);
    const final = turnApi.sendMessages[1];
    expect(final?.text).toBe("<b>3 new mails</b>");
    expect(final?.parse_mode).toBe("HTML");
    expect(final?.chat_id).toBe(100);
    expect(final?.message_thread_id).toBe(7);
    // The final never went through an edit.
    expect(turnApi.editMessages.some((e) => e.text.includes("3 new mails"))).toBe(false);
    expect(turnApi.deletes[0]).toEqual({ chat_id: 100, message_id: placeholderId });
    expect(logs.error).toHaveLength(0);
  });

  it("a DIRECT final (no progress) also goes out as a new message and deletes the placeholder", async () => {
    const placeholderId = await startTurn();

    emitReply("done", "final");
    await waitFor(() => turnApi.deletes.length === 1);

    expect(turnApi.sendMessages[1]?.text).toBe("done");
    expect(turnApi.editMessages).toHaveLength(0);
    expect(turnApi.deletes[0]?.message_id).toBe(placeholderId);
  });

  it("a silent final (bare acknowledgement) deletes the placeholder, sends nothing, closes the receipt", async () => {
    const placeholderId = await startTurn();

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: {
        text: "",
        intent: "final",
        origin: "telegram",
        origin_id: "100",
        synthesized: true,
        silent: true,
      },
    });
    await waitFor(() => turnApi.deletes.length === 1);

    expect(turnApi.deletes[0]).toEqual({ chat_id: 100, message_id: placeholderId });
    // Only the placeholder was ever sent: nothing visible for the silent final.
    expect(turnApi.sendMessages).toHaveLength(1);
    expect(turnApi.editMessages).toHaveLength(0);
    await waitFor(
      () => existsSync(receiptPath) && readFileSync(receiptPath, "utf8").includes("tg-1"),
    );
    const closed = readFileSync(receiptPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as ReceiptRecord);
    const receipt = closed.find((r) => r.message_id === "tg-1");
    expect(receipt?.final_state).toBe("turn_observed");
    expect(receipt?.notes).toMatchObject({ silent: true });
    expect(logs.error).toHaveLength(0);
  });

  it("a silent final keeps a turn message the agent wrote progress into, without the spinner", async () => {
    const placeholderId = await startTurn();

    emitReply("rerunning at 22:00", "progress");
    await waitFor(() => turnApi.editMessages.length === 1);
    // Let the progress path restart the spinner on the edited message.
    await new Promise((r) => setTimeout(r, 10));
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: {
        text: "",
        intent: "final",
        origin: "telegram",
        origin_id: "100",
        synthesized: true,
        silent: true,
      },
    });
    await waitFor(() => turnApi.editMessages.length === 2);

    // The progress text is the agent's answer: it stays, the spinner frame goes.
    expect(turnApi.deletes).toHaveLength(0);
    expect(turnApi.sendMessages).toHaveLength(1);
    expect(turnApi.editMessages[1]).toMatchObject({
      message_id: placeholderId,
      text: "rerunning at 22:00",
    });
    expect(logs.error).toHaveLength(0);
  });

  it("a failed placeholder delete still delivers the final, and is logged", async () => {
    await startTurn();
    turnApi.failDelete = new Error(
      "Telegram API deleteMessage: 400 Bad Request: message can't be deleted",
    );

    emitReply("the answer", "final");
    await waitFor(() => logs.warn.length > 0);

    expect(turnApi.sendMessages[1]?.text).toBe("the answer");
    expect(logs.warn.some((l) => l.includes("could not delete the turn placeholder"))).toBe(true);
    expect(logs.error).toHaveLength(0);
  });

  it("a failed final send is logged and falls back to editing the placeholder", async () => {
    const placeholderId = await startTurn();
    turnApi.failSend = (p) =>
      p.text.includes("the answer")
        ? new Error("Telegram API sendMessage: 429 Too Many Requests (retry_after 3s)")
        : undefined;

    emitReply("the answer", "final");
    await waitFor(() => turnApi.editMessages.length === 1);

    expect(turnApi.editMessages[0]?.message_id).toBe(placeholderId);
    expect(turnApi.editMessages[0]?.text).toBe("the answer");
    // Not sent, so the placeholder now carrying the answer must NOT be deleted.
    expect(turnApi.deletes).toHaveLength(0);
    expect(logs.error.some((l) => l.includes("final sendMessage failed"))).toBe(true);
  });

  it("when both the final send and the edit fallback fail, the loss is logged", async () => {
    await startTurn();
    turnApi.failSend = (p) =>
      p.text.includes("the answer")
        ? new Error("Telegram API sendMessage: 502 Bad Gateway")
        : undefined;
    turnApi.failEdit = () => new Error("Telegram API editMessageText: 502 Bad Gateway");

    emitReply("the answer", "final");
    await waitFor(() => logs.error.length === 2);

    expect(logs.error[1]).toContain("final reply lost");
    expect(turnApi.deletes).toHaveLength(0);
  });

  it("a malformed-HTML final is re-sent as plain text (new message), not edited", async () => {
    await startTurn();
    turnApi.failSend = (p) =>
      p.parse_mode === "HTML" && p.text.includes("answer") ? parseError() : undefined;

    emitReply("the answer", "final");
    await waitFor(() => turnApi.deletes.length === 1);

    const final = turnApi.sendMessages[1];
    expect(final?.text).toBe("the answer");
    expect(final?.parse_mode).toBeUndefined();
    expect(final?.message_thread_id).toBe(7);
    expect(turnApi.editMessages).toHaveLength(0);
  });

  it("progress alone still edits in place: no new message, no delete", async () => {
    const placeholderId = await startTurn();

    emitReply("step 1", "progress");
    await waitFor(() => turnApi.editMessages.length === 1);
    emitReply("step 2", "progress");
    await waitFor(() => turnApi.editMessages.length === 2);

    expect(turnApi.sendMessages).toHaveLength(1);
    expect(turnApi.deletes).toHaveLength(0);
    expect(turnApi.editMessages.every((e) => e.message_id === placeholderId)).toBe(true);
    expect(turnApi.editMessages[1]?.text.endsWith("step 2")).toBe(true);
  });

  it("a non-format progress edit failure is logged instead of swallowed", async () => {
    await startTurn();
    turnApi.failEdit = () =>
      new Error("Telegram API editMessageText: 400 Bad Request: message to edit not found");

    emitReply("step 1", "progress");
    await waitFor(() => logs.warn.length > 0);

    expect(logs.warn.some((l) => l.includes("progress edit failed"))).toBe(true);
    // Not a parse error → no plain-text re-edit, no resend.
    expect(turnApi.sendMessages).toHaveLength(1);
  });

  it("a final landing while a progress edit is in flight does not re-arm the spinner", async () => {
    await startTurn();

    // Back-to-back: the progress handler is suspended on its edit when the
    // final runs. Once the edit settles it must not restart the spinner on the
    // (now deleted) turn message.
    emitReply("working", "progress");
    emitReply("done", "final");
    await waitFor(() => turnApi.deletes.length === 1);
    await new Promise((r) => setTimeout(r, 10));

    const spinners = (adapter as unknown as { spinnerState: Map<string, unknown> }).spinnerState;
    expect(spinners.size).toBe(0);
    expect(turnApi.sendMessages[1]?.text).toBe("done");
  });

  function emitEdit(text: string): void {
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.edit_text",
      payload: { text },
    });
  }

  function spinnerFor(): { message_id: number } | undefined {
    const spinners = (adapter as unknown as { spinnerState: Map<string, { message_id: number }> })
      .spinnerState;
    return Array.from(spinners.values())[0];
  }

  function hold(): () => void {
    let release: () => void = () => {};
    turnApi.gateEdit = new Promise<void>((r) => {
      release = r;
    });
    return () => {
      turnApi.gateEdit = null;
      release();
    };
  }

  it("a stale progress edit settling after the next turn started does not take over its spinner", async () => {
    await startTurn();
    const release = hold();

    // Progress edit on placeholder 1001 is held in flight; the final lands
    // (new message 1002, 1001 deleted) and the next inbound posts placeholder
    // 1003, which is now the live turn message with its own spinner.
    emitReply("working", "progress");
    emitReply("done", "final");
    await waitFor(() => turnApi.deletes.length === 1);
    turnApi.enqueueUpdates([
      {
        message: {
          message_id: 51,
          from: { id: 42 },
          chat: { id: 100, type: "supergroup" },
          message_thread_id: 7,
          text: "and now?",
        },
      },
    ]);
    await waitFor(() => turnApi.sendMessages.length === 3);
    await new Promise((r) => setTimeout(r, 10));
    expect(spinnerFor()?.message_id).toBe(1003);

    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(spinnerFor()?.message_id).toBe(1003);
  });

  it("a final after the turn is closed does not delete an edit_message fallback message", async () => {
    await startTurn();
    emitReply("done", "final");
    await waitFor(() => turnApi.deletes.length === 1);

    // No live message any more: edit_message sends fresh (1003) and keeps it
    // for later edits, but it carries real content and is not a turn message.
    emitEdit("afterthought");
    await waitFor(() => turnApi.sendMessages.length === 3);
    // Let the edit_message handler record 1003 before the next final runs.
    await new Promise((r) => setTimeout(r, 10));

    emitReply("scheduled report", "final");
    await waitFor(() => turnApi.sendMessages.length === 4);
    await new Promise((r) => setTimeout(r, 10));
    expect(turnApi.deletes).toHaveLength(1);
  });

  it("a final landing while an edit_message edit is in flight does not re-arm the spinner", async () => {
    await startTurn();
    const release = hold();

    emitEdit("reading mail");
    emitReply("done", "final");
    await waitFor(() => turnApi.deletes.length === 1);
    release();
    await new Promise((r) => setTimeout(r, 10));

    expect(spinnerFor()).toBeUndefined();
  });

  it("a non-format edit_message edit failure is logged instead of swallowed", async () => {
    await startTurn();
    turnApi.failEdit = () =>
      new Error("Telegram API editMessageText: 400 Bad Request: message to edit not found");

    emitEdit("reading mail");
    await waitFor(() => logs.warn.length > 0);

    expect(logs.warn.some((l) => l.includes("edit_message edit failed"))).toBe(true);
    expect(turnApi.sendMessages).toHaveLength(1);
  });
});

describe("TelegramAdapter — lost proactive sends go to the durable outbox", () => {
  let turnApi: TurnApi;
  let outboxDir: string;
  let outbox: TelegramOutbox;

  beforeEach(() => {
    turnApi = new TurnApi();
    outboxDir = mkdtempSync(join(tmpdir(), "tg-adapter-outbox-"));
    outbox = new TelegramOutbox({
      path: join(outboxDir, "telegram-outbox.json"),
      send: async () => {},
      logger: SILENT_LOGGER,
    });
  });

  afterEach(() => {
    outbox.stop();
    rmSync(outboxDir, { recursive: true, force: true });
  });

  const blocked = () =>
    new Error("Telegram API sendMessage: 403 Forbidden: Forbidden: bot was blocked by the user");

  it("a cron reply that fails is queued, then delivered by a drain", async () => {
    turnApi.failSend = blocked;
    adapter = await startAdapter({ api: turnApi, outbox });

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload: { text: "job **done**", origin: "cron", origin_id: "nightly" },
    });
    await waitFor(() => outbox.list().length === 1);
    const entry = outbox.list()[0];
    expect(entry.chatId).toBe(100);
    expect(entry.lastError).toContain("403");
    expect(entry.chunks[0]).toMatchObject({ parseMode: "HTML", plain: "job **done**" });

    turnApi.failSend = null;
    await outbox.drain(Date.now() + 3 * 60_000);
    expect(turnApi.sendMessages.at(-1)).toMatchObject({ chat_id: 100, parse_mode: "HTML" });
    expect(turnApi.sendMessages.at(-1)?.text).toContain("<b>done</b>");
    expect(outbox.list()).toHaveLength(0);
  });

  it("an operator alert that fails is queued", async () => {
    turnApi.failSend = blocked;
    adapter = await startAdapter({ api: turnApi, outbox });

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "",
      topic: "system.operator_alert",
      payload: { level: "critical", text: "watchdog: stalled", source: "stall-watchdog" },
    });
    await waitFor(() => outbox.list().length === 1);
    expect(outbox.list()[0].chunks[0].plain).toBe("watchdog: stalled");
  });
});

describe("TelegramAdapter — quiet hours hold proactive messages (#512)", () => {
  // Wednesday 2026-10-07 23:00 UTC, inside a 22:00-07:00 window that ends Thursday 07:00.
  const NIGHT = Date.UTC(2026, 9, 7, 23, 0);
  const MORNING = Date.UTC(2026, 9, 8, 7, 0);
  let turnApi: TurnApi;
  let outboxDir: string;
  let outbox: TelegramOutbox;
  let clock: number;
  let quiet: QuietHoursState;

  beforeEach(() => {
    turnApi = new TurnApi();
    clock = NIGHT;
    quiet = {
      windows: [{ start: "22:00", end: "07:00" }],
      urgentBypass: false,
      timezoneOffsetMinutes: 0,
    };
    outboxDir = mkdtempSync(join(tmpdir(), "tg-adapter-quiet-"));
    outbox = new TelegramOutbox({
      path: join(outboxDir, "telegram-outbox.json"),
      send: async () => {},
      now: () => clock,
      logger: SILENT_LOGGER,
    });
  });

  afterEach(() => {
    outbox.stop();
    rmSync(outboxDir, { recursive: true, force: true });
  });

  const emitReply = (payload: Record<string, unknown>) =>
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "response.text",
      payload,
    });

  it("a cron reply inside the window is held, then delivered at its end", async () => {
    adapter = await startAdapter({ api: turnApi, outbox, quietHours: () => quiet });

    emitReply({ text: "job **done**", origin: "cron", origin_id: "nightly" });
    await waitFor(() => outbox.list().length === 1);
    expect(turnApi.sendMessages).toHaveLength(0);
    expect(outbox.list()[0]).toMatchObject({ chatId: 100, nextAttemptAt: MORNING, attempts: 0 });

    clock = MORNING;
    await outbox.drain();
    expect(turnApi.sendMessages).toHaveLength(1);
    expect(turnApi.sendMessages[0].text).toContain("<b>done</b>");
    expect(outbox.list()).toHaveLength(0);
  });

  it("a heartbeat's progress inside the window is not shown", async () => {
    adapter = await startAdapter({ api: turnApi, outbox, quietHours: () => quiet });

    emitReply({ text: "checking", intent: "progress", origin: "heartbeat", origin_id: "hb" });
    emitReply({ text: "all good", origin: "heartbeat", origin_id: "hb" });
    await waitFor(() => outbox.list().length === 1);
    expect(turnApi.sendMessages).toHaveLength(0);
  });

  it("a reply to the user's message is never held", async () => {
    adapter = await startAdapter({ api: turnApi, outbox, quietHours: () => quiet });

    emitReply({ text: "here you go", origin: "telegram", origin_id: "100" });
    await waitFor(() => turnApi.sendMessages.length === 1);
    expect(outbox.list()).toHaveLength(0);
  });

  it("without quiet hours a cron reply goes out at once", async () => {
    adapter = await startAdapter({ api: turnApi, outbox });

    emitReply({ text: "job done", origin: "cron", origin_id: "nightly" });
    await waitFor(() => turnApi.sendMessages.length === 1);
    expect(outbox.list()).toHaveLength(0);
  });

  it("an operator alert inside the window is held, a critical one too unless bypassed", async () => {
    adapter = await startAdapter({ api: turnApi, outbox, quietHours: () => quiet });
    const alert = (level: string, text: string) =>
      bus.emit({
        ts: Date.now(),
        agent_id: "triage",
        session_id: "",
        topic: "system.operator_alert",
        payload: { level, text, source: "stall-watchdog" },
      });

    alert("warn", "slow");
    alert("critical", "stalled");
    await waitFor(() => outbox.list().length === 2);
    expect(turnApi.sendMessages).toHaveLength(0);

    quiet = { ...quiet, urgentBypass: true };
    alert("critical", "stalled again");
    alert("warn", "slow again");
    await waitFor(() => outbox.list().length === 3);
    expect(turnApi.sendMessages).toHaveLength(1);
    expect(turnApi.sendMessages[0].text).toContain("stalled again");
  });

  it("right after the window, a cron reply goes out after the held one", async () => {
    adapter = await startAdapter({ api: turnApi, outbox, quietHours: () => quiet });

    emitReply({ text: "night run", origin: "cron", origin_id: "nightly" });
    await waitFor(() => outbox.list().length === 1);

    clock = MORNING + 10_000;
    emitReply({ text: "morning run", origin: "cron", origin_id: "nightly" });
    await waitFor(() => turnApi.sendMessages.length === 2);
    expect(turnApi.sendMessages.map((m) => m.text)).toEqual(["night run", "morning run"]);
  });

  const userWrites = async (text: string) => {
    const before = bus.prompts.length;
    turnApi.enqueueUpdates([
      {
        message: {
          message_id: 1,
          from: { id: 42, is_bot: false },
          chat: { id: 100, type: "private" },
          text,
        },
      },
    ]);
    await waitFor(() => bus.prompts.length > before);
  };

  it("a user waiting on an answer is never held, even when the reply carries a cron origin", async () => {
    adapter = await startAdapter({ api: turnApi, outbox, quietHours: () => quiet });
    await userWrites("are you there?");
    const before = turnApi.sendMessages.length;

    // A queued cron prompt took the origin slot before the user's turn answered.
    emitReply({ text: "yes, here", origin: "cron", origin_id: "nightly" });
    await waitFor(() => turnApi.sendMessages.length > before);
    expect(turnApi.sendMessages.at(-1)?.text).toContain("yes, here");
    expect(outbox.list()).toHaveLength(0);
  });

  it("a stall alert in a chat where the user is waiting goes out", async () => {
    adapter = await startAdapter({ api: turnApi, outbox, quietHours: () => quiet });
    await userWrites("long task");
    const before = turnApi.sendMessages.length;

    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "",
      topic: "system.operator_alert",
      payload: { level: "warn", text: "turn stalled", source: "stall-watchdog" },
    });
    await waitFor(() => turnApi.sendMessages.length > before);
    expect(turnApi.sendMessages.at(-1)?.text).toContain("turn stalled");
    expect(outbox.list()).toHaveLength(0);
  });
});

describe("TelegramAdapter — queued output re-checks the allow-list at drain (#525)", () => {
  // Wednesday 2026-10-07 23:00 UTC, inside a 22:00-07:00 window that ends Thursday 07:00.
  const NIGHT = Date.UTC(2026, 9, 7, 23, 0);
  const REMOVAL = Date.UTC(2026, 9, 8, 2, 0);
  const MORNING = Date.UTC(2026, 9, 8, 7, 0);
  // Chat 500 is not in routing.chats: only the last-chat cache sends there.
  const routing = { chats: { "100": "triage" }, defaultAgentId: "triage" };
  let turnApi: TurnApi;
  let outboxDir: string;
  let outbox: TelegramOutbox;
  let clock: number;
  let quiet: QuietHoursState;
  let warnings: string[];
  const logger = { ...SILENT_LOGGER, warn: (m: string) => void warnings.push(m) };

  beforeEach(() => {
    turnApi = new TurnApi();
    clock = NIGHT;
    warnings = [];
    quiet = {
      windows: [{ start: "22:00", end: "07:00" }],
      urgentBypass: false,
      timezoneOffsetMinutes: 0,
    };
    outboxDir = mkdtempSync(join(tmpdir(), "tg-adapter-525-"));
    outbox = new TelegramOutbox({
      path: join(outboxDir, "telegram-outbox.json"),
      send: async () => {},
      now: () => clock,
      logger,
    });
  });

  afterEach(() => {
    outbox.stop();
    rmSync(outboxDir, { recursive: true, force: true });
  });

  const sentTo = (chatId: number, text: string) =>
    turnApi.sendMessages.some((m) => m.chat_id === chatId && m.text.includes(text));
  const emit = (topic: BusEventTopic, payload: Record<string, unknown>) =>
    bus.emit({ ts: Date.now(), agent_id: "triage", session_id: "s1", topic, payload });
  const cronReply = (text: string) =>
    emit("response.text", { text, origin: "cron", origin_id: "nightly" });

  /** User `from` writes in private chat 500 and gets their answer: the cache now points there. */
  const userTalks = async (from: number) => {
    turnApi.enqueueUpdates([
      {
        message: {
          message_id: 1,
          from: { id: from, is_bot: false },
          chat: { id: 500, type: "private" },
          text: "hi",
        },
      },
    ]);
    await waitFor(() => bus.prompts.length === 1);
    emit("response.text", { text: "answer", origin: "telegram", origin_id: "500" });
    await waitFor(() => sentTo(500, "answer"));
  };

  it("a cron reply held at 23:00 is not delivered at 07:00 to a user removed at 02:00", async () => {
    // Replaced, not mutated: a settings reload hands the getter a new object.
    let live = { allowedUserIds: [42, 7] };
    adapter = await startAdapter({
      api: turnApi,
      outbox,
      routing,
      allowlist: () => live,
      quietHours: () => quiet,
    });
    await userTalks(7);
    cronReply("night report");
    await waitFor(() => outbox.list().length === 1);
    expect(outbox.list()[0]).toMatchObject({ chatId: 500 });

    clock = REMOVAL;
    live = { allowedUserIds: [42] };
    clock = MORNING;
    await outbox.drain();
    expect(sentTo(500, "night report")).toBe(false);
    expect(outbox.list()).toHaveLength(0);
    expect(warnings.filter((w) => w.includes("user 7 is no longer allowed"))).toHaveLength(1);
  });

  it("a held cron reply is delivered at 07:00 while its user is still allowed", async () => {
    const live = { allowedUserIds: [42, 7] };
    adapter = await startAdapter({
      api: turnApi,
      outbox,
      routing,
      allowlist: () => live,
      quietHours: () => quiet,
    });
    await userTalks(7);
    cronReply("night report");
    await waitFor(() => outbox.list().length === 1);

    clock = MORNING;
    await outbox.drain();
    expect(sentTo(500, "night report")).toBe(true);
    expect(outbox.list()).toHaveLength(0);
  });

  it("a held operator alert is dropped once allowAllUsers is switched off", async () => {
    const live = { allowedUserIds: [42], allowAllUsers: true };
    adapter = await startAdapter({
      api: turnApi,
      outbox,
      routing,
      allowlist: () => live,
      quietHours: () => quiet,
    });
    await userTalks(9999);
    emit("system.operator_alert", { level: "warn", text: "slow turn", source: "stall-watchdog" });
    await waitFor(() => outbox.list().length === 1);

    live.allowAllUsers = false;
    clock = MORNING;
    await outbox.drain();
    expect(sentTo(500, "slow turn")).toBe(false);
    expect(outbox.list()).toHaveLength(0);
  });

  it("a failed cron reply queued for retry is not delivered to a user removed meanwhile", async () => {
    const live = { allowedUserIds: [42, 7] };
    adapter = await startAdapter({ api: turnApi, outbox, routing, allowlist: () => live });
    await userTalks(7);
    turnApi.failSend = () => new Error("Telegram API sendMessage: 502 Bad Gateway: Bad Gateway");
    cronReply("job result");
    await waitFor(() => outbox.list().length === 1);
    expect(outbox.list()[0]).toMatchObject({ chatId: 500, attempts: 1 });

    turnApi.failSend = null;
    live.allowedUserIds = [42];
    await outbox.drain(clock + 3 * 60_000);
    expect(sentTo(500, "job result")).toBe(false);
    expect(outbox.list()).toHaveLength(0);
  });

  it("output held for a chat from routing.chats carries no sender and is delivered", async () => {
    const live = { allowedUserIds: [42] };
    adapter = await startAdapter({
      api: turnApi,
      outbox,
      routing,
      allowlist: () => live,
      quietHours: () => quiet,
    });
    cronReply("routed report");
    await waitFor(() => outbox.list().length === 1);
    expect(outbox.list()[0].chatId).toBe(100);
    expect(outbox.list()[0].userId).toBeUndefined();

    live.allowedUserIds = [];
    clock = MORNING;
    await outbox.drain();
    expect(sentTo(100, "routed report")).toBe(true);
  });

  /** User `from` writes in group 100, listed in routing.chats: the cache now points there too. */
  const userTalksInRoutedGroup = async (from: number) => {
    turnApi.enqueueUpdates([
      {
        message: {
          message_id: 1,
          from: { id: from, is_bot: false },
          chat: { id: 100, type: "group" },
          text: "hi",
        },
      },
    ]);
    await waitFor(() => bus.prompts.length === 1);
    emit("response.text", { text: "answer", origin: "telegram", origin_id: "100" });
    await waitFor(() => sentTo(100, "answer"));
  };

  it("a group listed in routing.chats keeps its held output after its last writer is removed", async () => {
    const live = { allowedUserIds: [42, 7] };
    adapter = await startAdapter({
      api: turnApi,
      outbox,
      routing,
      allowlist: () => live,
      quietHours: () => quiet,
    });
    await userTalksInRoutedGroup(7);
    cronReply("group report");
    await waitFor(() => outbox.list().length === 1);
    expect(outbox.list()[0].chatId).toBe(100);
    expect(outbox.list()[0].userId).toBeUndefined();

    live.allowedUserIds = [42];
    clock = MORNING;
    await outbox.drain();
    expect(sentTo(100, "group report")).toBe(true);
  });

  it("a held operator alert for a group listed in routing.chats survives its last writer's removal", async () => {
    const live = { allowedUserIds: [42, 7] };
    adapter = await startAdapter({
      api: turnApi,
      outbox,
      routing,
      allowlist: () => live,
      quietHours: () => quiet,
    });
    await userTalksInRoutedGroup(7);
    emit("system.operator_alert", { level: "warn", text: "slow turn", source: "stall-watchdog" });
    await waitFor(() => outbox.list().length === 1);
    expect(outbox.list()[0].chatId).toBe(100);
    expect(outbox.list()[0].userId).toBeUndefined();

    live.allowedUserIds = [42];
    clock = MORNING;
    await outbox.drain();
    expect(sentTo(100, "slow turn")).toBe(true);
  });

  it("a failed operator alert to a group listed in routing.chats is retried after its last writer is removed", async () => {
    const live = { allowedUserIds: [42, 7] };
    adapter = await startAdapter({ api: turnApi, outbox, routing, allowlist: () => live });
    await userTalksInRoutedGroup(7);
    turnApi.failSend = () => new Error("Telegram API sendMessage: 502 Bad Gateway: Bad Gateway");
    emit("system.operator_alert", { level: "warn", text: "slow turn", source: "stall-watchdog" });
    await waitFor(() => outbox.list().length === 1);
    expect(outbox.list()[0]).toMatchObject({ chatId: 100, attempts: 1 });
    expect(outbox.list()[0].userId).toBeUndefined();

    turnApi.failSend = null;
    live.allowedUserIds = [42];
    await outbox.drain(clock + 3 * 60_000);
    expect(sentTo(100, "slow turn")).toBe(true);
  });

  it("a reply to a routed group whose send and edit fallback both fail carries no sender", async () => {
    const live = { allowedUserIds: [42, 7] };
    adapter = await startAdapter({ api: turnApi, outbox, routing, allowlist: () => live });
    // User 7's turn is still open in group 100: its placeholder is the live message.
    turnApi.enqueueUpdates([
      {
        message: {
          message_id: 1,
          from: { id: 7, is_bot: false },
          chat: { id: 100, type: "group" },
          text: "hi",
        },
      },
    ]);
    await waitFor(() => bus.prompts.length === 1);
    await waitFor(() => turnApi.sendMessages.some((m) => m.chat_id === 100));
    turnApi.failSend = (p) =>
      p.text.includes("late report")
        ? new Error("Telegram API sendMessage: 502 Bad Gateway")
        : undefined;
    turnApi.failEdit = () => new Error("Telegram API editMessageText: 502 Bad Gateway");
    cronReply("late report");
    await waitFor(() => outbox.list().length === 1);
    expect(outbox.list()[0].chatId).toBe(100);
    expect(outbox.list()[0].userId).toBeUndefined();

    turnApi.failSend = null;
    turnApi.failEdit = null;
    live.allowedUserIds = [42];
    await outbox.drain(clock + 3 * 60_000);
    expect(sentTo(100, "late report")).toBe(true);
  });

  it("a failed reply to a group listed in routing.chats is retried after its last writer is removed", async () => {
    const live = { allowedUserIds: [42, 7] };
    adapter = await startAdapter({ api: turnApi, outbox, routing, allowlist: () => live });
    await userTalksInRoutedGroup(7);
    turnApi.failSend = () => new Error("Telegram API sendMessage: 502 Bad Gateway: Bad Gateway");
    cronReply("group job result");
    await waitFor(() => outbox.list().length === 1);
    expect(outbox.list()[0]).toMatchObject({ chatId: 100, attempts: 1 });
    expect(outbox.list()[0].userId).toBeUndefined();

    turnApi.failSend = null;
    live.allowedUserIds = [42];
    await outbox.drain(clock + 3 * 60_000);
    expect(sentTo(100, "group job result")).toBe(true);
  });
});

/* ────────────────────────────────────────────────────────────────────── */
/* Who may press a button (#442): one allow-list rule for every kind       */
/* ────────────────────────────────────────────────────────────────────── */

describe("TelegramAdapter — callback authorization on every button kind (#442)", () => {
  const OPERATOR = 42;
  const GROUP_MEMBER = 7;
  const GROUP = { id: 100, type: "supergroup" };
  let libDir: string;
  let savedLibPath: string | undefined;

  beforeEach(() => {
    savedLibPath = process.env.CLAUDECLAW_PENDING_LIB_PATH;
    libDir = mkdtempSync(join(tmpdir(), "cc-cb-auth-"));
    writeFileSync(
      join(libDir, "pending.py"),
      [
        "import os",
        "def resolve_pending_ex(action_id, decision):",
        "    with open(os.path.join(os.path.dirname(__file__), 'calls.txt'), 'a') as f:",
        "        f.write(f'{action_id} {decision}\\n')",
        "    return 'ok'",
        "",
      ].join("\n"),
    );
    process.env.CLAUDECLAW_PENDING_LIB_PATH = libDir;
  });

  afterEach(() => {
    if (savedLibPath === undefined) delete process.env.CLAUDECLAW_PENDING_LIB_PATH;
    else process.env.CLAUDECLAW_PENDING_LIB_PATH = savedLibPath;
    rmSync(libDir, { recursive: true, force: true });
  });

  const resolverCalls = (): string => {
    const f = join(libDir, "calls.txt");
    return existsSync(f) ? readFileSync(f, "utf8").trim() : "";
  };

  const tap = (id: string, from: number, data: string, chat = GROUP) => ({
    callback_query: { id, from: { id: from }, data, message: { message_id: 5, chat } },
  });

  /** A live permission request in the group, posted while the operator was listed. */
  async function armPermission(live: {
    allowedUserIds: number[];
    allowAllUsers?: boolean;
  }): Promise<void> {
    adapter = await startAdapter({ allowlist: () => live });
    api.enqueueUpdates([
      { message: { message_id: 1, from: { id: OPERATOR }, chat: GROUP, text: "ping" } },
    ]);
    await waitFor(() => bus.prompts.length > 0);
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "channel.permission_request",
      payload: { request_id: "r442", tool_name: "bash", description: "", input_preview: "" },
    });
    await waitFor(() => api.sendMessages.length >= 1);
  }

  it("empty list, group chat: a perm: tap is refused and the request stays open", async () => {
    const live = { allowedUserIds: [OPERATOR] };
    await armPermission(live);
    live.allowedUserIds = [];
    api.enqueueUpdates([tap("cb-g", GROUP_MEMBER, "perm:allow:r442")]);
    await waitFor(() => api.callbackAcks.length > 0);
    expect(api.callbackAcks[0]?.text).toBe("Unauthorized.");
    expect(bus.permissionDecisions).toHaveLength(0);

    // Not consumed: once the operator is listed again, their tap decides it.
    live.allowedUserIds = [OPERATOR];
    api.enqueueUpdates([tap("cb-op", OPERATOR, "perm:deny:r442")]);
    await waitFor(() => bus.permissionDecisions.length > 0);
    expect(bus.permissionDecisions[0]?.behavior).toBe("deny");
  });

  it("empty list, private chat (sender = chat): a perm: tap is still refused", async () => {
    const live = { allowedUserIds: [OPERATOR] };
    await armPermission(live);
    live.allowedUserIds = [];
    api.enqueueUpdates([
      tap("cb-p", OPERATOR, "perm:allow:r442", { id: OPERATOR, type: "private" }),
    ]);
    await waitFor(() => api.callbackAcks.length > 0);
    expect(api.callbackAcks[0]?.text).toBe("Unauthorized.");
    expect(bus.permissionDecisions).toHaveLength(0);
  });

  it("listed operator, group chat: an unlisted member's perm: tap is refused", async () => {
    await armPermission({ allowedUserIds: [OPERATOR] });
    api.enqueueUpdates([tap("cb-m", GROUP_MEMBER, "perm:allow:r442")]);
    await waitFor(() => api.callbackAcks.length > 0);
    expect(api.callbackAcks[0]?.text).toBe("Unauthorized.");
    expect(bus.permissionDecisions).toHaveLength(0);
  });

  it("empty list, group chat: a pending: tap is refused and the resolver never runs", async () => {
    adapter = await startAdapter({ allowedUserIds: [] });
    api.enqueueUpdates([tap("cb-pg", GROUP_MEMBER, "pending:2623:pay")]);
    await waitFor(() => api.callbackAcks.length > 0);
    expect(api.callbackAcks[0]?.text).toBe("Unauthorized.");
    expect(resolverCalls()).toBe("");
    expect(api.editMessages).toHaveLength(0);
  });

  it("empty list, private chat (sender = chat): a pending: tap is still refused", async () => {
    adapter = await startAdapter({ allowedUserIds: [] });
    api.enqueueUpdates([
      tap("cb-pp", OPERATOR, "pending:2623:pay", { id: OPERATOR, type: "private" }),
    ]);
    await waitFor(() => api.callbackAcks.length > 0);
    expect(api.callbackAcks[0]?.text).toBe("Unauthorized.");
    expect(resolverCalls()).toBe("");
  });

  it("listed operator, group chat: pending: from the operator resolves, from a member is refused", async () => {
    adapter = await startAdapter({ allowedUserIds: [OPERATOR] });
    api.enqueueUpdates([tap("cb-pm", GROUP_MEMBER, "pending:2623:pay")]);
    await waitFor(() => api.callbackAcks.length > 0);
    expect(api.callbackAcks[0]?.text).toBe("Unauthorized.");
    expect(resolverCalls()).toBe("");

    api.enqueueUpdates([tap("cb-po", OPERATOR, "pending:2623:pay")]);
    await waitFor(() => api.callbackAcks.length > 1);
    expect(resolverCalls()).toBe("2623 pay");
    expect(api.callbackAcks[1]?.text).not.toBe("Unauthorized.");
  });

  it("allowAllUsers: true, group chat: any member's perm: tap decides (documented)", async () => {
    const live = { allowedUserIds: [OPERATOR], allowAllUsers: false };
    await armPermission(live);
    live.allowedUserIds = [];
    live.allowAllUsers = true;
    api.enqueueUpdates([tap("cb-all", GROUP_MEMBER, "perm:allow:r442")]);
    await waitFor(() => bus.permissionDecisions.length > 0);
    expect(bus.permissionDecisions[0]?.behavior).toBe("allow");
  });
});

/* ────────────────────────────────────────────────────────────────────── */
/* Voice / audio → download + transcript in the prompt text                 */
/* ────────────────────────────────────────────────────────────────────── */

/** Completes the API with `getFile` (+ `sendChatAction`) so the voice path runs. */
class VoiceApi extends FakeTelegramApi {
  public readonly getFileCalls: string[] = [];
  public readonly getFileSignals: Array<AbortSignal | undefined> = [];
  failGetFile: Error | null = null;

  async sendChatAction(_p: { chat_id: number; action: "typing" }): Promise<{ ok: boolean }> {
    return { ok: true };
  }

  async getFile(
    p: { file_id: string },
    signal?: AbortSignal,
  ): Promise<{
    ok: boolean;
    result?: { file_id: string; file_path?: string; file_size?: number };
  }> {
    this.getFileCalls.push(p.file_id);
    this.getFileSignals.push(signal);
    if (this.failGetFile) throw this.failGetFile;
    return { ok: true, result: { file_id: p.file_id, file_path: `voice/${p.file_id}.oga` } };
  }
}

describe("TelegramAdapter — voice messages are transcribed (bus path)", () => {
  const TOKEN = "123456:SECRET-bot-token";
  let attDir: string;
  let fetched: string[];
  let transcribed: string[];
  let logs: string[];
  let voiceApi: VoiceApi;

  const fakeFetch = (async (input: Parameters<typeof fetch>[0]) => {
    fetched.push(String(input));
    return new Response(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3]), { status: 200 });
  }) as typeof fetch;

  const capture = {
    warn: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
    info: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
    error: (...a: unknown[]) => logs.push(a.map(String).join(" ")),
  };

  function cfg(over: Partial<Record<string, unknown>> = {}) {
    return {
      enabled: true,
      maxBytes: 25 * 1024 * 1024,
      maxInlineTextBytes: 64 * 1024,
      rootDir: attDir,
      transcribeVoice: true,
      maxAttachmentsPerMessage: 10,
      maxTranscribeBytes: 8 * 1024 * 1024,
      retentionHours: 0,
      ...over,
    } as never;
  }

  async function startVoice(over: Partial<Record<string, unknown>> = {}) {
    api = voiceApi;
    return startAdapter({
      token: TOKEN,
      attachments: cfg(over),
      fetchFn: fakeFetch,
      transcribe: async (p: string) => {
        transcribed.push(p);
        return "Hallo Tele, mach bitte das Licht aus.";
      },
      logger: capture,
    });
  }

  function voiceUpdate(extra: Record<string, unknown> = {}) {
    return {
      message: {
        message_id: 55,
        from: { id: 42 },
        chat: { id: 100, type: "private" },
        voice: { file_id: "VOICE1", mime_type: "audio/ogg", duration: 3, file_size: 7 },
        ...extra,
      },
    };
  }

  beforeEach(() => {
    attDir = mkdtempSync(join(tmpdir(), "cc-tg-voice-"));
    fetched = [];
    transcribed = [];
    logs = [];
    voiceApi = new VoiceApi();
  });

  afterEach(() => {
    rmSync(attDir, { recursive: true, force: true });
  });

  it("downloads the voice note via getFile and puts the transcript in the prompt", async () => {
    adapter = await startVoice();
    voiceApi.enqueueUpdates([voiceUpdate()]);
    await waitFor(() => bus.prompts.length > 0);

    expect(voiceApi.getFileCalls).toEqual(["VOICE1"]);
    expect(fetched).toEqual([`https://api.telegram.org/file/bot${TOKEN}/voice/VOICE1.oga`]);
    expect(transcribed).toHaveLength(1);
    expect(transcribed[0]!.startsWith(attDir)).toBe(true);
    expect(transcribed[0]!.endsWith(".oga")).toBe(true);
    expect(existsSync(transcribed[0]!)).toBe(true);

    const sent = bus.prompts[0]!;
    expect(sent.text).toContain('Transcript: "Hallo Tele, mach bitte das Licht aus."');
    expect(sent.text).toContain("[Attachments: 1]");
    expect(sent.text).not.toContain(TOKEN);
    // Metadata still carries the file_id as before.
    const meta = sent.metadata as Record<string, unknown>;
    expect((meta.attachments as Array<Record<string, unknown>>)[0]?.kind).toBe("voice");
    // The receipt hashes the text actually sent, so the PTY seam still finds it.
    const rec = receiptStore.findByPromptHash(hashPrompt(sent.text));
    expect(rec).toBeDefined();
  });

  it("bounds getFile with a deadline signal so a stalled call can't hold the update loop", async () => {
    adapter = await startVoice();
    voiceApi.enqueueUpdates([voiceUpdate()]);
    await waitFor(() => bus.prompts.length > 0);

    expect(voiceApi.getFileSignals).toHaveLength(1);
    const signal = voiceApi.getFileSignals[0];
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal!.aborted).toBe(false);
  });

  it("keeps a caption ahead of the manifest (audio file)", async () => {
    adapter = await startVoice();
    voiceApi.enqueueUpdates([
      voiceUpdate({
        voice: undefined,
        caption: "Bitte zusammenfassen",
        audio: { file_id: "AUD1", mime_type: "audio/ogg", file_name: "memo.ogg", file_size: 7 },
      }),
    ]);
    await waitFor(() => bus.prompts.length > 0);
    const text = bus.prompts[0]!.text;
    expect(text.startsWith("Bitte zusammenfassen\n\n[Attachments: 1]")).toBe(true);
    expect(text).toContain("memo.ogg");
    expect(text).toContain("Transcript:");
  });

  it("respects transcribeVoice:false — saved, not transcribed", async () => {
    adapter = await startVoice({ transcribeVoice: false });
    voiceApi.enqueueUpdates([voiceUpdate()]);
    await waitFor(() => bus.prompts.length > 0);
    expect(transcribed).toHaveLength(0);
    expect(bus.prompts[0]!.text).toContain("voice transcription disabled");
  });

  it("enabled:false leaves the old metadata-only behaviour", async () => {
    adapter = await startVoice({ enabled: false });
    voiceApi.enqueueUpdates([voiceUpdate()]);
    await waitFor(() => bus.prompts.length > 0);
    expect(voiceApi.getFileCalls).toHaveLength(0);
    expect(bus.prompts[0]!.text).toBe("");
  });

  it("never leaks the bot token when getFile or the download fails", async () => {
    adapter = await startVoice();
    voiceApi.failGetFile = new Error(`boom at https://api.telegram.org/bot${TOKEN}/getFile`);
    voiceApi.enqueueUpdates([voiceUpdate()]);
    await waitFor(() => bus.prompts.length > 0);
    const text = bus.prompts[0]!.text;
    expect(text).toContain("download failed");
    expect(text).not.toContain(TOKEN);
    expect(logs.length).toBeGreaterThan(0);
    for (const l of logs) expect(l).not.toContain(TOKEN);
  });

  it("redacts the token from a failing download (fetch error echoes the URL)", async () => {
    const failingFetch = (async (input: Parameters<typeof fetch>[0]) => {
      throw new Error(`Unable to connect: ${String(input)}`);
    }) as unknown as typeof fetch;
    api = voiceApi;
    adapter = await startAdapter({
      token: TOKEN,
      attachments: cfg(),
      fetchFn: failingFetch,
      transcribe: async () => "x",
      logger: capture,
    });
    voiceApi.enqueueUpdates([voiceUpdate()]);
    await waitFor(() => bus.prompts.length > 0);
    const text = bus.prompts[0]!.text;
    expect(text).toContain("download failed");
    expect(text).toContain("<token>");
    expect(text).not.toContain(TOKEN);
    for (const l of logs) expect(l).not.toContain(TOKEN);
  });

  /** An adapter whose transcriptions wait until the test finishes them. Chat 200 is another agent's. */
  async function startSlow() {
    const finish: Array<(transcript: string) => void> = [];
    api = voiceApi;
    adapter = await startAdapter({
      token: TOKEN,
      attachments: cfg(),
      fetchFn: fakeFetch,
      transcribe: () => new Promise<string>((r) => finish.push(r)),
      routing: { chats: { "100": "triage", "200": "other" } },
      logger: capture,
    });
    return finish;
  }

  const textUpdate = (chatId: number, text: string) => ({
    message: { message_id: 56, from: { id: 42 }, chat: { id: chatId, type: "private" }, text },
  });

  it("a running transcription holds up its own chat only, and keeps the order there", async () => {
    const finish = await startSlow();
    voiceApi.enqueueUpdates([voiceUpdate()]);
    await waitFor(() => finish.length === 1);
    voiceApi.enqueueUpdates([textUpdate(100, "same chat"), textUpdate(200, "other chat")]);
    await waitFor(() => bus.prompts.length > 0);
    expect(bus.prompts.map((p) => p.text)).toEqual(["other chat"]);

    finish[0]!("spoken");
    await waitFor(() => bus.prompts.length === 3);
    expect(bus.prompts[1]!.text).toContain('Transcript: "spoken"');
    expect(bus.prompts[2]!.text).toBe("same chat");
  });

  it("stop() does not wait for a transcription, and reports what it drops", async () => {
    const finish = await startSlow();
    voiceApi.enqueueUpdates([voiceUpdate()]);
    await waitFor(() => finish.length === 1);
    voiceApi.enqueueUpdates([textUpdate(100, "waiting behind it")]);
    await new Promise((r) => setTimeout(r, 50));
    await adapter!.stop();
    expect(logs.some((l) => l.includes("chat 100: 2 message(s) dropped"))).toBe(true);
    expect(voiceApi.sendMessages.at(-1)?.text).toContain("your last 2 messages were not processed");
    finish[0]!("too late");
    await new Promise((r) => setTimeout(r, 50));
    expect(bus.prompts).toHaveLength(0);
  });

  it("stop() reports the queue even if the transcription ends while the loop is still busy", async () => {
    const finish = await startSlow();
    voiceApi.enqueueUpdates([voiceUpdate()]);
    await waitFor(() => finish.length === 1);
    // The loop hangs in a call for another chat.
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const send = voiceApi.sendMessage.bind(voiceApi);
    voiceApi.sendMessage = async (p) => {
      if (p.chat_id === 200) await held;
      return send(p);
    };
    voiceApi.enqueueUpdates([textUpdate(200, "slow"), textUpdate(200, "rest of the batch")]);
    await waitFor(() => bus.prompts.length === 1);
    const stopping = adapter!.stop();
    finish[0]!("just finished");
    await new Promise((r) => setTimeout(r, 50));
    release();
    await stopping;
    expect(logs.some((l) => l.includes("chat 100: 1 message(s) dropped"))).toBe(true);
    expect(voiceApi.sendMessages.some((m) => m.text.includes("was not processed"))).toBe(true);
    expect(bus.prompts.map((p) => p.text)).toEqual(["slow"]);
  });

  it("a voice reply answers a pending ask only once it has a transcript", async () => {
    adapter = await startVoice();
    voiceApi.enqueueUpdates([textUpdate(100, "ping")]);
    await waitFor(() => bus.prompts.length === 1);
    bus.emit({
      ts: Date.now(),
      agent_id: "triage",
      session_id: "s1",
      topic: "system.request_human",
      payload: { ask_id: "ask-v", question: "Which room?" },
    });
    await waitFor(() => voiceApi.sendMessages.some((m) => m.text.includes("Which room?")));

    voiceApi.failGetFile = new Error("down");
    voiceApi.enqueueUpdates([voiceUpdate()]);
    await waitFor(() => voiceApi.sendMessages.some((m) => m.text.includes("could not transcribe")));
    expect(bus.prompts).toHaveLength(1);
    expect(bus.askAnswers).toHaveLength(0);

    voiceApi.failGetFile = null;
    voiceApi.enqueueUpdates([voiceUpdate()]);
    await waitFor(() => bus.askAnswers.length === 1);
    expect(bus.askAnswers[0]!.answer).toContain("mach bitte das Licht aus");
  });
});
