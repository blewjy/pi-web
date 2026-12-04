import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import {
  getSchedulerRuntimeSnapshot,
  reloadSchedule,
  removeSchedule,
  startScheduler,
} from "@/lib/scheduler";
import {
  deleteSchedule,
  readScheduleRuns,
  ScheduleNotFoundError,
  ScheduleValidationError,
  updateSchedule,
} from "@/lib/scheduler-store";
import type { ScheduleUpdateInput, ScheduleWithRuntime } from "@/lib/scheduler-types";

export const dynamic = "force-dynamic";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await context.params;
    const body = (await request.json()) as ScheduleUpdateInput;
    const schedule = await updateSchedule(id, body);
    startScheduler();
    reloadSchedule(schedule.id);
    const runtime = getSchedulerRuntimeSnapshot();
    const persistedRuns = readScheduleRuns(schedule.id);
    const activeRun = runtime.activeRuns.get(schedule.id);
    const merged: ScheduleWithRuntime = {
      ...schedule,
      running: runtime.runningIds.has(schedule.id),
      nextRunAt: runtime.nextRunAt.get(schedule.id) ?? null,
      recentRuns: activeRun ? [activeRun, ...persistedRuns] : persistedRuns,
    };
    return NextResponse.json({ schedule: merged });
  } catch (error) {
    if (error instanceof ScheduleNotFoundError) {
      return NextResponse.json({ error: error.message }, { status: 404 });
    }
    if (error instanceof ScheduleValidationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await context.params;
    removeSchedule(id);
    const removed = await deleteSchedule(id);
    if (!removed) {
      return NextResponse.json({ error: `Schedule not found: ${id}` }, { status: 404 });
    }
    return NextResponse.json({ deleted: true });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
