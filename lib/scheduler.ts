import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "./errors";
import { allowFileRoot } from "./path-authorization";
import { startRpcSession } from "./rpc-manager";
import { invalidateSessionListCache } from "./session-reader";
import {
  executePreCheckCommand,
  parsePreCheckOutput,
  truncateError,
  type PreCheckCommandRunner,
} from "./scheduler-precheck";
import {
  appendScheduleRun,
  generateRunId,
  getLastSuccessfulRunTimestamp,
  readScheduleById,
  readSchedules,
  ScheduleNotFoundError,
} from "./scheduler-store";
import type {
  ResolvedSpawnItem,
  ScheduleDefinition,
  ScheduleRun,
  ScheduleRunTrigger,
  ScheduleSpawnedSession,
} from "./scheduler-types";

export class ScheduleInFlightError extends Error {
  constructor(id: string) {
    super(`Schedule is already running: ${id}`);
    this.name = "ScheduleInFlightError";
  }
}

export interface SchedulerRuntimeState {
  started: boolean;
  timers: Map<string, ReturnType<typeof setTimeout>>;
  nextRunAt: Map<string, number>;
  inFlight: Map<string, ScheduleRun>;
}

export interface SchedulerRuntimeSnapshot {
  runningIds: Set<string>;
  activeRuns: Map<string, ScheduleRun>;
  nextRunAt: Map<string, number>;
}

export type ScheduleSessionSpawner = (
  schedule: ScheduleDefinition,
  item: ResolvedSpawnItem,
) => Promise<ScheduleSpawnedSession>;

export interface SchedulerDeps {
  agentDir?: string;
  spawnSession?: ScheduleSessionSpawner;
  runPreCheck?: PreCheckCommandRunner;
  isDirectory?: (path: string) => boolean;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

const SCHEDULER_GLOBAL_KEY: symbol = Symbol.for("pi-web:scheduler");

function getGlobalSchedulerState(): SchedulerRuntimeState {
  const store = globalThis as Record<symbol, SchedulerRuntimeState | undefined>;
  return (store[SCHEDULER_GLOBAL_KEY] ??= {
    started: false,
    timers: new Map(),
    nextRunAt: new Map(),
    inFlight: new Map(),
  });
}

function defaultIsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export async function defaultSpawnScheduledSession(
  schedule: ScheduleDefinition,
  item: ResolvedSpawnItem,
): Promise<ScheduleSpawnedSession> {
  if (!defaultIsDirectory(item.cwd)) {
    throw new Error(`Working directory does not exist: ${item.cwd}`);
  }

  const tempKey = `__sched__${randomUUID()}`;
  const { session, realSessionId } = await startRpcSession(tempKey, "", item.cwd, {
    ...(schedule.model ? { initialModel: schedule.model } : {}),
    ...(schedule.thinkingLevel ? { thinkingLevel: schedule.thinkingLevel } : {}),
  });

  allowFileRoot(item.cwd);
  invalidateSessionListCache();

  if (item.title) {
    await session.send({ type: "set_session_name", name: item.title });
  }

  await session.send({ type: "prompt", message: item.prompt });

  return {
    sessionId: realSessionId,
    ...(item.title ? { title: item.title } : {}),
    cwd: item.cwd,
  };
}

export interface SchedulerController {
  start(): void;
  stop(): void;
  reloadSchedule(id: string): void;
  removeSchedule(id: string): void;
  runScheduleNow(id: string): Promise<ScheduleRun>;
  getRuntimeSnapshot(): SchedulerRuntimeSnapshot;
}

export function createSchedulerController(
  state: SchedulerRuntimeState,
  deps: SchedulerDeps = {},
): SchedulerController {
  const resolveAgentDir = () => deps.agentDir ?? getAgentDir();
  const spawnSession = deps.spawnSession ?? defaultSpawnScheduledSession;
  const runPreCheck = deps.runPreCheck ?? executePreCheckCommand;
  const isDirectory = deps.isDirectory ?? defaultIsDirectory;
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  });
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle));

  function clearScheduleTimer(id: string): void {
    const existing = state.timers.get(id);
    if (existing !== undefined) {
      clearTimer(existing);
      state.timers.delete(id);
    }
    state.nextRunAt.delete(id);
  }

  function armSchedule(schedule: ScheduleDefinition): void {
    clearScheduleTimer(schedule.id);
    if (!state.started || !schedule.enabled) return;
    const delayMs = schedule.intervalSeconds * 1000;
    state.nextRunAt.set(schedule.id, now() + delayMs);
    const handle = setTimer(() => {
      state.timers.delete(schedule.id);
      state.nextRunAt.delete(schedule.id);
      void executeTick(schedule.id, "timer").catch((error) => {
        console.warn(`[pi-web] scheduled run failed for ${schedule.id}:`, error);
      });
    }, delayMs);
    state.timers.set(schedule.id, handle);
  }

  async function executeTick(id: string, trigger: ScheduleRunTrigger): Promise<ScheduleRun | null> {
    if (state.inFlight.has(id)) {
      if (trigger === "manual") throw new ScheduleInFlightError(id);
      return null;
    }

    const agentDir = resolveAgentDir();
    const schedule = readScheduleById(id, agentDir);
    if (!schedule) {
      clearScheduleTimer(id);
      if (trigger === "manual") throw new ScheduleNotFoundError(id);
      return null;
    }

    if (trigger === "timer" && !schedule.enabled) {
      clearScheduleTimer(id);
      return null;
    }

    clearScheduleTimer(id);

    const startMs = now();
    const startedAt = new Date(startMs).toISOString();
    const activeRun: ScheduleRun = {
      id: generateRunId(),
      startedAt,
      status: "running",
      trigger,
      spawnedSessions: [],
      error: "",
    };
    state.inFlight.set(id, activeRun);

    let finalRun: ScheduleRun;
    try {
      let itemsToSpawn: ResolvedSpawnItem[] | null = null;
      let runError = "";
      let skipped = false;

      if (schedule.preCheckCommand && schedule.preCheckCommand.trim().length > 0) {
        const lastRunAt = getLastSuccessfulRunTimestamp(schedule.id, agentDir);
        const execResult = await runPreCheck(schedule, lastRunAt);
        if (!execResult.ok) {
          runError = execResult.error;
        } else {
          const parsed = parsePreCheckOutput(execResult.stdout, schedule, { isDirectory });
          if (parsed.kind === "skipped") {
            skipped = true;
          } else if (parsed.kind === "failed") {
            runError = parsed.error;
          } else {
            itemsToSpawn = parsed.items;
          }
        }
      } else {
        if (!isDirectory(schedule.cwd)) {
          runError = `Working directory does not exist: ${schedule.cwd}`;
        } else if (!schedule.prompt.trim()) {
          runError = "Prompt is empty";
        } else {
          itemsToSpawn = [{ cwd: schedule.cwd, prompt: schedule.prompt.trim() }];
        }
      }

      const spawnedSessions: ScheduleSpawnedSession[] = [];
      const spawnErrors: string[] = [];

      if (itemsToSpawn) {
        for (let i = 0; i < itemsToSpawn.length; i += 1) {
          const item = itemsToSpawn[i];
          try {
            const spawned = await spawnSession(schedule, item);
            spawnedSessions.push(spawned);
            activeRun.spawnedSessions = [...spawnedSessions];
          } catch (error) {
            const label = item.title ? `"${item.title}"` : `item ${i + 1}`;
            spawnErrors.push(`${label}: ${errorMessage(error)}`);
          }
        }
      }

      const finishMs = now();
      const finishedAt = new Date(finishMs).toISOString();
      const durationMs = Math.max(0, finishMs - startMs);

      if (runError) {
        finalRun = {
          ...activeRun,
          finishedAt,
          durationMs,
          status: "failed",
          spawnedSessions,
          error: truncateError(runError),
        };
      } else if (skipped) {
        finalRun = {
          ...activeRun,
          finishedAt,
          durationMs,
          status: "skipped",
          spawnedSessions: [],
          error: "",
        };
      } else if (spawnErrors.length > 0) {
        finalRun = {
          ...activeRun,
          finishedAt,
          durationMs,
          status: "failed",
          spawnedSessions,
          error: truncateError(spawnErrors.join("; ")),
        };
      } else {
        finalRun = {
          ...activeRun,
          finishedAt,
          durationMs,
          status: "ok",
          spawnedSessions,
          error: "",
        };
      }
    } catch (error) {
      const finishMs = now();
      finalRun = {
        ...activeRun,
        finishedAt: new Date(finishMs).toISOString(),
        durationMs: Math.max(0, finishMs - startMs),
        status: "failed",
        error: truncateError(errorMessage(error)),
      };
    } finally {
      state.inFlight.delete(id);
    }

    // Re-read the latest definition: if deleted while in-flight, do not persist runs or re-arm.
    const latest = readScheduleById(id, agentDir);
    if (latest) {
      await appendScheduleRun(id, finalRun, agentDir);
      if (state.started && latest.enabled) {
        armSchedule(latest);
      }
    }

    return finalRun;
  }

  return {
    start() {
      if (state.started) return;
      state.started = true;
      const schedules = readSchedules(resolveAgentDir());
      for (const schedule of schedules) {
        if (schedule.enabled && !state.inFlight.has(schedule.id)) {
          armSchedule(schedule);
        }
      }
    },

    stop() {
      state.started = false;
      for (const handle of state.timers.values()) {
        clearTimer(handle);
      }
      state.timers.clear();
      state.nextRunAt.clear();
    },

    reloadSchedule(id: string) {
      clearScheduleTimer(id);
      if (!state.started || state.inFlight.has(id)) return;
      const schedule = readScheduleById(id, resolveAgentDir());
      if (schedule?.enabled) {
        armSchedule(schedule);
      }
    },

    removeSchedule(id: string) {
      clearScheduleTimer(id);
    },

    async runScheduleNow(id: string): Promise<ScheduleRun> {
      const run = await executeTick(id, "manual");
      if (!run) throw new ScheduleInFlightError(id);
      return run;
    },

    getRuntimeSnapshot(): SchedulerRuntimeSnapshot {
      return {
        runningIds: new Set(state.inFlight.keys()),
        activeRuns: new Map(state.inFlight),
        nextRunAt: new Map(state.nextRunAt),
      };
    },
  };
}

function defaultController(): SchedulerController {
  return createSchedulerController(getGlobalSchedulerState());
}

export function startScheduler(): void {
  defaultController().start();
}

export function stopScheduler(): void {
  defaultController().stop();
}

export function reloadSchedule(id: string): void {
  defaultController().reloadSchedule(id);
}

export function removeSchedule(id: string): void {
  defaultController().removeSchedule(id);
}

export function runScheduleNow(id: string): Promise<ScheduleRun> {
  return defaultController().runScheduleNow(id);
}

export function getSchedulerRuntimeSnapshot(): SchedulerRuntimeSnapshot {
  return defaultController().getRuntimeSnapshot();
}
