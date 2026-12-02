import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import {
  getAllowedFileRoots,
  isExistingFilePathAllowed,
  isFilePathAllowed,
} from "@/lib/file-access";
import {
  IMAGE_PREVIEW_MAX_BYTES,
  getAudioMime,
  getDocumentMime,
  getImageMime,
  getVideoMime,
} from "@/lib/file-types";
import { isFilePathReferencedBySession } from "@/lib/session-file-references";
import { isApiRequestAllowed } from "@/lib/request-security";
import {
  inspectUploadTargets,
  isGitName,
  parseUploadConflictStrategy,
  prepareUploadDestination,
  replaceUploadFile,
  validateUploadPaths,
} from "@/lib/file-upload";
import { parseFormDataWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { filePathFromApiSegments } from "@/lib/paths";
import {
  hasParentDirectorySegment,
  hasWindowsStreamSegment,
  isPathWithinRoots,
  resolveRealRoots,
} from "@/lib/path-security";
import { readTextPreviewChunk } from "@/lib/text-preview";
import { contentDisposition } from "@/lib/content-disposition";
import { frameAncestorsDirective } from "@/lib/frame-ancestors";
import { errorMessage } from "@/lib/errors";

// One limit for a request's files together; a single file may use all of it.
const MAX_UPLOAD_TOTAL_BYTES = 100 * 1024 * 1024;
// Multipart boundaries and headers are not file bytes, but must be bounded too.
// A folder adds a part per file for its path, so thousands of files need room.
const MAX_UPLOAD_REQUEST_BYTES = MAX_UPLOAD_TOTAL_BYTES + 16 * 1024 * 1024;

const EXT_TO_LANGUAGE: Record<string, string> = {
  ts: "typescript", tsx: "tsx", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "jsx", mjs: "javascript", cjs: "javascript",
  py: "python", rb: "ruby", php: "php", lua: "lua", pl: "perl", r: "r",
  go: "go", rs: "rust", java: "java", kt: "kotlin", kts: "kotlin", swift: "swift",
  scala: "scala", groovy: "groovy", gradle: "groovy", dart: "dart", zig: "zig",
  c: "c", cpp: "cpp", h: "c", hpp: "cpp", cs: "csharp", mm: "objectivec",
  ex: "elixir", exs: "elixir", hs: "haskell", ml: "ocaml", clj: "clojure", nix: "nix",
  html: "html", htm: "html", vue: "markup", svelte: "markup", astro: "markup",
  css: "css", scss: "scss", less: "less",
  json: "json", jsonl: "json", yaml: "yaml", yml: "yaml",
  toml: "toml", ini: "ini", cfg: "ini", properties: "properties",
  xml: "xml", md: "markdown", mdx: "markdown", tex: "latex",
  sh: "bash", bash: "bash", zsh: "bash", fish: "bash",
  ps1: "powershell", psm1: "powershell", bat: "batch", cmd: "batch",
  sql: "sql", graphql: "graphql", gql: "graphql", proto: "protobuf",
  dockerfile: "dockerfile", tf: "hcl", hcl: "hcl", diff: "diff", patch: "diff",
  env: "bash", gitignore: "bash", txt: "text",
  pdf: "pdf", docx: "word",
};

function getLanguage(filePath: string): string {
  const base = path.basename(filePath).toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  if (base === ".env" || base.startsWith(".env.")) return "bash";
  if (base === "makefile" || base === "gnumakefile") return "makefile";
  const ext = base.split(".").pop() ?? "";
  return EXT_TO_LANGUAGE[ext] ?? "text";
}

class UploadDirectoryError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function refuseGitPath(target: string, roots: Iterable<string>): void {
  let root = "";
  for (const candidate of roots) {
    if (candidate.length > root.length && isPathWithinRoots(target, new Set([candidate]))) root = candidate;
  }
  if (path.relative(root, target).split(path.sep).some(isGitName)) {
    throw new UploadDirectoryError(403, "Cannot change .git");
  }
}

function resolveUploadDirectory(directory: string, allowedRoots: Set<string>): string {
  if (hasParentDirectorySegment(directory) || !isPathWithinRoots(directory, allowedRoots)) {
    throw new UploadDirectoryError(403, "Access denied");
  }
  refuseGitPath(path.resolve(directory), allowedRoots);
  if (hasWindowsStreamSegment(directory)) {
    throw new UploadDirectoryError(403, "Access denied");
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(directory);
  } catch {
    throw new UploadDirectoryError(404, "Folder not found");
  }
  if (!stat.isDirectory()) throw new UploadDirectoryError(400, "Not a folder");
  const realDirectory = fs.realpathSync(directory);
  if (!isPathWithinRoots(realDirectory, resolveRealRoots(allowedRoots))) {
    throw new UploadDirectoryError(403, "Access denied");
  }
  refuseGitPath(realDirectory, resolveRealRoots(allowedRoots));
  if (hasWindowsStreamSegment(realDirectory)) {
    throw new UploadDirectoryError(403, "Access denied");
  }
  return realDirectory;
}

async function getUploadDirectory(segments: string[]): Promise<
  { directory: string } | { response: NextResponse }
> {
  try {
    return { directory: resolveUploadDirectory(filePathFromApiSegments(segments), await getAllowedFileRoots()) };
  } catch (error) {
    if (error instanceof UploadDirectoryError) {
      return { response: NextResponse.json({ error: error.message }, { status: error.status }) };
    }
    throw error;
  }
}

function parseUploadPaths(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return null;
  return value;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  try {
    const { path: segments } = await params;
    const type = request.nextUrl.searchParams.get("type") ?? "upload";

    const uploadDirectory = await getUploadDirectory(segments);
    if ("response" in uploadDirectory) return uploadDirectory.response;
    const { directory } = uploadDirectory;

    if (type === "upload-check") {
      const body = await request.json().catch(() => null) as { paths?: unknown } | null;
      const uploadPaths = parseUploadPaths(body?.paths);
      if (!uploadPaths) {
        return NextResponse.json({ error: "paths must be an array of strings" }, { status: 400 });
      }
      const validationError = validateUploadPaths(uploadPaths);
      if (validationError) {
        return NextResponse.json({ error: validationError }, { status: 400 });
      }
      return NextResponse.json(inspectUploadTargets(directory, uploadPaths));
    }

    if (type !== "upload") {
      return NextResponse.json({ error: "Invalid upload request type" }, { status: 400 });
    }

    const strategy = parseUploadConflictStrategy(request.nextUrl.searchParams.get("conflict"));
    if (!strategy) {
      return NextResponse.json({ error: "Invalid conflict strategy" }, { status: 400 });
    }

    let formData: FormData;
    try {
      formData = await parseFormDataWithinLimit(request, MAX_UPLOAD_REQUEST_BYTES);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        return NextResponse.json({ error: "Uploads must total 100MB or less" }, { status: 413 });
      }
      throw error;
    }
    const files = formData.getAll("files").filter((entry): entry is File => typeof entry !== "string");
    if (files.reduce((total, file) => total + file.size, 0) > MAX_UPLOAD_TOTAL_BYTES) {
      return NextResponse.json({ error: "Uploads must total 100MB or less" }, { status: 413 });
    }
    const pathEntries = formData.getAll("paths");
    if (pathEntries.length > 0 && (pathEntries.length !== files.length || pathEntries.some((entry) => typeof entry !== "string"))) {
      return NextResponse.json({ error: "paths must name each file" }, { status: 400 });
    }
    const uploadPaths = pathEntries.length > 0 ? pathEntries as string[] : files.map((file) => file.name);
    const validationError = validateUploadPaths(uploadPaths);
    if (validationError) {
      return NextResponse.json({ error: validationError }, { status: 400 });
    }

    const inspection = inspectUploadTargets(directory, uploadPaths);
    if (strategy === "error" && inspection.conflicts.length > 0) {
      return NextResponse.json({
        error: "One or more files already exist",
        conflicts: inspection.conflicts,
        nonReplaceable: inspection.nonReplaceable,
      }, { status: 409 });
    }

    const conflictSet = new Set(inspection.conflicts);
    const nonReplaceableSet = new Set(inspection.nonReplaceable);
    const uploaded: string[] = [];
    const skipped: string[] = [];
    const errors: Array<{ name: string; error: string }> = [];

    for (const [index, file] of files.entries()) {
      const uploadPath = uploadPaths[index];
      if (conflictSet.has(uploadPath) && strategy === "skip") {
        skipped.push(uploadPath);
        continue;
      }
      if (conflictSet.has(uploadPath) && nonReplaceableSet.has(uploadPath)) {
        errors.push({ name: uploadPath, error: "Cannot replace a directory or symbolic link" });
        continue;
      }

      let bytes: Buffer;
      try {
        bytes = Buffer.from(await file.arrayBuffer());
      } catch (error) {
        errors.push({ name: uploadPath, error: errorMessage(error) });
        continue;
      }

      try {
        const destination = prepareUploadDestination(directory, uploadPath);
        if (conflictSet.has(uploadPath)) {
          await replaceUploadFile(destination, bytes);
        } else {
          await fs.promises.writeFile(destination, bytes, { flag: "wx" });
        }
        uploaded.push(uploadPath);
      } catch (error) {
        const exists = (error as NodeJS.ErrnoException).code === "EEXIST";
        errors.push({ name: uploadPath, error: exists ? "Already exists" : errorMessage(error) });
      }
    }

    return NextResponse.json(
      { uploaded, skipped, errors },
      { status: errors.length > 0 ? 207 : 200 },
    );
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

function createFileBodyStream(filePath: string, range?: { start: number; end: number }): ReadableStream<Uint8Array> {
  const fileStream = fs.createReadStream(filePath, range);
  let closed = false;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      fileStream.on("data", (chunk: Buffer) => {
        if (closed) return;
        try {
          controller.enqueue(new Uint8Array(chunk));
          if ((controller.desiredSize ?? 1) <= 0) fileStream.pause();
        } catch {
          closed = true;
          fileStream.destroy();
        }
      });
      fileStream.once("end", () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // The browser may cancel media probes before the file stream ends.
        }
      });
      fileStream.once("error", (error) => {
        if (closed) return;
        closed = true;
        try {
          controller.error(error);
        } catch {
          // The response was already abandoned by the client.
        }
      });
    },
    pull() {
      if (!closed) fileStream.resume();
    },
    cancel() {
      closed = true;
      fileStream.destroy();
    },
  });
}

function streamFile(filePath: string, stat: fs.Stats, contentType: string, rangeHeader: string | null): Response {
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Cache-Control": "no-cache, no-transform",
    "Accept-Ranges": "bytes",
    "Content-Disposition": contentDisposition("inline", path.basename(filePath), "download"),
    "X-Content-Type-Options": "nosniff",
  };
  if (contentType === "image/svg+xml") {
    headers["Content-Security-Policy"] =
      `default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; ${frameAncestorsDirective()}`;
    headers["Referrer-Policy"] = "no-referrer";
  }

  if (!rangeHeader) {
    return new Response(createFileBodyStream(filePath), {
      headers: {
        ...headers,
        "Content-Length": String(stat.size),
      },
    });
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
  if (!match || (!match[1] && !match[2])) {
    return new Response(null, {
      status: 416,
      headers: {
        ...headers,
        "Content-Range": `bytes */${stat.size}`,
      },
    });
  }

  let start = match[1] ? Number(match[1]) : 0;
  let end = match[2] ? Number(match[2]) : stat.size - 1;
  if (!match[1] && match[2]) {
    const suffixLength = Number(match[2]);
    start = Math.max(stat.size - suffixLength, 0);
    end = stat.size - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= stat.size) {
    return new Response(null, {
      status: 416,
      headers: {
        ...headers,
        "Content-Range": `bytes */${stat.size}`,
      },
    });
  }

  end = Math.min(end, stat.size - 1);
  const chunkSize = end - start + 1;
  return new Response(createFileBodyStream(filePath, { start, end }), {
    status: 206,
    headers: {
      ...headers,
      "Content-Length": String(chunkSize),
      "Content-Range": `bytes ${start}-${end}/${stat.size}`,
    },
  });
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  try {
    const { path: segments } = await params;
    const filePath = filePathFromApiSegments(segments);
    if (hasParentDirectorySegment(filePath)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }
    const type = request.nextUrl.searchParams.get("type") ?? "read";
    if (type !== "read") {
      return NextResponse.json({ error: "Invalid file request type" }, { status: 400 });
    }
    const sessionId = request.nextUrl.searchParams.get("sessionId");

    const allowedRoots = await getAllowedFileRoots();
    const allowedByRoot = isFilePathAllowed(filePath, allowedRoots);
    const allowedBySessionReference =
      !allowedByRoot &&
      await isFilePathReferencedBySession(filePath, sessionId);
    if (!allowedByRoot && !allowedBySessionReference) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    if (
      !allowedBySessionReference
      && !isExistingFilePathAllowed(filePath, allowedRoots)
    ) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    if (!stat.isFile()) {
      return NextResponse.json({ error: "Not a file" }, { status: 400 });
    }
    const imageMime = getImageMime(filePath);
    if (imageMime) {
      if (stat.size > IMAGE_PREVIEW_MAX_BYTES) {
        return NextResponse.json({ error: "Image too large (>10MB)" }, { status: 413 });
      }
      return streamFile(filePath, stat, imageMime, request.headers.get("range"));
    }
    const audioMime = getAudioMime(filePath);
    if (audioMime) {
      return streamFile(filePath, stat, audioMime, request.headers.get("range"));
    }
    const videoMime = getVideoMime(filePath);
    if (videoMime) {
      return streamFile(filePath, stat, videoMime, request.headers.get("range"));
    }
    const documentMime = getDocumentMime(filePath);
    if (documentMime) {
      return streamFile(filePath, stat, documentMime, request.headers.get("range"));
    }
    const rawOffset = request.nextUrl.searchParams.get("offset");
    if (rawOffset !== null && !/^\d+$/.test(rawOffset)) {
      return NextResponse.json({ error: "Invalid text preview offset" }, { status: 400 });
    }
    const offset = Number(rawOffset ?? 0);
    if (!Number.isSafeInteger(offset) || offset > stat.size) {
      return NextResponse.json({ error: "Invalid text preview offset" }, { status: 400 });
    }
    const chunk = readTextPreviewChunk(filePath, stat.size, offset);
    const language = getLanguage(filePath);
    return NextResponse.json({ ...chunk, language, size: stat.size, mtime: stat.mtime.toISOString() });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
