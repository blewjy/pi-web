import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { errorCode } from "./errors";
import { serializeByKey } from "./key-serializer";
import { readRegularFileText } from "./regular-file";
import { isThinkingLevel } from "./thinking-levels";
import {
  DEFAULT_PRECHECK_TIMEOUT_SECONDS,
  MAX_PRECHECK_TIMEOUT_SECONDS,
  MAX_RUNS_PER_SCHEDULE,
  MIN_INTERVAL_SECONDS,
  MIN_PRECHECK_TIMEOUT_SECONDS,
  SCHEDULE_RUNS_FILE_VERSION,
  SCHEDULES_FILE_VERSION,
  type ScheduleCreateInput,
  type ScheduleDefinition,
  type ScheduleModelRef,
  type ScheduleRun,
  type ScheduleRunsFileData,
  type SchedulesFileData,
  type ScheduleSpawnedSession,
  type ScheduleUpdateInput,
} from "./scheduler-types";

const MAX_BYTES = 4 * 1024 * 1024;
const SCHEDULES_QUEUE_KEY: symbol = Symbol.for("pi-web:schedules-write-queue");
const RUNS_QUEUE_KEY: symbol = Symbol.for("pi-web:schedule-runs-write-queue");

export function getSchedulesFilePath(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-web-schedules.json");
}

export function getScheduleRunsFilePath(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-web-schedule-runs.json");
}

function emptySchedulesFile(): SchedulesFileData {
  return { version: SCHEDULES_FILE_VERSION, schedules: [] };
}

function emptyRunsFile(): ScheduleRunsFileData {
  return { version: SCHEDULE_RUNS_FILE_VERSION, runs: {} };
}

function backupCorruptFile(filePath: string): void {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = `${filePath}.corrupt-${stamp}`;
  try {
    renameSync(filePath, backupPath);
    console.warn(`[pi-web] backed up corrupt scheduler file to ${backupPath}`);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      console.warn(`[pi-web] failed to back up corrupt scheduler file ${filePath}:`, error);
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeModelRef(value: unknown): ScheduleModelRef | undefined {
  if (!isPlainObject(value)) return undefined;
  const provider = typeof value.provider === "string" ? value.provider.trim() : "";
  const modelId = typeof value.modelId === "string" ? value.modelId.trim() : "";
  if (!provider || !modelId) return undefined;
  return { provider, modelId };
}

function normalizeSchedule(raw: unknown): ScheduleDefinition | null {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const cwd = typeof raw.cwd === "string" ? raw.cwd.trim() : "";
  const intervalSeconds = typeof raw.intervalSeconds === "number" && Number.isFinite(raw.intervalSeconds)
    ? Math.floor(raw.intervalSeconds)
    : 0;
  if (!id || !name || !cwd || intervalSeconds < MIN_INTERVAL_SECONDS) return null;

  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : true;
  const preCheckCommand = typeof raw.preCheckCommand === "string" && raw.preCheckCommand.trim().length > 0
    ? raw.preCheckCommand
    : undefined;
  const rawTimeout = typeof raw.preCheckTimeoutSeconds === "number" && Number.isFinite(raw.preCheckTimeoutSeconds)
    ? Math.floor(raw.preCheckTimeoutSeconds)
    : undefined;
  const preCheckTimeoutSeconds = rawTimeout !== undefined
    && rawTimeout >= MIN_PRECHECK_TIMEOUT_SECONDS
    && rawTimeout <= MAX_PRECHECK_TIMEOUT_SECONDS
    ? rawTimeout
    : undefined;
  const prompt = typeof raw.prompt === "string" ? raw.prompt : "";
  const model = normalizeModelRef(raw.model);
  const thinkingLevel = isThinkingLevel(raw.thinkingLevel) ? raw.thinkingLevel : undefined;
  const now = new Date().toISOString();
  const createdAt = typeof raw.createdAt === "string" && raw.createdAt ? raw.createdAt : now;
  const updatedAt = typeof raw.updatedAt === "string" && raw.updatedAt ? raw.updatedAt : createdAt;

  return {
    id,
    name,
    enabled,
    intervalSeconds,
    cwd,
    ...(preCheckCommand !== undefined ? { preCheckCommand } : {}),
    ...(preCheckTimeoutSeconds !== undefined ? { preCheckTimeoutSeconds } : {}),
    prompt,
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    createdAt,
    updatedAt,
  };
}

function normalizeSchedulesFile(raw: unknown): SchedulesFileData | null {
  if (!isPlainObject(raw) || !Array.isArray(raw.schedules)) return null;
  const seen = new Set<string>();
  const schedules: ScheduleDefinition[] = [];
  for (const entry of raw.schedules) {
    const normalized = normalizeSchedule(entry);
    if (!normalized || seen.has(normalized.id)) continue;
    seen.add(normalized.id);
    schedules.push(normalized);
  }
  return { version: SCHEDULES_FILE_VERSION, schedules };
}

function normalizeSpawnedSession(raw: unknown): ScheduleSpawnedSession | null {
  if (!isPlainObject(raw)) return null;
  const sessionId = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
  const cwd = typeof raw.cwd === "string" ? raw.cwd : "";
  if (!sessionId) return null;
  const title = typeof raw.title === "string" && raw.title.trim().length > 0 ? raw.title.trim() : undefined;
  return {
    sessionId,
    ...(title ? { title } : {}),
    cwd,
  };
}

function normalizeRun(raw: unknown): ScheduleRun | null {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const startedAt = typeof raw.startedAt === "string" ? raw.startedAt : "";
  const status = raw.status;
  if (!id || !startedAt) return null;
  if (status !== "running" && status !== "ok" && status !== "skipped" && status !== "failed") return null;
  const trigger = raw.trigger === "manual" ? "manual" : "timer";
  const spawnedSessions: ScheduleSpawnedSession[] = Array.isArray(raw.spawnedSessions)
    ? raw.spawnedSessions.map(normalizeSpawnedSession).filter((s): s is ScheduleSpawnedSession => s !== null)
    : [];
  return {
    id,
    startedAt,
    ...(typeof raw.finishedAt === "string" ? { finishedAt: raw.finishedAt } : {}),
    ...(typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) ? { durationMs: raw.durationMs } : {}),
    status,
    trigger,
    spawnedSessions,
    error: typeof raw.error === "string" ? raw.error : "",
  };
}

function normalizeRunsFile(raw: unknown): ScheduleRunsFileData | null {
  if (!isPlainObject(raw) || !isPlainObject(raw.runs)) return null;
  const runs: Record<string, ScheduleRun[]> = {};
  for (const [scheduleId, list] of Object.entries(raw.runs)) {
    if (!Array.isArray(list)) continue;
    runs[scheduleId] = list
      .map(normalizeRun)
      .filter((r): r is ScheduleRun => r !== null)
      .slice(0, MAX_RUNS_PER_SCHEDULE);
  }
  return { version: SCHEDULE_RUNS_FILE_VERSION, runs };
}

function readJsonFileOrEmpty<T>(
  filePath: string,
  normalize: (raw: unknown) => T | null,
  empty: () => T,
  backupOnCorrupt: boolean,
): T {
  try {
    statSync(filePath);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return empty();
    throw error;
  }

  const text = readRegularFileText(filePath, MAX_BYTES);
  if (text === undefined) return empty();

  try {
    const parsed: unknown = JSON.parse(text);
    const normalized = normalize(parsed);
    if (normalized) return normalized;
  } catch {
    // Fall through to corrupt handling.
  }

  if (backupOnCorrupt) backupCorruptFile(filePath);
  return empty();
}

function writeJsonFileAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writePrivateFileAtomicSync(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

export function readSchedules(agentDir = getAgentDir()): ScheduleDefinition[] {
  const filePath = getSchedulesFilePath(agentDir);
  return readJsonFileOrEmpty(filePath, normalizeSchedulesFile, emptySchedulesFile, false).schedules;
}

export function readScheduleById(id: string, agentDir = getAgentDir()): ScheduleDefinition | null {
  return readSchedules(agentDir).find((s) => s.id === id) ?? null;
}

export function readAllScheduleRuns(agentDir = getAgentDir()): Record<string, ScheduleRun[]> {
  const filePath = getScheduleRunsFilePath(agentDir);
  return readJsonFileOrEmpty(filePath, normalizeRunsFile, emptyRunsFile, false).runs;
}

export function readScheduleRuns(scheduleId: string, agentDir = getAgentDir()): ScheduleRun[] {
  return readAllScheduleRuns(agentDir)[scheduleId] ?? [];
}

export function getLastSuccessfulRunTimestamp(scheduleId: string, agentDir = getAgentDir()): string {
  const runs = readScheduleRuns(scheduleId, agentDir);
  const match = runs.find((run) => run.status === "ok" || run.status === "skipped");
  return match?.startedAt ?? "";
}

function generateScheduleId(): string {
  return `sch_${randomBytes(4).toString("hex")}`;
}

export function generateRunId(): string {
  return `run_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
}

export class ScheduleValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleValidationError";
  }
}

export class ScheduleNotFoundError extends Error {
  constructor(id: string) {
    super(`Schedule not found: ${id}`);
    this.name = "ScheduleNotFoundError";
  }
}

function assertExistingDirectory(dirPath: string): void {
  try {
    if (!statSync(dirPath).isDirectory()) {
      throw new ScheduleValidationError(`Working directory is not a directory: ${dirPath}`);
    }
  } catch (error) {
    if (error instanceof ScheduleValidationError) throw error;
    throw new ScheduleValidationError(`Working directory does not exist: ${dirPath}`);
  }
}

function validateScheduleFields(fields: {
  name: string;
  intervalSeconds: number;
  cwd: string;
  preCheckCommand?: string;
  preCheckTimeoutSeconds?: number;
  prompt: string;
  model?: ScheduleModelRef;
  thinkingLevel?: unknown;
}): void {
  if (!fields.name.trim()) {
    throw new ScheduleValidationError("Schedule name is required");
  }
  if (!Number.isFinite(fields.intervalSeconds) || Math.floor(fields.intervalSeconds) < MIN_INTERVAL_SECONDS) {
    throw new ScheduleValidationError(`Interval must be at least ${MIN_INTERVAL_SECONDS} seconds`);
  }
  if (!fields.cwd.trim()) {
    throw new ScheduleValidationError("Working directory is required");
  }
  assertExistingDirectory(fields.cwd.trim());

  const hasPreCheck = Boolean(fields.preCheckCommand && fields.preCheckCommand.trim().length > 0);
  if (!hasPreCheck && !fields.prompt.trim()) {
    throw new ScheduleValidationError("Prompt is required when no pre-check command is set");
  }
  if (fields.preCheckTimeoutSeconds !== undefined) {
    const t = Math.floor(fields.preCheckTimeoutSeconds);
    if (!Number.isFinite(t) || t < MIN_PRECHECK_TIMEOUT_SECONDS || t > MAX_PRECHECK_TIMEOUT_SECONDS) {
      throw new ScheduleValidationError(
        `Pre-check timeout must be between ${MIN_PRECHECK_TIMEOUT_SECONDS} and ${MAX_PRECHECK_TIMEOUT_SECONDS} seconds`,
      );
    }
  }
  if (fields.model !== undefined) {
    if (!fields.model.provider.trim() || !fields.model.modelId.trim()) {
      throw new ScheduleValidationError("Model must include both provider and modelId");
    }
  }
  if (fields.thinkingLevel !== undefined && !isThinkingLevel(fields.thinkingLevel)) {
    throw new ScheduleValidationError(`Invalid thinking level: ${String(fields.thinkingLevel)}`);
  }
}

export async function createSchedule(
  input: ScheduleCreateInput,
  agentDir = getAgentDir(),
): Promise<ScheduleDefinition> {
  const filePath = getSchedulesFilePath(agentDir);
  return serializeByKey(SCHEDULES_QUEUE_KEY, filePath, async () => {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    const cwd = typeof input.cwd === "string" ? input.cwd.trim() : "";
    const intervalSeconds = Math.floor(Number(input.intervalSeconds));
    const preCheckCommand = typeof input.preCheckCommand === "string" && input.preCheckCommand.trim().length > 0
      ? input.preCheckCommand.trim()
      : undefined;
    const preCheckTimeoutSeconds = input.preCheckTimeoutSeconds !== undefined && input.preCheckTimeoutSeconds !== null
      ? Math.floor(Number(input.preCheckTimeoutSeconds))
      : undefined;
    const prompt = typeof input.prompt === "string" ? input.prompt : "";
    const model = input.model ? { provider: input.model.provider.trim(), modelId: input.model.modelId.trim() } : undefined;
    const thinkingLevel = input.thinkingLevel ?? undefined;

    validateScheduleFields({
      name,
      intervalSeconds,
      cwd,
      preCheckCommand,
      preCheckTimeoutSeconds,
      prompt,
      model,
      thinkingLevel,
    });

    const data = readJsonFileOrEmpty(filePath, normalizeSchedulesFile, emptySchedulesFile, true);
    let id = generateScheduleId();
    const existingIds = new Set(data.schedules.map((s) => s.id));
    while (existingIds.has(id)) id = generateScheduleId();

    const now = new Date().toISOString();
    const schedule: ScheduleDefinition = {
      id,
      name,
      enabled: input.enabled ?? true,
      intervalSeconds,
      cwd,
      ...(preCheckCommand !== undefined ? { preCheckCommand } : {}),
      ...(preCheckTimeoutSeconds !== undefined && preCheckTimeoutSeconds !== DEFAULT_PRECHECK_TIMEOUT_SECONDS
        ? { preCheckTimeoutSeconds }
        : {}),
      prompt,
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      createdAt: now,
      updatedAt: now,
    };

    data.schedules.push(schedule);
    writeJsonFileAtomic(filePath, data);
    return schedule;
  });
}

export async function updateSchedule(
  id: string,
  patch: ScheduleUpdateInput,
  agentDir = getAgentDir(),
): Promise<ScheduleDefinition> {
  const filePath = getSchedulesFilePath(agentDir);
  return serializeByKey(SCHEDULES_QUEUE_KEY, filePath, async () => {
    const data = readJsonFileOrEmpty(filePath, normalizeSchedulesFile, emptySchedulesFile, true);
    const index = data.schedules.findIndex((s) => s.id === id);
    if (index === -1) throw new ScheduleNotFoundError(id);

    const current = data.schedules[index];
    const name = patch.name !== undefined ? patch.name.trim() : current.name;
    const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled;
    const intervalSeconds = patch.intervalSeconds !== undefined
      ? Math.floor(Number(patch.intervalSeconds))
      : current.intervalSeconds;
    const cwd = patch.cwd !== undefined ? patch.cwd.trim() : current.cwd;
    const preCheckCommand = patch.preCheckCommand !== undefined
      ? (patch.preCheckCommand && patch.preCheckCommand.trim().length > 0 ? patch.preCheckCommand.trim() : undefined)
      : current.preCheckCommand;
    const preCheckTimeoutSeconds = patch.preCheckTimeoutSeconds !== undefined
      ? (patch.preCheckTimeoutSeconds !== null ? Math.floor(Number(patch.preCheckTimeoutSeconds)) : undefined)
      : current.preCheckTimeoutSeconds;
    const prompt = patch.prompt !== undefined ? patch.prompt : current.prompt;
    const model = patch.model !== undefined
      ? (patch.model ? { provider: patch.model.provider.trim(), modelId: patch.model.modelId.trim() } : undefined)
      : current.model;
    const thinkingLevel = patch.thinkingLevel !== undefined
      ? (patch.thinkingLevel ?? undefined)
      : current.thinkingLevel;

    // Only re-check cwd on disk when cwd changed or when editing fields other than enabled toggle.
    const onlyTogglingEnabled = Object.keys(patch).length === 1 && patch.enabled !== undefined;
    if (!onlyTogglingEnabled) {
      validateScheduleFields({
        name,
        intervalSeconds,
        cwd,
        preCheckCommand,
        preCheckTimeoutSeconds,
        prompt,
        model,
        thinkingLevel,
      });
    }

    const updated: ScheduleDefinition = {
      id: current.id,
      name,
      enabled,
      intervalSeconds,
      cwd,
      ...(preCheckCommand !== undefined ? { preCheckCommand } : {}),
      ...(preCheckTimeoutSeconds !== undefined && preCheckTimeoutSeconds !== DEFAULT_PRECHECK_TIMEOUT_SECONDS
        ? { preCheckTimeoutSeconds }
        : {}),
      prompt,
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      createdAt: current.createdAt,
      updatedAt: new Date().toISOString(),
    };

    data.schedules[index] = updated;
    writeJsonFileAtomic(filePath, data);
    return updated;
  });
}

export async function deleteSchedule(id: string, agentDir = getAgentDir()): Promise<boolean> {
  const filePath = getSchedulesFilePath(agentDir);
  const removed = await serializeByKey(SCHEDULES_QUEUE_KEY, filePath, async () => {
    const data = readJsonFileOrEmpty(filePath, normalizeSchedulesFile, emptySchedulesFile, true);
    const next = data.schedules.filter((s) => s.id !== id);
    if (next.length === data.schedules.length) return false;
    data.schedules = next;
    writeJsonFileAtomic(filePath, data);
    return true;
  });

  if (removed) {
    await deleteScheduleRuns(id, agentDir);
  }
  return removed;
}

export async function appendScheduleRun(
  scheduleId: string,
  run: ScheduleRun,
  agentDir = getAgentDir(),
): Promise<void> {
  const filePath = getScheduleRunsFilePath(agentDir);
  await serializeByKey(RUNS_QUEUE_KEY, filePath, async () => {
    const data = readJsonFileOrEmpty(filePath, normalizeRunsFile, emptyRunsFile, true);
    const existing = data.runs[scheduleId] ?? [];
    data.runs[scheduleId] = [run, ...existing].slice(0, MAX_RUNS_PER_SCHEDULE);
    writeJsonFileAtomic(filePath, data);
  });
}

export async function deleteScheduleRuns(scheduleId: string, agentDir = getAgentDir()): Promise<void> {
  const filePath = getScheduleRunsFilePath(agentDir);
  await serializeByKey(RUNS_QUEUE_KEY, filePath, async () => {
    const data = readJsonFileOrEmpty(filePath, normalizeRunsFile, emptyRunsFile, true);
    if (!(scheduleId in data.runs)) return;
    delete data.runs[scheduleId];
    writeJsonFileAtomic(filePath, data);
  });
}
