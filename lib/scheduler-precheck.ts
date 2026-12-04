import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { errorMessage } from "./errors";
import { sanitizeProjectCommandEnvironment } from "./project-command-env";
import {
  DEFAULT_PRECHECK_TIMEOUT_SECONDS,
  MAX_BATCH_ITEMS,
  MAX_ERROR_CHARS,
  type ResolvedSpawnItem,
  type ScheduleDefinition,
} from "./scheduler-types";

const execFileAsync = promisify(execFile);

const PRECHECK_MAX_BUFFER = 1024 * 1024; // 1 MiB

export function renderScheduleTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_, key: string) => vars[key] ?? "");
}

export function truncateError(message: string): string {
  const trimmed = message.trim();
  if (trimmed.length <= MAX_ERROR_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_ERROR_CHARS - 1)}…`;
}

export function expandAndResolveCwd(rawCwd: string | undefined, baseCwd: string, home = homedir()): string {
  const value = rawCwd?.trim();
  if (!value) return baseCwd;
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(home, value.slice(2));
  }
  return isAbsolute(value) ? value : resolve(baseCwd, value);
}

function defaultIsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export type PreCheckParseResult =
  | { kind: "skipped" }
  | { kind: "spawn"; items: ResolvedSpawnItem[] }
  | { kind: "failed"; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function coerceVars(raw: unknown, itemIndex: number): { ok: true; vars: Record<string, string> } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, vars: {} };
  if (!isPlainObject(raw)) {
    return { ok: false, error: `Pre-check item ${itemIndex + 1} has invalid "vars" (expected object)` };
  }
  const vars: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === null || value === undefined) {
      vars[key] = "";
    } else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      vars[key] = String(value);
    } else {
      return { ok: false, error: `Pre-check item ${itemIndex + 1} has non-primitive var "${key}"` };
    }
  }
  return { ok: true, vars };
}

export function parsePreCheckOutput(
  stdout: string,
  schedule: Pick<ScheduleDefinition, "cwd" | "prompt">,
  options?: {
    isDirectory?: (path: string) => boolean;
    homeDir?: string;
  },
): PreCheckParseResult {
  const isDirectory = options?.isDirectory ?? defaultIsDirectory;
  const home = options?.homeDir ?? homedir();
  const trimmed = stdout.trim();

  if (!trimmed) {
    return { kind: "skipped" };
  }

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { kind: "failed", error: "Invalid JSON output from pre-check command" };
    }

    const rawItems = Array.isArray(parsed) ? parsed : [parsed];
    if (rawItems.length === 0) {
      return { kind: "skipped" };
    }
    if (rawItems.length > MAX_BATCH_ITEMS) {
      return {
        kind: "failed",
        error: `Batch exceeded limit (${rawItems.length} > ${MAX_BATCH_ITEMS} items)`,
      };
    }

    const resolved: ResolvedSpawnItem[] = [];
    for (let i = 0; i < rawItems.length; i += 1) {
      const item = rawItems[i];
      if (!isPlainObject(item)) {
        return { kind: "failed", error: `Pre-check item ${i + 1} must be a JSON object` };
      }
      if (item.cwd !== undefined && typeof item.cwd !== "string") {
        return { kind: "failed", error: `Pre-check item ${i + 1} has invalid "cwd"` };
      }
      if (item.title !== undefined && typeof item.title !== "string") {
        return { kind: "failed", error: `Pre-check item ${i + 1} has invalid "title"` };
      }
      if (item.prompt !== undefined && typeof item.prompt !== "string") {
        return { kind: "failed", error: `Pre-check item ${i + 1} has invalid "prompt"` };
      }

      const varsResult = coerceVars(item.vars, i);
      if (!varsResult.ok) return { kind: "failed", error: varsResult.error };

      const targetCwd = expandAndResolveCwd(item.cwd, schedule.cwd, home);
      if (!isDirectory(targetCwd)) {
        return { kind: "failed", error: `Pre-check item ${i + 1} cwd does not exist: ${targetCwd}` };
      }

      const renderedPrompt = (
        item.prompt !== undefined
          ? item.prompt
          : renderScheduleTemplate(schedule.prompt, varsResult.vars)
      ).trim();

      if (!renderedPrompt) {
        return { kind: "failed", error: `Pre-check item ${i + 1} produced an empty prompt` };
      }

      const title = item.title?.trim();
      resolved.push({
        cwd: targetCwd,
        ...(title ? { title } : {}),
        prompt: renderedPrompt,
      });
    }

    return { kind: "spawn", items: resolved };
  }

  // Plain non-JSON text: 1 session with {{output}} substitution or appended stdout.
  if (!isDirectory(schedule.cwd)) {
    return { kind: "failed", error: `Working directory does not exist: ${schedule.cwd}` };
  }
  const hasOutputPlaceholder = /\{\{\s*output\s*\}\}/.test(schedule.prompt);
  const renderedPrompt = hasOutputPlaceholder
    ? renderScheduleTemplate(schedule.prompt, { output: trimmed }).trim()
    : schedule.prompt.trim()
      ? `${schedule.prompt.trim()}\n\n${trimmed}`
      : trimmed;

  if (!renderedPrompt) {
    return { kind: "failed", error: "Pre-check produced an empty prompt" };
  }

  return {
    kind: "spawn",
    items: [{ cwd: schedule.cwd, prompt: renderedPrompt }],
  };
}

export function preCheckEnvironment(
  schedule: Pick<ScheduleDefinition, "id" | "name">,
  lastRunAt: string,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...sanitizeProjectCommandEnvironment(base),
    PI_SCHEDULE_ID: schedule.id,
    PI_SCHEDULE_NAME: schedule.name,
    PI_SCHEDULE_LAST_RUN_AT: lastRunAt,
  };
}

export interface PreCheckExecResult {
  ok: true;
  stdout: string;
}

export interface PreCheckExecFailure {
  ok: false;
  error: string;
}

export type PreCheckCommandRunner = (
  schedule: Pick<ScheduleDefinition, "id" | "name" | "cwd" | "preCheckCommand" | "preCheckTimeoutSeconds">,
  lastRunAt: string,
) => Promise<PreCheckExecResult | PreCheckExecFailure>;

export async function executePreCheckCommand(
  schedule: Pick<ScheduleDefinition, "id" | "name" | "cwd" | "preCheckCommand" | "preCheckTimeoutSeconds">,
  lastRunAt: string,
): Promise<PreCheckExecResult | PreCheckExecFailure> {
  const command = schedule.preCheckCommand?.trim();
  if (!command) return { ok: true, stdout: "" };

  const timeoutMs = (schedule.preCheckTimeoutSeconds ?? DEFAULT_PRECHECK_TIMEOUT_SECONDS) * 1000;
  const isWindows = process.platform === "win32";
  const shell = isWindows ? (process.env.ComSpec || "cmd.exe") : "/bin/sh";
  const args = isWindows ? ["/d", "/s", "/c", command] : ["-c", command];

  try {
    const { stdout } = await execFileAsync(shell, args, {
      cwd: schedule.cwd,
      timeout: timeoutMs,
      maxBuffer: PRECHECK_MAX_BUFFER,
      encoding: "utf8",
      env: preCheckEnvironment(schedule, lastRunAt),
    });
    return { ok: true, stdout };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & {
      stderr?: string;
      killed?: boolean;
      signal?: string;
      code?: string | number;
    };
    const stderr = typeof err.stderr === "string" ? err.stderr.trim() : "";
    if (err.killed && err.signal === "SIGTERM") {
      return {
        ok: false,
        error: truncateError(stderr || `Pre-check timed out after ${Math.round(timeoutMs / 1000)}s`),
      };
    }
    return {
      ok: false,
      error: truncateError(stderr || errorMessage(error)),
    };
  }
}
