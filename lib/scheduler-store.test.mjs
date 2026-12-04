import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  appendScheduleRun,
  createSchedule,
  deleteSchedule,
  getLastSuccessfulRunTimestamp,
  getSchedulesFilePath,
  readScheduleById,
  readScheduleRuns,
  readSchedules,
  ScheduleValidationError,
  updateSchedule,
} = await jiti.import("./scheduler-store.ts");

test("create, read, update, and delete schedules with validation", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-sched-store-"));
  const workDir = mkdtempSync(join(tmpdir(), "pi-sched-cwd-"));
  try {
    assert.deepEqual(readSchedules(agentDir), []);

    await assert.rejects(
      () => createSchedule({ name: "", intervalSeconds: 60, cwd: workDir, prompt: "hi" }, agentDir),
      ScheduleValidationError,
    );
    await assert.rejects(
      () => createSchedule({ name: "Too fast", intervalSeconds: 10, cwd: workDir, prompt: "hi" }, agentDir),
      ScheduleValidationError,
    );
    await assert.rejects(
      () => createSchedule({ name: "No prompt", intervalSeconds: 60, cwd: workDir, prompt: "" }, agentDir),
      ScheduleValidationError,
    );
    await assert.rejects(
      () => createSchedule({ name: "Bad dir", intervalSeconds: 60, cwd: join(workDir, "missing"), prompt: "hi" }, agentDir),
      ScheduleValidationError,
    );

    const created = await createSchedule(
      {
        name: "PR Reviewer",
        intervalSeconds: 300,
        cwd: workDir,
        preCheckCommand: "echo '[]'",
        prompt: "Review {{url}}",
        model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
        thinkingLevel: "medium",
      },
      agentDir,
    );
    assert.match(created.id, /^sch_[0-9a-f]{8}$/);
    assert.equal(created.enabled, true);
    assert.equal(readScheduleById(created.id, agentDir)?.name, "PR Reviewer");

    const updated = await updateSchedule(
      created.id,
      { enabled: false, intervalSeconds: 600, model: null, thinkingLevel: null },
      agentDir,
    );
    assert.equal(updated.enabled, false);
    assert.equal(updated.intervalSeconds, 600);
    assert.equal(updated.model, undefined);
    assert.equal(updated.thinkingLevel, undefined);

    const removed = await deleteSchedule(created.id, agentDir);
    assert.equal(removed, true);
    assert.equal(readScheduleById(created.id, agentDir), null);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("backs up corrupt schedules file on write and recovers cleanly", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-sched-corrupt-"));
  const workDir = mkdtempSync(join(tmpdir(), "pi-sched-cwd-"));
  try {
    writeFileSync(getSchedulesFilePath(agentDir), "{not valid json", "utf8");
    assert.deepEqual(readSchedules(agentDir), []);

    const created = await createSchedule(
      { name: "Recovered", intervalSeconds: 60, cwd: workDir, prompt: "Hello" },
      agentDir,
    );
    assert.equal(readSchedules(agentDir).length, 1);
    assert.equal(readSchedules(agentDir)[0].id, created.id);

    const files = readdirSync(agentDir);
    assert.ok(files.some((f) => f.startsWith("pi-web-schedules.json.corrupt-")));
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("prunes run history to latest 20 entries and removes runs on schedule delete", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-sched-runs-"));
  const workDir = mkdtempSync(join(tmpdir(), "pi-sched-cwd-"));
  try {
    const schedule = await createSchedule(
      { name: "History test", intervalSeconds: 60, cwd: workDir, prompt: "Ping" },
      agentDir,
    );

    for (let i = 1; i <= 25; i += 1) {
      await appendScheduleRun(
        schedule.id,
        {
          id: `run_${i}`,
          startedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
          finishedAt: new Date(Date.UTC(2026, 0, 1, 0, i, 1)).toISOString(),
          durationMs: 1000,
          status: i === 25 ? "failed" : "ok",
          trigger: "timer",
          spawnedSessions: [],
          error: i === 25 ? "err" : "",
        },
        agentDir,
      );
    }

    const runs = readScheduleRuns(schedule.id, agentDir);
    assert.equal(runs.length, 20);
    assert.equal(runs[0].id, "run_25");
    assert.equal(runs[19].id, "run_6");
    // Last ok/skipped run skips run_25 (failed) and returns run_24.
    assert.equal(
      getLastSuccessfulRunTimestamp(schedule.id, agentDir),
      new Date(Date.UTC(2026, 0, 1, 0, 24)).toISOString(),
    );

    await deleteSchedule(schedule.id, agentDir);
    assert.deepEqual(readScheduleRuns(schedule.id, agentDir), []);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});
