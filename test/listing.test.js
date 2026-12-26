import { test } from "node:test";
import assert from "node:assert/strict";
import { createBridge } from "../src/server.js";
import { CursorError, clip, fitHeader, pageRows, shapeProfiles, shapeWindows, summarizeProfiles, truncate, wantsFull } from "../src/listing.js";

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

function bridge({ inventory = heavyInventory(), registry = [], listPageBytes, cdpDown = false, creations = [] } = {}) {
  const handlers = new Map();
  // One live target per window × profile row (its first tab) is enough to map every
  // profile's context, and keeps the URL matching cheap for thousands of tabs.
  const targets = inventory.flatMap(window => window.profiles.flatMap(profile => profile.tabs.slice(0, 1).map(tab =>
    ({ type: "page", targetId: `t-${tab.id}`, browserContextId: `ctx-${profile.name}`, url: tab.url, title: tab.title }))));
  const down = () => Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9222"), { code: "ECONNREFUSED" });
  createBridge({ listPageBytes, readInventory: async () => ({ inventory: structuredClone(inventory) }),
    server: { tool: (name, _description, schema, handler) => handlers.set(name, { schema, handler }) },
    windows: { readRegistry: () => registry, registerPendingWindow: () => ({}), unregisterPendingWindow: () => {}, sweepAgentWindows: async () => [],
      registerWindow: () => {}, unregisterWindow: () => {}, windowCreationRecords: () => creations },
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
  assert.ok([...first.activeTab].length <= 40); assert.ok(first.activeTab.endsWith("…"));
  assert.equal(value.windows[1].focused, undefined, "only the focused window carries focused");
  assert.equal(value.omitted, undefined, "21 windows fit without capping");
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

// Review 1 P2-1: compact fields are cut to a length, and a card number cut at the
// limit is no longer recognisable to redaction. Redaction must run first.
const PAN = "4111111111111111";
const leaksPan = text => /4111\d{2,}|\d{6,}/.test(text);

test("compact activeTab never leaks a card number cut at the title limit (title and URL)", async () => {
  // The compact dia_windows limit is 40 characters: sweep a PAN across it.
  for (let prefix = 20; prefix <= 45; prefix++) {
    const title = `${"T".repeat(prefix)} ${PAN} total`;
    const url = `https://pay.example.com/checkout/confirm?${"q".repeat(prefix - 20)}&cardnumber=${PAN}&cvc=123`;
    for (const [field, tab] of [["title", { id: "t", title, url: "https://example.com/", loading: false }], ["url", { id: "t", title: "", url, loading: false }]]) {
      const inventory = [{ id: "w", name: "w", activeProfile: "Alpha", activeTabId: "t", frontmost: true, profiles: [{ name: "Alpha", index: 1, tabs: [tab] }] }];
      const { value } = await bridge({ inventory }).run("dia_windows", {});
      const activeTab = value.windows[0].activeTab;
      assert.ok([...activeTab].length <= 40, `${field} ${prefix}: ${activeTab}`);
      assert.ok(!leaksPan(activeTab), `${field} prefix ${prefix} leaked: ${activeTab}`);
      if (field === "title" && prefix <= 30) assert.match(activeTab, /••••/, `${field} ${prefix} masked: ${activeTab}`);
    }
  }
});

test("compact activeTab never leaks part of a URL token cut at the title limit", async () => {
  for (let prefix = 1; prefix <= 40; prefix++) {
    const url = `https://h.test/${"p".repeat(prefix)}?_token=S3CR3TS3CR3T&x=1`;
    for (const tab of [{ id: "t", title: "", url, loading: false }, { id: "t", title: url, url: "https://example.com/", loading: false }]) {
      const inventory = [{ id: "w", name: "w", activeProfile: "Alpha", activeTabId: "t", frontmost: true, profiles: [{ name: "Alpha", index: 1, tabs: [tab] }] }];
      const { value } = await bridge({ inventory }).run("dia_windows", {});
      assert.ok(!value.windows[0].activeTab.includes("S3"), `prefix ${prefix} leaked: ${value.windows[0].activeTab}`);
    }
  }
});

test("compact agent-window and recently-gone labels are redacted before they are cut", async () => {
  const label = `${"L".repeat(72)} ${PAN}`;
  const inventory = [{ id: "agent-1", name: "agent", activeProfile: "Echo", activeTabId: "a1", frontmost: false,
    profiles: [{ name: "Echo", index: 5, tabs: [{ id: "a1", title: "Invoices", url: "https://billing.example.com/", loading: false }] }] }];
  const { value } = await bridge({ inventory, registry: [agentEntry("agent-1", "Echo", { label })] }).run("dia_windows", { owner: "agent" });
  assert.ok(!leaksPan(value.windows[0].label), value.windows[0].label);
  const shaped = shapeProfiles({ profiles: [], windows: [], recentlyGone: [{ windowId: "g", label, profile: "Echo", keepOpen: false, cause: "closed_by_bridge", goneAt: "2026-12-18T00:00:00.000Z", note: "n" }] });
  assert.ok(!leaksPan(shaped.recentlyGone[0].label), shaped.recentlyGone[0].label);
  assert.equal(clip(`${"x".repeat(55)} ${PAN}`).includes("41111"), false);
});

// Review 1 m2: a cursor inside a row is refused once that row's tabs change.
test("a cursor inside a split row is refused when that row's tabs change, not when another row's do", () => {
  const make = () => [0, 1].map(w => ({ windowId: `w${w}`, profile: "P", tabs: Array.from({ length: 40 }, (_, t) => ({ id: `${w}-${t}`, title: "x".repeat(40) })) }));
  const key = row => [row.windowId, row.profile];
  const first = pageRows(make(), { maxBytes: 1_200, sub: "tabs", key });
  assert.match(first.next, /^0\.\d+\.[0-9a-f]{10}\.[0-9a-f]{10}$/);
  const changed = make(); changed[0].tabs.splice(3, 1);
  assert.throws(() => pageRows(changed, { cursor: first.next, maxBytes: 1_200, sub: "tabs", key }), CursorError);
  const elsewhere = make(); elsewhere[1].tabs.push({ id: "1-new", title: "y" });
  const second = pageRows(elsewhere, { cursor: first.next, maxBytes: 1_200, sub: "tabs", key });
  assert.equal(second.rows[0].tabsFrom, first.rows[0].tabs.length);
  const forged = first.next.replace(/\.[0-9a-f]{10}$/, "");
  assert.throws(() => pageRows(make(), { cursor: forged, maxBytes: 1_200, sub: "tabs", key }), CursorError);
});

// Review 1 m4: abandoned agent window creations stay visible in the compact reply.
test("compact dia_windows counts agent window creation records", async () => {
  const f = bridge({ inventory: heavyInventory({ windows: 1, tabsPerRow: 1 }), creations: [{ recordId: "pending-a", state: "abandoned" }, { recordId: "pending-b", state: "pending" }] });
  assert.equal((await f.run("dia_windows", {})).value.agentWindowCreations, 2);
  assert.equal((await bridge({ inventory: heavyInventory({ windows: 1, tabsPerRow: 1 }) }).run("dia_windows", {})).value.agentWindowCreations, undefined);
});

const goneWindows = count => Array.from({ length: count }, (_, i) => ({ windowId: `g${i}`, label: `closed agent window ${i} `.repeat(4), profile: "Alpha",
  keepOpen: false, cause: "user_closed", goneAt: "2026-12-19T00:00:00.000Z", note: "Closed outside the agent." }));

test("page 1 of dia_windows full stays inside the budget under large metadata lists, and every row still pages through", () => {
  const maxBytes = 6_000, gone = goneWindows(200);
  const pending = Array.from({ length: 60 }, (_, i) => ({ seed: `about:blank#dia-agent-window-${i}`, profileName: "Alpha", createdAt: "2026-12-19T00:00:00.000Z" }));
  const windows = Array.from({ length: 30 }, (_, w) => ({ id: `w${w}`, owner: "user",
    profiles: [{ name: "Alpha", tabs: Array.from({ length: 5 }, (_, t) => ({ id: `w${w}-${t}`, url: `https://example.test/${w}/${t}` })) }] }));
  const full = { mainWindowId: "w0", recentlyGone: gone, pendingAgentWindows: pending, agentWindowCreations: [] };
  const ids = [];
  let cursor, pages = 0;
  do {
    const page = shapeWindows(full, windows, cursor ? { cursor, maxBytes } : { detail: "full", maxBytes });
    const bytes = Buffer.byteLength(JSON.stringify(page));
    assert.ok(bytes <= maxBytes, `page ${pages + 1} was ${bytes} bytes`);
    if (pages === 0) {
      assert.ok(page.recentlyGoneOmitted > 0, "the largest list is trimmed");
      assert.equal(page.recentlyGone.length + page.recentlyGoneOmitted, gone.length);
      assert.deepEqual(page.recentlyGone[0], gone[0], "its first entries are kept whole");
      assert.ok(page.windows.length > 0, "page 1 still carries rows");
    } else assert.equal(page.recentlyGone, undefined);
    ids.push(...page.windows.map(window => window.id));
    cursor = page.next; pages++;
  } while (cursor);
  assert.deepEqual(ids, windows.map(window => window.id), "trimming the header never skips or repeats a row");
  const small = shapeWindows({ ...full, recentlyGone: gone.slice(0, 2), pendingAgentWindows: [] }, windows, { detail: "full", maxBytes });
  assert.equal(small.recentlyGoneOmitted, undefined, "a header that fits is left alone");
  assert.equal(small.recentlyGone.length, 2);
});

test("page 1 of dia_profiles full stays inside the budget with a large window summary and recently-gone list", () => {
  const maxBytes = 5_000, gone = goneWindows(120);
  const summary = Array.from({ length: 80 }, (_, w) => ({ id: `w${w}`, owner: "user", name: `A window with a long descriptive name ${w}`, activeProfile: "Alpha" }));
  const rows = Array.from({ length: 12 }, (_, w) => ({ windowId: `w${w}`, profile: "Alpha", browserContextId: "ctx", mappingStatus: "mapped",
    tabs: Array.from({ length: 8 }, (_, t) => ({ id: `w${w}-${t}`, title: `Title ${t}`, url: `https://example.test/${w}/${t}` })) }));
  const full = { active: { profile: "Alpha" }, cdp: { reachable: true, endpoint: "http://127.0.0.1:9222" }, windows: summary, recentlyGone: gone, profiles: rows };
  const tabs = [];
  let cursor, pages = 0;
  do {
    const page = shapeProfiles(full, cursor ? { cursor, maxBytes } : { detail: "full", maxBytes });
    const bytes = Buffer.byteLength(JSON.stringify(page));
    assert.ok(bytes <= maxBytes, `page ${pages + 1} was ${bytes} bytes`);
    if (pages === 0) {
      assert.ok(page.windowsOmitted > 0 || page.recentlyGoneOmitted > 0);
      assert.equal((page.windows?.length ?? 0) + (page.windowsOmitted ?? 0), summary.length);
      assert.equal((page.recentlyGone?.length ?? 0) + (page.recentlyGoneOmitted ?? 0), gone.length);
      assert.deepEqual(page.cdp, full.cdp); assert.deepEqual(page.active, full.active);
    }
    tabs.push(...page.profiles.flatMap(row => row.tabs.map(tab => tab.id)));
    cursor = page.next; pages++;
  } while (cursor);
  assert.deepEqual(tabs, rows.flatMap(row => row.tabs.map(tab => tab.id)));
});

test("fitHeader trims the heaviest lists first, keeps other fields, and leaves a small header as is", () => {
  const header = { detail: "full", mainWindowId: "w0", recentlyGone: goneWindows(3) };
  assert.equal(fitHeader(header, 24_000), header);
  const fitted = fitHeader({ detail: "full", mainWindowId: "w0", recentlyGone: goneWindows(400), pendingAgentWindows: [{ seed: "s" }] }, 4_000);
  assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= 4_000 - 1_000 - 80);
  assert.equal(fitted.mainWindowId, "w0"); assert.deepEqual(fitted.pendingAgentWindows, [{ seed: "s" }]);
  assert.equal(fitted.recentlyGone.length + fitted.recentlyGoneOmitted, 400);
  assert.ok(fitted.recentlyGone.length > 0, "a list is never emptied for another");
  assert.equal(fitted.pendingAgentWindowsOmitted, undefined, "a list under the cap is untouched");
  const both = fitHeader({ detail: "full", recentlyGone: goneWindows(200), pendingAgentWindows: goneWindows(200) }, 4_000);
  assert.ok(Math.abs(both.recentlyGone.length - both.pendingAgentWindows.length) <= 1, "two equally heavy lists share the room");
  assert.ok(both.recentlyGone.length > 0);
});

test("fitHeader is byte-fair: a bloated recentlyGone never empties a compact windows summary", () => {
  const maxBytes = 5_000;
  const windows = Array.from({ length: 12 }, (_, w) => ({ id: `w${w}`, owner: "user", profile: "Alpha", tabs: 3 }));
  const header = { detail: "full", active: { profile: "Alpha" }, windows, recentlyGone: goneWindows(400) };
  const fitted = fitHeader(header, maxBytes);
  assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= maxBytes - Math.floor(maxBytes / 4) - 80);
  assert.deepEqual(fitted.windows, windows, "the compact list is kept whole");
  assert.equal(fitted.windowsOmitted, undefined);
  assert.ok(fitted.recentlyGone.length > 0 && fitted.recentlyGone.length < 400);
  assert.equal(fitted.recentlyGone.length + fitted.recentlyGoneOmitted, 400);
  assert.deepEqual(fitted.recentlyGone[0], header.recentlyGone[0], "the first entries are kept");
  assert.deepEqual(fitted.active, header.active);
  // Through dia_profiles: page 1 still carries every window, and its rows page through untouched.
  const rows = Array.from({ length: 6 }, (_, w) => ({ windowId: `w${w}`, profile: "Alpha", browserContextId: "ctx", mappingStatus: "mapped",
    tabs: Array.from({ length: 6 }, (_, t) => ({ id: `w${w}-${t}`, title: `Title ${t}`, url: `https://example.test/${w}/${t}` })) }));
  const full = { active: { profile: "Alpha" }, cdp: { reachable: true }, windows, recentlyGone: goneWindows(400), profiles: rows };
  const tabs = [];
  let cursor, pages = 0;
  do {
    const page = shapeProfiles(full, cursor ? { cursor, maxBytes } : { detail: "full", maxBytes });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= maxBytes);
    if (!pages) { assert.deepEqual(page.windows, windows); assert.ok(page.recentlyGoneOmitted > 0); }
    tabs.push(...page.profiles.flatMap(row => row.tabs.map(tab => tab.id)));
    cursor = page.next; pages++;
  } while (cursor);
  assert.deepEqual(tabs, rows.flatMap(row => row.tabs.map(tab => tab.id)));
});
