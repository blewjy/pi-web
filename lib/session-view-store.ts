// Deep Session View Store: owns bounded in-memory session snapshots (LRU + byte
// cap + TTL), hover/click prefetching with flight deduplication and navigation
// epoch gating, and snapshot reconciliation across server reads, upward paging,
// idle appends, optimistic bubble rollback, and unmount persistence.
//
// Constraints (deliberate):
// - Page-memory only. Never localStorage/IndexedDB/Service Worker, never sent
//   anywhere. Cleared by a full page reload by design.
// - Only *settled history* is cached: the confirmed message window, entry ids,
//   active leaf, pagination cursor, summary tree, and display stats. Never
//   streaming state, queued messages, run state, or SSE objects.

import type { AgentMessage } from "./types";

/** Longest a pick keeps the old session on screen while its view is read. */
export const SELECT_WAIT_MS = 200;
/** A row hovered this long is read ahead; moving across rows reads none. */
export const HOVER_PREFETCH_MS = 100;

const MAX_SESSIONS = 8;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const TTL_MS = 10 * 60_000;

export interface SessionViewSnapshot {
  sessionId: string;
  /** Opaque server revision the snapshot was validated against. */
  revision: string;
  messages: AgentMessage[];
  entryIds: string[];
  leafId: string | null;
  /** Oldest entry id currently loaded — the pagination cursor. */
  oldestEntryId: string | null;
  hasMore: boolean;
  /** Turns before `oldestEntryId` (the server's `turnsBefore`). */
  turnsBefore: number;
  /** Summary-format branch tree (no bodies) when the server sent one. */
  summaryTree?: unknown;
  thinkingLevel: string;
  model: { provider: string; modelId: string } | null;
  stats?: unknown;
  totalActiveMs?: number;
  /** Ids of history pages the user already paged in beyond the first window. */
  loadedEntryIds: string[];
  savedAt: number;
}

/** The fields of a `GET /api/sessions/[id]` reply a view snapshot keeps. */
export interface SessionViewRead {
  snapshotRevision?: string | null;
  treeFormat?: "summary";
  tree: unknown;
  leafId: string | null;
  context: {
    messages: AgentMessage[];
    entryIds?: string[];
    oldestEntryId: string | null;
    hasMore: boolean;
    turnsBefore?: number;
    thinkingLevel: string;
    model: { provider: string; modelId: string } | null;
  };
  stats?: unknown;
  totalActiveMs?: number;
}

/** What the currently mounted chat view holds when a server read returns. */
export interface ShownSessionView {
  revision: string | null;
  messages: AgentMessage[];
  entryIds: string[];
  oldestEntryId: string | null;
  hasMore: boolean;
  turnsBefore: number;
}

/** Fetch adapter seam: HTTP in production (`globalThis.fetch`), in-memory fake in tests. */
export type SessionViewFetchAdapter = (
  url: string,
) => Promise<{ ok: boolean; status?: number; json(): Promise<unknown> }>;

/** The read the chat makes when it opens a session; `force` also checks the file for appends. */
export function sessionViewReadUrl(sessionId: string, force = false): string {
  const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1", tree: "summary" });
  if (force) params.set("force", "1");
  return `/api/sessions/${encodeURIComponent(sessionId)}?${params}`;
}

/** The snapshot a read gives, or null for a read the store cannot validate later. */
export function snapshotOfSessionRead(
  sessionId: string,
  read: SessionViewRead,
): Omit<SessionViewSnapshot, "savedAt"> | null {
  if (read.treeFormat !== "summary" || !read.snapshotRevision) return null;
  const entryIds = read.context.entryIds ?? [];
  return {
    sessionId,
    revision: read.snapshotRevision,
    messages: read.context.messages,
    entryIds,
    leafId: read.leafId,
    oldestEntryId: read.context.oldestEntryId,
    hasMore: read.context.hasMore,
    turnsBefore: read.context.turnsBefore ?? 0,
    summaryTree: read.tree,
    thinkingLevel: read.context.thinkingLevel,
    model: read.context.model,
    stats: read.stats,
    totalActiveMs: read.totalActiveMs,
    loadedEntryIds: entryIds,
  };
}

/** True when a cached window still covers every entry the UI has loaded. */
export function snapshotCoversLoadedEntries(
  snapshot: SessionViewSnapshot,
  loadedEntryIds: string[],
): boolean {
  if (loadedEntryIds.length === 0) return true;
  const known = new Set([...snapshot.entryIds, ...snapshot.loadedEntryIds]);
  return loadedEntryIds.every((id) => known.has(id));
}

// A snapshot's size, measured once when it is stored: its messages are never
// mutated in place. Summing stored sizes avoids re-stringifying every cached
// session (up to 32 MB) on each store.
const snapshotSizes = new WeakMap<SessionViewSnapshot, number>();

function snapshotBytes(snapshot: SessionViewSnapshot): number {
  const known = snapshotSizes.get(snapshot);
  if (known !== undefined) return known;
  let bytes: number;
  try {
    bytes = JSON.stringify(snapshot).length;
  } catch {
    bytes = Number.MAX_SAFE_INTEGER;
  }
  snapshotSizes.set(snapshot, bytes);
  return bytes;
}

export interface SessionViewStoreOptions {
  fetch?: SessionViewFetchAdapter;
  now?: () => number;
}

export interface SessionViewStore {
  open(sessionId: string): SessionViewSnapshot | null;
  peek(sessionId: string): SessionViewSnapshot | null;
  put(snapshot: Omit<SessionViewSnapshot, "savedAt">): boolean;
  invalidate(sessionId: string): void;
  clear(): void;
  reconcileServerRead(
    sessionId: string,
    read: SessionViewRead,
    shown: ShownSessionView,
  ): { revisionUnchanged: boolean };
  recordPagedEntries(sessionId: string, addedEntryIds: readonly string[]): void;
  recordAppendedEntries(sessionId: string, addedEntryIds: readonly string[]): void;
  dropMessage(sessionId: string, message: AgentMessage): void;
  saveOutgoingView(snapshot: Omit<SessionViewSnapshot, "savedAt">): boolean;
  prefetch(sessionId: string): Promise<void>;
  prefetchOnHover(sessionId: string): void;
  cancelHoverPrefetch(): void;
  noteNavigation(): void;
  selectWhenReady(sessionId: string, select: () => void, maxWaitMs?: number): void;
  resetForTests(): void;
}

export function createSessionViewStore(options: SessionViewStoreOptions = {}): SessionViewStore {
  const snapshots = new Map<string, SessionViewSnapshot>();
  const flights = new Map<string, Promise<void>>();
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let navigationEpoch = 0;

  const now = options.now ?? (() => Date.now());
  const fetchAdapter = (): SessionViewFetchAdapter =>
    options.fetch ?? ((url) => globalThis.fetch(url));

  function evictToFit(): void {
    while (snapshots.size > MAX_SESSIONS) {
      const oldestKey = snapshots.keys().next().value;
      if (oldestKey === undefined) break;
      snapshots.delete(oldestKey);
    }
    let total = 0;
    for (const snapshot of snapshots.values()) total += snapshotBytes(snapshot);
    while (total > MAX_TOTAL_BYTES && snapshots.size > 0) {
      const oldestKey = snapshots.keys().next().value;
      if (oldestKey === undefined) break;
      const removed = snapshots.get(oldestKey);
      snapshots.delete(oldestKey);
      if (removed) total -= snapshotBytes(removed);
    }
  }

  function peek(sessionId: string): SessionViewSnapshot | null {
    const snapshot = snapshots.get(sessionId);
    if (!snapshot) return null;
    if (now() - snapshot.savedAt > TTL_MS) {
      snapshots.delete(sessionId);
      return null;
    }
    return snapshot;
  }

  function open(sessionId: string): SessionViewSnapshot | null {
    const snapshot = peek(sessionId);
    if (!snapshot) return null;
    snapshots.delete(sessionId);
    snapshots.set(sessionId, snapshot);
    return snapshot;
  }

  function put(snapshot: Omit<SessionViewSnapshot, "savedAt">): boolean {
    if (!snapshot.sessionId || !snapshot.revision) return false;
    snapshots.delete(snapshot.sessionId);
    const entry: SessionViewSnapshot = { ...snapshot, savedAt: now() };
    const bytes = snapshotBytes(entry);
    if (bytes > MAX_TOTAL_BYTES) return false;
    snapshots.set(entry.sessionId, entry);
    evictToFit();
    return snapshots.has(entry.sessionId);
  }

  function invalidate(sessionId: string): void {
    snapshots.delete(sessionId);
  }

  function clear(): void {
    snapshots.clear();
  }

  /**
   * Reconcile a fresh server read against what is already on screen: when the
   * disk revision matches and the screen already holds at least as many entries
   * (e.g. from upward paging), refresh the cached metadata/tree/stats while
   * keeping the wider loaded window intact. Otherwise cache the server read.
   */
  function reconcileServerRead(
    sessionId: string,
    read: SessionViewRead,
    shown: ShownSessionView,
  ): { revisionUnchanged: boolean } {
    const cached = open(sessionId);
    const revisionUnchanged = Boolean(
      read.snapshotRevision
      && shown.revision === read.snapshotRevision
      && shown.entryIds.length >= (read.context.entryIds ?? []).length,
    );
    if (revisionUnchanged) {
      put({
        sessionId,
        revision: read.snapshotRevision!,
        messages: shown.messages,
        entryIds: shown.entryIds,
        leafId: read.leafId,
        oldestEntryId: shown.oldestEntryId,
        hasMore: shown.hasMore,
        turnsBefore: shown.turnsBefore,
        summaryTree: read.treeFormat === "summary" ? read.tree : cached?.summaryTree,
        thinkingLevel: read.context.thinkingLevel,
        model: read.context.model,
        stats: read.stats,
        totalActiveMs: read.totalActiveMs,
        loadedEntryIds: shown.entryIds,
      });
    } else {
      const readSnapshot = snapshotOfSessionRead(sessionId, read);
      if (readSnapshot) put(readSnapshot);
    }
    return { revisionUnchanged };
  }

  /** Record older paged-in entry ids so unmount keeps the wider window. */
  function recordPagedEntries(sessionId: string, addedEntryIds: readonly string[]): void {
    if (addedEntryIds.length === 0) return;
    const snapshot = open(sessionId);
    if (!snapshot) return;
    put({ ...snapshot, loadedEntryIds: [...addedEntryIds, ...snapshot.loadedEntryIds] });
  }

  /** Record newly appended idle-read entry ids while keeping the old revision. */
  function recordAppendedEntries(sessionId: string, addedEntryIds: readonly string[]): void {
    if (addedEntryIds.length === 0) return;
    const snapshot = open(sessionId);
    if (!snapshot) return;
    put({ ...snapshot, loadedEntryIds: [...snapshot.loadedEntryIds, ...addedEntryIds] });
  }

  /** Remove an unconfirmed optimistic bubble from the cached view if present. */
  function dropMessage(sessionId: string, message: AgentMessage): void {
    const snapshot = open(sessionId);
    if (!snapshot || !snapshot.messages.includes(message)) return;
    put({ ...snapshot, messages: snapshot.messages.filter((item) => item !== message) });
  }

  /**
   * Persist the outgoing session's settled view on unmount/switch, only when
   * any existing cached snapshot still covers every loaded entry; otherwise
   * drop the stale snapshot.
   */
  function saveOutgoingView(snapshot: Omit<SessionViewSnapshot, "savedAt">): boolean {
    const existing = open(snapshot.sessionId);
    if (!existing || snapshotCoversLoadedEntries(existing, snapshot.entryIds)) {
      return put(snapshot);
    }
    invalidate(snapshot.sessionId);
    return false;
  }

  function prefetch(sessionId: string): Promise<void> {
    if (peek(sessionId)) return Promise.resolve();
    const inflight = flights.get(sessionId);
    if (inflight) return inflight;
    const flight = (async () => {
      try {
        const res = await fetchAdapter()(sessionViewReadUrl(sessionId));
        if (!res.ok) return;
        const snapshot = snapshotOfSessionRead(sessionId, (await res.json()) as SessionViewRead);
        // One stored meanwhile (the chat leaving this session) may hold a wider window.
        if (snapshot && !peek(sessionId)) put(snapshot);
      } catch {
        // The chat reads the session itself when it opens.
      }
    })();
    flights.set(sessionId, flight);
    void flight.finally(() => flights.delete(sessionId));
    return flight;
  }

  function prefetchOnHover(sessionId: string): void {
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => { void prefetch(sessionId); }, HOVER_PREFETCH_MS);
  }

  function cancelHoverPrefetch(): void {
    clearTimeout(hoverTimer);
  }

  function noteNavigation(): void {
    navigationEpoch++;
  }

  function selectWhenReady(sessionId: string, select: () => void, maxWaitMs = SELECT_WAIT_MS): void {
    const epoch = ++navigationEpoch;
    if (peek(sessionId)) {
      select();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, maxWaitMs); });
    void Promise.race([prefetch(sessionId), timeout]).then(() => {
      clearTimeout(timer);
      if (epoch === navigationEpoch) select();
    });
  }

  function resetForTests(): void {
    snapshots.clear();
    flights.clear();
    clearTimeout(hoverTimer);
    navigationEpoch = 0;
  }

  return {
    open,
    peek,
    put,
    invalidate,
    clear,
    reconcileServerRead,
    recordPagedEntries,
    recordAppendedEntries,
    dropMessage,
    saveOutgoingView,
    prefetch,
    prefetchOnHover,
    cancelHoverPrefetch,
    noteNavigation,
    selectWhenReady,
    resetForTests,
  };
}

declare global {
  var __piSessionViewStore: SessionViewStore | undefined;
}

/** Process-wide browser store, kept on globalThis across Next.js HMR reloads. */
export const sessionViewStore: SessionViewStore =
  globalThis.__piSessionViewStore ?? (globalThis.__piSessionViewStore = createSessionViewStore());
