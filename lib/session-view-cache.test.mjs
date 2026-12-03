import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { sessionViewStore, snapshotCoversLoadedEntries } = await jiti.import("./session-view-store.ts");

function snapshot(overrides = {}) {
  return {
    sessionId: "s1",
    revision: "rev-1",
    messages: [{ role: "user", content: "hello" }],
    entryIds: ["e1"],
    leafId: "e1",
    oldestEntryId: "e1",
    hasMore: false,
    thinkingLevel: "off",
    model: null,
    loadedEntryIds: ["e1"],
    ...overrides,
  };
}

test("stores, reads, and deletes one snapshot with LRU touch", () => {
  sessionViewStore.resetForTests();
  assert.equal(sessionViewStore.put(snapshot()), true);
  assert.equal(sessionViewStore.open("s1")?.revision, "rev-1");
  assert.equal(sessionViewStore.open("missing"), null);
  sessionViewStore.invalidate("s1");
  assert.equal(sessionViewStore.open("s1"), null);
});

test("refuses snapshots without a session id or revision", () => {
  sessionViewStore.resetForTests();
  assert.equal(sessionViewStore.put(snapshot({ sessionId: "" })), false);
  assert.equal(sessionViewStore.put(snapshot({ revision: "" })), false);
  assert.equal(sessionViewStore.open("s1"), null);
});

test("evicts least-recently-used sessions beyond the session cap", () => {
  sessionViewStore.resetForTests();
  for (let i = 0; i < 9; i++) {
    sessionViewStore.put(snapshot({ sessionId: `s${i}`, revision: `rev-${i}` }));
  }
  assert.equal(sessionViewStore.open("s0"), null, "oldest session evicted");
  assert.equal(sessionViewStore.open("s8")?.revision, "rev-8");
});

test("reading a snapshot refreshes its recency", () => {
  sessionViewStore.resetForTests();
  for (let i = 0; i < 8; i++) {
    sessionViewStore.put(snapshot({ sessionId: `s${i}`, revision: `rev-${i}` }));
  }
  // Touch s0 so it becomes most-recently used.
  assert.ok(sessionViewStore.open("s0"));
  sessionViewStore.put(snapshot({ sessionId: "s8", revision: "rev-8" }));
  assert.ok(sessionViewStore.open("s0"), "touched session survives eviction");
  assert.equal(sessionViewStore.open("s1"), null, "untouched oldest is evicted");
});

test("clearSessionViewCache drops every entry (logout path)", () => {
  sessionViewStore.resetForTests();
  sessionViewStore.put(snapshot({ sessionId: "a" }));
  sessionViewStore.put(snapshot({ sessionId: "b" }));
  sessionViewStore.clear();
  assert.equal(sessionViewStore.open("a"), null);
  assert.equal(sessionViewStore.open("b"), null);
});

test("coverage check treats paged-in entries as covered only when recorded", () => {
  const base = snapshot({ entryIds: ["e1", "e2"] });
  assert.equal(snapshotCoversLoadedEntries(base, []), true);
  assert.equal(snapshotCoversLoadedEntries(base, ["e1"]), true);
  assert.equal(snapshotCoversLoadedEntries(base, ["e9"]), false);
  assert.equal(
    snapshotCoversLoadedEntries({ ...base, loadedEntryIds: ["e1", "e2", "e3", "e4"] }, ["e3", "e4"]),
    true,
  );
});

test("storing a snapshot measures only that snapshot", () => {
  sessionViewStore.resetForTests();
  const serialized = new Map();
  const counted = (id) => ({ toJSON() { serialized.set(id, (serialized.get(id) ?? 0) + 1); return {}; } });
  for (const id of ["a", "b", "c", "d"]) {
    assert.equal(sessionViewStore.put(snapshot({ sessionId: id, stats: counted(id) })), true);
  }
  assert.deepEqual([...serialized.values()], [1, 1, 1, 1]);
});

test("evicts the oldest sessions once stored sizes pass the byte budget", () => {
  sessionViewStore.resetForTests();
  const big = (id) => snapshot({ sessionId: id, messages: [{ role: "user", content: "x".repeat(11 * 1024 * 1024) }] });
  assert.equal(sessionViewStore.put(big("a")), true);
  assert.equal(sessionViewStore.put(big("b")), true);
  assert.equal(sessionViewStore.put(big("c")), true);
  assert.equal(sessionViewStore.open("a"), null);
  assert.ok(sessionViewStore.open("b"));
  assert.ok(sessionViewStore.open("c"));
});
