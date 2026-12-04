import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createSchedule, deleteSchedule, readScheduleRuns } = await jiti.import("./scheduler-store.ts");
const { createSchedulerController, ScheduleInFlightError } = await jiti.import("./scheduler.ts");

function makeState() {
  return {
    started: false,
    timers: new Map(),
    nextRunAt: new Map(),
    inFlight: new Map(),
  };
}

function makeFakeTimers() {
  let nextId = 1;
  const scheduled = new Map();
  return {
    scheduled,
    setTimer(fn, ms) {
      const id = nextId++;
      scheduled.set(id, { fn, ms });
      return id;
    },
    clearTimer(id) {
      scheduled.delete(id);
    },
  };
}

test("start arms full interval for enabled schedules only and stop clears timers", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-sched-ctrl-"));
  const workDir = mkdtempSync(join(tmpdir(), "pi-sched-cwd-"));
  try {
    const enabled = await createSchedule(
      { name: "Enabled", enabled: true, intervalSeconds: 120, cwd: workDir, prompt: "Go" },
      agentDir,
    );
    await createSchedule(
      { name: "Paused", enabled: false, intervalSeconds: 60, cwd: workDir, prompt: "Stop" },
      agentDir,
    );

    const state = makeState();
    const timers = makeFakeTimers();
    const controller = createSchedulerController(state, {
      agentDir,
      now: () => 1_000_000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });

    controller.start();
    assert.equal(timers.scheduled.size, 1);
    const snap = controller.getRuntimeSnapshot();
    assert.equal(snap.nextRunAt.get(enabled.id), 1_000_000 + 120_000);

    controller.stop();
    assert.equal(timers.scheduled.size, 0);
    assert.equal(controller.getRuntimeSnapshot().nextRunAt.size, 0);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("fan-out spawns sessions sequentially and records partial failures without dropping succeeded sessions", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-sched-fanout-"));
  const workDir = mkdtempSync(join(tmpdir(), "pi-sched-cwd-"));
  try {
    const schedule = await createSchedule(
      {
        name: "Fanout",
        enabled: false,
        intervalSeconds: 300,
        cwd: workDir,
        preCheckCommand: "mock",
        prompt: "Task {{n}}",
      },
      agentDir,
    );

    const spawnedOrder = [];
    const state = makeState();
    const timers = makeFakeTimers();
    const controller = createSchedulerController(state, {
      agentDir,
      isDirectory: () => true,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      runPreCheck: async () => ({
        ok: true,
        stdout: JSON.stringify([
          { title: "One", vars: { n: 1 } },
          { title: "Two", vars: { n: 2 } },
          { title: "Three", vars: { n: 3 } },
        ]),
      }),
      spawnSession: async (_sched, item) => {
        spawnedOrder.push(item.title);
        if (item.title === "Two") throw new Error("provider unavailable");
        return { sessionId: `sess_${item.title}`, title: item.title, cwd: item.cwd };
      },
    });

    const run = await controller.runScheduleNow(schedule.id);
    assert.deepEqual(spawnedOrder, ["One", "Two", "Three"]);
    assert.equal(run.status, "failed");
    assert.equal(run.trigger, "manual");
    assert.equal(run.spawnedSessions.length, 2);
    assert.equal(run.spawnedSessions[0].sessionId, "sess_One");
    assert.equal(run.spawnedSessions[1].sessionId, "sess_Three");
    assert.match(run.error, /Two.*provider unavailable/);
    // Paused schedule must not arm a timer after manual run.
    assert.equal(timers.scheduled.size, 0);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("concurrent runScheduleNow while inFlight rejects with ScheduleInFlightError and exposes running state", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-sched-inflight-"));
  const workDir = mkdtempSync(join(tmpdir(), "pi-sched-cwd-"));
  try {
    const schedule = await createSchedule(
      { name: "Slow", enabled: true, intervalSeconds: 60, cwd: workDir, prompt: "Work" },
      agentDir,
    );

    let releaseSpawn;
    const spawnGate = new Promise((resolve) => { releaseSpawn = resolve; });

    const state = makeState();
    const timers = makeFakeTimers();
    const controller = createSchedulerController(state, {
      agentDir,
      isDirectory: () => true,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      spawnSession: async (_sched, item) => {
        await spawnGate;
        return { sessionId: "sess_slow", cwd: item.cwd };
      },
    });

    controller.start();
    const firstRunPromise = controller.runScheduleNow(schedule.id);

    // Snapshot while inFlight shows running status.
    const snap = controller.getRuntimeSnapshot();
    assert.equal(snap.runningIds.has(schedule.id), true);
    assert.equal(snap.activeRuns.get(schedule.id)?.status, "running");

    await assert.rejects(() => controller.runScheduleNow(schedule.id), ScheduleInFlightError);

    releaseSpawn();
    const finished = await firstRunPromise;
    assert.equal(finished.status, "ok");
    assert.equal(controller.getRuntimeSnapshot().runningIds.has(schedule.id), false);
    assert.equal(readScheduleRuns(schedule.id, agentDir).length, 1);
    // Enabled schedule re-arms after finishing.
    assert.equal(timers.scheduled.size, 1);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("deleting a schedule while inFlight suppresses persisting its run and re-arming", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-sched-del-inflight-"));
  const workDir = mkdtempSync(join(tmpdir(), "pi-sched-cwd-"));
  try {
    const schedule = await createSchedule(
      { name: "Ephemeral", enabled: true, intervalSeconds: 60, cwd: workDir, prompt: "Work" },
      agentDir,
    );

    let releaseSpawn;
    const spawnGate = new Promise((resolve) => { releaseSpawn = resolve; });
    const state = makeState();
    const timers = makeFakeTimers();
    const controller = createSchedulerController(state, {
      agentDir,
      isDirectory: () => true,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      spawnSession: async (_sched, item) => {
        await spawnGate;
        return { sessionId: "sess_x", cwd: item.cwd };
      },
    });

    controller.start();
    const runPromise = controller.runScheduleNow(schedule.id);
    await deleteSchedule(schedule.id, agentDir);
    controller.removeSchedule(schedule.id);

    releaseSpawn();
    await runPromise;

    assert.deepEqual(readScheduleRuns(schedule.id, agentDir), []);
    assert.equal(timers.scheduled.size, 0);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});
