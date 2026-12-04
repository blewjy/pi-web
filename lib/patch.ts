import type { TranslationParams } from "./i18n/types";

export type SplitDiffCellType = "context" | "removed" | "added" | "empty";

export interface SplitDiffCell {
  lineNo: number | null;
  text: string;
  type: SplitDiffCellType;
}

export type SplitDiffRow =
  | { type: "hunk"; text: string }
  // Unchanged lines a diff leaves out between two hunks. count is null when the
  // diff carries no line numbers to compute it from.
  | { type: "gap"; count: number | null }
  | { type: "line"; left: SplitDiffCell; right: SplitDiffCell };

export type SplitDiffGap = Extract<SplitDiffRow, { type: "gap" }>;

export interface SplitDiffFile {
  oldPath?: string;
  newPath?: string;
  rows: SplitDiffRow[];
}

interface PendingChangeLine {
  lineNo: number;
  text: string;
}

function emptyDiffCell(): SplitDiffCell {
  return { lineNo: null, text: "", type: "empty" };
}

function appendChangeBlock(
  rows: SplitDiffRow[],
  removed: PendingChangeLine[],
  added: PendingChangeLine[],
  changeMarkers: string[],
): void {
  const count = Math.max(removed.length, added.length);
  for (let i = 0; i < count; i++) {
    const left = removed[i]
      ? { lineNo: removed[i].lineNo, text: removed[i].text, type: "removed" as const }
      : emptyDiffCell();
    const right = added[i]
      ? { lineNo: added[i].lineNo, text: added[i].text, type: "added" as const }
      : emptyDiffCell();
    rows.push({ type: "line", left, right });
  }
  for (const marker of changeMarkers) rows.push({ type: "hunk", text: marker });
}

interface ParsedHunkHeader {
  oldLineNo: number;
  newLineNo: number;
  oldCount: number;
  newCount: number;
  oldStart: number;
  newStart: number;
}

function parseHunkHeader(line: string): ParsedHunkHeader | null {
  const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
  if (!match) return null;
  const oldLineNo = Number(match[1]);
  const newLineNo = Number(match[3]);
  const oldCount = match[2] === undefined ? 1 : Number(match[2]);
  const newCount = match[4] === undefined ? 1 : Number(match[4]);
  // A side with no lines in the hunk names the line before it ("-5,0").
  return {
    oldLineNo,
    newLineNo,
    oldCount,
    newCount,
    oldStart: oldCount === 0 ? oldLineNo + 1 : oldLineNo,
    newStart: newCount === 0 ? newLineNo + 1 : newLineNo,
  };
}

export function parseUnifiedPatch(text: string): SplitDiffFile[] | null {
  const files: SplitDiffFile[] = [];
  let current: SplitDiffFile | null = null;
  let pendingOldPath: string | undefined;
  let oldLineNo = 0;
  let newLineNo = 0;
  // Lines still expected in the current hunk body, from the @@ header counts.
  // While either is positive we are inside a hunk, where a line starting with
  // "--- "/"+++ " is a removed/added content line (e.g. "-- x"/"++ x"), not a
  // file header — checking for headers there splits one file into bogus extras.
  let hunkOldRemaining = 0;
  let hunkNewRemaining = 0;
  // Where the current file's previous hunk ends, from its @@ header: a hunk
  // starting further on leaves out the unchanged lines in between.
  let prevHunkEnd: { old: number; new: number } | null = null;
  let removed: PendingChangeLine[] = [];
  let added: PendingChangeLine[] = [];
  let changeMarkers: string[] = [];

  const flushChanges = () => {
    if (current) appendChangeBlock(current.rows, removed, added, changeMarkers);
    removed = [];
    added = [];
    changeMarkers = [];
  };

  for (const line of text.split(/\r?\n/)) {
    const insideHunk = hunkOldRemaining > 0 || hunkNewRemaining > 0;

    // File headers only appear between hunks, never inside a hunk body.
    if (!insideHunk) {
      if (line.startsWith("--- ")) {
        flushChanges();
        pendingOldPath = cleanPatchPath(line.slice(4));
        continue;
      }

      if (line.startsWith("+++ ")) {
        flushChanges();
        current = { oldPath: pendingOldPath, newPath: cleanPatchPath(line.slice(4)), rows: [] };
        files.push(current);
        prevHunkEnd = null;
        continue;
      }
    }

    const hunk = parseHunkHeader(line);
    if (hunk) {
      if (!current) {
        current = { rows: [] };
        files.push(current);
      }
      flushChanges();
      oldLineNo = hunk.oldLineNo;
      newLineNo = hunk.newLineNo;
      hunkOldRemaining = hunk.oldCount;
      hunkNewRemaining = hunk.newCount;
      if (prevHunkEnd) {
        const oldGap = hunk.oldStart - prevHunkEnd.old;
        const newGap = hunk.newStart - prevHunkEnd.new;
        if (oldGap > 0 || newGap > 0) {
          current.rows.push({ type: "gap", count: oldGap === newGap ? oldGap : null });
        }
      }
      prevHunkEnd = { old: hunk.oldStart + hunkOldRemaining, new: hunk.newStart + hunkNewRemaining };
      current.rows.push({ type: "hunk", text: line });
      continue;
    }

    if (!current) continue;

    if (line.startsWith("\\ ")) {
      if (removed.length || added.length) changeMarkers.push(line);
      else current.rows.push({ type: "hunk", text: line });
      continue;
    }

    const prefix = line[0];
    const content = line.slice(1);

    if (prefix === " ") {
      flushChanges();
      current.rows.push({
        type: "line",
        left: { lineNo: oldLineNo++, text: content, type: "context" },
        right: { lineNo: newLineNo++, text: content, type: "context" },
      });
      if (hunkOldRemaining > 0) hunkOldRemaining--;
      if (hunkNewRemaining > 0) hunkNewRemaining--;
    } else if (prefix === "-") {
      removed.push({ lineNo: oldLineNo++, text: content });
      if (hunkOldRemaining > 0) hunkOldRemaining--;
    } else if (prefix === "+") {
      added.push({ lineNo: newLineNo++, text: content });
      if (hunkNewRemaining > 0) hunkNewRemaining--;
    } else if (line !== "") {
      flushChanges();
      current.rows.push({ type: "hunk", text: line });
    }
  }

  flushChanges();

  const parsed = files.filter((file) => file.rows.some((row) => row.type === "line"));
  return parsed.length > 0 ? parsed : null;
}

/** One line of a single-column diff: old and new numbering, whichever applies. */
export interface UnifiedDiffLine {
  type: "context" | "removed" | "added";
  text: string;
  oldLineNo: number | null;
  newLineNo: number | null;
}

/**
 * One file's rows as a single column. A pair the split view puts side by side
 * becomes two lines, the removed one above the added one, and a context row
 * becomes one line instead of two copies of itself. Hunk headers carry no file
 * content, as in the split view; a gap between hunks stays a gap.
 */
export function unifiedDiffLines(file: SplitDiffFile): Array<UnifiedDiffLine | SplitDiffGap> {
  const lines: Array<UnifiedDiffLine | SplitDiffGap> = [];
  for (const row of file.rows) {
    if (row.type === "hunk") continue;
    if (row.type === "gap") {
      lines.push(row);
      continue;
    }
    if (row.left.type === "context" && row.right.type === "context") {
      lines.push({
        type: "context",
        text: row.right.text,
        oldLineNo: row.left.lineNo,
        newLineNo: row.right.lineNo,
      });
      continue;
    }
    if (row.left.type !== "empty") {
      lines.push({ type: "removed", text: row.left.text, oldLineNo: row.left.lineNo, newLineNo: null });
    }
    if (row.right.type !== "empty") {
      lines.push({ type: "added", text: row.right.text, oldLineNo: null, newLineNo: row.right.lineNo });
    }
  }
  return lines;
}

/** A gap row's known count as "N unchanged lines" in the UI language. */
export function diffGapLabel(count: number, t: (key: string, params?: TranslationParams) => string): string {
  return count === 1 ? t("diff.unchangedLine") : t("diff.unchangedLines", { count });
}

function cleanPatchPath(path: string): string {
  return path.split("\t")[0].trim();
}
