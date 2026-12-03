// Deep Browser Navigation module: owns URL navigation parameters, per-tab
// sessionStorage memory, per-workspace localStorage memory, new-session
// project/worktree context, and atomic stale-cwd recovery transitions.

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getBrowserStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Last path segment of a project root, for "/" and "\\" paths alike. */
export function projectNameOf(root: string): string {
  const trimmed = root.replace(/[\\/]+$/, "");
  // "/" (or "\\", "//") is a filesystem root: show it as is.
  if (!trimmed) return root.charAt(0);
  const separator = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return trimmed.slice(separator + 1);
}

// ---------------------------------------------------------------------------
// Per-workspace "last open session" memory (localStorage)
// ---------------------------------------------------------------------------
/**
 * Per-workspace "last open session" memory.
 *
 * Switching to a workspace (project root or cwd) restores the session the user
 * had open there last, instead of landing on a blank new-session page. Without
 * this, every workspace switch required re-picking the session by hand.
 *
 * The workspace key is the server-provided project identity when known, so
 * Windows path variants and all worktrees of one repo share one memory slot.
 * Transient and legacy session objects fall back to projectRoot/cwd.
 *
 * Stored in localStorage; best-effort (silently ignored when unavailable).
 */

const WORKSPACE_STORAGE_KEY = "pi-web:last-open-by-workspace";

function readMap(storage: StorageLike): Record<string, string | undefined> {
  const raw = storage.getItem(WORKSPACE_STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, string | undefined>
      : {};
  } catch {
    return {};
  }
}

/** The remembered session id for a workspace, or null when none/stale. */
export function getLastOpenSession(
  workspaceKey: string,
  storage: StorageLike | null = getBrowserStorage(),
): string | null {
  if (!storage) return null;
  try {
    const id = readMap(storage)[workspaceKey];
    return typeof id === "string" && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

export function setLastOpenSession(
  workspaceKey: string,
  sessionId: string,
  storage: StorageLike | null = getBrowserStorage(),
): void {
  if (!storage) return;
  try {
    const map = readMap(storage);
    map[workspaceKey] = sessionId;
    storage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // storage unavailable — memory is best-effort
  }
}

export function clearLastOpen(
  workspaceKey: string,
  storage: StorageLike | null = getBrowserStorage(),
): void {
  if (!storage) return;
  try {
    const map = readMap(storage);
    if (!(workspaceKey in map)) return;
    delete map[workspaceKey];
    // Keep the store clean: drop the key entirely when nothing is remembered.
    if (Object.keys(map).length === 0) storage.removeItem(WORKSPACE_STORAGE_KEY);
    else storage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

/** Workspace identity for a session: resolved project root when known, else cwd. */
export function workspaceKeyOf(session: {
  cwd: string;
  projectRoot?: string | null;
  projectKey?: string | null;
}): string {
  return session.projectKey ?? session.projectRoot ?? session.cwd;
}

// ---------------------------------------------------------------------------
// Per-tab "open session" memory (sessionStorage)
// ---------------------------------------------------------------------------
/**
 * Per-tab "open session" memory.
 *
 * A browser tab remembers the session it showed last, so a reload restores
 * *this* tab's session instead of `pi-web:last-open-by-workspace` — the
 * workspace-wide memory that every tab of the browser profile shares and that
 * any other tab overwrites when it switches sessions.
 *
 * New session is a selection too: the tab stores the composer cwd so a reload
 * returns to the new-session UI instead of the previous chat. Deleting the
 * current session forgets that id so it cannot come back on refresh.
 *
 * sessionStorage is the only per-tab store the browser offers: it survives
 * reloads and in-app navigations and is never shared with other tabs. A tab
 * that was just opened starts empty and falls back to the workspace memory;
 * there is no stable cross-tab window identity to key a localStorage entry on.
 *
 * Stored in sessionStorage; best-effort (silently ignored when unavailable).
 * Legacy values are a bare session id; current values are a small JSON object.
 */

const TAB_STORAGE_KEY = "pi-web:tab-open-session";

export type TabOpen =
  | { kind: "session"; sessionId: string }
  | { kind: "new"; cwd: string };

function getTabBrowserStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function parseTabOpen(raw: string | null): TabOpen | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  if (raw.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const record = parsed as { kind?: unknown; sessionId?: unknown; cwd?: unknown };
      if (record.kind === "session" && typeof record.sessionId === "string" && record.sessionId) {
        return { kind: "session", sessionId: record.sessionId };
      }
      if (record.kind === "new" && typeof record.cwd === "string" && record.cwd.trim()) {
        return { kind: "new", cwd: record.cwd };
      }
      return null;
    } catch {
      return null;
    }
  }
  return { kind: "session", sessionId: raw };
}

function writeTabOpen(value: TabOpen, storage: StorageLike): void {
  storage.setItem(TAB_STORAGE_KEY, JSON.stringify(value));
}

/** What this tab showed last, or null when none is remembered. */
export function getTabOpen(
  storage: StorageLike | null = getTabBrowserStorage(),
): TabOpen | null {
  if (!storage) return null;
  try {
    return parseTabOpen(storage.getItem(TAB_STORAGE_KEY));
  } catch {
    return null;
  }
}

export function setTabOpenSession(
  sessionId: string,
  storage: StorageLike | null = getTabBrowserStorage(),
): void {
  if (!storage || !sessionId) return;
  try {
    writeTabOpen({ kind: "session", sessionId }, storage);
  } catch {
    // storage unavailable — memory is best-effort
  }
}

export function setTabOpenNewSession(
  cwd: string,
  storage: StorageLike | null = getTabBrowserStorage(),
): void {
  const trimmed = cwd.trim();
  if (!storage || !trimmed) return;
  try {
    writeTabOpen({ kind: "new", cwd: trimmed }, storage);
  } catch {
    // storage unavailable — memory is best-effort
  }
}

/**
 * Forget this tab's new-session composer when it points at `cwd`.
 *
 * A folder that no longer validates must not come back on the next reload:
 * `withTabOpen()` would put it back into `requestedCwd` from an address that
 * no longer carries `?cwd=` (#1879). Only a matching composer is cleared, so a
 * stale store cannot make this call forget a live one.
 */
export function clearTabOpenNewSession(
  cwd: string,
  storage: StorageLike | null = getTabBrowserStorage(),
): void {
  const trimmed = cwd.trim();
  if (!storage || !trimmed) return;
  try {
    const current = parseTabOpen(storage.getItem(TAB_STORAGE_KEY));
    if (current?.kind !== "new" || current.cwd !== trimmed) return;
    storage.removeItem(TAB_STORAGE_KEY);
  } catch {
    // storage unavailable — memory is best-effort
  }
}

/** Forget this tab's session when it matches `sessionId`. */
export function clearTabOpenSession(
  sessionId: string,
  storage: StorageLike | null = getTabBrowserStorage(),
): void {
  if (!storage || !sessionId) return;
  try {
    const current = parseTabOpen(storage.getItem(TAB_STORAGE_KEY));
    if (current?.kind !== "session" || current.sessionId !== sessionId) return;
    storage.removeItem(TAB_STORAGE_KEY);
  } catch {
    // storage unavailable — memory is best-effort
  }
}

// ---------------------------------------------------------------------------
// Initial URL navigation & per-tab overlay
// ---------------------------------------------------------------------------
export interface InitialNavigation {
  requestedCwd: string | null;
  sessionId: string | null;
  /** `sessionId` is this tab's memory (`withTabOpen`), not the URL's `?session=`. */
  sessionFromTab?: boolean;
  sidebarCollapsed: boolean;
}

export function getInitialNavigation(
  searchParams: Pick<URLSearchParams, "get">,
): InitialNavigation {
  const requestedCwd = searchParams.get("cwd")?.trim() || null;

  return {
    requestedCwd,
    sessionId: requestedCwd ? null : (searchParams.get("session") || null),
    sidebarCollapsed: searchParams.get("sidebar") === "collapsed",
  };
}

/**
 * The address's query without its `cwd` parameter, or `""` when nothing else
 * is left. Used when a folder failed to open: the address must stop naming a
 * folder that is gone, and the other parameters (`sidebar`, `theme`) are the
 * sidebar's memory rather than part of the failure (#1879).
 */
export function withoutCwdParameter(search: string): string {
  const params = new URLSearchParams(search);
  if (!params.has("cwd")) return search.replace(/^\?/, "");
  params.delete("cwd");
  return params.toString();
}

/**
 * Apply per-tab memory to a navigation snapshot that was taken from the URL
 * alone. Returns the same object when the URL already chose a cwd or session,
 * or when this tab has nothing stored.
 *
 * A remembered session fills `sessionId` and sets `sessionFromTab`. A
 * remembered new-session composer fills `requestedCwd` so reload shows that
 * UI instead of the previous chat.
 *
 * Call this after mount. Reading sessionStorage during the first client render
 * (including a `useState` initializer) makes SSR HTML diverge from the client
 * tree — sessionStorage is empty on the server — and React reports a
 * hydration text mismatch in the sidebar / placeholder.
 */
export function withTabOpen(
  navigation: InitialNavigation,
  tabOpen: TabOpen | null,
): InitialNavigation {
  if (navigation.requestedCwd || navigation.sessionId || !tabOpen) {
    return navigation;
  }
  if (tabOpen.kind === "session") {
    return { ...navigation, sessionId: tabOpen.sessionId, sessionFromTab: true };
  }
  return { ...navigation, requestedCwd: tabOpen.cwd };
}

/**
 * The session the URL's `?session=` asked for, or null (none, or one this tab
 * remembered). When that session is gone, nothing takes its place: the
 * project the sidebar then adopts does not restore its last open session, as
 * a project switch does, nor put that session in the URL (#1168). A gone
 * session that only this tab remembered falls back as a fresh tab does.
 */
export function linkedSessionId(navigation: InitialNavigation): string | null {
  return navigation.sessionFromTab ? null : navigation.sessionId;
}

// ---------------------------------------------------------------------------
// Atomic navigation transitions
// ---------------------------------------------------------------------------

/** Record an open session in both workspace memory and this tab's memory. */
export function rememberOpenSession(
  workspaceKey: string,
  sessionId: string,
  adapters?: { workspaceStorage?: StorageLike | null; tabStorage?: StorageLike | null },
): void {
  setLastOpenSession(workspaceKey, sessionId, adapters?.workspaceStorage);
  setTabOpenSession(sessionId, adapters?.tabStorage);
}

/**
 * Forget a folder that no longer exists (#1879): clears this tab's remembered
 * new-session composer for `cwd` and returns the replacement URL if `search`
 * carried `?cwd=`, or null when the address needs no change.
 */
export function rejectMissingCwd(
  cwd: string,
  location: { pathname: string; search: string },
  tabStorage?: StorageLike | null,
): string | null {
  clearTabOpenNewSession(cwd, tabStorage);
  const next = withoutCwdParameter(location.search);
  const current = location.search.replace(/^\?/, "");
  if (next === current) return null;
  return next ? `${location.pathname}?${next}` : location.pathname;
}

// ---------------------------------------------------------------------------
// New-session project & worktree context
// ---------------------------------------------------------------------------
/**
 * Where a new session starts, and what the bar above a fresh composer offers
 * to change it: the project and, at the top of a git checkout, its worktrees.
 * The sidebar owns the cwd and the project identity; it reports a
 * `NewSessionContext` for its cwd, and every move goes back through it
 * (`SessionSidebarControl`). Pure and client-safe, so the rules are testable
 * without a DOM.
 */

export interface WorktreeChoice {
  path: string;
  branch: string | null;
  isMain: boolean;
}

/** A project by its stable server key and its root (the `RecentProject` shape). */
export interface ProjectChoice {
  key: string;
  root: string;
  /** The display name the user gave it (a group menu's Rename…), shown in place of its path or folder name. */
  alias?: string;
}

/** Where a new session starts: the header "+", a group's "+", the composer's bar. */
export interface NewSessionTarget {
  cwd: string;
  /** The target's project identity, handed to the shell so it adopts that project. */
  projectKey?: string;
  /** Server-resolved root of that identity: installed before the cwd changes. */
  projectRoot?: string;
  /** The composer's bar: the fresh composer's draft and model picks move along. */
  carryComposer?: boolean;
}

/** How the shell starts a new session (`onNewSession`'s last argument). */
export interface NewSessionOptions {
  /** Move the fresh composer's draft and model picks to the new one instead of parking the draft. */
  carryComposer?: boolean;
}

/** What the sidebar reports for its cwd, for the bar above a fresh composer. */
export interface NewSessionContext {
  cwd: string;
  project: ProjectChoice;
  /**
   * The project's checkouts, only at the top of a git checkout (the files
   * tab's switcher rule): a subdirectory keeps its own identity. Else null.
   */
  worktrees: WorktreeChoice[] | null;
  /** The checkout of `cwd`, server-resolved: one of `worktrees` verbatim. */
  currentWorktreePath: string | null;
  /** Every project the sidebar knows, in its group order. */
  projects: readonly ProjectChoice[];
}

/**
 * What a project/worktree picker shows (components/ProjectWorktreePicker.tsx):
 * a context without its cwd, or no project yet (a sidebar with no cwd, whose
 * files tab still offers every project).
 */
export type ProjectWorktreeContext = Omit<NewSessionContext, "cwd" | "project"> & { project: ProjectChoice | null };

/** A move the shell made from the bar, kept until the sidebar reports its cwd. */
export interface NewSessionMove {
  cwd: string;
  project: ProjectChoice;
  /** The branch of a worktree the bar just created at `cwd`, which no report lists yet. */
  branch: string | null;
}

/**
 * The folder the sidebar's cwd gives a new session: the cwd itself, unless its
 * worktree listing found the folder gone (a removed worktree whose chat is
 * still open, #1875), where the project's root takes its place. A session
 * started in the gone folder would show no problem until its first prompt.
 */
export function newSessionCwdOf(cwd: string | null, missingCwd: string | null, projectRoot: string | null | undefined): string | null {
  return cwd !== null && cwd === missingCwd && projectRoot ? projectRoot : cwd;
}

/** The group's + and Open in new tab use the same directory and project identity. */
export function newSessionTargetForProject(
  project: { key: string; root: string; current: boolean },
  selectedCwd: string | null,
): NewSessionTarget {
  return {
    cwd: project.current && selectedCwd ? selectedCwd : project.root,
    projectKey: project.key,
    projectRoot: project.root,
  };
}

/**
 * The context for the composer's cwd. The sidebar reports after the commit
 * that moved it, so for one render the report can still be the previous
 * cwd's: a sibling worktree keeps the project and its list, any other folder
 * gets a known project of that root (or one of its own) and no worktree list
 * until the sidebar has fetched it. The bar's own `move` names the project
 * at once: a checkout of the reported project the list lacks (a worktree just
 * created) joins that list, so the bar is right from its first frame.
 */
export function contextForCwd(
  context: NewSessionContext | null,
  cwd: string,
  move: NewSessionMove | null = null,
): NewSessionContext {
  if (context?.cwd === cwd) return context;
  if (context?.worktrees?.some((worktree) => worktree.path === cwd)) {
    return { ...context, cwd, currentWorktreePath: cwd };
  }
  const moved = move?.cwd === cwd ? move : null;
  if (moved && context?.worktrees && context.project.key === moved.project.key) {
    return {
      ...context,
      cwd,
      worktrees: [...context.worktrees, { path: cwd, branch: moved.branch, isMain: false }],
      currentWorktreePath: cwd,
    };
  }
  const projects = context?.projects ?? [];
  const project = moved?.project ?? projects.find((choice) => choice.root === cwd) ?? { key: cwd, root: cwd };
  // A move names its project by key and root: its display name is the list's.
  const alias = project.alias ?? projects.find((choice) => choice.key === project.key)?.alias;
  return {
    cwd,
    project: alias === undefined ? project : { ...project, alias },
    worktrees: null,
    currentWorktreePath: null,
    projects,
  };
}

/** The sidebar's listing of its cwd (`GET /api/worktrees?cwd=`), as `projectForCwd()` reads it. */
export interface WorktreeListing {
  forCwd: string;
  projectRoot: string;
  projectKey: string;
  isTopLevel: boolean;
  worktrees: readonly { path: string }[];
}

/**
 * The project of a sidebar cwd, from what the sidebar knows: a folder it just
 * validated, its worktree listing, then the session list. The listing can be
 * the previous cwd's for a commit after a move; its checkouts belong to its
 * project only at the top of a checkout. A subdirectory's listing names the
 * repository's checkouts under the subdirectory's own identity, so taking
 * them would give a session of the repository root that subdirectory's key,
 * and the shell would close it as a project switch (#1289).
 */
export function projectForCwd(
  cwd: string,
  known: {
    validated: { cwd: string; root: string; key: string } | null;
    listing: WorktreeListing | null;
    sessions: readonly { cwd: string; projectRoot?: string | null; projectKey?: string | null }[];
  },
): ProjectChoice {
  const { validated, listing, sessions } = known;
  // /api/cwd/validate resolves identity before a custom path becomes active,
  // preventing one render with a raw path key from looking like a switch.
  if (validated?.cwd === cwd) return { root: validated.root, key: validated.key };
  if (listing?.forCwd === cwd) return { root: listing.projectRoot, key: listing.projectKey };
  // Any path in a checkout's worktree list belongs to that project — covers
  // worktrees without sessions, so switching to them keeps the row mounted.
  if (listing?.isTopLevel && listing.worktrees.some((worktree) => worktree.path === cwd)) {
    return { root: listing.projectRoot, key: listing.projectKey };
  }
  const match = sessions.find((session) => (
    session.cwd === cwd || (session.projectRoot ?? session.cwd) === cwd
  ));
  return match
    ? { root: match.projectRoot ?? match.cwd, key: workspaceKeyOf(match) }
    : { root: cwd, key: cwd };
}

/** A picker's project list: the current project first when the list does not have it (a folder just opened). */
export function projectChoices(context: ProjectWorktreeContext): ProjectChoice[] {
  const current = context.project;
  return !current || context.projects.some((project) => project.key === current.key)
    ? [...context.projects]
    : [current, ...context.projects];
}

/** `choice` as a picker takes it: its key and root, and the display name `names` holds for its key. */
export function withProjectAlias(choice: ProjectChoice, names: Readonly<Record<string, string>> | undefined): ProjectChoice {
  const { key, root } = choice;
  const alias = names && Object.hasOwn(names, key) ? names[key] : undefined;
  return alias === undefined ? { key, root } : { key, root, alias };
}

/** `first` in order, then whatever of `more` it does not list yet (by key), each with its display name from `names`. */
export function mergeProjectChoices(
  first: readonly ProjectChoice[],
  more: readonly ProjectChoice[],
  names?: Readonly<Record<string, string>>,
): ProjectChoice[] {
  const seen = new Set<string>();
  const merged: ProjectChoice[] = [];
  for (const choice of [...first, ...more]) {
    if (seen.has(choice.key)) continue;
    seen.add(choice.key);
    merged.push(withProjectAlias(choice, names));
  }
  return merged;
}

function parentFolderName(root: string): string | null {
  const trimmed = root.replace(/[\\/]+$/, "");
  const separator = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return separator > 0 ? projectNameOf(trimmed.slice(0, separator)) : null;
}

/**
 * Each choice's folder name, and its parent folder's name as a note only
 * where two choices share a name: a full path would be cut at its tail, the
 * part that tells them apart. A project the user named shows that name alone:
 * the path tooltip tells it apart.
 */
export function describeProjectChoices(choices: readonly ProjectChoice[]): Array<{ choice: ProjectChoice; name: string; note: string | null }> {
  const named = choices.map((choice) => ({ choice, name: choice.alias ?? projectNameOf(choice.root) }));
  const counts = new Map<string, number>();
  for (const { name } of named) counts.set(name, (counts.get(name) ?? 0) + 1);
  return named.map(({ choice, name }) => ({
    choice,
    name,
    note: choice.alias === undefined && (counts.get(name) ?? 0) > 1 ? parentFolderName(choice.root) : null,
  }));
}

/** The checkout a picker shows: `currentWorktreePath`'s, else the main one. */
export function currentWorktreeOf(context: ProjectWorktreeContext): WorktreeChoice | null {
  const worktrees = context.worktrees ?? [];
  return worktrees.find((worktree) => worktree.path === context.currentWorktreePath)
    ?? worktrees.find((worktree) => worktree.isMain)
    ?? null;
}

/**
 * Equal for contexts that show the same: the sidebar rebuilds its context on
 * every session-list refresh and running poll, and reports it only when this
 * changes.
 */
export function newSessionContextKey(context: NewSessionContext | null): string {
  if (!context) return "";
  return JSON.stringify([
    context.cwd,
    context.project.key,
    context.project.root,
    context.project.alias ?? null,
    context.currentWorktreePath,
    context.worktrees?.map((worktree) => [worktree.path, worktree.branch, worktree.isMain]) ?? null,
    context.projects.map((project) => [project.key, project.root, project.alias ?? null]),
  ]);
}
