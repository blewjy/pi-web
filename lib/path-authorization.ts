import fs from "node:fs";
import path from "node:path";
import { isWindowsAbsolutePath, toSlashPath } from "./paths";

export { isWindowsAbsolutePath } from "./paths";

// Allowed roots cache and additional roots registered outside persisted sessions
// (validated cwds, newly created worktrees, forked sessions). Stored on
// globalThis so Next.js hot-reload keeps them in sync across route bundles.
declare global {
  var __piAllowedRootsCache: { roots: Set<string>; expiresAt: number } | undefined;
  var __piAdditionalAllowedRoots: Set<string> | undefined;
}

const ALLOWED_ROOTS_TTL_MS = 5_000;

/**
 * Allowed roots are internal bookkeeping keys that are never displayed, so they
 * are stored slash-normalized for consistent Set membership. Correctness does
 * not depend on it — isPathWithinRoots() re-normalizes whatever it is given.
 */
export function normalizeSlashes(filePath: string): string {
  return toSlashPath(filePath);
}

function getAdditionalAllowedRoots(): Set<string> {
  if (!globalThis.__piAdditionalAllowedRoots) {
    globalThis.__piAdditionalAllowedRoots = new Set();
  }
  return globalThis.__piAdditionalAllowedRoots;
}

export function allowFileRoot(root: string): void {
  if (!root) return;
  const normalizedRoot = normalizeSlashes(root);
  getAdditionalAllowedRoots().add(normalizedRoot);
  globalThis.__piAllowedRootsCache?.roots.add(normalizedRoot);
}

export async function getAllowedFileRoots(): Promise<Set<string>> {
  const now = Date.now();
  const cached = globalThis.__piAllowedRootsCache;
  if (cached && cached.expiresAt > now) return cached.roots;

  // Dynamic import avoids a static cycle: session-reader -> worktree -> path-authorization.
  const { listAllSessions } = await import("./session-reader");
  const sessions = await listAllSessions();
  const roots = new Set<string>();
  for (const s of sessions) {
    if (s.cwd) roots.add(normalizeSlashes(s.cwd));
    // The project root (main repo shared by all worktrees) is browsable too —
    // the project dropdown lists it even when only worktrees have sessions.
    if (s.projectRoot) roots.add(normalizeSlashes(s.projectRoot));
  }

  for (const root of getAdditionalAllowedRoots()) roots.add(root);

  globalThis.__piAllowedRootsCache = { roots, expiresAt: now + ALLOWED_ROOTS_TTL_MS };
  return roots;
}

/**
 * Lexical containment check. Accepts either canonical form on both sides: it
 * re-resolves through path.win32/path.posix and case-folds on Windows, so
 * separator style and drive-letter case never decide the answer.
 */
export function isPathWithinRoots(target: string, roots: Set<string>): boolean {
  for (const root of roots) {
    if (isPathWithinRoot(target, root)) return true;
  }
  return false;
}

function isPathWithinRoot(target: string, root: string): boolean {
  const useWindowsRules = isWindowsAbsolutePath(target) || isWindowsAbsolutePath(root);
  const resolver = useWindowsRules ? path.win32 : path;
  const sep = useWindowsRules ? "\\" : path.sep;
  const normalized = resolver.resolve(target);
  const normalizedRoot = resolver.resolve(root);
  const comparable = useWindowsRules ? normalized.toLowerCase() : normalized;
  const comparableRoot = useWindowsRules ? normalizedRoot.toLowerCase() : normalizedRoot;
  const rootWithSep = comparableRoot.endsWith(sep) ? comparableRoot : comparableRoot + sep;
  return comparable === comparableRoot || comparable.startsWith(rootWithSep);
}

function resolveRealRoot(root: string): string | undefined {
  try {
    return fs.realpathSync(root);
  } catch {
    // Ignore stale roots derived from removed sessions or worktrees.
    return undefined;
  }
}

/** The roots after resolving symbolic links, for comparing canonical paths. */
export function resolveRealRoots(roots: Set<string>): Set<string> {
  const realRoots = new Set<string>();
  for (const root of roots) {
    const realRoot = resolveRealRoot(root);
    if (realRoot !== undefined) realRoots.add(realRoot);
  }
  return realRoots;
}

/**
 * Whether `target` has a `..` segment. Node's realpathSync collapses `..`
 * before it follows links, while the filesystem applies it after, so
 * `root/link/..` authorizes as `root` but opens the directory holding the
 * link's target, outside the roots (#748). A backslash separates segments only
 * in Windows paths; elsewhere it is part of a file name.
 */
export function hasParentDirectorySegment(target: string): boolean {
  const separator = process.platform === "win32" || isWindowsAbsolutePath(target) ? /[\\/]/ : "/";
  return target.split(separator).includes("..");
}

/**
 * Whether a Windows path carries an NTFS alternate data stream or attribute
 * selector (`:...`, such as `::$INDEX_ALLOCATION`, `:$I30:$INDEX_ALLOCATION`,
 * or `::$DATA`). On Windows NTFS, `fs.statSync` / `fs.lstatSync` /
 * `fs.realpathSync` resolve `<dir>::$INDEX_ALLOCATION` to `<dir>` while keeping
 * the suffix in the path, so string checks for `.git` or nested project roots
 * miss it. Outside Windows paths, `:` is a normal filename character.
 */
export function hasWindowsStreamSegment(target: string): boolean {
  if (process.platform !== "win32" && !isWindowsAbsolutePath(target)) return false;
  // Strip an optional extended-length/device prefix (`\\?\` or `\\.\`) and
  // leading drive specifier (`C:`), which is the only legal `:` on Windows.
  const withoutPrefix = target.replace(/^[\\/]{2}[?.][\\/]/, "");
  const afterDrive = /^[a-zA-Z]:/.test(withoutPrefix) ? withoutPrefix.slice(2) : withoutPrefix;
  return afterDrive.includes(":");
}

/**
 * Authorize an existing path against `roots`: rejects `..` traversal, Windows
 * NTFS alternate data streams, and symlinks that escape the allowed roots.
 */
export function isExistingPathWithinRoots(target: string, roots: Set<string>): boolean {
  if (hasParentDirectorySegment(target) || hasWindowsStreamSegment(target)) return false;
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(target);
  } catch {
    return false;
  }
  const matchesRealRoot = (root: string): boolean => {
    const realRoot = resolveRealRoot(root);
    return realRoot !== undefined && isPathWithinRoot(realTarget, realRoot);
  };
  // Same answer as resolving every root, with far fewer realpath calls: the roots
  // that hold the target lexically are tried first, and the first canonical match
  // ends the walk. The rest are still tried, since a link can land in another root.
  const remainingRoots: string[] = [];
  for (const root of roots) {
    if (!isPathWithinRoot(target, root)) remainingRoots.push(root);
    else if (matchesRealRoot(root)) return true;
  }
  return remainingRoots.some(matchesRealRoot);
}

/** Authorize an existing path against Pi Web's allowed file roots. */
export async function isExistingPathAllowed(target: string): Promise<boolean> {
  return isExistingPathWithinRoots(target, await getAllowedFileRoots());
}

/**
 * The answer that refuses a request's project folder: 400 without one, 403
 * when it is outside the folders Pi Web may read. Undefined when allowed.
 */
export async function cwdAccessRefusal(cwd: string | null | undefined): Promise<Response | undefined> {
  if (!cwd) return Response.json({ error: "cwd required" }, { status: 400 });
  if (!await isExistingPathAllowed(cwd)) return Response.json({ error: "Access denied" }, { status: 403 });
  return undefined;
}
