"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { shortenPath } from "@/lib/display-path";
import { errorMessage } from "@/lib/errors";
import { readJsonOrThrow } from "@/lib/fetch-json";
import {
  formatDurationCompact,
  formatIntervalShort,
  formatRelativeCountdown,
  INTERVAL_PRESETS,
  MIN_INTERVAL_SECONDS,
  type ScheduleModelRef,
  type ScheduleRun,
  type SchedulesApiResponse,
  type ScheduleSpawnedSession,
  type ScheduleWithRuntime,
} from "@/lib/scheduler-types";
import {
  getLastSettingsSelection,
  setLastSettingsSelection,
} from "@/lib/settings-navigation";
import { THINKING_LEVELS } from "@/lib/thinking-levels";
import { DirectoryPicker } from "./DirectoryPicker";
import {
  ConfigButton,
  ConfigDetail,
  ConfigDetailActions,
  ConfigDetailHeader,
  ConfigDetailHeaderInfo,
  ConfigDetailStack,
  ConfigDetailTitle,
  ConfigEmptyState,
  ConfigField,
  ConfigFooter,
  ConfigListAction,
  ConfigPanelShell,
  ConfigSectionTitle,
  ConfigSidebar,
  ConfigSidebarGroupLabel,
  ConfigSidebarItem,
  ConfigSidebarList,
  ConfigSidebarText,
  ConfigSplitView,
  ConfigStatusDot,
  ConfigSwitch,
  useConfigDetailNavigation,
} from "./SettingsUi";

interface Props {
  embedded?: boolean;
  cwd: string | null;
  onClose: () => void;
  onOpenSession?: (sessionId: string, meta?: { cwd?: string; title?: string }) => void;
}

interface ModelListItem {
  id: string;
  name: string;
  provider: string;
  providerName?: string;
}

interface ScheduleDraft {
  name: string;
  enabled: boolean;
  intervalSeconds: number;
  customInterval: boolean;
  customSecondsText: string;
  cwd: string;
  preCheckCommand: string;
  prompt: string;
  modelValue: string; // "" or "provider::modelId"
  thinkingLevel: string; // "" or ThinkingLevel
}

const controlStyle: CSSProperties = {
  width: "100%",
  height: 34,
  padding: "0 10px",
  border: "1px solid var(--border)",
  borderRadius: 6,
  background: "var(--bg-panel)",
  color: "var(--text)",
  fontSize: 12.5,
  outline: "none",
};

const monoControlStyle: CSSProperties = {
  ...controlStyle,
  fontFamily: "var(--font-mono)",
  fontSize: 12,
};

function encodeModelValue(model?: ScheduleModelRef): string {
  return model ? `${model.provider}::${model.modelId}` : "";
}

function decodeModelValue(value: string): ScheduleModelRef | null {
  if (!value) return null;
  const idx = value.indexOf("::");
  if (idx <= 0) return null;
  const provider = value.slice(0, idx);
  const modelId = value.slice(idx + 2);
  if (!provider || !modelId) return null;
  return { provider, modelId };
}

function isPresetInterval(seconds: number): boolean {
  return INTERVAL_PRESETS.some((p) => p.seconds === seconds);
}

function scheduleToDraft(schedule: ScheduleWithRuntime): ScheduleDraft {
  const custom = !isPresetInterval(schedule.intervalSeconds);
  return {
    name: schedule.name,
    enabled: schedule.enabled,
    intervalSeconds: schedule.intervalSeconds,
    customInterval: custom,
    customSecondsText: String(schedule.intervalSeconds),
    cwd: schedule.cwd,
    preCheckCommand: schedule.preCheckCommand ?? "",
    prompt: schedule.prompt,
    modelValue: encodeModelValue(schedule.model),
    thinkingLevel: schedule.thinkingLevel ?? "",
  };
}

function emptyDraft(defaultCwd: string | null): ScheduleDraft {
  return {
    name: "",
    enabled: true,
    intervalSeconds: 300,
    customInterval: false,
    customSecondsText: "300",
    cwd: defaultCwd ?? "",
    preCheckCommand: "",
    prompt: "",
    modelValue: "",
    thinkingLevel: "",
  };
}

function isDraftDirty(draft: ScheduleDraft, schedule: ScheduleWithRuntime | null): boolean {
  if (!schedule) return true;
  const base = scheduleToDraft(schedule);
  return (
    draft.name.trim() !== base.name.trim()
    || draft.intervalSeconds !== base.intervalSeconds
    || draft.cwd.trim() !== base.cwd.trim()
    || draft.preCheckCommand.trim() !== base.preCheckCommand.trim()
    || draft.prompt !== base.prompt
    || draft.modelValue !== base.modelValue
    || draft.thinkingLevel !== base.thinkingLevel
  );
}

function formatRunTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function shortSessionLabel(session: ScheduleSpawnedSession): string {
  if (session.title) return session.title;
  return session.sessionId.slice(0, 8);
}

export function SchedulesConfig({ embedded = false, cwd, onClose, onOpenSession }: Props) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const { openDetail, closeDetail } = useConfigDetailNavigation();

  const [schedules, setSchedules] = useState<ScheduleWithRuntime[]>([]);
  const [filePath, setFilePath] = useState("");
  const [serverNow, setServerNow] = useState(() => Date.now());
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState<ScheduleDraft>(() => emptyDraft(cwd));
  const [models, setModels] = useState<ModelListItem[]>([]);
  const [saving, setSaving] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [runningManualId, setRunningManualId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const initializedSelectionRef = useRef(false);

  const selected = useMemo(
    () => (creating ? null : schedules.find((s) => s.id === selectedId) ?? null),
    [creating, schedules, selectedId],
  );

  const loadSchedules = useCallback(async (isInitial = false) => {
    try {
      const response = await fetch("/api/schedules", { cache: "no-store" });
      const data = await readJsonOrThrow<SchedulesApiResponse>(response);
      setSchedules(data.schedules);
      setFilePath(data.filePath);
      setServerNow(data.now);

      if (isInitial && !initializedSelectionRef.current) {
        initializedSelectionRef.current = true;
        if (data.schedules.length === 0) {
          setCreating(true);
          setSelectedId(null);
          setDraft(emptyDraft(cwd));
        } else {
          const saved = getLastSettingsSelection("schedules");
          const match = data.schedules.find((s) => s.id === saved) ?? data.schedules[0];
          setSelectedId(match.id);
          setCreating(false);
          setDraft(scheduleToDraft(match));
        }
      }
    } catch (cause) {
      if (isInitial) setError(errorMessage(cause));
    } finally {
      if (isInitial) setLoading(false);
    }
  }, [cwd]);

  useEffect(() => {
    void loadSchedules(true);
    const interval = setInterval(() => {
      void loadSchedules(false);
    }, 5000);
    return () => clearInterval(interval);
  }, [loadSchedules]);

  useEffect(() => {
    let cancelled = false;
    const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
    void fetch(`/api/models${query}`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { modelList?: ModelListItem[] } | null) => {
        if (!cancelled && Array.isArray(data?.modelList)) {
          setModels(data.modelList);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [cwd]);

  const selectSchedule = useCallback((schedule: ScheduleWithRuntime) => {
    setCreating(false);
    setSelectedId(schedule.id);
    setDraft(scheduleToDraft(schedule));
    setError(null);
    setLastSettingsSelection("schedules", schedule.id);
  }, []);

  const beginCreate = useCallback(() => {
    setCreating(true);
    setSelectedId(null);
    setDraft(emptyDraft(cwd));
    setError(null);
  }, [cwd]);

  const dirty = useMemo(() => isDraftDirty(draft, selected), [draft, selected]);

  const handleIntervalSelect = (value: string) => {
    if (value === "custom") {
      setDraft((prev) => ({
        ...prev,
        customInterval: true,
        customSecondsText: String(prev.intervalSeconds),
      }));
      return;
    }
    const seconds = Number(value);
    if (Number.isFinite(seconds)) {
      setDraft((prev) => ({
        ...prev,
        customInterval: false,
        intervalSeconds: seconds,
        customSecondsText: String(seconds),
      }));
    }
  };

  const handleCustomSecondsChange = (raw: string) => {
    const parsed = Number(raw);
    setDraft((prev) => ({
      ...prev,
      customSecondsText: raw,
      intervalSeconds: Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : prev.intervalSeconds,
    }));
  };

  const saveSchedule = async () => {
    setSaving(true);
    setError(null);
    try {
      const intervalSeconds = draft.customInterval
        ? Math.floor(Number(draft.customSecondsText))
        : draft.intervalSeconds;
      const payload = {
        name: draft.name.trim(),
        enabled: draft.enabled,
        intervalSeconds,
        cwd: draft.cwd.trim(),
        preCheckCommand: draft.preCheckCommand.trim() || null,
        prompt: draft.prompt,
        model: decodeModelValue(draft.modelValue),
        thinkingLevel: (draft.thinkingLevel || null) as ThinkingLevel | null,
      };

      if (creating) {
        const response = await fetch("/api/schedules", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await readJsonOrThrow<{ schedule: ScheduleWithRuntime }>(response);
        setSchedules((prev) => [...prev, data.schedule]);
        setCreating(false);
        setSelectedId(data.schedule.id);
        setDraft(scheduleToDraft(data.schedule));
        setLastSettingsSelection("schedules", data.schedule.id);
      } else if (selected) {
        const response = await fetch(`/api/schedules/${encodeURIComponent(selected.id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await readJsonOrThrow<{ schedule: ScheduleWithRuntime }>(response);
        setSchedules((prev) => prev.map((s) => (s.id === data.schedule.id ? data.schedule : s)));
        setDraft(scheduleToDraft(data.schedule));
      }
      setServerNow(Date.now());
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  const toggleEnabled = async (schedule: ScheduleWithRuntime, enabled: boolean) => {
    setTogglingId(schedule.id);
    setError(null);
    try {
      const response = await fetch(`/api/schedules/${encodeURIComponent(schedule.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      const data = await readJsonOrThrow<{ schedule: ScheduleWithRuntime }>(response);
      setSchedules((prev) => prev.map((s) => (s.id === data.schedule.id ? data.schedule : s)));
      if (selected?.id === schedule.id) {
        setDraft((prev) => ({ ...prev, enabled: data.schedule.enabled }));
      }
      setServerNow(Date.now());
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setTogglingId(null);
    }
  };

  const removeSchedule = async () => {
    if (!selected) return;
    if (!window.confirm(t("schedules.deleteConfirm", { name: selected.name }))) return;
    setSaving(true);
    setError(null);
    try {
      const response = await fetch(`/api/schedules/${encodeURIComponent(selected.id)}`, {
        method: "DELETE",
      });
      await readJsonOrThrow<{ deleted: boolean }>(response);
      const remaining = schedules.filter((s) => s.id !== selected.id);
      setSchedules(remaining);
      if (remaining.length > 0) {
        selectSchedule(remaining[0]);
      } else {
        setSelectedId(null);
        setCreating(true);
        setDraft(emptyDraft(cwd));
      }
      closeDetail();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  const runNow = async () => {
    if (!selected || dirty) return;
    setRunningManualId(selected.id);
    setError(null);
    try {
      const response = await fetch(`/api/schedules/${encodeURIComponent(selected.id)}/run`, {
        method: "POST",
      });
      await readJsonOrThrow<{ run: ScheduleRun; nextRunAt: number | null }>(response);
      await loadSchedules(false);
    } catch (cause) {
      setError(errorMessage(cause));
      await loadSchedules(false);
    } finally {
      setRunningManualId(null);
    }
  };

  const statusTextForRow = (schedule: ScheduleWithRuntime): string => {
    const intervalPart = t("schedules.every", { interval: formatIntervalShort(schedule.intervalSeconds) });
    if (schedule.running || runningManualId === schedule.id) {
      return `${intervalPart} · ${t("schedules.running")}`;
    }
    if (!schedule.enabled) {
      return `${intervalPart} · ${t("schedules.paused")}`;
    }
    const last = schedule.recentRuns[0];
    if (last) {
      const label = last.status === "ok"
        ? t("schedules.statusOk")
        : last.status === "skipped"
          ? t("schedules.statusSkipped")
          : last.status === "failed"
            ? t("schedules.statusFailed")
            : t("schedules.statusRunning");
      return `${intervalPart} · ${label}`;
    }
    return intervalPart;
  };

  const headerSubtitle = useMemo(() => {
    if (!selected) return filePath ? shortenPath(filePath) : "";
    const intervalPart = t("schedules.every", { interval: formatIntervalShort(selected.intervalSeconds) });
    if (selected.running || runningManualId === selected.id) {
      return `${intervalPart} · ${t("schedules.running")}`;
    }
    if (!selected.enabled) {
      return `${intervalPart} · ${t("schedules.paused")}`;
    }
    const rel = formatRelativeCountdown(selected.nextRunAt, serverNow);
    return rel ? `${intervalPart} · ${t("schedules.nextRunIn", { time: rel })}` : intervalPart;
  }, [filePath, runningManualId, selected, serverNow, t]);

  const modelOptions = useMemo(() => {
    const list = models.map((m) => ({
      value: `${m.provider}::${m.id}`,
      label: `${m.providerName || m.provider} / ${m.name || m.id}`,
    }));
    if (draft.modelValue && !list.some((item) => item.value === draft.modelValue)) {
      const decoded = decodeModelValue(draft.modelValue);
      if (decoded) {
        list.unshift({
          value: draft.modelValue,
          label: `${decoded.provider} / ${decoded.modelId}`,
        });
      }
    }
    return list;
  }, [draft.modelValue, models]);

  const isCurrentlyRunning = Boolean(
    selected && (selected.running || runningManualId === selected.id),
  );

  const renderRunStatusPill = (status: ScheduleRun["status"]) => {
    const label = status === "ok"
      ? t("schedules.statusOk")
      : status === "skipped"
        ? t("schedules.statusSkipped")
        : status === "failed"
          ? t("schedules.statusFailed")
          : t("schedules.statusRunning");
    return <span className={`schedule-status-pill is-${status}`}>{label}</span>;
  };

  return (
    <ConfigPanelShell
      embedded={embedded}
      title={t("schedules.title")}
      subtitle={filePath ? shortenPath(filePath) : undefined}
      closeLabel={t("schedules.close")}
      onClose={onClose}
    >
      <ConfigSplitView>
        <ConfigSidebar>
          <ConfigSidebarList>
            <ConfigSidebarGroupLabel aside={<span>{schedules.length}</span>}>
              {t("schedules.title")}
            </ConfigSidebarGroupLabel>
            {!loading && schedules.length === 0 && (
              <div className="schedule-sidebar-empty">{t("schedules.empty")}</div>
            )}
            {schedules.map((schedule) => {
              const active = !creating && selectedId === schedule.id;
              const lastStatus = schedule.recentRuns[0]?.status;
              const dotColor = schedule.running || runningManualId === schedule.id
                ? "var(--accent)"
                : !schedule.enabled
                  ? undefined
                  : lastStatus === "failed"
                    ? "#e5534b"
                    : undefined;
              return (
                <div key={schedule.id} className="schedule-sidebar-row">
                  <ConfigSidebarItem
                    active={active}
                    onClick={() => selectSchedule(schedule)}
                  >
                    <ConfigStatusDot active={schedule.enabled} color={dotColor} />
                    <span className="schedule-sidebar-row-copy">
                      <ConfigSidebarText>{schedule.name}</ConfigSidebarText>
                      <span className="schedule-sidebar-row-meta">{statusTextForRow(schedule)}</span>
                    </span>
                  </ConfigSidebarItem>
                  <div className="schedule-sidebar-row-switch">
                    <ConfigSwitch
                      checked={schedule.enabled}
                      disabled={togglingId === schedule.id}
                      label={t("schedules.toggleEnabled", { name: schedule.name })}
                      onChange={(checked) => void toggleEnabled(schedule, checked)}
                    />
                  </div>
                </div>
              );
            })}
          </ConfigSidebarList>
          <ConfigListAction
            active={creating}
            onClick={() => {
              beginCreate();
              openDetail();
            }}
          >
            + {t("schedules.add")}
          </ConfigListAction>
        </ConfigSidebar>

        <ConfigDetail>
          <ConfigDetailStack className="is-fill">
            {loading ? (
              <ConfigEmptyState>…</ConfigEmptyState>
            ) : !selected && !creating ? (
              <ConfigEmptyState>{t("schedules.empty")}</ConfigEmptyState>
            ) : (
              <ConfigDetailStack>
                <ConfigDetailHeader>
                  <ConfigDetailHeaderInfo>
                    <ConfigDetailTitle>
                      {creating ? t("schedules.new") : selected?.name}
                    </ConfigDetailTitle>
                    {headerSubtitle && (
                      <span className="config-detail-path" title={creating ? filePath : headerSubtitle}>
                        {headerSubtitle}
                      </span>
                    )}
                  </ConfigDetailHeaderInfo>
                  {selected && (
                    <ConfigDetailActions>
                      <ConfigButton
                        size="small"
                        disabled={isCurrentlyRunning || saving || dirty}
                        onClick={() => void runNow()}
                      >
                        {isCurrentlyRunning ? t("schedules.running") : t("schedules.runNow")}
                      </ConfigButton>
                      <ConfigSwitch
                        checked={selected.enabled}
                        disabled={togglingId === selected.id || saving}
                        label={t("schedules.toggleEnabled", { name: selected.name })}
                        onChange={(checked) => void toggleEnabled(selected, checked)}
                      />
                    </ConfigDetailActions>
                  )}
                </ConfigDetailHeader>

                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "minmax(0, 1.4fr) minmax(0, 1fr)", gap: 12 }}>
                  <ConfigField label={t("schedules.name")}>
                    <input
                      aria-label={t("schedules.name")}
                      value={draft.name}
                      disabled={saving}
                      onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
                      style={controlStyle}
                    />
                  </ConfigField>

                  <ConfigField label={t("schedules.interval")}>
                    <div style={{ display: "flex", gap: 6 }}>
                      <select
                        aria-label={t("schedules.interval")}
                        value={draft.customInterval ? "custom" : String(draft.intervalSeconds)}
                        disabled={saving}
                        onChange={(e) => handleIntervalSelect(e.target.value)}
                        style={{ ...controlStyle, flex: 1 }}
                      >
                        {INTERVAL_PRESETS.map((preset) => (
                          <option key={preset.seconds} value={String(preset.seconds)}>
                            {preset.label}
                          </option>
                        ))}
                        <option value="custom">{t("schedules.custom")}</option>
                      </select>
                      {draft.customInterval && (
                        <input
                          aria-label={t("schedules.intervalSeconds")}
                          type="number"
                          min={MIN_INTERVAL_SECONDS}
                          step={1}
                          value={draft.customSecondsText}
                          disabled={saving}
                          onChange={(e) => handleCustomSecondsChange(e.target.value)}
                          style={{ ...monoControlStyle, width: 92 }}
                        />
                      )}
                    </div>
                  </ConfigField>
                </div>

                <ConfigField label={t("schedules.cwd")}>
                  <div style={{ display: "flex", gap: 8 }}>
                    <input
                      aria-label={t("schedules.cwd")}
                      value={draft.cwd}
                      disabled={saving}
                      onChange={(e) => setDraft((prev) => ({ ...prev, cwd: e.target.value }))}
                      style={{ ...monoControlStyle, flex: 1 }}
                    />
                    <ConfigButton
                      size="small"
                      disabled={saving}
                      onClick={() => setPickerOpen(true)}
                    >
                      {t("schedules.browse")}
                    </ConfigButton>
                  </div>
                </ConfigField>

                <ConfigField label={t("schedules.preCheck")}>
                  <input
                    aria-label={t("schedules.preCheck")}
                    value={draft.preCheckCommand}
                    disabled={saving}
                    onChange={(e) => setDraft((prev) => ({ ...prev, preCheckCommand: e.target.value }))}
                    style={monoControlStyle}
                  />
                </ConfigField>

                <ConfigField label={t("schedules.prompt")}>
                  <textarea
                    aria-label={t("schedules.prompt")}
                    value={draft.prompt}
                    disabled={saving}
                    onChange={(e) => setDraft((prev) => ({ ...prev, prompt: e.target.value }))}
                    style={{
                      ...controlStyle,
                      height: 112,
                      minHeight: 84,
                      maxHeight: "40vh",
                      padding: 9,
                      resize: "vertical",
                      lineHeight: 1.45,
                    }}
                  />
                </ConfigField>

                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "minmax(0, 1.4fr) minmax(0, 1fr)", gap: 12 }}>
                  <ConfigField label={t("schedules.model")}>
                    <select
                      aria-label={t("schedules.model")}
                      value={draft.modelValue}
                      disabled={saving}
                      onChange={(e) => setDraft((prev) => ({ ...prev, modelValue: e.target.value }))}
                      style={controlStyle}
                    >
                      <option value="">{t("schedules.defaultOption")}</option>
                      {modelOptions.map((item) => (
                        <option key={item.value} value={item.value}>
                          {item.label}
                        </option>
                      ))}
                    </select>
                  </ConfigField>

                  <ConfigField label={t("schedules.thinking")}>
                    <select
                      aria-label={t("schedules.thinking")}
                      value={draft.thinkingLevel}
                      disabled={saving}
                      onChange={(e) => setDraft((prev) => ({ ...prev, thinkingLevel: e.target.value }))}
                      style={controlStyle}
                    >
                      <option value="">{t("schedules.defaultOption")}</option>
                      {THINKING_LEVELS.map((level) => (
                        <option key={level} value={level}>
                          {level}
                        </option>
                      ))}
                    </select>
                  </ConfigField>
                </div>

                {error && <div className="schedule-error-banner" role="alert">{error}</div>}

                <ConfigFooter
                  status={selected ? (
                    <ConfigButton
                      variant="danger"
                      size="small"
                      disabled={saving}
                      onClick={() => void removeSchedule()}
                    >
                      {t("schedules.delete")}
                    </ConfigButton>
                  ) : undefined}
                >
                  <ConfigButton
                    variant="primary"
                    size="small"
                    disabled={saving || (!creating && !dirty)}
                    onClick={() => void saveSchedule()}
                  >
                    {creating ? t("schedules.create") : t("schedules.save")}
                  </ConfigButton>
                </ConfigFooter>

                {selected && (
                  <section className="schedule-runs-section">
                    <ConfigSectionTitle>{t("schedules.recentRuns")}</ConfigSectionTitle>
                    {selected.recentRuns.length === 0 ? (
                      <div className="schedule-runs-empty">{t("schedules.noRuns")}</div>
                    ) : (
                      <div className="schedule-runs-list">
                        {selected.recentRuns.map((run) => (
                          <div key={run.id} className="schedule-run-row">
                            <span className="schedule-run-time">{formatRunTime(run.startedAt)}</span>
                            {renderRunStatusPill(run.status)}
                            <span className="schedule-run-duration">
                              {formatDurationCompact(run.durationMs)}
                            </span>
                            <div className="schedule-run-detail">
                              {run.spawnedSessions.length > 0 && (
                                <div className="schedule-session-chips">
                                  {run.spawnedSessions.map((session) => (
                                    <button
                                      key={session.sessionId}
                                      type="button"
                                      className="schedule-session-chip"
                                      title={session.cwd}
                                      onClick={() => {
                                        onOpenSession?.(session.sessionId, {
                                          cwd: session.cwd,
                                          title: session.title,
                                        });
                                      }}
                                    >
                                      ↗ {shortSessionLabel(session)}
                                    </button>
                                  ))}
                                </div>
                              )}
                              {run.status === "skipped" && (
                                <span className="schedule-run-muted">{t("schedules.noNewItems")}</span>
                              )}
                              {run.status === "failed" && run.error && (
                                <span className="schedule-run-error">{run.error}</span>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                )}
              </ConfigDetailStack>
            )}
          </ConfigDetailStack>
        </ConfigDetail>
      </ConfigSplitView>

      {pickerOpen && (
        <DirectoryPicker
          initialPath={draft.cwd || cwd || undefined}
          onCancel={() => setPickerOpen(false)}
          onSelect={(selectedPath) => {
            setDraft((prev) => ({ ...prev, cwd: selectedPath }));
            setPickerOpen(false);
          }}
        />
      )}
    </ConfigPanelShell>
  );
}
