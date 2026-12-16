import { test } from "node:test";
import assert from "node:assert/strict";
import { createBridge } from "../src/server.js";
import { findDiaProfileForTab } from "../src/dia.js";

const tab = id => ({ id, title: id, url: "about:blank" });
const row = (id, ids, name = "lima") => ({ id, profiles: [{ name, index: 5, tabs: ids.map(tab) }] });
const multiWindow = () => [row("w1", ["a", "b"]), row("w2", ["c"]), row("w3", [])];

test("tab lookup selects every tab across three disjoint profile rows (2/1/0)", () => {
  const inventory = multiWindow();
  for (const [tabId, windowId] of [["a", "w1"], ["b", "w1"], ["c", "w2"]]) {
    const found = findDiaProfileForTab(inventory, "lima", tabId);
    assert.equal(found.windowId, windowId);
    assert.ok(found.tabs.some(tab => tab.id === tabId));
  }
});

test("tab lookup keeps the unknown tab error when no row holds it", () => {
  assert.throws(() => findDiaProfileForTab(multiWindow(), "lima", "missing"), {
    message: "Unknown tab missing in Dia profile lima"
  });
});

test("tab lookup keeps the unknown profile error even if another profile holds the tab", () => {
  assert.throws(() => findDiaProfileForTab([row("w1", ["c"], "Alpha")], "lima", "c"), {
    message: "Unknown Dia profile: lima"
  });
});

test("tab lookup cannot select a tab from a different profile", () => {
  assert.throws(() => findDiaProfileForTab([...multiWindow(), row("w4", ["other"], "Alpha")], "lima", "other"), {
    message: "Unknown tab other in Dia profile lima"
  });
});

test("a pinned tab repeated across windows resolves to the merged cluster", () => {
  const found = findDiaProfileForTab([row("w1", ["pinned", "a"]), row("w2", ["pinned", "b"])], "lima", "pinned");
  assert.deepEqual(found.windowIds, ["w1", "w2"]);
  assert.deepEqual(found.tabs.map(tab => tab.id), ["pinned", "a", "b"]);
});

test("tab lookup preserves the ambiguity error if overlapping clusters both hold the tab", () => {
  const inventory = [row("w1", ["a"]), row("w2", ["b"]), row("w3", ["a", "b"])];
  assert.throws(() => findDiaProfileForTab(inventory, "lima", "b"), {
    message: "Expected exactly one Dia profile named lima, found 2: index 5 in window w1 (2 tabs); index 5 in window w2 (1 tabs)"
  });
});

function fixture(inventory = multiWindow()) {
  const handlers = new Map(), closed = [], logs = [];
  createBridge({
    server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    logger: line => logs.push(line),
    readInventory: async options => {
      assert.deepEqual(options, { retry: true });
      return { inventory };
    },
    dia: { closeDiaTab: async tabId => { closed.push(tabId); return { tabId, closed: true }; } },
    cdp: {
      getBrowserTargets: async () => assert.fail("native close must not read CDP targets"),
      closeTarget: async () => assert.fail("native close must not close a CDP target")
    }
  });
  return { closed, logs, close: tabId => handlers.get("dia_tab_close")({ profileName: "lima", tabId }) };
}

test("native dia_tab_close closes the tab in the second of three disjoint profile rows", async () => {
  const f = fixture();
  const result = await f.close("c");
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.deepEqual(JSON.parse(result.content[0].text), { profileName: "lima", route: "native_tab_close", tabId: "c", closed: true });
  assert.deepEqual(f.closed, ["c"]);
  assert.ok(f.logs.some(line => line.name === "tab.close" && line.ok === true));
});

test("native dia_tab_close closes a pinned tab repeated across windows once", async () => {
  const f = fixture([row("w1", ["pinned", "a"]), row("w2", ["pinned", "b"])]);
  const result = await f.close("pinned");
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.deepEqual(f.closed, ["pinned"]);
});

for (const [label, inventory, tabId, message] of [
  ["missing tab", multiWindow(), "missing", "Unknown tab missing in Dia profile lima"],
  ["missing profile", [row("w1", ["c"], "Alpha")], "c", "Unknown Dia profile: lima"],
  ["wrong profile", [...multiWindow(), row("w4", ["other"], "Alpha")], "other", "Unknown tab other in Dia profile lima"]
]) test(`native dia_tab_close refuses ${label} without closing anything`, async () => {
  const f = fixture(inventory);
  const result = await f.close(tabId);
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, message);
  assert.deepEqual(f.closed, []);
});
