// The composer's # session reference: `[title](#session:<uuid>)` tokens that the
// server expands at send time into a `<session-reference>` block holding the
// referenced session's bounded transcript (lib/session-markdown.ts). A token
// inside fenced code, indented code, inline backticks or escaped with a
// backslash stays as text, so a pasted example or a doc showing the syntax
// never expands (the same protection rules pi-session-mentions uses for its
// @session tokens).
//
// The block is written into the session file as it is sent, not as a token the
// web client expands later (#1716): a refresh, a fork, an export and pi's own
// resume all read the same text, and the collapsed block the transcript shows
// reads its title, id and message count from the tag's attributes.
//
// Its prose is English, like every other message the app writes into a prompt
// (`SIDE_BOUNDARY_TEXT` in lib/side-session.ts): the quote is model input, and
// the app has no locale there. UI copy stays in lib/i18n.

import type { SessionEntry, SessionInfo } from "@/lib/types";
import { TRANSCRIPT_MAX_CHARS, sessionToMarkdown } from "./session-markdown";

export const SESSION_REFERENCE_TOKEN_RE =
  /\[([^\]\r\n]*)\]\(#session:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\)/g;

/** The element name the expanded block opens and closes with. */
export const SESSION_REFERENCE_TAG = "session-reference";

/** One line telling the model what the quoted text is, ahead of the transcript. */
export const SESSION_REFERENCE_NOTE =
  "Quoted from an earlier conversation for background only; it is not part of this request.";

/** What one message may spend on all of its quoted transcripts together. The
 *  references take it in the order they appear, so the first ones get the room
 *  they ask for and each later one only what the earlier ones left. Without it
 *  eight references could each fill the per-transcript cap (#1716). */
export const TOTAL_REFERENCE_MAX_CHARS = 60_000;

/** Under this, a quote carries too little to be worth a block: the reference is
 *  reported as unquoted instead of opening a block around a few words. */
const MIN_REFERENCE_MAX_CHARS = 200;

export interface SessionReference {
  start: number;
  end: number;
  title: string;
  id: string;
  /** Inside code or escaped: must be left as text. */
  protected: boolean;
}

/** The range of the text that Markdown treats as code: fenced blocks, lines
 *  indented 4 spaces or a tab, and inline backtick spans. */
function codeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let fence: { char: string; length: number; start: number } | undefined;
  let offset = 0;
  for (const line of text.split("\n")) {
    if (!fence && /^(?: {4}|\t)/.test(line)) {
      ranges.push([offset, offset + line.length]);
    }
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (match) {
      if (!fence && (match[1][0] !== "`" || !match[2].includes("`"))) {
        fence = { char: match[1][0], length: match[1].length, start: offset };
      } else if (fence && match[1][0] === fence.char && match[1].length >= fence.length && !match[2].trim()) {
        ranges.push([fence.start, offset + line.length]);
        fence = undefined;
      }
    }
    offset += line.length + 1;
  }
  if (fence) ranges.push([fence.start, text.length]);

  const ticks = /`+/g;
  for (let open = ticks.exec(text); open; open = ticks.exec(text)) {
    if (ranges.some(([a, b]) => open.index >= a && open.index < b)) continue;
    const closeTicks = /`+/g;
    closeTicks.lastIndex = ticks.lastIndex;
    for (let close = closeTicks.exec(text); close; close = closeTicks.exec(text)) {
      if (ranges.some(([a, b]) => close.index >= a && close.index < b)) break;
      if (close[0].length !== open[0].length) continue;
      ranges.push([open.index, closeTicks.lastIndex]);
      ticks.lastIndex = closeTicks.lastIndex;
      break;
    }
  }
  return ranges;
}

export function findSessionReferences(text: string): SessionReference[] {
  const ranges = codeRanges(text);
  const isProtected = (start: number) => ranges.some(([a, b]) => start >= a && start < b);
  const isEscaped = (start: number) => {
    let count = 0;
    while (start > 0 && text[--start] === "\\") count++;
    return count % 2 === 1;
  };
  const references: SessionReference[] = [];
  for (const match of text.matchAll(SESSION_REFERENCE_TOKEN_RE)) {
    references.push({
      start: match.index,
      end: match.index + match[0].length,
      title: match[1],
      id: match[2],
      protected: isProtected(match.index) || isEscaped(match.index),
    });
  }
  return references;
}

export interface ReferenceSession {
  id: string;
  /** The session file the quote was read from: the agent can `read` it for detail. */
  path: string;
  title?: string;
  /** The session's project folder, for the block's tooltip. */
  cwd?: string;
  /** When the session file last changed, ISO, for the block's tooltip. */
  modified?: string;
  markdown: string;
  /** Messages on the referenced branch, the elided ones included. */
  messageCount: number;
  /** Messages the transcript leaves out of its middle. */
  omittedMessages: number;
}

/** A value inside a double-quoted attribute: no markup, no line breaks. */
function attribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/[\r\n]+/g, " ")
    .trim();
}

/** The block one token becomes: the tag naming the source session, a line
 *  marking the quote as background, and the bounded transcript. The tag's
 *  attributes are what the chat reads back to label and link the block; the
 *  body is what the model reads, path included, so it can open the file for
 *  whatever the quote left out. */
export function buildReferenceBlock(ref: ReferenceSession, tokenTitle: string): string {
  const title = (ref.title || tokenTitle || "").trim() || "(untitled session)";
  const attributes = [
    `title="${attribute(title)}"`,
    `id="${attribute(ref.id)}"`,
    `path="${attribute(ref.path)}"`,
    ...(ref.cwd ? [`cwd="${attribute(ref.cwd)}"`] : []),
    ...(ref.modified ? [`modified="${attribute(ref.modified)}"`] : []),
    `messages="${ref.messageCount}"`,
    `omitted="${ref.omittedMessages}"`,
  ].join(" ");
  const body = ref.markdown || "(no user or assistant messages on this branch)";
  return [
    `<${SESSION_REFERENCE_TAG} ${attributes}>`,
    // The path in the body, not only in the tag: the expanded block shows the
    // body, so the user sees the file the agent is told it may read.
    `${SESSION_REFERENCE_NOTE} The whole session is in ${ref.path}`,
    "",
    body,
    `</${SESSION_REFERENCE_TAG}>`,
  ].join("\n");
}

/** Replace every unprotected # session reference in `text`. A reference whose
 *  session cannot be resolved becomes an explicit unavailable note instead of
 *  a dead token; protected ones are left untouched. The references share one
 *  character budget (`maxChars`, `TOTAL_REFERENCE_MAX_CHARS` by default) taken
 *  in order, and one that arrives with too little left is named as unquoted
 *  rather than silently dropped. */
export async function expandSessionReferences(
  text: string,
  resolve: (id: string, maxChars: number) => Promise<ReferenceSession | null>,
  options: { maxChars?: number } = {},
): Promise<string> {
  const references = findSessionReferences(text);
  if (!references.length) return text;
  let remaining = options.maxChars ?? TOTAL_REFERENCE_MAX_CHARS;
  const resolved = new Map<string, ReferenceSession | null>();
  let result = "";
  let position = 0;
  for (const reference of references) {
    result += text.slice(position, reference.start);
    position = reference.end;
    if (reference.protected) {
      result += text.slice(reference.start, reference.end);
      continue;
    }
    if (remaining < MIN_REFERENCE_MAX_CHARS) {
      result += `(A referenced session was not quoted: this message's reference budget is used up: ${reference.title || reference.id}.)`;
      continue;
    }
    if (!resolved.has(reference.id)) {
      try {
        resolved.set(reference.id, await resolve(reference.id, remaining));
      } catch {
        resolved.set(reference.id, null);
      }
    }
    const session = resolved.get(reference.id);
    if (!session) {
      result += `(A referenced session could not be read: ${reference.title || reference.id}.)`;
      continue;
    }
    const block = buildReferenceBlock(session, reference.title);
    result += block;
    // What the message grew by is what the reference spent; the tag and its
    // attributes are part of that, so the budget bounds the expanded text.
    remaining = Math.max(0, remaining - block.length);
  }
  result += text.slice(position);
  return result;
}

/** The minimal SessionManager surface the send-time resolver needs. */
export interface SessionManagerLike {
  getEntries(): unknown[];
  getLeafId(): string | null;
  getSessionName(): string | undefined;
  getHeader(): { cwd?: string; timestamp?: string } | null | undefined;
}

/** What the send-time resolver reads besides the reference itself. Injected so
 *  this module stays free of node imports: lib/session-reference-block.ts (and
 *  so the chat) imports its tag name. */
export interface SessionReferenceSendDeps {
  openSessionManager: (filePath: string, options?: { mutable?: boolean }) => SessionManagerLike;
  resolveSessionPath: (id: string) => Promise<string | null>;
  /** The session file's last change, ISO, for the block's tooltip; unknown is fine. */
  modifiedAt?: (filePath: string) => Promise<string | undefined>;
}

/** The send-time resolver for pi-web: read the referenced session file from
 *  disk and render its active branch as bounded Markdown. Never starts a
 *  wrapper; a file that vanished answers null. `maxChars` is what the message's
 *  shared budget has left, capped at one transcript's own limit. */
export async function resolveSessionReferenceForSend(
  id: string,
  deps: SessionReferenceSendDeps,
  maxChars: number = TRANSCRIPT_MAX_CHARS,
): Promise<ReferenceSession | null> {
  const filePath = await deps.resolveSessionPath(id);
  if (!filePath) return null;
  const sm = deps.openSessionManager(filePath);
  // SAFETY: the SDK's SessionManager parses the same JSONL that lib/types.ts
  // describes, so its entries satisfy SessionEntry structurally; the session
  // GET reads them the same way.
  const rendered = sessionToMarkdown(
    sm.getEntries() as unknown as SessionEntry[],
    sm.getLeafId(),
    { maxChars: Math.min(maxChars, TRANSCRIPT_MAX_CHARS) },
  );
  const header = sm.getHeader?.();
  let modified: string | undefined;
  try {
    modified = await deps.modifiedAt?.(filePath);
  } catch {
    modified = undefined;
  }
  return {
    id,
    path: filePath,
    title: sm.getSessionName() ?? undefined,
    cwd: header?.cwd || undefined,
    modified,
    markdown: rendered.markdown,
    messageCount: rendered.messageCount,
    omittedMessages: rendered.omittedMessages,
  };
}

// ---------------------------------------------------------------------------
// Composer target encoding (#session tokens)
// ---------------------------------------------------------------------------
// A # session reference as the composer holds it. The compact
// `[title](#session:<uuid>)` token is written into the message only when it is
// sent, so the textarea keeps the user's own words and the reference shows as a
// removable chip beside the attachments (#1716). The server turns each token
// into a `<session-reference>` block at send time (lib/session-reference.ts).

export interface SessionReferenceTarget {
  id: string;
  /** The session's title when it was picked: the token's link text. */
  title: string;
  /** Its project folder, for the chip's tooltip. */
  cwd?: string;
  /** Its last update, ISO, for the chip's tooltip. */
  modified?: string;
}

/** One message quotes at most this many sessions. */
export const MAX_SESSION_REFERENCES = 8;

/** What the chip reads: the title on one line, or the id's start when the
 *  session has none. An unnamed session's title is its first message, which may
 *  span lines; the token's link text cannot (SESSION_REFERENCE_TOKEN_RE), so a
 *  line break there would leave the token unexpanded. */
export function referenceTitle(target: SessionReferenceTarget): string {
  return target.title.replace(/\s+/g, " ").trim() || target.id.slice(0, 8);
}

/** The token for one reference. Brackets in the title become spaces: a `]` in
 *  the link text would end the token early and it would never read back. So do
 *  backticks: an odd one (a first message cut mid-span) opens an inline code
 *  span with the next backtick, and the token after it stays unexpanded. */
export function sessionReferenceToken(target: SessionReferenceTarget): string {
  return `[${referenceTitle(target).replace(/[[\]`]/g, " ")}](#session:${target.id})`;
}

/** Every reference's token, one per line; empty when there are none. */
export function sessionReferenceTokens(targets: readonly SessionReferenceTarget[]): string {
  return targets.map(sessionReferenceToken).join("\n");
}

/** The message as sent: the user's text, then the tokens the server expands.
 *  A bare slash command (`/skill:docx`) takes them after a space: pi reads a
 *  skill's or an extension command's name up to the first space
 *  (`_expandSkillCommand()`), so after a blank line the name would run into the
 *  quoted block and the command would go out unexpanded. */
export function withSessionReferences(text: string, targets: readonly SessionReferenceTarget[]): string {
  const tokens = sessionReferenceTokens(targets);
  if (!tokens) return text;
  const body = text.trimEnd();
  if (!body) return tokens;
  return /^\/\S+$/.test(body) ? `${body} ${tokens}` : `${body}\n\n${tokens}`;
}

/** Whether `id` may join the list: the same session twice would quote it twice. */
export function canAddSessionReference(
  targets: readonly SessionReferenceTarget[],
  id: string,
): boolean {
  return targets.length < MAX_SESSION_REFERENCES && !targets.some((target) => target.id === id);
}

// ---------------------------------------------------------------------------
// Expanded <session-reference> block parsing
// ---------------------------------------------------------------------------
// Reading a sent message's `<session-reference>` blocks back: the server writes
// one into the text for every # reference (lib/session-reference.ts), so a
// message that quoted other sessions carries their whole transcript. The chat
// shows each block as one collapsed line — its title, its message count and a
// link to that session — and only expands to the text the model actually read.
//
// A block's body is plain text, so the whole message stays one string on disk
// and a nested block (a quoted message that quoted another session) reads back
// as body text inside the outer one.

export interface SessionReferenceView {
  kind: "reference";
  title: string;
  id: string;
  /** The referenced session file, as the block recorded it. */
  path: string;
  /** Its project folder, as the block recorded it; empty when it recorded none. */
  cwd: string;
  /** When the session file last changed, ISO; empty when the block recorded none. */
  modified: string;
  /** Messages on the referenced branch; null when the block records no count. */
  messages: number | null;
  /** Messages the transcript left out of its middle; 0 when it kept them all. */
  omitted: number;
  /** What the model read: the text between the tags, minus its outer newlines. */
  body: string;
  /** The tag pair as stored, for a copy that keeps the message whole. */
  raw: string;
}

export interface MessageTextSegment {
  kind: "text";
  text: string;
}

export type MessageSegment = MessageTextSegment | SessionReferenceView;

// Only a tag carrying attributes opens a block: the server always writes
// `title`, `id`, `path` and `messages` (lib/session-reference.ts), while a
// conversation *about* this feature writes the bare name in prose. Reading a
// bare `<session-reference>` as an opening tag would swallow the message.
const ATTRIBUTES = String.raw`(?:\s+[a-zA-Z-]+="[^"]*")+`;
const OPEN_TAG_RE = () => new RegExp(`<${SESSION_REFERENCE_TAG}${ATTRIBUTES}\\s*>`, "g");
const ANY_TAG_RE = () => new RegExp(`<${SESSION_REFERENCE_TAG}${ATTRIBUTES}\\s*>|</${SESSION_REFERENCE_TAG}>`, "g");

function unescapeAttribute(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function attributesOf(source: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of source.matchAll(/([a-zA-Z-]+)="([^"]*)"/g)) {
    attributes.set(match[1], unescapeAttribute(match[2]));
  }
  return attributes;
}

/** The index of the `</session-reference>` that closes the block opened before
 *  `from`, counting the blocks nested inside it. The fallback covers a body that
 *  carries a complete block written by hand but no closing tag of its own
 *  (a conversation about this feature); -1 when no tag closes it. */
function closingTagIndex(text: string, from: number): number {
  const tags = ANY_TAG_RE();
  tags.lastIndex = from;
  let depth = 1;
  let firstClose = -1;
  for (let match = tags.exec(text); match; match = tags.exec(text)) {
    if (match[0].startsWith("</")) {
      if (firstClose === -1) firstClose = match.index;
      depth -= 1;
      if (depth === 0) return match.index;
    } else {
      depth += 1;
    }
  }
  return firstClose;
}

/** A message's text as a label reads it (a session's first message in the
 *  sidebar, the # picker, a chip's title): each quoted session as `#title`, not
 *  its transcript. A message that quoted other sessions holds their whole
 *  transcripts, tags included, which would otherwise make up the label. */
export function sessionReferencesAsMentions(text: string): string {
  if (!text.includes(`<${SESSION_REFERENCE_TAG} `)) return text;
  const segments = splitSessionReferences(text);
  if (!segments.some((segment) => segment.kind === "reference")) return text;
  return segments
    .map((segment) => segment.kind === "text"
      ? segment.text
      : `#${segment.title.trim() || segment.id.slice(0, 8)}`)
    .join("\n\n");
}

/** Split a message's text at its reference blocks: what the user typed around
 *  them, and one segment per block, in order. An unclosed tag is left as text,
 *  so a message that only mentions the syntax never loses its tail. */
export function splitSessionReferences(text: string): MessageSegment[] {
  const segments: MessageSegment[] = [];
  const pushText = (value: string) => {
    const trimmed = value.replace(/^\n+/, "").replace(/\s+$/, "");
    if (trimmed) segments.push({ kind: "text", text: trimmed });
  };
  const openTags = OPEN_TAG_RE();
  let cursor = 0;
  for (let open = openTags.exec(text); open; open = openTags.exec(text)) {
    if (open.index < cursor) continue;
    const bodyStart = open.index + open[0].length;
    const closeAt = closingTagIndex(text, bodyStart);
    if (closeAt === -1) break;
    const attributes = attributesOf(open[0]);
    const count = Number.parseInt(attributes.get("messages") ?? "", 10);
    const omitted = Number.parseInt(attributes.get("omitted") ?? "", 10);
    pushText(text.slice(cursor, open.index));
    segments.push({
      kind: "reference",
      title: attributes.get("title") ?? "",
      id: attributes.get("id") ?? "",
      path: attributes.get("path") ?? "",
      cwd: attributes.get("cwd") ?? "",
      modified: attributes.get("modified") ?? "",
      messages: Number.isFinite(count) ? count : null,
      omitted: Number.isFinite(omitted) && omitted > 0 ? omitted : 0,
      body: text.slice(bodyStart, closeAt).replace(/^\n+/, "").replace(/\n+$/, ""),
      raw: text.slice(open.index, closeAt + `</${SESSION_REFERENCE_TAG}>`.length),
    });
    cursor = closeAt + `</${SESSION_REFERENCE_TAG}>`.length;
    openTags.lastIndex = cursor;
  }
  pushText(text.slice(cursor));
  return segments;
}

// ---------------------------------------------------------------------------
// Composer # session picker fuzzy matching
// ---------------------------------------------------------------------------
// Pure helpers for the chat input's # session autocomplete. Mirrors the @ file
// autocomplete (lib/file-fuzzy.ts): a `#` at line start or after whitespace
// opens the picker, entries are ranked by name / first message / cwd, and
// picking one adds a session reference to the composer
// (lib/session-reference-target.ts), which the server quotes at send time.

export interface HashQueryMatch {
  /** Index of the "#" character in the text */
  start: number;
  /** Text typed after the "#"; may be empty */
  query: string;
}

/**
 * Detect a # session token immediately before the cursor. The # must be at the
 * start of the text or preceded by whitespace (the same rule as the @ file
 * token), so Markdown headings never trigger: `# ` and `## foo` are headings,
 * and the menu closes as soon as the hashes are followed by a space.
 *
 * Once the query has begun it may hold spaces, so several words narrow the list
 * (#1716 asked for the sidebar's multi-word search): `#agent harness` stays one
 * token, while a space right after the `#` is still a heading. A later `#` after
 * whitespace starts a token of its own: `see #1801 and #agent` searches
 * "agent", not "1801 and #agent".
 */
export function extractHashQuery(textBeforeCursor: string): HashQueryMatch | null {
  // One line only: a token never spans a line break, nor a later ` #`.
  const token = /(?:^|\s)#((?:(?!\s#)[^\n])*)$/.exec(textBeforeCursor);
  if (!token) return null;
  const query = token[1];
  // `# `, `## `, `### ` … is a Markdown heading: a space right after the
  // hashes is the title being typed, not a session search.
  if (/^#*\s/.test(query)) return null;
  return {
    start: textBeforeCursor.length - (query.length + 1),
    query,
  };
}

export const HASH_RESULT_LIMIT = 20;

function scoreSession(session: SessionInfo, lowerQuery: string): number {
  const name = (session.name ?? "").toLowerCase();
  const firstMessage = session.firstMessage.toLowerCase();
  const cwdBase = (session.cwd.split(/[\\/]/).pop() ?? session.cwd).toLowerCase();
  if (name === lowerQuery) return 100;
  if (name.startsWith(lowerQuery)) return 80;
  if (firstMessage.startsWith(lowerQuery)) return 70;
  if (name.includes(lowerQuery)) return 50;
  if (firstMessage.includes(lowerQuery)) return 40;
  if (cwdBase.startsWith(lowerQuery)) return 30;
  if (cwdBase.includes(lowerQuery)) return 20;
  return 0;
}

/** Rank sessions by name / first message / cwd; an empty query shows the most
 *  recent first (the catalogue arrives in `modified` descending order). A
 *  `currentRoot` (the composer's project root) puts that project's sessions
 *  before every other, as OpenCode ranks its @ session search. */
export function filterSessionEntries(
  sessions: SessionInfo[],
  query: string,
  limit: number = HASH_RESULT_LIMIT,
  currentRoot?: string,
): SessionInfo[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const inProject = (session: SessionInfo) => !!currentRoot && (session.projectRoot ?? session.cwd) === currentRoot;
  if (!terms.length) {
    return [...sessions]
      .sort((a, b) => Number(inProject(b)) - Number(inProject(a)) || b.modified.localeCompare(a.modified))
      .slice(0, limit);
  }
  const scored = sessions
    .map((session) => {
      let score = 0;
      for (const term of terms) {
        const termScore = scoreSession(session, term);
        // A word that matches nothing drops the session: the words narrow together.
        if (termScore === 0) return { session, score: 0 };
        score += termScore;
      }
      return { session, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) =>
      Number(inProject(b.session)) - Number(inProject(a.session))
      || b.score - a.score
      || b.session.modified.localeCompare(a.session.modified));
  return scored.slice(0, limit).map((entry) => entry.session);
}
