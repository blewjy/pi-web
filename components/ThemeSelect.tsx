"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { THEME_OPTIONS, type ThemeOption, type ThemePreference } from "@/lib/theme";

interface ThemeSelectProps {
  value: ThemePreference;
  onChange: (next: ThemePreference) => void;
}

function ThemePreview({ themeId }: { themeId: ThemePreference }) {
  if (themeId === "auto") {
    return (
      <span className="settings-theme-preview settings-theme-preview-system" aria-hidden="true">
        <span data-theme="light" className="settings-theme-chip" />
        <span data-theme="dark" className="settings-theme-chip" />
      </span>
    );
  }
  return (
    <span data-theme={themeId} className="settings-theme-preview" aria-hidden="true">
      <span className="settings-theme-dot settings-theme-dot-panel" />
      <span className="settings-theme-dot settings-theme-dot-text" />
      <span className="settings-theme-dot settings-theme-dot-accent" />
    </span>
  );
}

export function ThemeSelect({ value, onChange }: ThemeSelectProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();

  const labelOf = useCallback(
    (option: ThemeOption) => ("label" in option ? t(option.label) : option.name),
    [t],
  );

  const currentOption = THEME_OPTIONS.find((o) => o.id === value) ?? THEME_OPTIONS[0];

  const filteredOptions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return THEME_OPTIONS;
    return THEME_OPTIONS.filter((option) => {
      const label = labelOf(option).toLowerCase();
      return label.includes(q) || option.id.toLowerCase().includes(q);
    });
  }, [labelOf, query]);

  // Close on outside click.
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [open]);

  // Close on Escape before the Settings dialog sees it.
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [open]);

  // Focus the filter box when opening.
  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => searchRef.current?.focus());
  }, [open]);

  // Scroll the active option into view when opening or moving with arrows.
  useEffect(() => {
    if (!open) return;
    const active = listRef.current?.querySelector<HTMLElement>(`[data-option-index="${activeIndex}"]`);
    active?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex, filteredOptions]);

  const openMenu = () => {
    setQuery("");
    const idx = Math.max(0, THEME_OPTIONS.findIndex((o) => o.id === value));
    setActiveIndex(idx);
    setOpen(true);
  };

  const selectIndex = (index: number) => {
    const option = filteredOptions[index];
    if (!option) return;
    onChange(option.id);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (!open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openMenu();
      }
      return;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((i) => Math.min(filteredOptions.length - 1, i + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((i) => Math.max(0, i - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      selectIndex(activeIndex);
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  };

  return (
    <div ref={rootRef} className="settings-theme-select" onKeyDown={handleKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        className="settings-theme-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        aria-label={t("settings.appearance")}
        onClick={() => (open ? setOpen(false) : openMenu())}
      >
        <ThemePreview themeId={currentOption.id} />
        <span className="settings-theme-trigger-label">{labelOf(currentOption)}</span>
        <svg
          className={`settings-theme-chevron${open ? " is-open" : ""}`}
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      {open && (
        <div className="settings-theme-menu">
          <div className="settings-theme-search-wrap">
            <input
              ref={searchRef}
              type="search"
              className="settings-theme-search"
              placeholder="Search themes…"
              aria-label="Search themes"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveIndex(0);
              }}
            />
          </div>
          <div
            ref={listRef}
            id={listboxId}
            role="listbox"
            aria-label={t("settings.appearance")}
            className="settings-theme-menu-list"
          >
            {filteredOptions.length === 0 ? (
              <div className="settings-theme-empty">No matching themes</div>
            ) : (
              filteredOptions.map((option, index) => {
                const selected = option.id === value;
                const highlighted = index === activeIndex;
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-option-index={index}
                    data-theme-id={option.id}
                    className={`settings-theme-menu-item${selected ? " is-selected" : ""}${highlighted ? " is-highlighted" : ""}`}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => selectIndex(index)}
                  >
                    <ThemePreview themeId={option.id} />
                    <span className="settings-theme-menu-label">{labelOf(option)}</span>
                    {selected && (
                      <svg
                        className="settings-theme-check"
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M20 6 9 17l-5-5" />
                      </svg>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
