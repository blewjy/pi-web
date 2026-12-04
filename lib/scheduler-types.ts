import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

export const SCHEDULES_FILE_VERSION = 1;
export const SCHEDULE_RUNS_FILE_VERSION = 1;

export const MAX_BATCH_ITEMS = 10;
export const MIN_INTERVAL_SECONDS = 30;
export const DEFAULT_PRECHECK_TIMEOUT_SECONDS = 30;
export const MIN_PRECHECK_TIMEOUT_SECONDS = 5;
export const MAX_PRECHECK_TIMEOUT_SECONDS = 300;
export const MAX_RUNS_PER_SCHEDULE = 20;
export const MAX_ERROR_CHARS = 500;

export interface ScheduleModelRef {
  provider: string;
  modelId: string;
}

export interface ScheduleDefinition {
  id: string;
  name: string;
  enabled: boolean;
  intervalSeconds: number;
  cwd: string;
  preCheckCommand?: string;
  preCheckTimeoutSeconds?: number;
  prompt: string;
  model?: ScheduleModelRef;
  thinkingLevel?: ThinkingLevel;
  createdAt: string;
  updatedAt: string;
}

export interface SchedulesFileData {
  version: typeof SCHEDULES_FILE_VERSION;
  schedules: ScheduleDefinition[];
}

export type ScheduleRunStatus = "running" | "ok" | "skipped" | "failed";
export type ScheduleRunTrigger = "timer" | "manual";

export interface ScheduleSpawnedSession {
  sessionId: string;
  title?: string;
  cwd: string;
}

export interface ScheduleRun {
  id: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  status: ScheduleRunStatus;
  trigger: ScheduleRunTrigger;
  spawnedSessions: ScheduleSpawnedSession[];
  error: string;
}

export interface ScheduleRunsFileData {
  version: typeof SCHEDULE_RUNS_FILE_VERSION;
  runs: Record<string, ScheduleRun[]>;
}

export interface ScheduleWithRuntime extends ScheduleDefinition {
  running: boolean;
  nextRunAt: number | null;
  recentRuns: ScheduleRun[];
}

export interface SchedulesApiResponse {
  schedules: ScheduleWithRuntime[];
  filePath: string;
  now: number;
}

export interface ScheduleCreateInput {
  name: string;
  enabled?: boolean;
  intervalSeconds: number;
  cwd: string;
  preCheckCommand?: string;
  preCheckTimeoutSeconds?: number;
  prompt?: string;
  model?: ScheduleModelRef | null;
  thinkingLevel?: ThinkingLevel | null;
}

export interface ScheduleUpdateInput {
  name?: string;
  enabled?: boolean;
  intervalSeconds?: number;
  cwd?: string;
  preCheckCommand?: string | null;
  preCheckTimeoutSeconds?: number | null;
  prompt?: string;
  model?: ScheduleModelRef | null;
  thinkingLevel?: ThinkingLevel | null;
}

export interface PreCheckItem {
  cwd?: string;
  title?: string;
  prompt?: string;
  vars?: Record<string, string>;
}

export interface ResolvedSpawnItem {
  cwd: string;
  title?: string;
  prompt: string;
}

export const INTERVAL_PRESETS: readonly { seconds: number; label: string }[] = [
  { seconds: 60, label: "1m" },
  { seconds: 300, label: "5m" },
  { seconds: 900, label: "15m" },
  { seconds: 1800, label: "30m" },
  { seconds: 3600, label: "1h" },
  { seconds: 21600, label: "6h" },
  { seconds: 86400, label: "24h" },
];

export function formatIntervalShort(seconds: number): string {
  if (seconds % 86400 === 0 && seconds >= 86400) return `${seconds / 86400}d`;
  if (seconds % 3600 === 0 && seconds >= 3600) return `${seconds / 3600}h`;
  if (seconds % 60 === 0 && seconds >= 60) return `${seconds / 60}m`;
  return `${seconds}s`;
}

export function formatDurationCompact(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(secs < 10 ? 1 : 0)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export function formatRelativeCountdown(targetMs: number | null, nowMs: number): string | null {
  if (targetMs === null) return null;
  const diffSec = Math.max(0, Math.round((targetMs - nowMs) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}
