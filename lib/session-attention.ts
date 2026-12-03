import { getBrowserStorage } from "./browser-storage";
import { isBlockingExtensionUiRequest } from "./extension-ui-queue";
import type { BlockingExtensionUiRequest, ExtensionUiRequest } from "./types";

/**
 * Browser-side session attention, unread markers, completion chimes, desktop
 * notifications, and favicon badge coordination.
 *
 * Consolidates page-attention tracking, server-clock unread markers, cross-tab
 * chime deduplication, browser notifications, and favicon badge rendering into
 * one module with an injectable `SessionAttentionCoordinator` seam.
 */

/* ── Page attention tracker ─────────────────────────────────────────────────── */

export const ATTENTION_WINDOW_MS = 2 * 60_000;

/** The DOM events that count as someone at the page. No pointermove. */
export const ATTENTION_INPUT_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

export interface AttentionTracker {
  /** A key press, click, tap or wheel turn. */
  noteInput(): void;
  /** Focus, blur or a visibility change. */
  notePageChange(): void;
  isAttended(): boolean;
  /** Called each time the page turns attended: the first input, a return after the window lapsed, focus back with a recent input. */
  onAttended(listener: () => void): () => void;
}

/** The pure tracker; `pageActive` says whether the page is visible and focused, `now` is a monotonic clock. */
export function createAttentionTracker(
  pageActive: () => boolean,
  now: () => number,
  windowMs = ATTENTION_WINDOW_MS,
): AttentionTracker {
  let lastInputAt: number | null = null;
  let attended = false;
  const listeners = new Set<() => void>();

  const recent = (at: number) => lastInputAt !== null && at - lastInputAt < windowMs;

  const update = (at: number) => {
    const next = pageActive() && recent(at);
    const turned = next && !attended;
    attended = next;
    if (!turned) return;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        console.error(error);
      }
    }
  };

  return {
    noteInput() {
      const at = now();
      if (!recent(at)) attended = false;
      lastInputAt = at;
      update(at);
    },
    notePageChange() {
      const at = now();
      if (!recent(at)) attended = false;
      update(at);
    },
    isAttended() {
      return pageActive() && recent(now());
    },
    onAttended(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

let pageTracker: AttentionTracker | null = null;
let subscribers = 0;
let detach: (() => void) | null = null;

function documentActive(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus();
}

function tracker(): AttentionTracker {
  pageTracker ??= createAttentionTracker(documentActive, () => performance.now());
  return pageTracker;
}

function attach(): () => void {
  const current = tracker();
  const onInput = () => current.noteInput();
  const onPageChange = () => current.notePageChange();
  const options: AddEventListenerOptions = { capture: true, passive: true };
  for (const type of ATTENTION_INPUT_EVENTS) window.addEventListener(type, onInput, options);
  window.addEventListener("focus", onPageChange);
  window.addEventListener("blur", onPageChange);
  document.addEventListener("visibilitychange", onPageChange);
  return () => {
    for (const type of ATTENTION_INPUT_EVENTS) window.removeEventListener(type, onInput, options);
    window.removeEventListener("focus", onPageChange);
    window.removeEventListener("blur", onPageChange);
    document.removeEventListener("visibilitychange", onPageChange);
  };
}

/** Whether someone is looking at this page now. False on the server and before any input. */
export function isPageAttended(): boolean {
  if (typeof window === "undefined" || subscribers === 0) return false;
  return tracker().isAttended();
}

/**
 * Listens for input while subscribed and calls `listener` each time the page
 * turns attended. Returns the unsubscribe.
 */
export function subscribePageAttention(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const off = tracker().onAttended(listener);
  if (subscribers++ === 0) detach = attach();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    off();
    if (--subscribers === 0) {
      detach?.();
      detach = null;
    }
  };
}

/* ── Unread markers & server clock ──────────────────────────────────────────── */

export const UNREAD_SESSIONS_STORAGE_KEY = "pi-web:unread-session-ids";

/** Session id → when the marker was set, in server epoch ms. */
export type UnreadMarks = ReadonlyMap<string, number>;

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function parseUnreadMarks(raw: string | null): Map<string, number> {
  const marks = new Map<string, number>();
  if (!raw) return marks;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return marks;
  }
  if (Array.isArray(parsed)) {
    for (const id of parsed) if (typeof id === "string") marks.set(id, 0);
  } else if (typeof parsed === "object" && parsed !== null) {
    for (const [id, at] of Object.entries(parsed)) if (isTime(at)) marks.set(id, at);
  }
  return marks;
}

/** Null when there is nothing to keep: the key is removed. */
export function serializeUnreadMarks(marks: UnreadMarks): string | null {
  if (marks.size === 0) return null;
  return JSON.stringify(Object.fromEntries(marks));
}

export function sameMarksOr(previous: Map<string, number>, next: Map<string, number>): Map<string, number> {
  if (previous.size !== next.size) return next;
  for (const [id, at] of next) if (previous.get(id) !== at) return next;
  return previous;
}

export function isMarkRead(markedAt: number, readAt: number | undefined): boolean {
  return readAt !== undefined && readAt >= markedAt;
}

export function withoutReadMarks<T extends UnreadMarks>(marks: T, readAt: Readonly<Record<string, number>> | undefined): T | Map<string, number> {
  if (!readAt || marks.size === 0) return marks;
  let next: Map<string, number> | null = null;
  for (const [id, at] of marks) {
    if (!isMarkRead(at, Object.prototype.hasOwnProperty.call(readAt, id) ? readAt[id] : undefined)) continue;
    next ??= new Map(marks);
    next.delete(id);
  }
  return next ?? marks;
}

export function unreadIdsOf(marks: UnreadMarks, readAt: Readonly<Record<string, number>> | undefined): Set<string> {
  return new Set(withoutReadMarks(marks, readAt).keys());
}

export function manualMarkTime(serverNow: number, readAt: number | undefined): number {
  return readAt === undefined ? serverNow : Math.max(serverNow, readAt + 1);
}

export function needsRead(input: {
  readAt: number | undefined;
  modifiedMs: number | undefined;
  marked: boolean;
  pending: boolean;
}): boolean {
  if (input.marked || input.pending || input.readAt === undefined) return true;
  return input.modifiedMs !== undefined && input.modifiedMs > input.readAt;
}

export interface ServerClock {
  note(serverNow: number, sentAt: number, receivedAt: number): void;
  toServer(clientMs?: number): number;
}

export function createServerClock(clientNow: () => number = Date.now): ServerClock {
  let offset = 0;
  return {
    note(serverNow, sentAt, receivedAt) {
      if (!isTime(serverNow) || !Number.isFinite(sentAt) || !Number.isFinite(receivedAt)) return;
      offset = serverNow - (sentAt + receivedAt) / 2;
    },
    toServer(clientMs = clientNow()) {
      return clientMs + offset;
    },
  };
}

/* ── Favicon badge ──────────────────────────────────────────────────────────── */

export interface FaviconBadgeCounts {
  awaiting: number;
  unread: number;
}

export interface FaviconBadge {
  kind: "awaiting" | "unread";
  count: number;
}

export const FAVICON_BASE_ICON_URL = "/icons/icon-192.png";
export const FAVICON_BADGE_MAX_COUNT = 99;

export const FAVICON_BADGE_COLORS = {
  awaiting: "#d97706",
  unread: "#0891b2",
} as const;

function cleanCount(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

export function getFaviconBadge(counts: FaviconBadgeCounts): FaviconBadge | null {
  const awaiting = cleanCount(counts.awaiting);
  const unread = cleanCount(counts.unread);
  const total = awaiting + unread;
  if (total <= 0) return null;
  return {
    kind: awaiting > 0 ? "awaiting" : "unread",
    count: Math.min(total, FAVICON_BADGE_MAX_COUNT),
  };
}

export function faviconBadgeKey(badge: FaviconBadge | null): string {
  return badge ? `${badge.kind}:${badge.count}` : "none";
}

export function countFaviconUnread(unreadSessionIds: Set<string>, hiddenFinishedSessionIds?: Set<string>): number {
  if (!hiddenFinishedSessionIds || hiddenFinishedSessionIds.size === 0) return unreadSessionIds.size;
  let extra = 0;
  for (const id of hiddenFinishedSessionIds) {
    if (!unreadSessionIds.has(id)) extra += 1;
  }
  return unreadSessionIds.size + extra;
}

let lastSyncedKey: string | null = null;
let baseIconPromise: Promise<HTMLImageElement | null> | null = null;
const defaultIconHrefs = new Map<HTMLLinkElement, string>();

function getIconLinks(): HTMLLinkElement[] {
  return [...document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]')];
}

function loadBaseIcon(): Promise<HTMLImageElement | null> {
  if (!baseIconPromise) {
    baseIconPromise = new Promise((resolve) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => resolve(null);
      image.src = FAVICON_BASE_ICON_URL;
    });
  }
  return baseIconPromise;
}

async function drawBadgedIcon(badge: FaviconBadge, key: string): Promise<void> {
  const base = await loadBaseIcon();
  if (!base || lastSyncedKey !== key) return;
  const size = 192;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) return;
  context.clearRect(0, 0, size, size);
  context.drawImage(base, 0, 0, size, size);
  const hasCount = badge.count > 1;
  const radius = hasCount ? 56 : 42;
  const centerX = size - radius - 10;
  const centerY = radius + 10;
  context.beginPath();
  context.arc(centerX, centerY, radius, 0, Math.PI * 2);
  context.fillStyle = FAVICON_BADGE_COLORS[badge.kind];
  context.fill();
  context.lineWidth = 10;
  context.strokeStyle = "#ffffff";
  context.stroke();
  if (hasCount) {
    context.fillStyle = "#ffffff";
    context.font = `bold ${badge.count > 9 ? 56 : 68}px system-ui, sans-serif`;
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillText(String(badge.count), centerX, centerY + 4);
  }
  if (lastSyncedKey !== key) return;
  const url = canvas.toDataURL("image/png");
  for (const link of getIconLinks()) link.href = url;
}

export function syncFaviconBadge(counts: FaviconBadgeCounts): void {
  if (typeof document === "undefined") return;
  const badge = getFaviconBadge(counts);
  const key = faviconBadgeKey(badge);
  if (key === lastSyncedKey) return;
  lastSyncedKey = key;
  if (!badge) {
    for (const [link, href] of defaultIconHrefs) link.href = href;
    return;
  }
  for (const link of getIconLinks()) {
    if (!defaultIconHrefs.has(link)) defaultIconHrefs.set(link, link.href);
  }
  void drawBadgedIcon(badge, key);
}

/* ── Browser notifications ──────────────────────────────────────────────────── */

interface WindowNotificationLike {
  onclick: Notification["onclick"];
  close: () => void;
}

interface ServiceWorkerRegistrationLike {
  showNotification: (title: string, options?: NotificationOptions) => Promise<void>;
}

export interface BrowserNotificationEnvironment {
  createWindowNotification: (title: string, options?: NotificationOptions) => WindowNotificationLike;
  getServiceWorkerRegistration: (() => Promise<ServiceWorkerRegistrationLike | undefined>) | null;
}

export interface BrowserNotificationOptions {
  title: string;
  body: string;
  sessionUrl: string;
  onClick: () => void;
  tag?: string;
}

export type NotificationDelivery = "service-worker" | "window" | null;

type DocumentAttentionState = Pick<Document, "visibilityState" | "hasFocus">;

export function shouldShowBrowserNotification(
  attentionState: DocumentAttentionState = document,
): boolean {
  return attentionState.visibilityState !== "visible" || !attentionState.hasFocus();
}

export { isBlockingExtensionUiRequest };

export function claimExtensionAttentionNotification(
  request: ExtensionUiRequest,
  notifiedRequestIds: Set<string>,
): request is BlockingExtensionUiRequest {
  if (!isBlockingExtensionUiRequest(request) || notifiedRequestIds.has(request.id)) return false;
  notifiedRequestIds.add(request.id);
  return true;
}

function getBrowserEnvironment(): BrowserNotificationEnvironment {
  return {
    createWindowNotification: (title, options) => new Notification(title, options),
    getServiceWorkerRegistration: "serviceWorker" in navigator
      ? () => navigator.serviceWorker.getRegistration()
      : null,
  };
}

export async function showBrowserNotification(
  options: BrowserNotificationOptions,
  environment: BrowserNotificationEnvironment = getBrowserEnvironment(),
): Promise<NotificationDelivery> {
  const notificationOptions: NotificationOptions = {
    body: options.body,
    ...(options.tag ? { tag: options.tag, renotify: true } : {}),
  };

  if (environment.getServiceWorkerRegistration) {
    try {
      const registration = await environment.getServiceWorkerRegistration();
      if (registration) {
        await registration.showNotification(options.title, {
          ...notificationOptions,
          data: { url: options.sessionUrl, shownAt: Date.now() },
        });
        return "service-worker";
      }
    } catch {
      // Fall back to a page notification where the constructor is supported.
    }
  }

  try {
    const notification = environment.createWindowNotification(options.title, notificationOptions);
    notification.onclick = () => {
      notification.close();
      options.onClick();
    };
    return "window";
  } catch {
    return null;
  }
}

/* ── Cross-tab completion chime deduplication ───────────────────────────────── */

export const DONE_CHIME_STORAGE_KEY = "pi-web:done-chimes";
export const DONE_CHIME_SAME_EVENT_MS = 3_000;
export const DONE_CHIME_RECORD_MS = 24 * 60 * 60 * 1000;
const DONE_CHIME_RECORD_MAX = 200;

export interface DoneChimeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function readChimeRecord(storage: DoneChimeStorage): Record<string, number> {
  const raw = storage.getItem(DONE_CHIME_STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record: Record<string, number> = {};
    for (const [id, at] of Object.entries(parsed)) {
      if (typeof at === "number" && Number.isFinite(at)) record[id] = at;
    }
    return record;
  } catch {
    return {};
  }
}

export function claimDoneChime(
  sessionIds: readonly string[],
  since: number,
  now: number = Date.now(),
  storage: DoneChimeStorage | null = getBrowserStorage(),
): boolean {
  if (sessionIds.length === 0) return false;
  if (!storage) return true;
  try {
    const record = readChimeRecord(storage);
    const unclaimed = sessionIds.filter((id) => !(typeof record[id] === "number" && record[id] >= since));
    if (unclaimed.length === 0) return false;
    for (const id of unclaimed) record[id] = now;
    const kept = Object.entries(record)
      .filter(([, at]) => now - at <= DONE_CHIME_RECORD_MS)
      .sort((a, b) => b[1] - a[1])
      .slice(0, DONE_CHIME_RECORD_MAX);
    storage.setItem(DONE_CHIME_STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
    return true;
  } catch {
    return true;
  }
}

/* ── Session attention coordinator (ports & adapters seam) ──────────────────── */

export interface SessionAttentionAdapter {
  storage: DoneChimeStorage | null;
  now: () => number;
  shouldNotify: () => boolean;
  playSound: () => void;
  showNotification: (options: BrowserNotificationOptions) => Promise<NotificationDelivery>;
  syncFavicon: (counts: FaviconBadgeCounts) => void;
}

export interface ForegroundCompletionInput {
  sessionId?: string;
  soundEnabled: boolean;
  completionNotificationsEnabled: boolean;
  aborted?: boolean;
  subagentsActive?: boolean;
}

export interface BackgroundCompletionInput {
  sessionIds: readonly string[];
  since: number;
  soundEnabled: boolean;
}

export interface SessionAttentionCoordinator {
  handleForegroundCompletion(input: ForegroundCompletionInput): boolean;
  handleBackgroundCompletion(input: BackgroundCompletionInput): boolean;
  handleAttentionRequest(request: ExtensionUiRequest, options: BrowserNotificationOptions): Promise<NotificationDelivery>;
  syncFavicon(awaiting: number, unreadSessionIds: Set<string>, hiddenFinishedSessionIds?: Set<string>): void;
}

export function createSessionAttentionCoordinator(
  adapter: Partial<SessionAttentionAdapter> = {},
): SessionAttentionCoordinator {
  const notifiedRequestIds = new Set<string>();
  const getStorage = () => (adapter.storage !== undefined ? adapter.storage : getBrowserStorage());
  const now = adapter.now ?? Date.now;
  const shouldNotify = adapter.shouldNotify ?? (() => shouldShowBrowserNotification());
  const playSound = adapter.playSound ?? (() => {});
  const notify = adapter.showNotification ?? ((options) => showBrowserNotification(options));
  const syncIcon = adapter.syncFavicon ?? syncFaviconBadge;

  return {
    handleForegroundCompletion(input) {
      if (!input.completionNotificationsEnabled || !input.soundEnabled || input.aborted || input.subagentsActive) {
        return false;
      }
      const at = now();
      if (!input.sessionId || claimDoneChime([input.sessionId], at - DONE_CHIME_SAME_EVENT_MS, at, getStorage())) {
        playSound();
        return true;
      }
      return false;
    },
    handleBackgroundCompletion(input) {
      if (!input.soundEnabled) return false;
      if (claimDoneChime(input.sessionIds, input.since, now(), getStorage())) {
        playSound();
        return true;
      }
      return false;
    },
    async handleAttentionRequest(request, options) {
      if (!shouldNotify()) return null;
      if (!claimExtensionAttentionNotification(request, notifiedRequestIds)) return null;
      return notify(options);
    },
    syncFavicon(awaiting, unreadSessionIds, hiddenFinishedSessionIds) {
      syncIcon({
        awaiting,
        unread: countFaviconUnread(unreadSessionIds, hiddenFinishedSessionIds),
      });
    },
  };
}
