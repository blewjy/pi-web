import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import {
  getSchedulerRuntimeSnapshot,
  reloadSchedule,
  startScheduler,
} from "@/lib/scheduler";
import {
  createSchedule,
  getSchedulesFilePath,
  readAllScheduleRuns,
  readSchedules,
  ScheduleValidationError,
} from "@/lib/scheduler-store";
import type {
  ScheduleCreateInput,
  SchedulesApiResponse,
  ScheduleWithRuntime,
} from "@/lib/scheduler-types";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    startScheduler();
    const schedules = readSchedules();
    const allRuns = readAllScheduleRuns();
    const runtime = getSchedulerRuntimeSnapshot();

    const merged: ScheduleWithRuntime[] = schedules.map((schedule) => {
      const persistedRuns = allRuns[schedule.id] ?? [];
      const activeRun = runtime.activeRuns.get(schedule.id);
      return {
        ...schedule,
        running: runtime.runningIds.has(schedule.id),
        nextRunAt: runtime.nextRunAt.get(schedule.id) ?? null,
        recentRuns: activeRun ? [activeRun, ...persistedRuns] : persistedRuns,
      };
    });

    const payload: SchedulesApiResponse = {
      schedules: merged,
      filePath: getSchedulesFilePath(),
      now: Date.now(),
    };
    return NextResponse.json(payload);
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as ScheduleCreateInput;
    const schedule = await createSchedule(body);
    startScheduler();
    reloadSchedule(schedule.id);
    const runtime = getSchedulerRuntimeSnapshot();
    const merged: ScheduleWithRuntime = {
      ...schedule,
      running: runtime.runningIds.has(schedule.id),
      nextRunAt: runtime.nextRunAt.get(schedule.id) ?? null,
      recentRuns: [],
    };
    return NextResponse.json({ schedule: merged }, { status: 201 });
  } catch (error) {
    if (error instanceof ScheduleValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
