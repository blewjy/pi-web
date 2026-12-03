import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { getTabOpen, rejectMissingCwd, setTabOpenNewSession } = await jiti.import("@/lib/browser-navigation");

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key),
  };
}

test("a folder that is gone stops being remembered, in the tab and in the address (#1879)", () => {
  const storage = memoryStorage();
  setTabOpenNewSession("/tmp/gone", storage);
  const linkedNext = rejectMissingCwd("/tmp/gone", { pathname: "/pi/", search: "?cwd=%2Ftmp%2Fgone&sidebar=collapsed" }, storage);
  assert.equal(getTabOpen(storage), null);
  // The instance's path and the other parameters stay.
  assert.equal(linkedNext, "/pi/?sidebar=collapsed");

  // Restored from this tab's memory: the address has nothing to drop.
  setTabOpenNewSession("/tmp/gone", storage);
  const rememberedNext = rejectMissingCwd("/tmp/gone", { pathname: "/", search: "" }, storage);
  assert.equal(getTabOpen(storage), null);
  assert.equal(rememberedNext, null);
});

test("only the typed missing-folder answer forgets the folder, not any failure (#1879)", () => {
  const start = source.indexOf('fetch("/api/cwd/validate"');
  const end = source.indexOf("}, [initialNavigation, router]);", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const effect = source.slice(source.lastIndexOf("useEffect(", start), end);
  assert.match(effect, /missing = missingCwdFromBody\(data\) !== null;/);
  assert.match(effect, /if \(missing\) forgetRequestedCwd\(requestedCwd, router\);/);
  assert.equal(effect.match(/forgetRequestedCwd\(/g).length, 1);
});
