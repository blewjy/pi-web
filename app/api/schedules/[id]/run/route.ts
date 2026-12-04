import { NextResponse } from "next/server";
import { errorMessage } from "@/lib/errors";
import {
  getSchedulerRuntimeSnapshot,
  runScheduleNow,
  ScheduleInFlightError,
  startScheduler,
} from "@/lib/scheduler";
import { ScheduleNotFoundError } from "@/lib/scheduler-store";

export const dynamic = "force-dynamic";

export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await context.params;
    startScheduler();
    const run = await runScheduleNow(id);
    const runtime = getSchedulerRuntimeSnapshot();
    return NextResponse.json({
      run,
      nextRunAt: runtime.nextRunAt.get(id) ?? null,
    });
  } catch (error) {
    if (error instanceof ScheduleNotFoundError) {
      return NextResponse.json({ error: error.message }, { status: 404 });
    }
    if (error instanceof ScheduleInFlightError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
