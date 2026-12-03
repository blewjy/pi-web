import { createHmac, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { CONFIG_DIR_NAME, type McpExposure } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import type { McpConfigFileProblem, McpOverrideKey } from "./api-types";
import { writeFileExactModeAtomicSync } from "./atomic-file";
import { errorCode, errorMessage } from "./errors";
import { isRecord } from "./is-record";
import { serializeByKey } from "./key-serializer";
import { hasParentDirectorySegment, isPathWithinRoots, resolveRealRoots } from "./path-authorization";

// Deep MCP Config Store: owns mcp.json path resolution, safe reading, UTF-8 BOM
// handling, secret-scrubbed JSON parsing, override rules, canonical entry keys,
// and atomic locked editing. Sits below mcp-host, mcp-config-read, and routes
// with no cycles.

// ---------------------------------------------------------------------------
// Canonical config keys
// ---------------------------------------------------------------------------
// How an `mcp.json` entry is identified across the modules that compare
// entries: the MCP host (`lib/mcp-host.ts`) diffs what it registered against
// the files, and Settings › MCP (`lib/mcp-config-read.ts`) lists entries with
// the key their last known status (`lib/mcp-status.ts`) was recorded under.
// The host writes those statuses too, and `mcp-config-read` already imports
// the host's module chain, so both live here rather than in either of them.

/**
 * How deep `canonicalJson()` follows arrays and objects. Real entries are a
 * few levels deep; the entries hashed include an untrusted repository's
 * `.pi/mcp.json`, which `JSON.parse` accepts hundreds of thousands of levels
 * deep, and one recursion per level would overflow the stack at a few
 * thousand.
 */
export const MCP_CONFIG_KEY_MAX_DEPTH = 64;

/** What stands for an array or object below the depth limit: not JSON, so no value prints as it. */
const TOO_DEEP = "<too deep>";

/**
 * JSON with sorted keys, so an entry compares equal however its file orders it.
 * Total: past `MCP_CONFIG_KEY_MAX_DEPTH` levels an array or object prints as a
 * fixed marker instead of being followed. The result only has to be the same
 * for the same value, so two entries that differ only that deep compare equal.
 */
export function canonicalJson(value: unknown, depth = 0): string {
  if (Array.isArray(value) || isRecord(value)) {
    if (depth >= MCP_CONFIG_KEY_MAX_DEPTH) return TOO_DEEP;
    if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item, depth + 1)).join(",")}]`;
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], depth + 1)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// One key per server process: hot reload re-evaluates this module, globalThis keeps it.
const CONFIG_KEY_SECRET: symbol = Symbol.for("pi-web:mcp-config-key-secret");

/**
 * What identifies an entry's content, so a status recorded for it can be
 * dropped once the entry changes: an HMAC of its canonical JSON (sorted keys)
 * under a key this process picked at random. Never the JSON itself, which
 * would carry every literal env and header value to the browser, and not a
 * plain hash either, which a weak password in an otherwise visible entry
 * would not survive. Stable for the life of the process, like the statuses
 * it is compared with.
 */
export function mcpConfigKey(value: unknown): string {
  const store = globalThis as Record<symbol, Buffer | undefined>;
  const secret = (store[CONFIG_KEY_SECRET] ??= randomBytes(32));
  return createHmac("sha256", secret).update(canonicalJson(value)).digest("base64url");
}

/**
 * The key of an `mcp.json` entry as pi loads it: the validator's copy when it
 * accepts the entry (`validated`, the return of `validateMcpServerConfig()`),
 * else the entry as written. The copy has the exposure aliases resolved
 * (`codemode-deferred` reads `codemode`), and it is what `loadMcpConfig()`
 * hands the MCP host, so the host and Settings key an entry alike.
 */
export function mcpEntryConfigKey(value: unknown, validated: unknown): string {
  return mcpConfigKey(isRecord(validated) ? validated : value);
}

// ---------------------------------------------------------------------------
// Project overrides of global servers
// ---------------------------------------------------------------------------
// Project overrides of global MCP servers (pi 1.0.1): a project `.pi/mcp.json`
// entry without `command`, `url` or `type` changes only `enabled`, `exposure`
// and `toolExposure` of the global server of its name. The rules of the SDK's
// `loadMcpConfig()` and `updateMcpServerConfig()`, for the listing
// (`lib/mcp-config-read.ts`), the writer (`lib/mcp-config-file.ts`) and the
// MCP host (`lib/mcp-host.ts`), which may not import the listing.

/** What a project override may set (the SDK's module-private `OVERRIDE_KEYS`), in its order. */
export const MCP_OVERRIDE_KEYS: readonly McpOverrideKey[] = ["enabled", "exposure", "toolExposure"];

/**
 * Whether an entry overrides the global server of its name instead of
 * defining a server: the SDK's `isOverride()`, an object without `command`,
 * `url` or `type`. `loadMcpConfig()` reads one so only in a project file.
 */
export function isMcpOverrideEntry(value: unknown): boolean {
  return isRecord(value) && value.command === undefined && value.url === undefined && value.type === undefined;
}

/**
 * Why `loadMcpConfig()` skips a project override, in its words (less the
 * file's path, as the validator's): no global server of its name that loads,
 * or a key it may not set. Undefined when the override applies, once the
 * global entry with its keys passes the validator.
 */
export function mcpOverrideRefusal(name: string, value: Record<string, unknown>, hasBase: boolean): string | undefined {
  if (!hasBase) return `server "${name}" needs "command" or "url", or a global server to override`;
  const extra = Object.keys(value).some((key) => !(MCP_OVERRIDE_KEYS as readonly string[]).includes(key));
  return extra ? `server "${name}": an override can only set ${MCP_OVERRIDE_KEYS.join(", ")}` : undefined;
}

// ---------------------------------------------------------------------------
// Scrubbed JSON parse errors
// ---------------------------------------------------------------------------
// What `JSON.parse` said about an `mcp.json`, without the source text it
// quotes. Settings › MCP shows a file's parse error (`lib/mcp-config-read.ts`),
// the writer refuses with it (`lib/mcp-config-file.ts`), and the MCP host logs
// what the SDK's `loadMcpConfig()` reports (`lib/mcp-host.ts`). The host cannot
// import `mcp-config-read`, whose module chain leads back to it, so the rule
// lives here, with no imports.

// V8's message for an unexpected token quotes the source around it instead of
// giving a position: the whole text when it is shorter than 21 characters,
// else up to 10 characters on either side, with `...` where it was cut.
const UNEXPECTED_TOKEN = /^Unexpected token '([\s\S])', ([\s\S]*) is not valid JSON$/;
const TOKEN_CONTEXT = 10;

/** Where V8's quoted context puts the unexpected token in `text`, or undefined when it cannot be told. */
function unexpectedTokenPosition(text: string, token: string, quoted: string): number | undefined {
  const cutBefore = quoted.startsWith('..."');
  const cutAfter = quoted.endsWith('"...');
  const inner = quoted.slice(cutBefore ? 3 : 0, cutAfter ? -3 : undefined);
  if (inner.length < 2 || !inner.startsWith('"') || !inner.endsWith('"')) return undefined;
  // The whole text: V8 says nothing about where in it.
  if (!cutBefore && !cutAfter) return undefined;
  const context = inner.slice(1, -1);
  let position: number;
  if (!cutBefore) {
    if (!text.startsWith(context)) return undefined;
    position = context.length - TOKEN_CONTEXT;
  } else if (!cutAfter) {
    if (!text.endsWith(context)) return undefined;
    position = text.length - context.length + TOKEN_CONTEXT;
  } else {
    position = text.indexOf(context);
    while (position >= 0 && text[position + TOKEN_CONTEXT] !== token) position = text.indexOf(context, position + 1);
    if (position < 0) return undefined;
    position += TOKEN_CONTEXT;
  }
  return text[position] === token ? position : undefined;
}

/** `at position 62 (line 5 column 7)`, as V8 words the messages that give one. */
function describePosition(text: string, position: number): string {
  const before = text.slice(0, position);
  const line = before.split("\n").length;
  const column = position - before.lastIndexOf("\n");
  return `at position ${position} (line ${line} column ${column})`;
}

/**
 * The parser's message without the source text it quotes. For an unexpected
 * token V8 quotes up to twenty characters around it (`Unexpected token ''',
 * ..."B_TOKEN": 'ghp_abcde"... is not valid JSON`), and that text is often a
 * literal secret — a single-quoted value is the usual mistake. The message
 * keeps the token only when it is punctuation, never a letter or a digit of
 * a value, and gives the position the quote stood for. Messages that already
 * give a position quote nothing and are kept.
 */
export function jsonErrorMessage(error: unknown, text: string): string {
  const message = errorMessage(error);
  if (!message.includes('"')) return message;
  const match = UNEXPECTED_TOKEN.exec(message);
  if (!match) return "Not valid JSON";
  const [, token, quoted] = match;
  const code = token.charCodeAt(0);
  const shown = /[\p{L}\p{N}]/u.test(token)
    ? ""
    : /[\p{P}\p{S}]/u.test(token)
      ? ` '${token}'`
      : ` U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
  const position = unexpectedTokenPosition(text, token, quoted);
  return `Unexpected token${shown} in JSON${position === undefined ? "" : ` ${describePosition(text, position)}`}`;
}

/** How V8 ends a parse error that quotes the source (`... is not valid JSON`). */
const QUOTES_SOURCE = /is not valid JSON$/;

/**
 * One of `loadMcpConfig().errors`, safe to log. The SDK words a file it
 * cannot parse as `${path}: ${error.message}`, and V8's message for an
 * unexpected token quotes up to twenty characters around it, often part of a
 * literal secret; such a message is reworded by `jsonErrorMessage()`, keeping
 * the path. Everything else is kept as it is: the validator's messages name
 * servers and fields, never values, and a read error names the path and errno.
 * `paths` are the files the SDK read, which prefix its messages.
 */
export function scrubMcpLoadError(message: string, paths: readonly string[]): string {
  const prefix = paths.map((path) => `${path}: `).find((candidate) => message.startsWith(candidate)) ?? "";
  const rest = message.slice(prefix.length);
  return QUOTES_SOURCE.test(rest) ? `${prefix}${jsonErrorMessage(rest, "")}` : message;
}

// ---------------------------------------------------------------------------
// Safe mcp.json location, reading, BOM stripping, and parsing
// ---------------------------------------------------------------------------

export function globalMcpConfigPath(agentDir: string): string {
  return join(agentDir, "mcp.json");
}

export function projectMcpConfigPath(cwd: string): string {
  return join(cwd, CONFIG_DIR_NAME, "mcp.json");
}

/** The largest project file that is parsed; it comes from a repository nobody may have trusted. */
export const PROJECT_MCP_CONFIG_MAX_BYTES = 1024 * 1024;
/**
 * The most servers a project file may declare to be listed. A repository's
 * file of 1 MiB holds tens of thousands of names, each of which would be
 * validated, hashed and sent to the panel (tens of megabytes) and to the trust
 * dialog; past this the file is reported as a problem instead, as one over
 * 1 MiB is.
 */
export const MCP_PROJECT_MAX_SERVERS = 200;

/** Windows defines neither flag; it has no FIFOs, and the real-path check still refuses a link that leads outside. */
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0);

/** Drop a leading UTF-8 BOM, matching the SDK's loadMcpConfig() and editMcpServers(). */
export function stripUtf8Bom(text: string): string {
  return text.replace(/^\uFEFF/, "");
}

export type McpConfigJsonParseResult =
  | { ok: true; document: Record<string, unknown>; text: string }
  | { ok: false; reason: "unparsable" | "invalid-shape"; error: string };

/**
 * Parse an mcp.json file's text once: strips a leading UTF-8 BOM, scrubs any
 * syntax error so secrets are never quoted, and verifies that the root is an
 * object whose `mcpServers` (when present) is also an object.
 */
export function parseMcpConfigJson(rawText: string): McpConfigJsonParseResult {
  const text = stripUtf8Bom(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { ok: false, reason: "unparsable", error: jsonErrorMessage(error, text) };
  }
  if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
    return { ok: false, reason: "invalid-shape", error: 'expected an object with an "mcpServers" object' };
  }
  return { ok: true, document: parsed, text };
}

/** What reading a resolved path gave: the text and the file's permission bits, or why it was not read. */
export type ResolvedConfigFileRead =
  | { ok: true; text: string; mode: number }
  | { ok: false; reason: Extract<McpConfigFileProblem["reason"], "not-a-file" | "too-large" | "unreadable">; error: string; code?: string };

/**
 * Read the file at `realPath`, which has no link left in it: opened once
 * without following a link swapped in since and without blocking on a FIFO,
 * then checked through what was opened. A FIFO or a device is never read.
 */
export function readResolvedConfigFile(realPath: string, maxBytes: number | undefined): ResolvedConfigFileRead {
  let fd: number | undefined;
  try {
    fd = openSync(realPath, OPEN_FLAGS);
    const stats = fstatSync(fd);
    const mode = stats.mode & 0o777;
    if (!stats.isFile()) return { ok: false, reason: "not-a-file", error: "not a regular file" };
    if (maxBytes === undefined) return { ok: true, text: readFileSync(fd, "utf8"), mode };
    if (stats.size > maxBytes) return { ok: false, reason: "too-large", error: `larger than ${maxBytes} bytes` };
    // One byte past the limit: a file still growing past it is not parsed.
    const limit = maxBytes + 1;
    const chunks: Buffer[] = [];
    let length = 0;
    while (length < limit) {
      const chunk = Buffer.alloc(Math.min(limit - length, 64 * 1024));
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      chunks.push(chunk.subarray(0, read));
      length += read;
    }
    if (length > maxBytes) return { ok: false, reason: "too-large", error: `larger than ${maxBytes} bytes` };
    return { ok: true, text: Buffer.concat(chunks, length).toString("utf8"), mode };
  } catch (error) {
    const code = errorCode(error);
    return { ok: false, reason: "unreadable", error: errorMessage(error), ...(code ? { code } : {}) };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Where a project's `.pi/mcp.json` leads under the link rule, before anything is read from it. */
export type ProjectMcpConfigLocation =
  | { kind: "found"; path: string; realPath: string }
  | { kind: "missing"; path: string }
  | {
      kind: "refused";
      path: string;
      /** Where the link leads, when it leads somewhere. */
      realPath?: string;
      reason: Extract<McpConfigFileProblem["reason"], "link-dangling" | "link-outside" | "unreadable">;
      error: string;
    };

function isSymbolicLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * The project file under the link rule: its real path, a link in the file or
 * in `.pi/` above it included, must be inside `allowedRoots`, and a dangling
 * link is refused rather than taken for a missing file.
 */
export function locateProjectMcpConfig(cwd: string, allowedRoots: Set<string>): ProjectMcpConfigLocation {
  const path = projectMcpConfigPath(cwd);
  if (hasParentDirectorySegment(path)) return { kind: "refused", path, reason: "unreadable", error: "the path has a .. segment" };
  let realPath: string;
  try {
    realPath = realpathSync(path);
  } catch (error) {
    if (isSymbolicLink(path)) return { kind: "refused", path, reason: "link-dangling", error: "a symbolic link to nothing" };
    if (errorCode(error) !== "ENOENT") return { kind: "refused", path, reason: "unreadable", error: errorMessage(error) };
    return { kind: "missing", path };
  }
  if (!isPathWithinRoots(realPath, resolveRealRoots(allowedRoots))) {
    return { kind: "refused", path, realPath, reason: "link-outside", error: "a symbolic link outside the folders Pi Web may read" };
  }
  return { kind: "found", path, realPath };
}

/**
 * Where a project file that does not exist yet would be created, under the
 * same rule: inside the real `.pi/` folder when there is one, which must
 * resolve inside `allowedRoots` (a dangling `.pi` link is refused), else in a
 * `.pi/` the writer creates in the project folder's real path.
 */
export function projectMcpConfigCreatePath(
  cwd: string,
  allowedRoots: Set<string>,
): { ok: true; realPath: string } | { ok: false; reason: "link-dangling" | "link-outside" | "unreadable"; error: string } {
  const dir = join(cwd, CONFIG_DIR_NAME);
  if (hasParentDirectorySegment(dir)) return { ok: false, reason: "unreadable", error: "the path has a .. segment" };
  let realDir: string;
  try {
    realDir = realpathSync(dir);
  } catch (error) {
    if (isSymbolicLink(dir)) return { ok: false, reason: "link-dangling", error: "a symbolic link to nothing" };
    if (errorCode(error) !== "ENOENT") return { ok: false, reason: "unreadable", error: errorMessage(error) };
    try {
      realDir = join(realpathSync(cwd), CONFIG_DIR_NAME);
    } catch (cwdError) {
      return { ok: false, reason: "unreadable", error: errorMessage(cwdError) };
    }
  }
  if (!isPathWithinRoots(realDir, resolveRealRoots(allowedRoots))) {
    return { ok: false, reason: "link-outside", error: "a symbolic link outside the folders Pi Web may read" };
  }
  return { ok: true, realPath: join(realDir, "mcp.json") };
}

/**
 * Raw `mcpServers` entries from an untrusted project's `.pi/mcp.json`, read
 * through the same bounded, no-follow, BOM-stripping store path as Settings
 * and the writer. Returns `[]` when missing, outside `cwd`, oversized, or
 * invalid JSON.
 */
export function readUntrustedProjectMcpEntries(cwd: string): [name: string, value: unknown][] {
  const location = locateProjectMcpConfig(cwd, new Set([cwd]));
  if (location.kind !== "found") return [];
  const read = readResolvedConfigFile(location.realPath, PROJECT_MCP_CONFIG_MAX_BYTES);
  if (!read.ok) return [];
  const parsed = parseMcpConfigJson(read.text);
  if (!parsed.ok || !isRecord(parsed.document.mcpServers)) return [];
  return Object.entries(parsed.document.mcpServers);
}

// ---------------------------------------------------------------------------
// Atomic locked mcp.json editing
// ---------------------------------------------------------------------------
// Pi Web's `mcp.json` writer (ADR 0006, "Writes"). The SDK's editors
// (`dist/extensions/mcp/config.js` add/update/removeMcpServerConfig, which the
// internals adapter loads) are the semantics this mirrors byte for byte: the
// file is parsed, the edit applied to the parsed object, and the whole document
// written back with the indentation of its first indented line ("  " when
// none) and always a trailing newline; `enabled: true` and `exposure:
// "codemode"` delete their key (except in a project override, which keeps
// them), and every key Pi Web does not know is kept.
// What the SDK lacks and this adds: a lock (proper-lockfile, plus an
// in-process queue so Pi Web's own writes never wait on each other's lock), an
// atomic write (a temporary file in the real directory, renamed over the real
// path, so a symbolic link stays a link), the mode (0600 for the global file,
// which may hold literal secrets; the project file, often committed, keeps
// its mode, 0644 when new), and a typed refusal that leaves a file it cannot
// parse untouched. The pi CLI writes without a lock, so the lock serializes
// Pi Web's writers only. `lib/mcp-config-file.test.mjs` pins the bytes against
// the SDK's own editors.

/** Which file to write: the global `mcp.json`, or a project's `.pi/mcp.json` under the link rule. */
export type McpConfigFileTarget =
  | { scope: "global"; agentDir: string }
  | { scope: "project"; cwd: string; allowedRoots: Set<string> };

/** The SDK's server patch: `enabled: true` and `exposure: "codemode"` remove their key, except in a project override. */
export interface McpServerConfigPatch {
  enabled?: boolean;
  exposure?: McpExposure;
}

export type McpConfigWriteReason =
  /** The file is not JSON; it was left as it is. */
  | "unparsable"
  /** Not an object with an `mcpServers` object; left as it is. */
  | "invalid-shape"
  /** The file does not define the server (anymore). */
  | "server-missing"
  /** The file already defines a server of that name. */
  | "name-taken"
  /** A project file that is a symbolic link to nothing. */
  | "link-dangling"
  /** A project file whose real path is outside the folders Pi Web may read. */
  | "link-outside"
  /** Not a regular file. */
  | "not-a-file"
  /** A project file larger than 1 MiB. */
  | "too-large"
  /** Another process held the lock for longer than the writer waits. */
  | "locked"
  | "unreadable";

const WRITE_ERROR_BRAND: unique symbol = Symbol.for("pi-web:mcp-config-write-error");

/** A refused write: nothing was written. `path` is the configured path, as the panel shows it. */
export class McpConfigWriteError extends Error {
  readonly [WRITE_ERROR_BRAND] = true;
  readonly reason: McpConfigWriteReason;
  readonly path: string;
  readonly serverName?: string;

  constructor(reason: McpConfigWriteReason, path: string, message: string, serverName?: string) {
    super(message);
    this.name = "McpConfigWriteError";
    this.reason = reason;
    this.path = path;
    if (serverName !== undefined) this.serverName = serverName;
  }
}

/** Tells a refused write by its brand, so a second copy of this module (hot reload, a test loader) still counts. */
export function isMcpConfigWriteError(error: unknown): error is McpConfigWriteError {
  return typeof error === "object" && error !== null && (error as Record<symbol, unknown>)[WRITE_ERROR_BRAND] === true;
}

// ---------------------------------------------------------------------------
// The SDK's edit semantics, on a parsed document
// ---------------------------------------------------------------------------

/**
 * The entry a file defines under `name`: an own property only, so a server
 * named `__proto__` (or `constructor`) is never read off Object.prototype and
 * a patch can never write to it.
 */
export function ownServerEntry(servers: Record<string, unknown> | undefined, name: string): unknown {
  return servers !== undefined && Object.hasOwn(servers, name) ? servers[name] : undefined;
}

/** Sets an own enumerable property, as JSON.parse does, so `__proto__` is a key like any other. */
function defineEntry(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * The SDK's `updateMcpServerConfig()` patch on one entry, in place: `enabled:
 * true` deletes the key and `false` sets it, `exposure: "codemode"` deletes
 * the key and any other sets it. An override (`isMcpOverrideEntry()`) keeps
 * the defaults written, since they replace the global server's values.
 * Returns whether the entry changed; one that already says what the patch
 * says is left alone, so its file is not rewritten.
 */
export function patchMcpServerEntry(entry: Record<string, unknown>, patch: McpServerConfigPatch): boolean {
  const keepDefaults = isMcpOverrideEntry(entry);
  let changed = false;
  if (patch.enabled !== undefined) {
    if (patch.enabled && !keepDefaults) {
      if (Object.hasOwn(entry, "enabled")) {
        delete entry.enabled;
        changed = true;
      }
    } else if (entry.enabled !== patch.enabled) {
      defineEntry(entry, "enabled", patch.enabled);
      changed = true;
    }
  }
  if (patch.exposure !== undefined) {
    if (patch.exposure === "codemode" && !keepDefaults) {
      if (Object.hasOwn(entry, "exposure")) {
        delete entry.exposure;
        changed = true;
      }
    } else if (entry.exposure !== patch.exposure) {
      defineEntry(entry, "exposure", patch.exposure);
      changed = true;
    }
  }
  return changed;
}

/**
 * Puts `entry` under `name` in the document's `mcpServers`, creating that
 * object when the file has none, as the SDK's `addMcpServerConfig()` does
 * (appended last), or at `index` among the entries, where a removal took it
 * from. The object is rebuilt in place, so its position in the file stays.
 */
export function insertMcpServerEntry(
  document: Record<string, unknown>,
  name: string,
  entry: unknown,
  index?: number,
): void {
  const servers = isRecord(document.mcpServers) ? document.mcpServers : undefined;
  if (!servers) {
    defineEntry(document, "mcpServers", Object.defineProperty({}, name, { value: entry, enumerable: true, writable: true, configurable: true }));
    return;
  }
  const entries = Object.entries(servers);
  if (index === undefined || index >= entries.length) {
    defineEntry(servers, name, entry);
    return;
  }
  entries.splice(Math.max(0, index), 0, [name, entry]);
  for (const key of Object.keys(servers)) delete servers[key];
  for (const [key, value] of entries) defineEntry(servers, key, value);
}

/** The SDK's output for a document read from `originalText`: its first indentation, then a newline. */
export function serializeMcpConfig(document: Record<string, unknown>, originalText: string | undefined): string {
  const indent = (originalText && /^([ \t]+)\S/m.exec(originalText)?.[1]) || "  ";
  return `${JSON.stringify(document, null, indent)}\n`;
}

/**
 * The document the SDK's editors read: `{}` for a missing file, else the
 * parsed text, which must be an object whose `mcpServers` is an object when
 * present. A syntax error never quotes the file (`jsonErrorMessage()`), which
 * may hold secrets.
 */
export function parseMcpConfigDocument(text: string | undefined, path: string): Record<string, unknown> {
  if (text === undefined) return {};
  const result = parseMcpConfigJson(text);
  if (!result.ok) throw new McpConfigWriteError(result.reason, path, `${path}: ${result.error}`);
  return result.document;
}

// ---------------------------------------------------------------------------
// Where a file is written
// ---------------------------------------------------------------------------

interface ResolvedTarget {
  /** The configured path: `<agent-dir>/mcp.json` or `<cwd>/.pi/mcp.json`. */
  path: string;
  /** Where the bytes go: the configured path with every link resolved. */
  realPath: string;
  /** The largest file read; the project file comes from a repository. */
  maxBytes?: number;
  /** The file's mode after a write, given the mode it had (undefined when new). */
  mode: (existing: number | undefined) => number;
  /** Mode for a folder the writer creates on the way. */
  dirMode?: number;
}

const MAX_LINK_HOPS = 40;

/**
 * The global file is the user's own: a link is followed wherever it leads,
 * and so is a dangling one, by hand, to the file it names, which the write
 * then creates. A missing file is created in the agent directory.
 */
function resolveGlobalTarget(agentDir: string): ResolvedTarget {
  const path = globalMcpConfigPath(agentDir);
  const target = { path, mode: () => 0o600, dirMode: 0o700 };
  try {
    return { ...target, realPath: realpathSync(path) };
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw new McpConfigWriteError("unreadable", path, `${path}: ${errorMessage(error)}`);
  }
  let current = resolve(path);
  for (let hop = 0; ; hop += 1) {
    let link = false;
    try {
      link = lstatSync(current).isSymbolicLink();
    } catch (error) {
      const code = errorCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") throw new McpConfigWriteError("unreadable", path, `${path}: ${errorMessage(error)}`);
    }
    if (!link) break;
    if (hop >= MAX_LINK_HOPS) throw new McpConfigWriteError("unreadable", path, `${path}: too many symbolic links`);
    current = resolve(dirname(current), readlinkSync(current));
  }
  // `current` names a file that does not exist; its folder may hold links of its own.
  let realDir = dirname(current);
  try {
    realDir = realpathSync(realDir);
  } catch {
    // Created by the write.
  }
  return { ...target, realPath: join(realDir, basename(current)) };
}

/**
 * The project file follows `lib/mcp-config-read.ts`' link rule, the one the
 * panel listed it under: its real path must stay inside the allowed roots,
 * and a dangling link is refused. A missing file is created inside the real
 * `.pi/` folder, which must resolve inside the roots too.
 */
function resolveProjectTarget(cwd: string, allowedRoots: Set<string>): ResolvedTarget {
  const location = locateProjectMcpConfig(cwd, allowedRoots);
  const target = {
    path: location.path,
    maxBytes: PROJECT_MCP_CONFIG_MAX_BYTES,
    mode: (existing: number | undefined) => existing ?? 0o644,
  };
  if (location.kind === "refused") {
    throw new McpConfigWriteError(location.reason, location.path, `${location.path}: ${location.error}`);
  }
  if (location.kind === "found") return { ...target, realPath: location.realPath };
  const created = projectMcpConfigCreatePath(cwd, allowedRoots);
  if (!created.ok) throw new McpConfigWriteError(created.reason, location.path, `${location.path}: ${created.error}`);
  return { ...target, realPath: created.realPath };
}

function resolveTarget(target: McpConfigFileTarget): ResolvedTarget {
  return target.scope === "global" ? resolveGlobalTarget(target.agentDir) : resolveProjectTarget(target.cwd, target.allowedRoots);
}

// ---------------------------------------------------------------------------
// Locked, atomic edits
// ---------------------------------------------------------------------------

// Route handlers are bundled separately and hot reload re-evaluates modules; globalThis keeps one queue per process.
const QUEUE_KEY: symbol = Symbol.for("pi-web:mcp-config-write-queue");

/** Runs `task` after every earlier task for the same file has settled. */
function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
  return serializeByKey(QUEUE_KEY, key, task);
}

/**
 * About three seconds of retries in all. proper-lockfile's own default would
 * back off from one second and double ten times; Pi Web's writes are
 * serialized before the lock, so only another process holds it, and only for
 * one short write. A lock found compromised (its folder removed, its refresh
 * failing) is logged: proper-lockfile's default throws from a timer, which
 * would take the whole server down for a write that has finished anyway.
 */
const LOCK_OPTIONS = {
  realpath: false,
  retries: { retries: 10, factor: 2, minTimeout: 25, maxTimeout: 500 },
  onCompromised: (error: Error) => {
    console.warn(`[pi-web] an mcp.json lock was compromised: ${error.message}`);
  },
};

/** What an edit sees: the parsed file (`{}` when missing) and its `mcpServers`. */
export interface McpConfigDocument {
  document: Record<string, unknown>;
  /** Undefined when the file has no `mcpServers` (or does not exist). */
  servers: Record<string, unknown> | undefined;
  exists: boolean;
  /** The configured path, for an edit's own refusal. */
  path: string;
}

export interface McpConfigEditOutcome<T> {
  value: T;
  /** Whether the file was written; an edit that changed nothing leaves it as it was. */
  written: boolean;
  path: string;
  realPath: string;
}

/**
 * Reads the file under the lock, lets `edit` change the parsed document, and
 * writes it back atomically when `edit` reports a change. A file that cannot
 * be read or parsed throws `McpConfigWriteError` and is left untouched, as is
 * one that `edit` refuses by throwing.
 */
export function editMcpConfigFile<T>(
  target: McpConfigFileTarget,
  edit: (file: McpConfigDocument) => { changed: boolean; value: T },
): Promise<McpConfigEditOutcome<T>> {
  let resolved: ResolvedTarget;
  try {
    resolved = resolveTarget(target);
  } catch (error) {
    return Promise.reject(error);
  }
  return serialize(resolved.realPath, async () => {
    mkdirSync(dirname(resolved.realPath), { recursive: true, ...(resolved.dirMode ? { mode: resolved.dirMode } : {}) });
    let release: () => Promise<void>;
    try {
      release = await lockfile.lock(resolved.realPath, LOCK_OPTIONS);
    } catch (error) {
      if (errorCode(error) === "ELOCKED") {
        throw new McpConfigWriteError("locked", resolved.path, `${resolved.path}: another process holds its lock`);
      }
      throw error;
    }
    try {
      const read = readResolvedConfigFile(resolved.realPath, resolved.maxBytes);
      let text: string | undefined;
      let existingMode: number | undefined;
      if (read.ok) {
        text = read.text;
        existingMode = read.mode;
      } else if (read.code !== "ENOENT") {
        throw new McpConfigWriteError(read.reason, resolved.path, `${resolved.path}: ${read.error}`);
      }
      // Single BOM strip happens inside parseMcpConfigJson (matching the SDK's editMcpServers()).
      const parsed = text === undefined ? undefined : parseMcpConfigJson(text);
      if (parsed && !parsed.ok) {
        throw new McpConfigWriteError(parsed.reason, resolved.path, `${resolved.path}: ${parsed.error}`);
      }
      const document = parsed ? parsed.document : {};
      const originalText = parsed ? parsed.text : undefined;
      const servers = isRecord(document.mcpServers) ? document.mcpServers : undefined;
      const { changed, value } = edit({ document, servers, exists: text !== undefined, path: resolved.path });
      if (changed) writeFileExactModeAtomicSync(resolved.realPath, serializeMcpConfig(document, originalText), resolved.mode(existingMode));
      return { value, written: changed, path: resolved.path, realPath: resolved.realPath };
    } finally {
      await release();
    }
  });
}

// ---------------------------------------------------------------------------
// What Settings › MCP does with a file
// ---------------------------------------------------------------------------

export type McpEnabledOutcome<R extends string> =
  | { name: string; outcome: "changed" | "unchanged" }
  /** The file does not define it (anymore). */
  | { name: string; outcome: "missing" }
  /** The file defines it, but not as an object, so there is no `enabled` to write; it is left as it is. */
  | { name: string; outcome: "not-an-object" }
  /** `refuse` said why it may not change. */
  | { name: string; outcome: "refused"; reason: R };

/**
 * Turns the named servers on or off with one write, as the SDK's
 * `updateMcpServerConfig({ enabled })` turns one. Each name gets its own
 * outcome, so a server removed meanwhile, or one `refuse` names a reason for,
 * keeps the rest from failing. Nothing is written when nothing changes.
 */
export async function setMcpServersEnabled<R extends string = never>(
  target: McpConfigFileTarget,
  names: readonly string[],
  enabled: boolean,
  refuse?: (name: string, entry: Record<string, unknown>) => R | undefined,
): Promise<McpConfigEditOutcome<McpEnabledOutcome<R>[]>> {
  return editMcpConfigFile(target, ({ servers }) => {
    let changed = false;
    const outcomes = [...new Set(names)].map((name): McpEnabledOutcome<R> => {
      if (!servers || !Object.hasOwn(servers, name)) return { name, outcome: "missing" };
      const entry = servers[name];
      if (!isRecord(entry)) return { name, outcome: "not-an-object" };
      const reason = refuse?.(name, entry);
      if (reason !== undefined) return { name, outcome: "refused", reason };
      const entryChanged = patchMcpServerEntry(entry, { enabled });
      changed ||= entryChanged;
      return { name, outcome: entryChanged ? "changed" : "unchanged" };
    });
    return { changed, value: outcomes };
  });
}

/**
 * Sets one server's `exposure`, as the SDK's `updateMcpServerConfig({
 * exposure })` sets it: `codemode`, the default, removes the key, any other
 * value is written. `toolExposure` and every other key are left alone. An
 * entry that already says it is left alone, and so is its file.
 */
export async function setMcpServerExposure(
  target: McpConfigFileTarget,
  name: string,
  exposure: McpExposure,
): Promise<McpConfigEditOutcome<McpEnabledOutcome<never>>> {
  return editMcpConfigFile<McpEnabledOutcome<never>>(target, ({ servers }) => {
    if (!servers || !Object.hasOwn(servers, name)) return { changed: false, value: { name, outcome: "missing" } };
    const entry = servers[name];
    if (!isRecord(entry)) return { changed: false, value: { name, outcome: "not-an-object" } };
    const changed = patchMcpServerEntry(entry, { exposure });
    return { changed, value: { name, outcome: changed ? "changed" : "unchanged" } };
  });
}

/**
 * Turns a global server on or off in one project's file, as `/mcp`'s "Enable
 * / Disable in this project" does with the SDK's `updateMcpServerConfig(path,
 * name, { enabled }, { override: true })`: a file that does not define the
 * server gets an override entry (appended, `enabled` written either way),
 * and an override already there is patched. A full entry of that name is the
 * project's own server, which a switch of its own changes: `name-taken`.
 */
export async function setMcpServerEnabledInProject(
  target: Extract<McpConfigFileTarget, { scope: "project" }>,
  name: string,
  enabled: boolean,
): Promise<McpConfigEditOutcome<McpEnabledOutcome<never>>> {
  return editMcpConfigFile<McpEnabledOutcome<never>>(target, ({ document, servers, path }) => {
    const existing = ownServerEntry(servers, name);
    if (existing === undefined) {
      const entry: Record<string, unknown> = {};
      patchMcpServerEntry(entry, { enabled });
      insertMcpServerEntry(document, name, entry);
      return { changed: true, value: { name, outcome: "changed" } };
    }
    if (!isRecord(existing)) return { changed: false, value: { name, outcome: "not-an-object" } };
    if (!isMcpOverrideEntry(existing)) {
      throw new McpConfigWriteError("name-taken", path, `${path} already defines MCP server "${name}"`, name);
    }
    const changed = patchMcpServerEntry(existing, { enabled });
    return { changed, value: { name, outcome: changed ? "changed" : "unchanged" } };
  });
}

/** An entry a removal took out of a file, with where it stood, for undo. */
export interface McpRemovedServer {
  /** The raw entry, literal secrets and all: it stays on the server. */
  entry: unknown;
  /** Its position among the file's entries. */
  index: number;
}

/** Removes a server, as the SDK's `removeMcpServerConfig()` does; one the file does not define is refused. */
export async function removeMcpServer(target: McpConfigFileTarget, name: string): Promise<McpConfigEditOutcome<McpRemovedServer>> {
  return editMcpConfigFile(target, ({ servers, path }) => {
    if (!servers || !Object.hasOwn(servers, name)) {
      throw new McpConfigWriteError("server-missing", path, `${path} does not define MCP server "${name}"`, name);
    }
    const index = Object.keys(servers).indexOf(name);
    const entry = servers[name];
    delete servers[name];
    return { changed: true, value: { entry, index } };
  });
}

/**
 * Adds a server, refusing a name the file already defines (the SDK's
 * `addMcpServerConfig()` would replace it). With `index`, the entry goes back
 * where it stood; without, it is appended as the SDK appends it. Creates the
 * file when missing.
 */
export async function insertMcpServer(
  target: McpConfigFileTarget,
  name: string,
  entry: unknown,
  index?: number,
): Promise<McpConfigEditOutcome<void>> {
  return editMcpConfigFile(target, ({ document, servers, path }) => {
    if (ownServerEntry(servers, name) !== undefined) {
      throw new McpConfigWriteError("name-taken", path, `${path} already defines MCP server "${name}"`, name);
    }
    insertMcpServerEntry(document, name, entry, index);
    return { changed: true, value: undefined };
  });
}
