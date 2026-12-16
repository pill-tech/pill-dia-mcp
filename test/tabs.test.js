import { test } from "node:test";
import assert from "node:assert/strict";
import { createMappedTab, pruneTabBindings } from "../src/tabs.js";

test("new tab creation waits for its exact seed and binds before navigating", async () => {
  let seed;
  let polls = 0;
  const bindings = new Map();
  const created = await createMappedTab("Alpha", "about:blank", {
    bindings,
    checkNavigation: async (target, binding) => {
      assert.equal(target.targetId, "new");
      assert.equal(binding, bindings.get("native"));
      binding.nav = { entryId: 2, index: 1 };
    },
    create: async (profileName, url) => { seed = url; return { tabId: "native", profileName, url }; },
    targets: async () => ++polls === 1 ? [] : [
      { type: "page", url: "about:blank", targetId: "other", browserContextId: "charlie" },
      { type: "page", url: seed, targetId: "new", browserContextId: "alpha" }
    ],
    wait: async () => {},
    navigate: async (target, url) => {
      assert.equal(target.targetId, "new");
      assert.equal(url, "about:blank");
      assert.equal(bindings.get("native").targetId, "new");
      return {};
    }
  });
  assert.match(seed, /^about:blank#dia-bridge-/);
  assert.equal(polls, 2);
  assert.equal(created.targetId, "new");
  assert.equal(created.browserContextId, "alpha");
  assert.equal(bindings.get("native").nav.entryId, 2);
});

test("missing seed target is bounded and reports the retained native tab", async () => {
  let created = 0;
  let polls = 0;
  await assert.rejects(createMappedTab("Alpha", "about:blank", {
    create: async () => { created++; return { tabId: "retained" }; },
    targets: async () => { polls++; return []; },
    wait: async () => {}, attempts: 2,
    navigate: async () => assert.fail("must not navigate an unmatched target")
  }), /retained.*blank tab remains open/);
  assert.equal(created, 1);
  assert.equal(polls, 2);
});

test("navigation failures keep the exact binding and never recreate the tab", async () => {
  let seed;
  let navigations = 0;
  const bindings = new Map();
  await assert.rejects(createMappedTab("Alpha", "https://example.test/", {
    bindings,
    create: async (_, url) => { seed = url; return { tabId: "retained" }; },
    targets: async () => [{ type: "page", targetId: "new", browserContextId: "alpha", url: seed }],
    navigate: async () => { navigations++; throw new Error("Timed out"); }
  }), /retained.*navigation failed.*tab remains open/);
  assert.equal(navigations, 1);
  assert.equal(bindings.get("retained").targetId, "new");
});

test("unavailable creation history is bounded and reports the retained tab without recreating or navigating twice", async () => {
  let seed, creates = 0, navigations = 0, reads = 0, waits = 0;
  const bindings = new Map();
  await assert.rejects(createMappedTab("Alpha", "https://example.test/", {
    bindings, attempts: 2,
    create: async (_, url) => { creates++; seed = url; return { tabId: "retained" }; },
    targets: async () => [{ type: "page", targetId: "new", browserContextId: "alpha", url: seed }],
    navigate: async () => { navigations++; return {}; },
    checkNavigation: async () => { reads++; return { coverage: "unknown" }; },
    wait: async () => { waits++; }
  }), /retained.*Unable to establish a navigation history baseline.*tab remains open/);
  assert.deepEqual([creates, navigations, reads, waits], [1, 1, 2, 1]);
  assert.equal(bindings.get("retained").targetId, "new");
});

test("stale, closed, moved and context-replaced bindings are removed", () => {
  const binding = { profileName: "Alpha", targetId: "live", browserContextId: "alpha" };
  const inventory = [{ profiles: [{ name: "Alpha", tabs: [{ id: "keep" }, { id: "stale" }, { id: "context-changed" }] }, { name: "Charlie", tabs: [{ id: "moved" }] }] }];
  const bindings = new Map([...["keep", "closed", "moved"].map(id => [id, binding]), ["stale", { ...binding, targetId: "missing" }], ["context-changed", { ...binding, browserContextId: "old" }]]);
  pruneTabBindings(inventory, [{ type: "page", targetId: "live", browserContextId: "alpha" }], bindings);
  assert.deepEqual([...bindings.keys()], ["keep"]);
});
