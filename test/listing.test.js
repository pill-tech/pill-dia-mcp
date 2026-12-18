import { test } from "node:test";
import assert from "node:assert/strict";
import { createBridge } from "../src/server.js";
import { pageRows, shapeProfiles, shapeWindows, summarizeProfiles, truncate, wantsFull } from "../src/listing.js";

// A heavy synthetic Dia: 7 profiles across 21 windows (147 window × profile rows),
// about 4.4k tabs with long titles and URLs, the shape that overflowed tool results.
const PROFILES = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf"];
function heavyInventory({ windows = 21, tabsPerRow = 30 } = {}) {
  return Array.from({ length: windows }, (_, w) => ({
    id: `w${w}`, name: `Window ${w}`, activeProfile: PROFILES[w % PROFILES.length], activeTabId: `w${w}-${PROFILES[w % PROFILES.length]}-0`,
    frontmost: w === 0,
    profiles: PROFILES.map((name, p) => ({ name, index: p + 1, tabs: Array.from({ length: tabsPerRow }, (_, t) => ({
      id: `w${w}-${name}-${t}`, title: `A long page title number ${t} in window ${w} for profile ${name} with extra words`,
      url: `https://site${t % 50}.example.com/some/fairly/long/path/${w}/${p}/${t}?q=${t}`, loading: false })) }))
  }));
}

function bridge({ inventory = heavyInventory(), registry = [], listPageBytes, cdpDown = false } = {}) {
  const handlers = new Map();
  // One live target per window × profile row (its first tab) is enough to map every
  // profile's context, and keeps the URL matching cheap for thousands of tabs.
  const targets = inventory.flatMap(window => window.profiles.flatMap(profile => profile.tabs.slice(0, 1).map(tab =>
    ({ type: "page", targetId: `t-${tab.id}`, browserContextId: `ctx-${profile.name}`, url: tab.url, title: tab.title }))));
  const down = () => Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9222"), { code: "ECONNREFUSED" });
  createBridge({ listPageBytes, readInventory: async () => ({ inventory: structuredClone(inventory) }),
    server: { tool: (name, _description, schema, handler) => handlers.set(name, { schema, handler }) },
    windows: { readRegistry: () => registry, registerPendingWindow: () => ({}), unregisterPendingWindow: () => {}, sweepAgentWindows: async () => [],
      registerWindow: () => {}, unregisterWindow: () => {}, windowCreationRecords: () => [] },
    tabs: { tabBindings: new Map() },
    dia: { frontmostApp: async () => null, getDiaActiveProfile: async () => ({ active: null }) },
    cdp: { getBrowserTargets: async () => { if (cdpDown) throw down(); return targets; },
      getVersion: async () => ({ Browser: "Dia/1.0", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/x" }), getBrowserContexts: async () => PROFILES.map(name => `ctx-${name}`) } });
  return {
    schema: name => handlers.get(name).schema,
    raw: async (name, args) => handlers.get(name).handler(args),
    run: async (name, args) => {
      const result = await handlers.get(name).handler(args);
      return { result, bytes: Buffer.byteLength(result.content[0].text), value: result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text) };
    }
  };
}

test("dia_profiles defaults to one compact row per profile, well under 4 KB for 7 heavy profiles", async () => {
  const f = bridge();
  for (const args of [undefined, {}, { detail: "compact" }]) {
    const { bytes, value } = await f.run("dia_profiles", args);
    assert.ok(bytes < 4096, `compact dia_profiles was ${bytes} bytes`);
    assert.equal(value.detail, "compact");
    assert.equal(value.profiles.length, 7);
    assert.deepEqual(value.profiles[0], { name: "Alpha", index: 1, contextId: "ctx-Alpha", cdp: "mapped", windows: 21, tabs: 630 });
    for (const row of value.profiles) { assert.equal(row.tabs, 630); assert.equal(row.windows, 21); }
    assert.deepEqual(value.windows, { total: 21, user: 21, agent: 0 });
    assert.equal(value.cdp.reachable, true); assert.equal(value.cdp.browser, "Dia/1.0");
    assert.equal(value.cdp.version, undefined, "no debugger URL in compact output");
    assert.ok(value.active);
    assert.ok(!/targetMatches|https:\/\//.test(JSON.stringify(value)), "no per-tab data in compact output");
  }
});

test("dia_profiles full returns today's rows, paged under the budget, and reassembles every tab", async () => {
  const f = bridge({ listPageBytes: 24_000 });
  let cursor, pages = 0;
  const seen = new Map();
  do {
    const { bytes, value } = await f.run("dia_profiles", cursor ? { detail: "full", cursor } : { detail: "full" });
    assert.ok(bytes < 26_000, `page ${pages} was ${bytes} bytes`);
    assert.equal(value.detail, "full"); assert.equal(value.rows, 147);
    if (pages === 0) { assert.ok(Array.isArray(value.windows)); assert.ok(value.active); assert.equal(value.cdp.reachable, true); }
    else assert.equal(value.windows, undefined);
    for (const row of value.profiles) {
      const key = `${row.windowId}/${row.profile}`;
      if (!seen.has(key)) seen.set(key, []);
      assert.equal(row.tabsFrom ?? 0, seen.get(key).length, `${key} continues where it stopped`);
      seen.get(key).push(...row.tabs.map(tab => tab.id));
      for (const tab of row.tabs) assert.ok(Array.isArray(tab.targetMatches));
    }
    cursor = value.next; pages++;
  } while (cursor);
  assert.ok(pages > 3, `expected several pages, got ${pages}`);
  assert.equal(seen.size, 147);
  for (const ids of seen.values()) { assert.equal(ids.length, 30); assert.equal(new Set(ids).size, 30); }
});

test("a cursor without detail implies full; detail full with a small listing is one page with next null", async () => {
  const f = bridge({ inventory: heavyInventory({ windows: 1, tabsPerRow: 1 }) });
  const first = (await f.run("dia_profiles", { detail: "full" })).value;
  assert.equal(first.next, null); assert.equal(first.profiles.length, 7);
  assert.equal(first.profiles[0].tabs.length, 1); assert.equal(first.profiles[0].tabsFrom, undefined);
  const big = bridge({ listPageBytes: 2_000 });
  const page = (await big.run("dia_profiles", { detail: "full" })).value;
  const next = (await big.run("dia_profiles", { cursor: page.next })).value;
  assert.equal(next.detail, "full");
});

test("stale or malformed cursors are refused with a clear error", async () => {
  const small = bridge({ listPageBytes: 2_000 });
  const { next } = (await small.run("dia_profiles", { detail: "full" })).value;
  const changed = bridge({ listPageBytes: 2_000, inventory: heavyInventory({ windows: 20 }) });
  const stale = await changed.run("dia_profiles", { detail: "full", cursor: next });
  assert.equal(stale.result.isError, true); assert.match(stale.value.error, /changed since this cursor/);
  const bad = await small.run("dia_windows", { detail: "full", cursor: "nope" });
  assert.equal(bad.result.isError, true); assert.match(bad.value.error, /Invalid cursor/);
});

test("dia_profiles profile filter narrows compact and full output", async () => {
  const f = bridge();
  const compact = (await f.run("dia_profiles", { profile: "charlie" })).value;
  assert.deepEqual(compact.profiles.map(row => row.name), ["Charlie"]);
  const full = (await f.run("dia_profiles", { detail: "full", profile: "Charlie" })).value;
  assert.ok(full.profiles.every(row => row.profile === "Charlie"));
  assert.equal(full.rows, 21);
});

test("dia_profiles without the debugging endpoint is compact too and reports CDP unreachable", async () => {
  const { bytes, value } = await bridge({ cdpDown: true }).run("dia_profiles", {});
  assert.ok(bytes < 4096, `${bytes} bytes`);
  assert.equal(value.cdp.reachable, false); assert.ok(value.cdp.hint);
  assert.ok(value.profiles.every(row => row.cdp === "unmapped" && row.contextId === null));
});

const agentEntry = (windowId, profileName, extra = {}) => ({ windowId, profileName, pid: process.pid, sessionId: undefined, createdAt: new Date().toISOString(), label: "Checking the billing page for the monthly invoice export", ...extra });

test("dia_windows defaults to one compact row per window, under 4 KB, with the user's windows marked", async () => {
  const f = bridge();
  const { bytes, value } = await f.run("dia_windows", {});
  assert.ok(bytes < 4096, `compact dia_windows was ${bytes} bytes`);
  assert.equal(value.detail, "compact"); assert.equal(value.total, 21); assert.equal(value.windows.length, 21);
  const [first] = value.windows;
  assert.deepEqual(Object.keys(first).sort(), ["activeTab", "focused", "id", "owner", "profile", "tabs"]);
  assert.equal(first.owner, "user"); assert.equal(first.profile, "Alpha"); assert.equal(first.tabs, 210); assert.equal(first.focused, true);
  assert.ok(first.activeTab.length <= 60); assert.ok(first.activeTab.endsWith("…"));
  assert.equal(value.windows[1].focused, false);
  assert.ok(!/https:\/\//.test(JSON.stringify(value)));
});

test("dia_windows filters by owner and profile", async () => {
  const inventory = heavyInventory({ windows: 4, tabsPerRow: 2 });
  inventory.push({ id: "agent-1", name: "agent", activeProfile: "Echo", activeTabId: "a1", frontmost: false,
    profiles: [{ name: "Echo", index: 5, tabs: [{ id: "a1", title: "Invoices", url: "https://billing.example.com/", loading: false }] }] });
  const f = bridge({ inventory, registry: [agentEntry("agent-1", "Echo", { keepOpen: true })] });
  const agents = (await f.run("dia_windows", { owner: "agent" })).value;
  assert.deepEqual(agents.windows.map(window => window.id), ["agent-1"]);
  assert.equal(agents.windows[0].owner, "this_session"); assert.equal(agents.windows[0].keepOpen, true);
  assert.ok(agents.windows[0].label.length <= 80);
  assert.deepEqual(agents.filters, { owner: "agent" }); assert.equal(agents.matched, 1); assert.equal(agents.total, 5);
  const users = (await f.run("dia_windows", { owner: "user" })).value;
  assert.equal(users.windows.length, 4); assert.ok(users.windows.every(window => window.owner === "user"));
  const echo = (await f.run("dia_windows", { profile: "Echo", owner: "this_session" })).value;
  assert.deepEqual(echo.windows.map(window => window.id), ["agent-1"]);
  const golf = (await f.run("dia_windows", { profile: "Golf" })).value;
  assert.equal(golf.windows.length, 4, "a window matches every profile it holds tabs in");
  const full = (await f.run("dia_windows", { detail: "full", owner: "agent" })).value;
  assert.deepEqual(full.windows.map(window => window.id), ["agent-1"]);
  assert.equal(full.windows[0].agentProfile, "Echo"); assert.deepEqual(full.windows[0].profiles, ["Echo"]);
  assert.equal(full.windows[0].tabCount, 1); assert.ok(Array.isArray(full.pendingAgentWindows));
});

test("dia_windows full keeps today's window fields and pages them", async () => {
  const f = bridge({ listPageBytes: 1_500 });
  const ids = [];
  let cursor, pages = 0;
  do {
    const { value } = await f.run("dia_windows", cursor ? { cursor } : { detail: "full" });
    if (pages === 0) { assert.ok(Array.isArray(value.agentWindowCreations)); assert.ok("mainWindowId" in value); }
    for (const window of value.windows) { assert.equal(window.tabCount, 210); assert.equal(window.profiles.length, 7); ids.push(window.id); }
    cursor = value.next; pages++;
  } while (cursor);
  assert.ok(pages > 1);
  assert.deepEqual(ids, Array.from({ length: 21 }, (_, w) => `w${w}`));
});

test("listing tools reply with unindented JSON and expose detail, cursor and filters in their schema", async () => {
  const f = bridge({ inventory: heavyInventory({ windows: 1, tabsPerRow: 1 }) });
  const result = await f.raw("dia_windows", {});
  assert.ok(!result.content[0].text.includes("\n"));
  assert.deepEqual(Object.keys(f.schema("dia_profiles")).sort(), ["cursor", "detail", "profile"]);
  assert.deepEqual(Object.keys(f.schema("dia_windows")).sort(), ["cursor", "detail", "owner", "profile"]);
});

test("pageRows never stalls: one oversized item still makes a page", () => {
  const rows = [{ windowId: "w", profile: "P", tabs: [{ id: "x", title: "y".repeat(5_000) }, { id: "z" }] }];
  const first = pageRows(rows, { maxBytes: 1_000, sub: "tabs", key: row => row.windowId });
  assert.equal(first.rows[0].tabs.length, 1); assert.equal(first.rows[0].tabsTotal, 2); assert.ok(first.next);
  const second = pageRows(rows, { cursor: first.next, maxBytes: 1_000, sub: "tabs", key: row => row.windowId });
  assert.deepEqual(second.rows[0].tabs, [{ id: "z" }]); assert.equal(second.rows[0].tabsFrom, 1); assert.equal(second.next, null);
  const empty = pageRows([], { maxBytes: 1_000, key: row => row });
  assert.deepEqual(empty, { rows: [], next: null, total: 0 });
});

test("helpers: truncate, wantsFull, summarizeProfiles and shapers on empty input", () => {
  assert.equal(truncate("a\n  b"), "a b"); assert.equal([...truncate("é".repeat(100))].length, 60); assert.equal(truncate(undefined), "");
  assert.equal(wantsFull({}), false); assert.equal(wantsFull({ cursor: "1.0.abcdef0123" }), true);
  assert.equal(wantsFull({ detail: "compact", cursor: "1.0.abcdef0123" }), false);
  assert.deepEqual(summarizeProfiles([]), []);
  assert.deepEqual(summarizeProfiles([{ windowId: "a", profile: "P", tabs: [{ id: "1" }], mappingStatus: "mapped", browserContextId: "c1" },
    { windowId: "b", profile: "P", tabs: [{ id: "1" }, { id: "2" }], mappingStatus: "unresolved", browserContextId: null }]),
  [{ name: "P", contextId: null, cdp: "unmapped", windows: 2, tabs: 2 }]);
  assert.equal(shapeProfiles({ profiles: [], windows: [] }).profiles.length, 0);
  assert.equal(shapeWindows({}, []).windows.length, 0);
});
