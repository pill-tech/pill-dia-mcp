// v0.1.8 follow-ups from the live 28-window Dia check (#27077):
// R1 compact dia_windows stays under 4 KB however many windows are open;
// R2 detail "full" cursor pages reuse their first page's native read instead of
// running another AppleScript scan of every window and tab.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as windowState from "../src/windows.js";
import { createBridge } from "../src/server.js";
import { createInventoryReader, createMappedStateReader, inventoryCall, inventoryNote } from "../src/inventory.js";
import { markInventoryChanged } from "../src/inventory-context.js";
import { COMPACT_WINDOWS_BYTES, DEFAULT_PAGE_BYTES, capCompactRows, pageReuseMs, shapeWindows } from "../src/listing.js";

const PROFILES = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf"];
const PAN = "4111111111111111";
const leaksPan = text => /4111\d{2,}|\d{13,}/.test(text);

// A Dia shaped like the live check: realistic numeric window ids, 3-20 tabs per
// window spread over a couple of profiles, long page titles, a few agent windows.
function liveInventory({ windows, agents = 0, panAt = -1 }) {
  return Array.from({ length: windows }, (_, w) => {
    const id = String(1_000_000 + w * 7919);
    const names = [PROFILES[w % PROFILES.length], PROFILES[(w + 3) % PROFILES.length]];
    const profiles = names.map((name, p) => ({ name, index: PROFILES.indexOf(name) + 1, tabs: Array.from({ length: 3 + ((w * 5 + p) % 9) }, (_, t) => ({
      id: `${id}-${name}-${t}`, url: `https://app${t}.example.com/workspace/${w}/${t}?view=board&filter=open`, loading: false,
      title: w === panAt && t === 0 ? `Checkout — card ${PAN} confirm payment` : `Quarterly planning board ${w}.${t} — Team workspace · Example App` })) }));
    return { id, name: `Window ${w}`, activeProfile: names[0], activeTabId: profiles[0].tabs[0].id, frontmost: w === 1, profiles };
  }).map((window, w, all) => w >= all.length - agents ? { ...window, agent: true } : window);
}

const LONG_LABEL = i => `Agent task ${i}: checking the billing page for the monthly invoice export`;
const agentEntry = (windowId, profileName, i, label = LONG_LABEL) => ({ windowId, profileName, pid: process.pid, sessionId: undefined, createdAt: new Date().toISOString(),
  label: label(i), ...(i % 2 ? { keepOpen: true } : {}) });

function bridge({ inventory, registry = [], readInventory, listPageBytes, listPageReuseMs, creations = () => [], targetsFor = inventory => inventory } = {}) {
  const handlers = new Map();
  const targets = () => targetsFor(inventory).flatMap(window => window.profiles.flatMap(profile => profile.tabs.slice(0, 1).map(tab =>
    ({ type: "page", targetId: `t-${tab.id}`, browserContextId: `ctx-${profile.name}`, url: tab.url, title: tab.title }))));
  createBridge({ listPageBytes, listPageReuseMs, readInventory: readInventory || (async () => ({ inventory: structuredClone(inventory) })),
    server: { tool: (name, _description, schema, handler) => handlers.set(name, { schema, handler }) },
    windows: { readRegistry: () => registry, registerPendingWindow: () => ({}), unregisterPendingWindow: () => {}, sweepAgentWindows: async () => [],
      registerWindow: () => {}, unregisterWindow: () => {}, windowCreationRecords: creations },
    tabs: { tabBindings: new Map() },
    dia: { frontmostApp: async () => null, getDiaActiveProfile: async () => ({ active: null }) },
    cdp: { getBrowserTargets: async () => targets(),
      getVersion: async () => ({ Browser: "Dia/1.0" }), getBrowserContexts: async () => PROFILES.map(name => `ctx-${name}`) } });
  return async (name, args) => {
    const result = await handlers.get(name).handler(args);
    const text = result.content[0].text;
    return { bytes: Buffer.byteLength(text), text, value: result.isError ? { error: text } : JSON.parse(text) };
  };
}

function withAgents(windows, agents, label) {
  const inventory = liveInventory({ windows, agents });
  const registry = inventory.filter(window => window.agent).map((window, i) => agentEntry(window.id, window.activeProfile, i, label));
  return { inventory: inventory.map(({ agent: _, ...window }) => window), registry, agentIds: registry.map(entry => entry.windowId) };
}

for (const [windows, agents] of [[28, 4], [50, 6], [60, 8], [100, 10]]) {
  test(`compact dia_windows stays under 4 KB at ${windows} windows (${agents} agent) and keeps every agent window`, async () => {
    const { inventory, registry, agentIds } = withAgents(windows, agents);
    const { bytes, value } = await bridge({ inventory, registry })("dia_windows", {});
    assert.ok(bytes < 4096, `compact dia_windows was ${bytes} bytes at ${windows} windows`);
    assert.ok(bytes <= COMPACT_WINDOWS_BYTES, `${bytes} bytes is over the ${COMPACT_WINDOWS_BYTES} B soft cap`);
    assert.equal(value.total, windows);
    const ids = value.windows.map(window => window.id);
    for (const id of agentIds) assert.ok(ids.includes(id), `agent window ${id} kept`);
    assert.ok(value.windows.filter(window => window.owner === "this_session").every(window => window.label), "agent labels kept");
    assert.equal(value.windows.length + (value.omitted ?? 0), windows, "every window is listed or counted");
    const order = inventory.map(window => window.id);
    assert.deepEqual(ids, [...ids].sort((a, b) => order.indexOf(a) - order.indexOf(b)), "kept rows stay in listing order");
    assert.ok(ids.includes(inventory[1].id), "the focused window is kept");
    assert.equal(value.windows.find(window => window.id === inventory[1].id).focused, true);
    assert.ok(value.windows.every(window => window.focused === undefined || window.focused === true), "focused: false is never sent");
    assert.ok(value.windows.every(window => window.activeTab === null || [...window.activeTab].length <= 40));
    if (value.omitted) {
      assert.match(value.more, new RegExp(`^${value.omitted} more windows? not listed \\(agent windows are kept first\\)`));
      assert.match(value.more, /owner or profile/);
    }
    // An owner filter lists the agent windows alone.
    const agentsOnly = (await bridge({ inventory, registry })("dia_windows", { owner: "agent" })).value;
    assert.deepEqual(agentsOnly.windows.map(window => window.id).sort(), [...agentIds].sort());
  });
}

test("compact omitted hint: one more window, N more windows", () => {
  // Rows larger than the hint itself, so exactly one row can be left out.
  const windows = Array.from({ length: 6 }, (_, i) => ({ id: `w${i}`, owner: "this_session", activeTabId: `t${i}`,
    label: `${i} ${"x".repeat(78)}`, keepOpen: true,
    profiles: [{ name: "Work", tabs: [{ id: `t${i}`, title: `${i} ${"y".repeat(60)}`, url: `https://example.com/${i}` }] }] }));
  const hints = new Map();
  for (let bytes = 3_000; bytes > 200 && hints.size < 2; bytes -= 1) {
    const value = shapeWindows({ windows: [] }, windows, { compactBytes: bytes });
    if (value.omitted === 1 || value.omitted === 2) hints.set(value.omitted, value.more);
  }
  assert.match(hints.get(1), /^1 more window not listed \(agent windows are kept first\)/);
  assert.match(hints.get(2), /^2 more windows not listed/);
});

test("28 windows, the live check's shape (~150 B rows before trimming), fit without dropping any row", async () => {
  // The live check's 4 agent windows carried short task notes.
  const { inventory, registry } = withAgents(28, 4, i => `Dia live check ${i}`);
  const { bytes, value } = await bridge({ inventory, registry })("dia_windows", {});
  assert.ok(bytes < 4096, `${bytes} bytes`);
  assert.equal(value.windows.length, 28); assert.equal(value.omitted, undefined);
});

test("the stale-inventory note still fits under 4 KB at 100 windows", async () => {
  const { inventory, registry } = withAgents(100, 10);
  const stale = async () => ({ inventory: structuredClone(inventory), inventoryStale: true, inventoryAgeMs: 39_000, inventoryTimeout: true });
  const run = bridge({ inventory, registry, readInventory: stale });
  // The stale note is added by safely() from the call's stale state, which the
  // reader records; emulate that path through the real reader instead.
  let fail = false;
  const reader = createInventoryReader({ file: null, hotMs: 0, log() {}, read: async () => {
    if (fail) throw new Error("osascript timed out after 25000ms"); return structuredClone(inventory); } });
  const live = bridge({ inventory, registry, readInventory: reader });
  await live("dia_windows", {});
  fail = true;
  const { bytes, value } = await live("dia_windows", {});
  assert.match(value.inventory, /^stale \(\d+s\), AppleScript timed out$/);
  assert.ok(bytes < 4096, `${bytes} bytes with the stale note`);
  assert.ok((await run("dia_windows", {})).bytes < 4096);
});

test("a card number straddling the 40-character activeTab cut is masked, never leaked, in a capped heavy reply", async () => {
  for (let panAt = 0; panAt < 60; panAt += 7) {
    const inventory = liveInventory({ windows: 60, panAt });
    const { text, bytes } = await bridge({ inventory })("dia_windows", {});
    assert.ok(bytes < 4096);
    assert.ok(!leaksPan(text), `window ${panAt} leaked a card number: ${text}`);
  }
  for (let prefix = 25; prefix <= 45; prefix++) {
    const inventory = liveInventory({ windows: 1 });
    inventory[0].profiles[0].tabs[0].title = `${"T".repeat(prefix)} ${PAN} total`;
    const { value } = await bridge({ inventory })("dia_windows", {});
    const activeTab = value.windows[0].activeTab;
    assert.ok([...activeTab].length <= 40, activeTab);
    assert.ok(!leaksPan(activeTab), `prefix ${prefix} leaked: ${activeTab}`);
  }
});

test("capCompactRows keeps a priority prefix: agent, then focused/closing, then unknown, then user rows", () => {
  const row = (id, owner, extra = {}) => ({ id, owner, profile: "Alpha", tabs: 3, activeTab: "x".repeat(30), ...extra });
  const rows = [row("u1", "user"), row("a1", "this_session"), row("u2", "user", { focused: true }), row("k1", "unknown"),
    row("u3", "user"), row("a2", "other_agent"), row("u4", "user", { closing: true }), row("u5", "user")];
  const reply = (kept, omitted) => ({ detail: "compact", total: rows.length, windows: kept, ...(omitted ? { omitted } : {}), more: "m" });
  assert.deepEqual(capCompactRows(rows, reply, 10_000).windows, rows, "fits: untouched, no omitted");
  const base = Buffer.byteLength(JSON.stringify(reply([], rows.length)));
  const bytes = ids => ids.reduce((sum, id) => sum + Buffer.byteLength(JSON.stringify(rows.find(r => r.id === id))) + 1, 0);
  for (const expected of [["a1", "a2"], ["a1", "u2", "a2", "u4"], ["a1", "u2", "k1", "a2", "u4"], ["u1", "a1", "u2", "k1", "a2", "u4"]]) {
    // Room for exactly these rows (plus a byte less than the next one would need).
    const maxBytes = base + bytes(expected) + 2;
    const capped = capCompactRows(rows, reply, maxBytes);
    assert.deepEqual(capped.windows.map(r => r.id), expected, `room for ${expected.length}`);
    assert.equal(capped.omitted, rows.length - expected.length);
    assert.ok(Buffer.byteLength(JSON.stringify(capped)) <= maxBytes);
  }
  // Many agent windows are capped too: the byte budget is hard.
  const agents = Array.from({ length: 80 }, (_, i) => row(`a${i}`, "this_session", { label: "L".repeat(80) }));
  const capped = shapeWindows({}, agents.map(r => ({ id: r.id, owner: r.owner, label: r.label, activeProfile: "Alpha", profiles: [{ name: "Alpha", tabs: [{ id: `${r.id}-t`, title: "t", url: "" }] }] })), {});
  assert.ok(Buffer.byteLength(JSON.stringify(capped)) <= COMPACT_WINDOWS_BYTES);
  assert.equal(capped.windows.length + capped.omitted, 80);
});

// R2: a full listing's cursor pages continue its first page's snapshot.
function countingReader(inventory, options = {}) {
  let reads = 0, clock = 1_000_000;
  const reader = createInventoryReader({ file: null, hotMs: 0, log() {}, now: () => clock, ...options,
    read: async () => { reads++; return structuredClone(inventory()); } });
  return { reader, reads: () => reads, tick: ms => { clock += ms; } };
}

test("dia_profiles full pages reuse the first page's native read: one AppleScript scan per walk", async () => {
  const inventory = liveInventory({ windows: 28 });
  const counter = countingReader(() => inventory);
  const run = bridge({ inventory, readInventory: counter.reader, listPageBytes: 2_000 });
  let cursor, pages = 0;
  const tabs = [];
  do {
    const { value } = await run("dia_profiles", cursor ? { cursor } : { detail: "full" });
    assert.equal(value.inventory, undefined, "no stale note");
    tabs.push(...value.profiles.flatMap(row => row.tabs.map(tab => tab.id)));
    cursor = value.next; pages++; counter.tick(500); // a 50+ page walk within the minute
  } while (cursor);
  assert.ok(pages > 3, `${pages} pages`);
  assert.equal(counter.reads(), 1, `expected one native read for ${pages} pages, got ${counter.reads()}`);
  assert.equal(new Set(tabs).size, tabs.length, "no tab repeated");
  assert.equal(tabs.length, inventory.reduce((sum, window) => sum + window.profiles.reduce((n, profile) => n + profile.tabs.length, 0), 0));
  // A new listing (no cursor) always reads afresh, even right after a walk.
  await run("dia_profiles", { detail: "full" });
  await run("dia_profiles", {});
  assert.equal(counter.reads(), 3);
});

test("dia_windows full cursor pages reuse the read; age, a window change or DIA_LIST_PAGE_REUSE_MS 0 read again", async () => {
  const inventory = liveInventory({ windows: 40 });
  const counter = countingReader(() => inventory);
  const run = bridge({ inventory, readInventory: counter.reader, listPageBytes: 1_500 });
  const first = (await run("dia_windows", { detail: "full" })).value;
  assert.ok(first.next);
  counter.tick(30_000);
  const second = (await run("dia_windows", { cursor: first.next })).value;
  assert.equal(counter.reads(), 1, "a 30 s old first page is reused");
  assert.ok(second.next);
  counter.tick(31_000);
  await run("dia_windows", { cursor: second.next });
  assert.equal(counter.reads(), 2, "past a minute the page reads afresh");
  const third = (await run("dia_windows", { detail: "full" })).value;
  assert.equal(counter.reads(), 3);
  markInventoryChanged();
  await run("dia_windows", { cursor: third.next });
  assert.equal(counter.reads(), 4, "a window or tab change since the first page reads afresh");
  // detail compact with a cursor is a compact listing: never a reused page.
  await run("dia_windows", { detail: "compact", cursor: third.next });
  assert.equal(counter.reads(), 5);

  const off = countingReader(() => inventory);
  const runOff = bridge({ inventory, readInventory: off.reader, listPageBytes: 1_500, listPageReuseMs: 0 });
  const page = (await runOff("dia_windows", { detail: "full" })).value;
  await runOff("dia_windows", { cursor: page.next });
  assert.equal(off.reads(), 2, "reuse off: every page scans");
});

test("a reused page never hides a failed first read: stale pages stay marked stale", async () => {
  const inventory = liveInventory({ windows: 40 });
  let fail = false, reads = 0, clock = 5_000_000;
  const reader = createInventoryReader({ file: null, hotMs: 0, log() {}, now: () => clock,
    read: async () => { reads++; if (fail) throw new Error("osascript timed out after 25000ms"); return structuredClone(inventory); } });
  const run = bridge({ inventory, readInventory: reader, listPageBytes: 1_500 });
  await run("dia_windows", {}); // compact: a good read
  clock += 14_000; fail = true;
  const first = (await run("dia_windows", { detail: "full" })).value;
  assert.match(first.inventory, /^stale \(14s\), AppleScript timed out$/);
  // The cursor page reuses the last good native read (still within a minute)
  // rather than a second 25 s timeout; the rows still line up with the cursor.
  clock += 1_000;
  const second = (await run("dia_windows", { cursor: first.next })).value;
  assert.equal(second.windows[0].id, inventory[first.windows.length].id);
  assert.equal(reads, 2, "the cursor page did not run another AppleScript scan");
  assert.match(second.inventory, /^stale \(15s\), AppleScript timed out$/, "the reused page keeps the stale note");
  clock += 1_000;
  const third = (await run("dia_windows", { cursor: second.next })).value;
  assert.match(third.inventory, /^stale \(16s\), AppleScript timed out$/, "every later page keeps it too");
  assert.equal(reads, 2);
  // Once a native read succeeds again, reused pages are no longer stale.
  fail = false; clock += 13_000; // past the timeout's 15 s cooldown
  const fresh = (await run("dia_windows", { detail: "full" })).value;
  assert.equal(fresh.inventory, undefined);
  assert.equal(reads, 3);
  clock += 1_000;
  const next = (await run("dia_windows", { cursor: fresh.next })).value;
  assert.equal(reads, 3, "the page reused the fresh read");
  assert.equal(next.inventory, undefined, "a fresh read clears the stale note");
});

test("a reused read older than a failed one is stale; a script error says AppleScript failed", async () => {
  const inventory = liveInventory({ windows: 4 });
  let fail = null, clock = 9_000_000;
  const reader = createInventoryReader({ file: null, hotMs: 0, log() {}, now: () => clock,
    read: async () => { if (fail) throw new Error(fail); return structuredClone(inventory); } });
  await reader({ allowStale: true });
  clock += 5_000; fail = "Dia scripting failed: -1743";
  const fallback = await reader({ allowStale: true });
  assert.deepEqual([fallback.inventoryStale, fallback.inventoryTimeout], [true, false]);
  clock += 1_000;
  const page = await reader({ allowStale: true, pageReuseMs: 60_000 });
  assert.deepEqual([page.inventoryStale, page.inventoryShared, page.inventoryAgeMs, page.inventoryTimeout], [true, true, 6_000, false]);
  assert.deepEqual(inventoryNote(page), { inventory: "stale (6s), AppleScript failed" });
  // A native read that succeeds after the failure clears it for later reuses.
  fail = null; clock += 1_000;
  await reader({ allowStale: true });
  const after = await reader({ allowStale: true, pageReuseMs: 60_000 });
  assert.deepEqual([after.inventoryStale, after.inventoryShared], [false, true]);
});

test("a hot reuse after a sibling's failed read stays fresh: CDP page tools never see it as stale", async () => {
  const inventory = liveInventory({ windows: 4 });
  let fail = false, clock = 12_000_000;
  const reader = createInventoryReader({ file: null, hotMs: 2_000, log() {}, now: () => clock, wait: async () => {},
    read: async () => { if (fail) throw new Error("Dia scripting failed: -1743"); return structuredClone(inventory); } });
  await reader({ allowStale: true });
  clock += 500; fail = true;
  // A guarded caller's retried read (not shareable) fails without a fallback.
  await assert.rejects(reader({ retry: true }), /Dia scripting failed/);
  clock += 500;
  const call = { stale: null };
  const hot = await inventoryCall.run(call, () => reader({ allowStale: true }));
  assert.deepEqual([hot.inventoryShared, hot.inventoryStale, hot.inventoryTimeout], [true, false, undefined]);
  assert.equal(call.stale, null, "no stale note for the call");
  // The same read reused as a cursor page (past the hot window) is marked stale.
  clock += 2_000;
  const page = await inventoryCall.run(call, () => reader({ allowStale: true, pageReuseMs: 60_000 }));
  assert.equal(page.inventoryStale, true);
  assert.equal(call.stale, page);
});

test("a slow failure that started before a newer scan never marks that scan stale", async () => {
  const inventory = liveInventory({ windows: 4 });
  let clock = 13_000_000, reject;
  const reads = [() => new Promise((_, no) => { reject = no; }), async () => structuredClone(inventory)];
  const reader = createInventoryReader({ file: null, hotMs: 0, log() {}, now: () => clock, read: () => reads.shift()() });
  const slow = reader({});
  while (!reject) await new Promise(resolve => setImmediate(resolve));
  clock += 1_000;
  await reader({}); // a scan that starts and succeeds while the first is in flight
  clock += 24_000;
  reject(new Error("osascript timed out after 25000ms"));
  await assert.rejects(slow, /timed out/);
  clock += 1_000;
  const page = await reader({ allowStale: true, pageReuseMs: 60_000 });
  assert.deepEqual([page.inventoryShared, page.inventoryStale], [true, false]);
});

// Lets pending reads reach their first await.
const settle = () => new Promise(resolve => setImmediate(resolve));
async function until(check) { while (!check()) await settle(); }

test("a joiner's failure is dated by the in-flight read it joined, not by its own later start", async () => {
  const inventory = liveInventory({ windows: 4 });
  let clock = 13_500_000, reject;
  const reads = [() => new Promise((_, no) => { reject = no; }), async () => structuredClone(inventory)];
  const reader = createInventoryReader({ file: null, hotMs: 0, log() {}, now: () => clock, read: () => reads.shift()() });
  // X: a shareable read published as in flight at 10 s.
  const x = reader({ allowStale: true });
  await until(() => reject);
  clock += 1_000;
  // B: a non-shareable read that starts and succeeds at 11 s, after X began.
  const b = await reader({});
  clock += 1_000;
  // J joins X at 12 s; X then times out, and both fall back to B's snapshot.
  const j = reader({ allowStale: true });
  await settle();
  clock += 23_000;
  reject(new Error("osascript timed out after 25000ms"));
  const [xr, jr] = await Promise.all([x, j]);
  assert.deepEqual([xr.inventoryStale, jr.inventoryStale], [true, true]);
  assert.equal(reads.length, 0, "J joined X instead of reading again");
  clock += 1_000;
  // X began before B, so reusing B as a cursor page is not stale.
  const page = await reader({ allowStale: true, pageReuseMs: 60_000 });
  assert.equal(page.readAt, b.readAt, "the page reused B");
  assert.deepEqual([page.inventoryShared, page.inventoryStale], [true, false]);
});

test("a slow earlier-started failure finishing after a newer failure never moves lastFailed back", async () => {
  const inventory = liveInventory({ windows: 4 });
  let clock = 13_700_000, reject;
  const reads = [() => new Promise((_, no) => { reject = no; }), async () => structuredClone(inventory),
    async () => { throw new Error("Dia scripting failed: -1743"); }];
  const reader = createInventoryReader({ file: null, hotMs: 0, log() {}, now: () => clock, read: () => reads.shift()() });
  // S starts at 0 s and is still running; G succeeds at 1 s; N starts at 2 s and fails at once.
  const slow = reader({});
  await until(() => reject);
  clock += 1_000;
  const good = await reader({});
  clock += 1_000;
  await assert.rejects(reader({}), /Dia scripting failed/);
  // S times out last. Dated by its 0 s start it must not replace N's 2 s failure.
  clock += 22_000;
  reject(new Error("osascript timed out after 25000ms"));
  await assert.rejects(slow, /timed out/);
  clock += 1_000;
  // G is older than N, so its reuse stays stale, with N's reason (a script error, not a timeout).
  const page = await reader({ allowStale: true, pageReuseMs: 60_000 });
  assert.equal(page.readAt, good.readAt, "the page reused G");
  assert.deepEqual([page.inventoryShared, page.inventoryStale, page.inventoryTimeout], [true, true, false]);
  assert.deepEqual(inventoryNote(page), { inventory: "stale (24s), AppleScript failed" });
});

// M3: a dia_profiles cursor page reusing a read a raw reader made after page 1's mapping.
// calls: the options of every inventory read the mapper made (the test's raw reads are not recorded).
// hold(): the next native read waits until the returned function is called.
function mappedReader({ hotMs = 0 } = {}) {
  const tabs = (profile, n) => Array.from({ length: n }, (_, t) => ({ id: `${profile}-${t}`, url: `https://${profile.toLowerCase()}.example.com/${t}`, title: `${profile} ${t}`, loading: false }));
  let current = [{ id: "100", name: "Window", activeProfile: "Alpha", profiles: [{ name: "Alpha", index: 1, tabs: tabs("Alpha", 3) }, { name: "Bravo", index: 2, tabs: tabs("Bravo", 2) }] }];
  let reads = 0, fail = false, gate = null, clock = 15_000_000;
  const calls = [];
  const inventory = createInventoryReader({ file: null, hotMs, log() {}, now: () => clock, wait: async () => {},
    read: async () => {
      reads++;
      // A read's outcome is fixed when it starts, so fail() during a held read affects only later ones.
      const snapshot = structuredClone(current), held = gate, failing = fail;
      gate = null;
      if (held) await held;
      if (failing) throw new Error("osascript timed out after 25000ms");
      return snapshot;
    } });
  const recorded = options => { calls.push(options); return inventory(options); };
  recorded.freshSnapshot = inventory.freshSnapshot;
  // Live page targets for page 1's tabs only, so a later tab has no target match.
  const pages = current.flatMap(window => window.profiles.flatMap(profile => profile.tabs.map(tab =>
    ({ type: "page", targetId: `t-${tab.id}`, browserContextId: `ctx-${profile.name}`, url: tab.url, title: tab.title }))));
  const { readMappedState } = createMappedStateReader({ inventory: recorded, targets: async () => pages, bindings: new Map(), prune() {} });
  return { inventory, readMappedState, reads: () => reads, calls, tick: ms => { clock += ms; }, fail: value => { fail = value; },
    hold: () => { let release; gate = new Promise(resolve => { release = resolve; }); return release; },
    addTab: () => { current = structuredClone(current); current[0].profiles[0].tabs.push(tabs("Alpha", 4)[3]); } };
}
const hasAlpha3 = state => state.profiles.find(profile => profile.profile === "Alpha").tabs.some(tab => tab.id === "Alpha-3");

test("a dia_profiles page reuses a raw read its last mapping covers: no extra scan", async () => {
  const m = mappedReader();
  const first = await m.readMappedState({});
  assert.equal(first.inventoryShared, false);
  m.tick(1_000);
  await m.inventory({ allowStale: true }); // a raw reader (sweep, dia_windows); same tabs
  assert.equal(m.reads(), 2);
  m.tick(1_000);
  const page = await m.readMappedState({ pageReuseMs: 60_000 });
  assert.equal(m.reads(), 2, "the page reused the raw read");
  assert.deepEqual([page.inventoryShared, page.inventoryStale], [true, false]);
  assert.ok(page.profiles.every(profile => profile.mappingStatus === "mapped"));
});

test("a dia_profiles page never reuses a raw read its last mapping does not cover; a failed read falls back stale", async () => {
  const m = mappedReader();
  await m.readMappedState({});
  m.tick(1_000);
  m.addTab(); // a tab opened after page 1's mapping
  await m.inventory({ allowStale: true });
  assert.equal(m.reads(), 2);
  m.tick(1_000);
  // Uncovered: the page reads natively instead of reusing and escalating.
  m.calls.length = 0;
  const page = await m.readMappedState({ pageReuseMs: 60_000 });
  assert.equal(m.reads(), 3);
  assert.equal(m.calls.length, 1, "one inventory read: the vetoed page read itself, no escalation");
  assert.ok(m.calls.every(options => !options.retry), "no retried (mutation) read");
  assert.deepEqual([page.inventoryShared, page.inventoryStale], [false, false]);
  assert.ok(hasAlpha3(page));
  // Covered again now: the next page reuses that read.
  m.tick(1_000);
  await m.readMappedState({ pageReuseMs: 60_000 });
  assert.equal(m.reads(), 3);

  // With the native read timing out, an uncovered page comes back stale rather
  // than escalating to a retried read with no fallback.
  const n = mappedReader();
  await n.readMappedState({});
  n.tick(1_000);
  n.addTab();
  await n.inventory({ allowStale: true });
  n.tick(1_000);
  n.fail(true);
  const stale = await n.readMappedState({ pageReuseMs: 60_000 });
  assert.equal(n.reads(), 3, "one native read, no retry");
  assert.deepEqual([stale.inventoryStale, stale.inventoryTimeout], [true, true]);
});

// N-1: hot reuse and in-flight joins of a raw read the last mapping does not cover.
test("a hot raw read the last mapping does not cover is re-read natively, not as a retried mutation read", async () => {
  const m = mappedReader({ hotMs: 2_000 });
  await m.readMappedState({});
  m.tick(5_000);
  m.addTab();
  await m.inventory({ allowStale: true }); // a raw reader (dia_windows) sees the new tab
  assert.equal(m.reads(), 2);
  m.tick(500); // within hotMs: the mapper's read reuses it hot, then finds no proof
  m.calls.length = 0;
  const state = await m.readMappedState({});
  assert.equal(m.reads(), 3, "one native read for the proof");
  assert.deepEqual(m.calls.map(options => [Boolean(options.retry), options.reuse ?? true]), [[false, true], [false, false]]);
  assert.deepEqual([state.inventoryShared, state.inventoryStale], [false, false]);
  assert.ok(hasAlpha3(state));
  assert.ok(state.profiles.every(profile => profile.mappingStatus === "mapped"));
  // Proved now: a hot reuse of that read needs no further scan.
  m.tick(500);
  await m.readMappedState({});
  assert.equal(m.reads(), 3);

  // The proof read timing out falls back stale: one native read, no retry, no throw.
  const n = mappedReader({ hotMs: 2_000 });
  await n.readMappedState({});
  n.tick(5_000);
  n.addTab();
  await n.inventory({ allowStale: true });
  n.tick(500);
  n.fail(true);
  n.calls.length = 0;
  const stale = await n.readMappedState({});
  assert.equal(n.reads(), 3, "one native read, no retry");
  assert.ok(n.calls.every(options => !options.retry), "no retried (mutation) read");
  assert.deepEqual([Boolean(stale.inventoryShared), stale.inventoryStale, stale.inventoryTimeout], [false, true, true]);
});

test("an in-flight raw read the last mapping does not cover is re-read natively, with a stale fallback", async () => {
  for (const failProof of [false, true]) {
    const m = mappedReader();
    await m.readMappedState({});
    m.tick(1_000);
    m.addTab();
    const release = m.hold();
    const raw = m.inventory({ allowStale: true }); // a raw reader's scan, still running
    m.calls.length = 0;
    const mapping = m.readMappedState({}); // joins it in flight
    await new Promise(resolve => setImmediate(resolve));
    if (failProof) m.fail(true);
    release();
    await raw;
    const state = await mapping;
    assert.equal(m.reads(), 3, "the joined scan plus one native proof read");
    assert.deepEqual(m.calls.map(options => [Boolean(options.retry), options.reuse ?? true]), [[false, true], [false, false]]);
    if (failProof) assert.deepEqual([state.inventoryStale, state.inventoryTimeout], [true, true]);
    else {
      assert.deepEqual([state.inventoryShared, state.inventoryStale], [false, false]);
      assert.ok(hasAlpha3(state));
    }
  }
});

test("a fresh native read later in the same call clears the call's stale note", async () => {
  const inventory = liveInventory({ windows: 4 });
  let fail = false, clock = 14_000_000;
  const reader = createInventoryReader({ file: null, hotMs: 0, log() {}, now: () => clock,
    read: async () => { if (fail) throw new Error("osascript timed out after 25000ms"); return structuredClone(inventory); } });
  await reader({ allowStale: true });
  clock += 5_000; fail = true;
  const call = { stale: null };
  const stale = await inventoryCall.run(call, () => reader({ allowStale: true }));
  assert.equal(stale.inventoryStale, true);
  assert.equal(call.stale, stale);
  fail = false;
  await inventoryCall.run(call, () => reader({}));
  assert.equal(call.stale, null);
});

test("pageReuseMs reads DIA_LIST_PAGE_REUSE_MS, clamps it and treats empty as unset", t => {
  const prior = process.env.DIA_LIST_PAGE_REUSE_MS;
  t.after(() => prior === undefined ? delete process.env.DIA_LIST_PAGE_REUSE_MS : process.env.DIA_LIST_PAGE_REUSE_MS = prior);
  delete process.env.DIA_LIST_PAGE_REUSE_MS;
  assert.equal(pageReuseMs(), 60_000);
  assert.equal(pageReuseMs(0), 0); assert.equal(pageReuseMs(5_000.7), 5_000); assert.equal(pageReuseMs(9e9), 600_000);
  assert.equal(pageReuseMs(-1), 60_000); assert.equal(pageReuseMs("nope"), 60_000);
  process.env.DIA_LIST_PAGE_REUSE_MS = ""; assert.equal(pageReuseMs(), 60_000);
  process.env.DIA_LIST_PAGE_REUSE_MS = "0"; assert.equal(pageReuseMs(), 0);
});

// Each pending record stores the windows, tabs and targets that existed before the
// creation. Listed, that baseline alone outweighed the page header, so a window
// left by a timed-out dia_window_create was only ever counted as omitted.
test("dia_windows detail full lists live pending creations at 35 windows x 15 tabs, without their matching baseline", async t => {
  const dir = mkdtempSync(join(tmpdir(), "dia-heavy-pending-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inventory = Array.from({ length: 35 }, (_, w) => {
    const name = PROFILES[w % PROFILES.length];
    const tabs = Array.from({ length: 15 }, (_, i) => ({ id: randomUUID().toUpperCase(), url: `https://app${i}.example.com/workspace/${w}/${i}`, title: `Planning board ${w}.${i}`, loading: false }));
    return { id: randomUUID().toUpperCase(), name: `Window ${w}`, activeProfile: name, activeTabId: tabs[0].id, frontmost: w === 0, profiles: [{ name, index: w % PROFILES.length + 1, tabs }] };
  });
  const tabIds = inventory.map(window => window.profiles[0].tabs.map(tab => tab.id));
  const baseline = { beforeWindowIds: inventory.map(window => window.id), beforeTabsByWindow: inventory.map((window, w) => ({ id: window.id, tabIds: tabIds[w] })), beforeTabIds: tabIds.flat(),
    beforeTargetIds: tabIds.flat().map(() => randomUUID().replaceAll("-", "").toUpperCase()), seedProfiles: PROFILES.map(profile => ({ profile, browserContextId: `ctx-${profile}` })) };
  const stored = ["one", "two"].map((id, i) => windowState.registerPendingWindow(`about:blank#dia-agent-window-${id}`, { dir, label: LONG_LABEL(i), profileName: PROFILES[i],
    seedTargetId: `seed-target-${id}`, logicalOwner: "thr_secret", createdAt: new Date(Date.now() - 60_000 - i).toISOString(), ...baseline }));
  for (const entry of stored) assert.ok(Buffer.byteLength(JSON.stringify(entry)) > 17_920, "one stored record alone is over the page header's room");
  const registry = windowState.readRegistry(dir);
  assert.equal(registry.length, 2);
  const call = bridge({ inventory, registry, creations: () => windowState.windowCreationRecords(dir) });
  for (const owner of [undefined, "agent", "this_session"]) {
    const { bytes, text, value } = await call("dia_windows", { detail: "full", ...(owner ? { owner } : {}) });
    assert.ok(bytes <= DEFAULT_PAGE_BYTES, `${bytes} bytes with owner ${owner}`);
    assert.equal(text.includes("thr_secret"), false);
    for (const list of ["pendingAgentWindows", "agentWindowCreations"]) {
      assert.equal(value[list].length, 2, `${list} lists both records`);
      assert.equal(value[`${list}Omitted`], undefined);
      for (const entry of stored) {
        const row = value[list].find(row => row.seed === entry.seed);
        for (const key of [...Object.keys(baseline), "logicalOwner"]) assert.equal(Object.hasOwn(row, key), false, `${list} leaves out ${key}`);
        for (const key of ["seedTargetId", "profileName", "label", "pid", "createdAt", "keepOpen"]) assert.deepEqual(row[key], entry[key], `${list} keeps ${key}`);
        assert.equal(row.recordId, `pending-${entry.seed.split("agent-window-")[1]}`);
        assert.equal(row.state, "pending"); assert.equal(row.reason, "identity_unresolved"); assert.ok(row.ageMs >= 60_000);
      }
    }
  }
  for (const entry of windowState.readRegistry(dir)) for (const [key, value] of Object.entries(baseline)) assert.deepEqual(entry[key], value, `${key} stays on disk`);
});

// The header keeps a list's first entries, so newer settled history used to push
// out the older creation a caller still had to reconcile.
test("dia_windows detail full lists live pending creations ahead of newer closed history", async t => {
  const dir = mkdtempSync(join(tmpdir(), "dia-heavy-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const register = (id, state, ageMs) => windowState.registerPendingWindow(`about:blank#dia-agent-window-${id}`, { dir, state, label: LONG_LABEL(0), profileName: PROFILES[0],
    seedTargetId: `seed-target-${id}`, createdAt: new Date(Date.now() - ageMs).toISOString() });
  register("live-older", "pending", 7_200_000); register("live-newer", "pending", 3_600_000);
  for (let i = 0; i < 120; i++) register(`settled-${i}`, i % 2 ? "closed" : "adopted", 1000 + i * 1000);
  const records = windowState.windowCreationRecords(dir), ids = records.map(row => row.recordId);
  assert.equal(records.length, 100);
  assert.deepEqual(ids.slice(0, 4), ["pending-live-newer", "pending-live-older", "pending-settled-0", "pending-settled-1"], "live first, each group newest first");
  const call = bridge({ inventory: [], registry: windowState.readRegistry(dir), creations: () => windowState.windowCreationRecords(dir) });
  const { bytes, value } = await call("dia_windows", { detail: "full" });
  assert.ok(bytes <= DEFAULT_PAGE_BYTES, `${bytes} bytes`);
  assert.ok(value.agentWindowCreationsOmitted > 0, "history overflows the header");
  assert.deepEqual(value.agentWindowCreations.slice(0, 2).map(row => row.recordId), ["pending-live-newer", "pending-live-older"]);
  assert.equal(value.pendingAgentWindows.length, 2);
});
