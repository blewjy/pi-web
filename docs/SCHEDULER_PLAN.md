# Pi Web Scheduler (`Settings › Schedules`) — Implementation Plan (v1)

## 1. Overview

Add an in-process interval scheduler to `pi-web` managed through **Settings › Schedules**. Schedules run automatically while `pi-web` is running, support an optional zero-LLM **pre-check command** with **fan-out** (spawning one independent `pi-web` session per item, each in its own `cwd` with its own title), and record bounded run history with direct links to spawned sessions.

### Goals (v1)
- Interval-only scheduling (`intervalSeconds`, minimum `30s`).
- Two execution modes:
  1. **Direct prompt** (`preCheckCommand` omitted): spawns 1 session per tick with the configured prompt and `cwd`.
  2. **Pre-check gated + fan-out** (`preCheckCommand` set): runs a local command first (0 LLM tokens); skips if empty, fans out 1 session per JSON item, or rejects the entire batch if it exceeds **10 items**.
- Sessions spawned by the scheduler are normal `pi-web` sessions created via `startRpcSession()` — they appear immediately in the sidebar with live streaming, unread indicators, and notifications.
- Clean isolation from upstream `pi-web` code (dedicated `lib/scheduler*.ts`, `app/api/schedules/**`, `components/SchedulesConfig.tsx`, minimal touchpoints in existing files).
- Full mobile + desktop support inside `SettingsPanel` using `ConfigDetailNavigationContext` and shared `SettingsUi` blocks.

### Non-Goals (v1)
- Cron / calendar time-of-day expressions (`09:00` Mon–Fri) — deferred to v2.
- Running when `pi-web` is closed (relies on `pi-web` being open).
- Per-schedule configurable batch cap (fixed built-in safety cap of `10` items).
- Reusing a single session across ticks (always spawns fresh sessions).

---

## 2. On-Disk Persistence

Follow `pi-web`'s existing agent-dir storage convention (`~/.pi/agent/`, resolved via `getAgentDir()` from `@earendil-works/pi-coding-agent` or `lib/paths.ts`, same as `lib/session-ui-state.ts`).

### 2.1 Schedule Definitions: `~/.pi/agent/pi-web-schedules.json`
Contains only user-editable schedule definitions (no high-churn run timestamps):
```json
{
  "version": 1,
  "schedules": [
    {
      "id": "sch_a1b2c3d4",
      "name": "Lending PR Reviewer",
      "enabled": true,
      "intervalSeconds": 300,
      "cwd": "/Users/bryan.lew/Work",
      "preCheckCommand": "node /Users/bryan.lew/Scripts/check-lending-prs.mjs",
      "preCheckTimeoutSeconds": 30,
      "prompt": "Review GitLab MR {{mr_url}} ({{mr_title}}). Use glab to fetch the diff and existing comments, inspect surrounding code locally, and output concise, high-signal findings.",
      "model": {
        "provider": "anthropic",
        "modelId": "claude-sonnet-4-6"
      },
      "thinkingLevel": "medium",
      "createdAt": "2026-12-04T03:00:00.000Z",
      "updatedAt": "2026-12-04T03:00:00.000Z"
    }
  ]
}
```
- Optional fields: `preCheckCommand`, `preCheckTimeoutSeconds` (default `30`), `model`, `thinkingLevel`.
- Atomic writes (temp file in same directory + `rename`), serialized through a `Symbol.for("pi-web:schedules-write-queue")` promise queue (matching `lib/session-ui-state.ts`).
- Corrupt JSON handling: back up to `.corrupt-<timestamp>` and start empty (matching `lib/session-ui-state.ts`).

### 2.2 Run History: `~/.pi/agent/pi-web-schedule-runs.json`
Separated from definitions to avoid churning `pi-web-schedules.json` every tick:
```json
{
  "version": 1,
  "runs": {
    "sch_a1b2c3d4": [
      {
        "id": "run_1",
        "startedAt": "2026-12-04T03:10:00.000Z",
        "finishedAt": "2026-12-04T03:10:02.140Z",
        "durationMs": 2140,
        "status": "ok",
        "trigger": "timer",
        "spawnedSessions": [
          { "sessionId": "9f2c...", "title": "LAMS !498", "cwd": "/Users/bryan.lew/Work/lending-account-management-service" }
        ],
        "error": ""
      }
    ]
  }
}
```
- `status`: `"running" | "ok" | "skipped" | "failed"`.
- `trigger`: `"timer" | "manual"`.
- Keep only the latest **20 runs** per schedule (prune older entries on write).
- Remove a schedule's run history when the schedule is deleted.

---

## 3. Pre-Check Command Interface

When `preCheckCommand` is set and non-empty:

### 3.1 Execution
- Executed via `/bin/sh -c <preCheckCommand>` (or OS shell) with:
  - `cwd`: `schedule.cwd`
  - `timeout`: `(schedule.preCheckTimeoutSeconds ?? 30) * 1000` ms
  - `maxBuffer`: `1024 * 1024` (1 MiB)
  - `env`: inherit `process.env` **minus** `PORT`, `NODE_ENV`, `NEXT_*`, `PI_WEB_PASSWORD` (same hygiene as `updateCheckEnvironment()` in `lib/plugin-updates.ts`), **plus**:
    - `PI_SCHEDULE_ID`: `schedule.id`
    - `PI_SCHEDULE_NAME`: `schedule.name`
    - `PI_SCHEDULE_LAST_RUN_AT`: ISO timestamp of the last `"ok"` or `"skipped"` run (empty string on first run)

### 3.2 Exit Code & Stdout Parsing
- **Non-zero exit code or timeout**: mark run `"failed"`, store trimmed `stderr` (or error message, truncated to 500 chars), spawn **0 sessions**.
- **Exit code `0`**: trim `stdout`:
  1. **Empty string `""`** → mark run `"skipped"`, spawn **0 sessions**.
  2. **Starts with `[` or `{` (attempt `JSON.parse`)**:
     - If JSON parses to an **array**:
       - `length === 0` → mark run `"skipped"`, spawn **0 sessions**.
       - `length > 10` (`MAX_BATCH_ITEMS = 10`) → **reject the entire batch**: mark run `"failed"` with `error: "Batch exceeded limit (N > 10 items)"`, spawn **0 sessions**.
       - `1..10` items → validate each element as `PreCheckItem`:
         ```ts
         interface PreCheckItem {
           cwd?: string;                  // overrides schedule.cwd
           title?: string;                // sets session name via set_session_name
           prompt?: string;               // overrides schedule.prompt completely
           vars?: Record<string, string>; // substituted into schedule.prompt as {{key}}
         }
         ```
         Each item must produce a non-empty prompt (via `item.prompt` or rendering `schedule.prompt` with `item.vars`) and an existing `cwd` directory. If any item is invalid (e.g. missing `cwd` on disk or empty prompt), fail the run cleanly before spawning any sessions (or record the exact validation error).
     - If JSON parses to a single object → wrap as `[obj]` and treat as a 1-item array.
     - If JSON syntax is invalid → treat as `"failed"` (`Invalid JSON output from pre-check command`) rather than silently dumping broken JSON into an LLM prompt.
  3. **Plain non-JSON text** → spawns **1 session** using `schedule.cwd`, rendering `schedule.prompt` with `{{output}}` replaced by `stdout` (or appending `\n\n<stdout>` if `{{output}}` is not in `schedule.prompt`).

### 3.3 Template Interpolation (`lib/scheduler-template.ts`)
- Simple, safe `{{key}}` replacement: `template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_, k) => vars[k] ?? "")`.
- Pure function, unit-tested.

---

## 4. Session Spawning & Server Runtime (`lib/scheduler.ts`)

### 4.1 Spawning Each Session
Reuse the exact same flow as `app/api/agent/new/route.ts` (extracting or calling a shared helper if clean, without changing `/api/agent/new`'s external behavior):
1. Verify `existsSync(targetCwd)`.
2. Call `startRpcSession(\`__sched__${randomUUID()}\`, "", targetCwd, { initialModel, thinkingLevel })`.
3. Call `allowFileRoot(targetCwd)` and `invalidateSessionListCache()`.
4. If `item.title` is set, set the session name via `session.send({ type: "set_session_name", name: item.title })` (verify the exact RPC command name in `lib/rpc-manager.ts` before implementing — if `set_session_name` is supported on the live session, use it so `session_info_changed` fires and the sidebar immediately displays the title).
5. Send `{ type: "prompt", message: renderedPrompt }` via `session.send(...)`.
6. **Sequential dispatch**: spawn items one by one in a `for...of` loop (awaiting session creation + prompt acceptance, *not* waiting for the full LLM turn to finish) to avoid simultaneous MCP/process startup spikes.

### 4.2 Singleton & Lifecycle
- Store runtime state on `globalThis[Symbol.for("pi-web:scheduler")]`:
  - `started: boolean`
  - `timers: Map<string, ReturnType<typeof setTimeout>>` (per-schedule next-tick timer)
  - `nextRunAt: Map<string, number>` (epoch ms, exposed to UI for `"next run in 3m"`)
  - `inFlight: Set<string>` (prevents overlapping runs of the same schedule)
- **Boot**: call `startScheduler()` from `instrumentation-node.ts` (non-blocking).
- **Shutdown**: register `stopScheduler()` alongside `shutdownStreams` on `SIGINT`/`SIGTERM` in `instrumentation-node.ts` so timers are cleared cleanly.
- **Re-arming**:
  - Use `setTimeout` (not `setInterval`), re-arming **after** each tick finishes for `intervalSeconds * 1000` ms. This guarantees zero overlap even if a pre-check takes 25s.
  - When a schedule is created, updated, enabled, disabled, or deleted via API, call `scheduler.reloadSchedule(id)` / `scheduler.removeSchedule(id)` immediately so timers stay in sync without restarting the server.
- **Manual run (`Run now`)**:
  - Reject with `409 Conflict` if that schedule is already `inFlight`.
  - Runs the same pipeline immediately (with `trigger: "manual"`), returns the run result, and resets the next scheduled timer.

---

## 5. API Routes

Add under `app/api/schedules/`:

| Route | Method | Purpose |
|---|---|---|
| `app/api/schedules/route.ts` | `GET` | List all schedules merged with runtime info (`running`, `nextRunAt`, `recentRuns[]`) and the storage file path. |
| `app/api/schedules/route.ts` | `POST` | Create a new schedule. Validates `name`, `intervalSeconds >= 30`, `cwd` exists, `prompt` (required unless `preCheckCommand` provides prompts), optional `model`/`thinkingLevel`. Starts its timer if `enabled`. |
| `app/api/schedules/[id]/route.ts` | `PATCH` | Update any editable fields (including toggling `enabled`). Re-arms or clears its timer. |
| `app/api/schedules/[id]/route.ts` | `DELETE` | Stop timer, remove schedule from `pi-web-schedules.json`, prune its runs from `pi-web-schedule-runs.json`. |
| `app/api/schedules/[id]/run/route.ts` | `POST` | Trigger an immediate run (`trigger: "manual"`). Returns the `ScheduleRun` object (including `spawnedSessions`). |

---

## 6. UI Implementation (`Settings › Schedules`)

Follow the exact visual layout approved in the mockups and `docs/agents/settings-ui.md`:

### 6.1 Navigation Wiring (minimal touchpoints)
1. `lib/settings-navigation.ts`:
   - Add `"schedules"` to `SETTINGS_SECTION_VALUES`.
   - Do **not** add `"schedules"` to `PROJECT_SECTIONS` (schedules are global, like `models` and `mcp`).
   - Update `selectionKey()` to return `section` when `section === "schedules"`.
2. `components/SettingsPanel.tsx`:
   - Add a clock/calendar SVG icon case for `section === "schedules"` in `SettingsSectionIcon`.
   - Render `<SchedulesConfig cwd={cwd} onOpenSession={(id) => { onSelectSession?.(id); onClose(); }} />` when `activeSection === "schedules"`.
   - Pass `onSelectSession` from `components/AppShell.tsx` into `SettingsPanel` so clicking a spawned session chip in Recent Runs closes Settings and opens that session immediately.
3. `lib/i18n/messages/*.ts`:
   - Add i18n keys for `settings.schedules` and the Schedules panel strings (keep copy minimal per `AGENTS.md`: *"Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining."*).

### 6.2 `components/SchedulesConfig.tsx`
Two-pane split view reusing `ConfigDetailNavigationContext`, `ConfigSwitch`, `ConfigButton`, and `DirectoryPicker` (for `Browse`):
- **Left list pane**:
  - Heading `Schedules` + count.
  - `+ Add schedule` action row.
  - One row per schedule: name, status dot + `every <interval> · <lastStatus | paused>`, and inline `ConfigSwitch` (toggles `enabled` via `PATCH /api/schedules/[id]`).
- **Right detail pane (existing schedule)**:
  - Header: schedule name, `every <interval> · next run in <relative>` (or `paused` / `running…`), **Run now** button, and enable `ConfigSwitch`.
  - Form fields:
    - `Name` (text input)
    - `Interval` (preset select: `1m`, `5m`, `15m`, `30m`, `1h`, `6h`, `24h`, plus `Custom…` option revealing a duration/seconds input, min `30s`)
    - `Working directory` (path input + `Browse` button opening `DirectoryPicker`)
    - `Pre-check command (optional)` (monospace input)
    - `Prompt` (textarea)
    - `Model` (dropdown populated from `GET /api/models`, with `Default` option)
    - `Thinking` (dropdown: `Default`, `off`, `minimal`, `low`, `medium`, `high`, `xhigh`)
  - Footer: `Delete` (with inline confirmation or direct confirm) on left, `Save` on right.
  - **Recent runs** section (bottom of detail pane):
    - Shows latest runs with timestamp (`HH:MM`), status pill (`ok` / `skipped` / `failed` / `running`), duration, and:
      - for `ok`: clickable session chips (`↗ <title or shortId>`) that open the session and close Settings.
      - for `skipped`: muted `No new items`.
      - for `failed`: inline error text (e.g. `Batch exceeded limit (14 > 10 items)`).
- **Right detail pane (new schedule / empty state)**:
  - Header: `New schedule` + `~/.pi/agent/pi-web-schedules.json`.
  - Same form fields, `cwd` prefilled with current `cwd` (if any), `Create` button in footer.
- **Live refresh**: While `SchedulesConfig` is open, poll `GET /api/schedules` every 5s (or refresh after mutations / `Run now`) so `next run in …` and `Recent runs` stay up to date.

---

## 7. File Inventory

### New files
- `lib/scheduler-types.ts` — shared TypeScript types & constants (`MAX_BATCH_ITEMS = 10`, `MIN_INTERVAL_SECONDS = 30`, `MAX_RUNS_PER_SCHEDULE = 20`)
- `lib/scheduler-store.ts` — atomic read/write for `pi-web-schedules.json` and `pi-web-schedule-runs.json`
- `lib/scheduler-precheck.ts` — pre-check execution, stdout JSON/plain-text parsing, batch-size guard, template rendering
- `lib/scheduler.ts` — singleton timer loop on `globalThis`, `inFlight` locking, sequential session fan-out
- `lib/scheduler-precheck.test.mjs` — unit tests for pre-check parsing, batch > 10 rejection, invalid JSON, plain-text fallback, template interpolation
- `lib/scheduler-store.test.mjs` — unit tests for atomic read/write, corrupt-file backup, run history pruning
- `lib/scheduler.test.mjs` — unit tests for timer scheduling, `inFlight` non-overlap, fan-out dispatch with mocked session spawner
- `app/api/schedules/route.ts` — `GET`, `POST`
- `app/api/schedules/[id]/route.ts` — `PATCH`, `DELETE`
- `app/api/schedules/[id]/run/route.ts` — `POST`
- `components/SchedulesConfig.tsx` — Settings › Schedules UI

### Minimal edits to existing files
- `instrumentation-node.ts` — call `startScheduler()` on boot and `stopScheduler()` on `SIGINT`/`SIGTERM`
- `lib/settings-navigation.ts` — add `"schedules"` section
- `components/SettingsPanel.tsx` — add Schedules icon, section entry, and `onSelectSession` prop
- `components/AppShell.tsx` — pass `handleSelectSession` into `SettingsPanel`
- `lib/i18n/messages/*.ts` — add schedule UI strings
- `app/settings.css` — minimal CSS rules for run history rows & status pills (matching existing `--bg-panel`, `--border`, `--accent` variables)

---

## 8. Verification Plan

1. **Unit tests**: `node --test lib/scheduler-precheck.test.mjs lib/scheduler-store.test.mjs lib/scheduler.test.mjs`
   - Empty stdout & `[]` → `skipped`, 0 sessions.
   - 3-item JSON array → spawns 3 sessions with distinct `cwd` and `title`.
   - 11-item JSON array → `failed`, 0 sessions spawned, clear error message.
   - Invalid JSON starting with `[` → `failed`, 0 sessions spawned.
   - Plain text stdout → 1 session with `{{output}}` interpolated.
   - Non-zero exit / timeout → `failed`, stderr captured.
   - Concurrent `runNow` while `inFlight` → rejected cleanly.
2. **Typecheck & lint**:
   - `node_modules/.bin/tsc --noEmit`
   - `npm run lint`
   - Remember: **never run `next build` while `npm run dev` is running** (per `AGENTS.md`).
3. **Browser check (on `npm run dev` port 30141)**:
   - Open Settings › Schedules, create a schedule with a simple `echo '[{"title":"Test 1","vars":{"x":"hello"}}]'` pre-check, click **Run now**, verify:
     - New session appears immediately in the sidebar with title `"Test 1"`.
     - Recent runs shows `ok` with clickable `↗ Test 1` chip.
     - Clicking the chip closes Settings and opens that session.
   - Test toggling pause/resume, editing interval, and deleting the test schedule.
