import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createSessionViewStore } = await jiti.import("./session-view-store.ts");

function makeRead(overrides = {}) {
  return {
    snapshotRevision: "rev-1",
    treeFormat: "summary",
    tree: [{ id: "root" }],
    leafId: "e2",
    context: {
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: [] },
      ],
      entryIds: ["e1", "e2"],
      oldestEntryId: "e1",
      hasMore: true,
      turnsBefore: 1,
      thinkingLevel: "off",
      model: null,
    },
    stats: { tokens: 10 },
    totalActiveMs: 100,
    ...overrides,
  };
}

test("createSessionViewStore reconciles unchanged revisions while preserving paged history", () => {
  const store = createSessionViewStore();
  const initialRead = makeRead();
  assert.equal(store.reconcileServerRead("s1", initialRead, {
    revision: null,
    messages: [],
    entryIds: [],
    oldestEntryId: null,
    hasMore: false,
    turnsBefore: 0,
  }).revisionUnchanged, false);

  store.recordPagedEntries("s1", ["e0"]);
  const widerMessages = [{ role: "user", content: "earlier" }, ...initialRead.context.messages];
  const widerEntryIds = ["e0", "e1", "e2"];

  const refreshed = makeRead({ stats: { tokens: 20 }, totalActiveMs: 250 });
  const outcome = store.reconcileServerRead("s1", refreshed, {
    revision: "rev-1",
    messages: widerMessages,
    entryIds: widerEntryIds,
    oldestEntryId: "e0",
    hasMore: false,
    turnsBefore: 0,
  });

  assert.equal(outcome.revisionUnchanged, true);
  const cached = store.open("s1");
  assert.deepEqual(cached.entryIds, widerEntryIds);
  assert.deepEqual(cached.stats, { tokens: 20 });
  assert.equal(cached.totalActiveMs, 250);
});

test("createSessionViewStore drops an unconfirmed bubble and saves or invalidates outgoing views", () => {
  const store = createSessionViewStore();
  const bubble = { role: "user", content: "optimistic" };
  store.put({
    sessionId: "s1",
    revision: "rev-1",
    messages: [{ role: "user", content: "saved" }, bubble],
    entryIds: ["e1"],
    leafId: "e1",
    oldestEntryId: "e1",
    hasMore: false,
    turnsBefore: 0,
    thinkingLevel: "off",
    model: null,
    loadedEntryIds: ["e1"],
  });

  store.dropMessage("s1", bubble);
  assert.equal(store.open("s1").messages.length, 1);

  // Outgoing view with an uncovered branch entry invalidates the stale snapshot.
  const saved = store.saveOutgoingView({
    sessionId: "s1",
    revision: "rev-1",
    messages: [{ role: "user", content: "other-branch" }],
    entryIds: ["b1"],
    leafId: "b1",
    oldestEntryId: "b1",
    hasMore: false,
    turnsBefore: 0,
    thinkingLevel: "off",
    model: null,
    loadedEntryIds: ["b1"],
  });
  assert.equal(saved, false);
  assert.equal(store.peek("s1"), null);
});

test("createSessionViewStore prefetches through an injected fetch adapter without touching globalThis.fetch", async () => {
  const requested = [];
  const store = createSessionViewStore({
    fetch: async (url) => {
      requested.push(url);
      return { ok: true, status: 200, json: async () => makeRead({ snapshotRevision: "rev-injected" }) };
    },
  });

  await store.prefetch("s-injected");
  assert.equal(requested.length, 1);
  assert.match(requested[0], /^\/api\/sessions\/s-injected\?/);
  assert.equal(store.open("s-injected")?.revision, "rev-injected");
});
