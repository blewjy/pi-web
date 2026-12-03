import type { ClientAssistantMessageEvent } from "./agent-event-wire";
import { isRecord } from "./is-record";
import { normalizeStreamingToolCalls } from "./normalize";
import { recordedMs } from "./turn-duration";
import type {
  AgentMessage,
  AssistantContentBlock,
  AssistantMessage,
  CustomMessage,
  ExtensionWidgetItem,
} from "./types";

export type { ClientAssistantMessageEvent } from "./agent-event-wire";

/**
 * Live session transcript state primitives: user message identity, stable React
 * render-key carry across file reloads, idle extension-message tail reads,
 * streaming assistant message reducer/store, tool execution clocks & progress,
 * and extension widget state.
 */

/* ── User message identity (prompt recovery & deduplication) ────────────────── */

function extractMessageText(message: Partial<AgentMessage>): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      block && typeof block === "object"
        && (block as { type?: string }).type === "text"
        && typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : "")
    .filter(Boolean)
    .join("\n");
}

function imageSignature(block: unknown): string {
  if (!block || typeof block !== "object" || (block as { type?: unknown }).type !== "image") return "";
  const source = (block as { source?: unknown }).source;
  if (source && typeof source === "object") {
    const src = source as { type?: unknown; media_type?: unknown; data?: unknown; url?: unknown };
    return [
      src.type === "url" ? "url" : "base64",
      typeof src.media_type === "string" ? src.media_type : "",
      typeof src.data === "string" ? src.data : "",
      typeof src.url === "string" ? src.url : "",
    ].join(":");
  }
  const flat = block as { data?: unknown; mimeType?: unknown };
  return [
    "base64",
    typeof flat.mimeType === "string" ? flat.mimeType : "",
    typeof flat.data === "string" ? flat.data : "",
    "",
  ].join(":");
}

export function userMessageKey(message: Partial<AgentMessage>): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return JSON.stringify({ text: content, images: [] });
  if (!Array.isArray(content)) return JSON.stringify({ text: "", images: [] });
  return JSON.stringify({
    text: extractMessageText(message),
    images: content.map(imageSignature).filter(Boolean),
  });
}

/* ── Stable message render keys across file reloads ─────────────────────────── */

const liveKey = (anchor: string | undefined, offset: number) => `live:${anchor ?? ""}:${offset}`;

export function messageRenderKeys(
  entryIds: readonly string[],
  count: number,
  aliases: ReadonlyMap<string, string>,
): string[] {
  const anchor = entryIds[entryIds.length - 1];
  const keys: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = entryIds[i];
    keys.push(id === undefined ? liveKey(anchor, i - entryIds.length) : aliases.get(id) ?? id);
  }
  return keys;
}

function sameMessage(live: AgentMessage, loaded: AgentMessage): boolean {
  if (live.role !== loaded.role) return false;
  if (live.role === "user") return userMessageKey(live) === userMessageKey(loaded);
  if (live.role === "custom") return live.customType === (loaded as CustomMessage).customType;
  return live.timestamp === loaded.timestamp;
}

export function carryMessageKeys(
  previous: { messages: readonly AgentMessage[]; entryIds: readonly string[]; aliases: ReadonlyMap<string, string> },
  next: { messages: readonly AgentMessage[]; entryIds: readonly string[] },
): Map<string, string> {
  const loaded = new Set(next.entryIds);
  const aliases = new Map([...previous.aliases].filter(([id]) => loaded.has(id)));
  const liveStart = previous.entryIds.length;
  const anchor = previous.entryIds[liveStart - 1];
  const start = anchor === undefined ? 0 : next.entryIds.indexOf(anchor) + 1;
  if (start === 0 && anchor !== undefined) return aliases;
  for (let offset = 0; liveStart + offset < previous.messages.length; offset++) {
    const id = next.entryIds[start + offset];
    if (id === undefined || !sameMessage(previous.messages[liveStart + offset], next.messages[start + offset])) break;
    aliases.set(id, liveKey(anchor, offset));
  }
  return aliases;
}

export type DeliveredUserMessage = { timestamp: unknown; messages: readonly AgentMessage[] };

export function withLiveUserEntryId(
  ids: ReadonlyMap<AgentMessage, string>,
  delivered: DeliveredUserMessage | null,
  event: { type: string; entryId?: unknown; timestamp?: unknown },
): ReadonlyMap<AgentMessage, string> {
  const { entryId } = event;
  if (!delivered || typeof entryId !== "string" || event.timestamp !== delivered.timestamp) return ids;
  const next = new Map(ids);
  for (const message of delivered.messages) next.set(message, entryId);
  return next;
}

/* ── Idle extension-message tail reads ──────────────────────────────────────── */

export interface IdleMessageReadOptions {
  pendingReads: (sid: string) => Array<Promise<unknown> | undefined>;
  read: (sid: string) => Promise<unknown>;
  wanted: (sid: string) => boolean;
  onError?: (error: unknown) => void;
}

export function createIdleMessageReads(options: IdleMessageReadOptions): (sid: string) => void {
  let running = false;
  let next: string | null = null;
  return (sid) => {
    next = sid;
    if (running) return;
    running = true;
    void (async () => {
      try {
        while (next !== null) {
          const current = next;
          next = null;
          if (!options.wanted(current)) continue;
          try {
            await Promise.allSettled(options.pendingReads(current));
            if (options.wanted(current)) await options.read(current);
          } catch (error) {
            options.onError?.(error);
          }
        }
      } finally {
        running = false;
      }
    })();
  };
}

export function entriesAfter<T>(
  anchor: string,
  tail: { messages: readonly T[]; entryIds: readonly string[] },
): { messages: T[]; entryIds: string[] } | null {
  const index = tail.entryIds.lastIndexOf(anchor);
  if (index < 0) return null;
  return { messages: tail.messages.slice(index + 1), entryIds: tail.entryIds.slice(index + 1) };
}

/* ── Streaming assistant message reducer & store ────────────────────────────── */

export interface StreamingState {
  isStreaming: boolean;
  streamingMessage: AssistantMessage | null;
}

export type StreamAction =
  | { type: "start" }
  | { type: "resume" }
  | { type: "snapshot"; message: AgentMessage }
  | { type: "delta"; event: ClientAssistantMessageEvent }
  | { type: "end" };

export const INITIAL_STREAMING_STATE: StreamingState = {
  isStreaming: false,
  streamingMessage: null,
};

function updateContentBlock(
  state: StreamingState,
  contentIndex: number,
  update: (current: AssistantContentBlock | undefined) => AssistantContentBlock | null,
): StreamingState {
  const message = state.streamingMessage;
  if (!message || !Number.isInteger(contentIndex) || contentIndex < 0) return state;

  const content = [...message.content];
  const nextBlock = update(content[contentIndex]);
  if (!nextBlock) return state;
  content[contentIndex] = nextBlock;
  return {
    isStreaming: true,
    streamingMessage: { ...message, content },
  };
}

function applyDelta(
  state: StreamingState,
  event: ClientAssistantMessageEvent,
): StreamingState {
  switch (event.type) {
    case "text_start":
      return updateContentBlock(state, event.contentIndex, () => ({ type: "text", text: "" }));
    case "text_delta":
      return updateContentBlock(state, event.contentIndex, (current) => (
        current?.type === "text"
          ? { ...current, text: current.text + event.delta }
          : null
      ));
    case "text_end":
      return updateContentBlock(state, event.contentIndex, (current) => ({
        ...(current?.type === "text" ? current : {}),
        type: "text",
        text: event.content,
      }));
    case "thinking_start":
      return updateContentBlock(state, event.contentIndex, () => ({ type: "thinking", thinking: "" }));
    case "thinking_delta":
      return updateContentBlock(state, event.contentIndex, (current) => (
        current?.type === "thinking"
          ? { ...current, thinking: current.thinking + event.delta }
          : null
      ));
    case "thinking_end":
      return updateContentBlock(state, event.contentIndex, (current) => ({
        ...(current?.type === "thinking" ? current : {}),
        type: "thinking",
        thinking: event.content,
      }));
    case "toolcall_start":
      return updateContentBlock(state, event.contentIndex, (current) => {
        if (current?.type === "toolCall") {
          return {
            ...current,
            toolCallId: event.id ?? current.toolCallId,
            toolName: event.toolName ?? current.toolName,
            rawInput: "",
          };
        }
        if (typeof event.toolName !== "string") return null;
        return {
          type: "toolCall",
          toolCallId: event.id ?? "",
          toolName: event.toolName,
          input: {},
          rawInput: "",
        };
      });
    case "toolcall_delta":
      return updateContentBlock(state, event.contentIndex, (current) => (
        current?.type === "toolCall"
          ? {
            ...current,
            toolCallId: event.id || current.toolCallId,
            toolName: event.toolName || current.toolName,
            rawInput: (current.rawInput ?? "") + event.delta,
          }
          : null
      ));
    case "toolcall_end":
      return updateContentBlock(state, event.contentIndex, () => ({
        type: "toolCall",
        toolCallId: event.toolCall.id,
        toolName: event.toolCall.name,
        input: event.toolCall.arguments,
      }));
    default:
      return state;
  }
}

export function streamReducer(
  state: StreamingState,
  action: StreamAction,
): StreamingState {
  switch (action.type) {
    case "start":
      return { isStreaming: true, streamingMessage: null };
    case "resume":
      return { ...state, isStreaming: true };
    case "snapshot": {
      const message = normalizeStreamingToolCalls(action.message);
      return message.role === "assistant"
        ? { isStreaming: true, streamingMessage: message }
        : state;
    }
    case "delta":
      return applyDelta(state, action.event);
    case "end":
      return INITIAL_STREAMING_STATE;
    default:
      return state;
  }
}

export interface StreamingStore {
  getState(): StreamingState;
  dispatch(action: StreamAction): void;
  subscribe(listener: () => void): () => void;
}

export function createStreamingStore(): StreamingStore {
  let state = INITIAL_STREAMING_STATE;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    dispatch(action) {
      const next = streamReducer(state, action);
      if (next === state) return;
      state = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/* ── Tool execution clocks & progress ───────────────────────────────────────── */

export type ToolClock = { startedAt: number } | { durationMs: number };

export type ToolClocks = ReadonlyMap<string, ToolClock>;

export const NO_TOOL_CLOCKS: ToolClocks = new Map();

interface ToolExecutionEventLike {
  type: string;
  toolCallId?: unknown;
  parentToolCallId?: unknown;
  elapsedMs?: unknown;
  durationMs?: unknown;
}

export function applyToolClockEvent(clocks: ToolClocks, event: ToolExecutionEventLike, now: number): ToolClocks {
  const id = event.toolCallId;
  if (typeof id !== "string" || (typeof event.parentToolCallId === "string" && event.parentToolCallId !== "")) return clocks;
  if (event.type === "tool_execution_start") {
    if (clocks.has(id)) return clocks;
    const next = new Map(clocks);
    next.set(id, { startedAt: now - (recordedMs(event.elapsedMs) ?? 0) });
    return next;
  }
  if (event.type === "tool_execution_end") {
    const durationMs = recordedMs(event.durationMs);
    if (durationMs === undefined) return withoutToolClock(clocks, id);
    const next = new Map(clocks);
    next.set(id, { durationMs });
    return next;
  }
  return clocks;
}

export function withoutToolClock(clocks: ToolClocks, id: string): ToolClocks {
  if (!clocks.has(id)) return clocks;
  const next = new Map(clocks);
  next.delete(id);
  return next;
}

export function endedToolClocks(clocks: ToolClocks): ToolClocks {
  const next = new Map([...clocks].filter(([, clock]) => "durationMs" in clock));
  return next.size === clocks.size ? clocks : next.size ? next : NO_TOOL_CLOCKS;
}

export function toolClockMs(clock: ToolClock, now: number): number {
  return "durationMs" in clock ? clock.durationMs : Math.max(0, now - clock.startedAt);
}

const MAX_PROGRESS_LENGTH = 500;

export function getToolExecutionProgress(partialResult: unknown): string | null {
  if (!isRecord(partialResult)) return null;

  const content = partialResult.content;
  if (!Array.isArray(content)) return null;

  const text = content
    .filter((block) => isRecord(block) && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
  const lines = text.split(/\r?\n/);
  let latest = "";
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    latest = lines[index].trim();
    if (latest) break;
  }
  if (!latest) return null;

  const normalized = latest.replace(/\s+/g, " ");
  return normalized.length <= MAX_PROGRESS_LENGTH
    ? normalized
    : `...${normalized.slice(-(MAX_PROGRESS_LENGTH - 3))}`;
}

/* ── Extension widgets ──────────────────────────────────────────────────────── */

export function updateExtensionWidgets(
  widgets: ExtensionWidgetItem[],
  key: string,
  lines: string[] | undefined,
  placement: ExtensionWidgetItem["placement"] = "aboveEditor",
): ExtensionWidgetItem[] {
  if (lines === undefined) return widgets.filter((widget) => widget.key !== key);

  const updatedWidget = { key, lines, placement };
  const existingIndex = widgets.findIndex((widget) => widget.key === key);
  if (existingIndex === -1) return [...widgets, updatedWidget];

  return widgets.map((widget, index) => index === existingIndex ? updatedWidget : widget);
}
