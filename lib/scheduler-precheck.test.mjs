import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  executePreCheckCommand,
  expandAndResolveCwd,
  parsePreCheckOutput,
  preCheckEnvironment,
  renderScheduleTemplate,
} = await jiti.import("./scheduler-precheck.ts");

test("renderScheduleTemplate substitutes keys and leaves missing keys empty", () => {
  const out = renderScheduleTemplate(
    "Review {{ mr_url }} ({{mr_title}}) #{{missing}} {{a.b-c}}",
    { mr_url: "https://gitlab.example/1", mr_title: "Fix bug", "a.b-c": "ok" },
  );
  assert.equal(out, "Review https://gitlab.example/1 (Fix bug) # ok");
});

test("expandAndResolveCwd handles ~, relative, absolute, and omitted cwd", () => {
  assert.equal(expandAndResolveCwd(undefined, "/base", "/home/u"), "/base");
  assert.equal(expandAndResolveCwd("~", "/base", "/home/u"), "/home/u");
  assert.equal(expandAndResolveCwd("~/repo", "/base", "/home/u"), join("/home/u", "repo"));
  assert.equal(expandAndResolveCwd("sub/dir", "/base", "/home/u"), join("/base", "sub/dir"));
  assert.equal(expandAndResolveCwd("/abs/path", "/base", "/home/u"), "/abs/path");
});

test("parsePreCheckOutput: empty stdout and [] return skipped", () => {
  const sched = { cwd: "/work", prompt: "Do {{x}}" };
  const opts = { isDirectory: () => true };
  assert.deepEqual(parsePreCheckOutput("", sched, opts), { kind: "skipped" });
  assert.deepEqual(parsePreCheckOutput("   \n\t ", sched, opts), { kind: "skipped" });
  assert.deepEqual(parsePreCheckOutput("[]", sched, opts), { kind: "skipped" });
});

test("parsePreCheckOutput: 3-item JSON array resolves cwd, title, vars coercion, and prompt override", () => {
  const sched = { cwd: "/work", prompt: "Review {{mr_iid}} draft={{draft}} empty={{note}}" };
  const opts = { isDirectory: () => true, homeDir: "/home/dev" };
  const stdout = JSON.stringify([
    { title: "PR 1", cwd: "repo-a", vars: { mr_iid: 498, draft: false, note: null } },
    { title: "PR 2", cwd: "~/repo-b", prompt: "Custom prompt" },
    { vars: { mr_iid: 500, draft: true } },
  ]);
  const res = parsePreCheckOutput(stdout, sched, opts);
  assert.equal(res.kind, "spawn");
  assert.equal(res.items.length, 3);
  assert.deepEqual(res.items[0], {
    cwd: join("/work", "repo-a"),
    title: "PR 1",
    prompt: "Review 498 draft=false empty=",
  });
  assert.deepEqual(res.items[1], {
    cwd: join("/home/dev", "repo-b"),
    title: "PR 2",
    prompt: "Custom prompt",
  });
  assert.deepEqual(res.items[2], {
    cwd: "/work",
    prompt: "Review 500 draft=true empty=",
  });
});

test("parsePreCheckOutput: single JSON object wraps as 1-item batch", () => {
  const sched = { cwd: "/work", prompt: "Hello {{name}}" };
  const res = parsePreCheckOutput(
    JSON.stringify({ title: "Single", vars: { name: "world" } }),
    sched,
    { isDirectory: () => true },
  );
  assert.deepEqual(res, {
    kind: "spawn",
    items: [{ cwd: "/work", title: "Single", prompt: "Hello world" }],
  });
});

test("parsePreCheckOutput: 11-item JSON array rejects the entire batch", () => {
  const sched = { cwd: "/work", prompt: "Run {{i}}" };
  const items = Array.from({ length: 11 }, (_, i) => ({ vars: { i } }));
  const res = parsePreCheckOutput(JSON.stringify(items), sched, { isDirectory: () => true });
  assert.equal(res.kind, "failed");
  assert.match(res.error, /11 > 10/);
});

test("parsePreCheckOutput: invalid JSON starting with [ or { fails cleanly", () => {
  const sched = { cwd: "/work", prompt: "Run" };
  const opts = { isDirectory: () => true };
  assert.equal(parsePreCheckOutput("[not json", sched, opts).kind, "failed");
  assert.equal(parsePreCheckOutput("{bad: true}", sched, opts).kind, "failed");
});

test("parsePreCheckOutput: rejects non-object array elements, nested vars, missing cwd, or empty prompt", () => {
  const sched = { cwd: "/work", prompt: "" };
  const opts = { isDirectory: (p) => p === "/work" };

  assert.equal(parsePreCheckOutput("[123]", sched, opts).kind, "failed");
  assert.equal(parsePreCheckOutput(JSON.stringify([{ prompt: "ok", vars: { nested: { a: 1 } } }]), sched, opts).kind, "failed");
  assert.equal(parsePreCheckOutput(JSON.stringify([{ prompt: "ok", cwd: "/nope" }]), sched, opts).kind, "failed");
  assert.equal(parsePreCheckOutput(JSON.stringify([{ title: "No prompt" }]), sched, opts).kind, "failed");
});

test("parsePreCheckOutput: plain non-JSON text interpolates {{output}} or appends", () => {
  const opts = { isDirectory: () => true };
  const withPlaceholder = parsePreCheckOutput(
    "3 failing pods",
    { cwd: "/work", prompt: "Investigate: {{output}}." },
    opts,
  );
  assert.deepEqual(withPlaceholder, {
    kind: "spawn",
    items: [{ cwd: "/work", prompt: "Investigate: 3 failing pods." }],
  });

  const withoutPlaceholder = parsePreCheckOutput(
    "line1\nline2",
    { cwd: "/work", prompt: "Check this:" },
    opts,
  );
  assert.deepEqual(withoutPlaceholder, {
    kind: "spawn",
    items: [{ cwd: "/work", prompt: "Check this:\n\nline1\nline2" }],
  });
});

test("preCheckEnvironment strips sensitive server env vars and injects PI_SCHEDULE_*", () => {
  const env = preCheckEnvironment(
    { id: "sch_1", name: "My Job" },
    "2026-01-01T00:00:00.000Z",
    {
      PATH: "/usr/bin",
      PORT: "30141",
      NODE_ENV: "production",
      NEXT_PUBLIC_FOO: "bar",
      PI_WEB_PASSWORD: "secret",
    },
  );
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.PORT, undefined);
  assert.equal(env.NODE_ENV, undefined);
  assert.equal(env.NEXT_PUBLIC_FOO, undefined);
  assert.equal(env.PI_WEB_PASSWORD, undefined);
  assert.equal(env.PI_SCHEDULE_ID, "sch_1");
  assert.equal(env.PI_SCHEDULE_NAME, "My Job");
  assert.equal(env.PI_SCHEDULE_LAST_RUN_AT, "2026-01-01T00:00:00.000Z");
});

test("executePreCheckCommand runs command, captures non-zero stderr, and enforces timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-sched-precheck-"));
  try {
    const okRes = await executePreCheckCommand(
      {
        id: "sch_1",
        name: "Echo",
        cwd: dir,
        preCheckCommand: 'printf "%s" "$PI_SCHEDULE_ID:$PI_SCHEDULE_LAST_RUN_AT"',
        preCheckTimeoutSeconds: 5,
      },
      "2026-01-01T00:00:00.000Z",
    );
    assert.deepEqual(okRes, { ok: true, stdout: "sch_1:2026-01-01T00:00:00.000Z" });

    const failRes = await executePreCheckCommand(
      {
        id: "sch_1",
        name: "Fail",
        cwd: dir,
        preCheckCommand: "echo 'boom stderr' >&2; exit 2",
        preCheckTimeoutSeconds: 5,
      },
      "",
    );
    assert.equal(failRes.ok, false);
    assert.match(failRes.error, /boom stderr/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
