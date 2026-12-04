import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { DARK_THEMES, LIGHT_THEMES, THEME_INIT_SCRIPT, THEME_OPTIONS, isDarkTheme, isThemePreference, syncThemeColor } from "./theme.ts";

test("first paint restores every palette and falls back to the system for invalid or blocked storage", () => {
  for (const systemDark of [false, true]) {
    for (const stored of [...THEME_OPTIONS.map(({ id }) => id), null, "", "unknown", new Error("Blocked")]) {
      const root = { dataset: {}, classList: { toggle: (name, value) => { root[name] = value; } } };
      runInNewContext(THEME_INIT_SCRIPT, {
        localStorage: { getItem: () => { if (stored instanceof Error) throw stored; return stored; } },
        window: { matchMedia: () => ({ matches: systemDark }) },
        document: { documentElement: root },
      });
      const expected = isThemePreference(stored) && stored !== "auto" ? stored : systemDark ? "dark" : "light";
      assert.equal(root.dataset.theme, expected);
      assert.equal(root.dark, isDarkTheme(expected));
    }
  }
});

test("every palette belongs to exactly one of the light and dark sets", () => {
  const palettes = THEME_OPTIONS.map(({ id }) => id).filter((id) => id !== "auto");
  assert.deepEqual([...LIGHT_THEMES, ...DARK_THEMES].sort(), [...palettes].sort());
  assert.equal(LIGHT_THEMES.some((id) => DARK_THEMES.includes(id)), false);
  assert.ok(LIGHT_THEMES.includes("light") && DARK_THEMES.includes("dark"));
});

test("syncThemeColor updates all existing theme-color meta tags to --bg-panel", () => {
  const makeMeta = (initial) => {
    const attrs = new Map(Object.entries(initial));
    return {
      getAttribute: (k) => attrs.get(k) ?? null,
      setAttribute: (k, v) => attrs.set(k, v),
    };
  };
  const metas = [
    makeMeta({ name: "theme-color", media: "(prefers-color-scheme: light)", content: "#f5f5f5" }),
    makeMeta({ name: "theme-color", media: "(prefers-color-scheme: dark)", content: "#242424" }),
  ];
  const doc = {
    documentElement: {},
    defaultView: {
      getComputedStyle: () => ({ getPropertyValue: (prop) => (prop === "--bg-panel" ? " #2e3440 " : "") }),
    },
    querySelectorAll: (selector) => (selector === 'meta[name="theme-color"]' ? metas : []),
  };

  assert.equal(syncThemeColor(doc), "#2e3440");
  assert.equal(metas[0].getAttribute("content"), "#2e3440");
  assert.equal(metas[1].getAttribute("content"), "#2e3440");
});

test("syncThemeColor appends a theme-color meta tag when none exists and skips empty values", () => {
  const appended = [];
  const makeDoc = (bgPanel) => ({
    documentElement: {},
    head: { appendChild: (el) => appended.push(el) },
    defaultView: {
      getComputedStyle: () => ({ getPropertyValue: (prop) => (prop === "--bg-panel" ? bgPanel : "") }),
    },
    querySelectorAll: () => [],
    createElement: (tag) => {
      const attrs = new Map();
      return {
        tag,
        getAttribute: (k) => attrs.get(k) ?? null,
        setAttribute: (k, v) => attrs.set(k, v),
      };
    },
  });

  assert.equal(syncThemeColor(makeDoc("")), null);
  assert.equal(appended.length, 0);

  assert.equal(syncThemeColor(makeDoc("#212b28")), "#212b28");
  assert.equal(appended.length, 1);
  assert.equal(appended[0].getAttribute("name"), "theme-color");
  assert.equal(appended[0].getAttribute("content"), "#212b28");
});
