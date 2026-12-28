import { logContext, safeLine } from "../src/toollog.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { zipInventory, JXA_INVENTORY, JXA_INVENTORY_WALK, BULK_RETRY_MAX_FIRST_MS } from "../src/dia.js";
import { createInventoryReader, createMappedStateReader, inventoryCall, inventoryNote } from "../src/inventory.js";
import { logInventory, markInventoryChanged } from "../src/inventory-context.js";
import { inventorySnapshot, inventoryTimeoutFile, loadInventoryTimeout, saveInventoryTimeout } from "../src/inventory-snapshot.js";

const inventory = [{ id: "w", name: "window", activeProfile: "Alpha", activeTabId: "native", profiles: [{ name: "Alpha", index: 1, tabs: [{ id: "native", title: "page", url: "https://example.test/", loading: false }] }] }];
const target = { type: "page", targetId: "live", browserContextId: "alpha", url: "https://example.test/" };
const timeout = () => new Error("Unable to read profile inventory through Dia scripting: osascript timed out after 15000ms");
// What runJxa throws when JXA skipped its in-process identity retry for a slow first pass.
const skippedIdentity = (overrides = {}) => Object.assign(new Error("Unable to read profile inventory through Dia scripting: execution error: Error: Error: bulk_failed:identity_changed (-2700)"),
  { fallbackReason: "identity_changed", bulkRetried: false, nativeCode: null, bulkFirstMs: 23063, bulkRetrySkipped: true, step: "bulk_read", errorNumber: -2700, errorClass: "other" }, overrides);

function readerFixture() {
  let time = 0, error, reads = 0;
  const logs = [], waits = [];
  const read = createInventoryReader({ hotMs: 0, file: null, read: async () => { reads++; const failure = typeof error === "function" ? error(reads) : error; if (failure) throw failure; return inventory; }, now: () => time, wait: async ms => waits.push(ms), log: line => logs.push(line) });
  return { read, logs, waits, reads: () => reads, time: v => time = v, fail: e => error = e };
}

test("zipInventory preserves order, empty tabs, coercions, null URLs and failed active tab", () => {
  const raw = { ids: [2, 1], names: ["new", "old"], profileNames: [["Alpha", "Empty"], ["Kilo"]], profileIndexes: [["1", 2], [3]], tabIds: [[[9, 10], []], [[11]]], titles: [[["a", "b"], []], [["c"]]], urls: [[[null, "null"], []], [["https://example.test/"]]], loading: [[[0, 1], []], [[false]]], activeProfiles: ["Alpha", "Kilo"], activeTabs: [9, ""] };
  assert.deepEqual(zipInventory(raw), [
    { id: "2", name: "new", activeProfile: "Alpha", activeTabId: "9", profiles: [
      { name: "Alpha", index: 1, tabs: [{ id: "9", title: "a", url: "", loading: false }, { id: "10", title: "b", url: "", loading: true }] }, { name: "Empty", index: 2, tabs: [] }] },
    { id: "1", name: "old", activeProfile: "Kilo", activeTabId: "", profiles: [{ name: "Kilo", index: 3, tabs: [{ id: "11", title: "c", url: "https://example.test/", loading: false }] }] }
  ]);
  assert.throws(() => zipInventory({ ...raw, titles: [[]] }), /shape/);
  assert.deepEqual(zipInventory({ ...raw, windowIndexes: [2, 1], appFrontmost: true }).map(window => window.frontmost), [false, true]);
  assert.deepEqual(zipInventory({ ...raw, windowIndexes: [2, 1], appFrontmost: false }).map(window => window.frontmost), [false, false]);
});

// Real Dia's window index is read-only and reads 0 for every open window; its
// windows are listed front to back, so then the first one is Dia's front window.
test("Dia's constant-zero window index falls back to front-to-back position; a positive index keeps the exact index 1 check", () => {
  const raw = { ids: ["front", "back"], names: ["a", "b"], profileNames: [["P"], ["Q"]], profileIndexes: [[1], [1]], tabIds: [[[]], [[]]], titles: [[[]], [[]]], urls: [[[]], [[]]], loading: [[[]], [[]]], activeProfiles: ["P", "Q"], activeTabs: ["", ""] };
  const frontmost = extra => zipInventory({ ...raw, ...extra }).map(window => window.frontmost);
  assert.deepEqual(frontmost({ windowIndexes: [0, 0], appFrontmost: true }), [true, false]);
  assert.deepEqual(frontmost({ windowIndexes: [0, 0], appFrontmost: false }), [false, false]);
  assert.deepEqual(frontmost({ windowIndexes: [2, 1], appFrontmost: true }), [false, true]);
  assert.deepEqual(frontmost({ windowIndexes: [2, 1], appFrontmost: false }), [false, false]);
  // Only an all-zero read is Dia's constant zero; a mixed read keeps the exact check.
  assert.deepEqual(frontmost({ windowIndexes: [0, 1], appFrontmost: true }), [false, true]);
  assert.deepEqual(frontmost({ appFrontmost: true }), [undefined, undefined], "no index read: frontmost stays omitted");
  assert.equal("frontmost" in zipInventory(raw)[0], false);

  const walk = (indexes, front) => {
    const windows = ["front", "back"].map((id, w) => ({ id: () => id, name: () => id, profiles: () => [], activeProfile: () => { throw new Error("none"); }, activeTab: () => { throw new Error("none"); },
      ...(indexes ? { index: () => indexes[w] } : {}) }));
    const W = () => windows;
    W.id = () => ["front", "back"]; Object.defineProperty(W, "name", { value: () => ["front", "back"] });
    W.profiles = { name: () => [[], []], index: () => [[], []], tabs: { id: () => [[], []], title: () => [[], []], url: () => [[], []], loading: () => [[], []] } };
    W.activeProfile = { name: () => ["", ""] }; W.activeTab = { id: () => ["", ""] };
    if (indexes) W.index = () => indexes.slice();
    const context = { Application: () => ({ windows: W }), delay() {}, ObjC: { import() {}, unwrap: value => value },
      $: { NSWorkspace: { sharedWorkspace: { frontmostApplication: { bundleIdentifier: front } } } } };
    const walked = JSON.parse(runInNewContext(JXA_INVENTORY_WALK, { ...context }));
    const bulk = JSON.parse(runInNewContext(JXA_INVENTORY, { ...context }));
    assert.equal(bulk.bulkFallback, false);
    assert.deepEqual(bulk.inventory.map(window => window.frontmost), walked.map(window => window.frontmost), "the bulk read and the walk agree");
    return walked.map(window => window.frontmost);
  };
  const DIA_ID = "company.thebrowser.dia";
  assert.deepEqual(walk([0, 0], DIA_ID), [true, false]);
  assert.deepEqual(walk([0, 0], "com.google.Chrome"), [false, false]);
  assert.deepEqual(walk([2, 1], DIA_ID), [false, true]);
  assert.deepEqual(walk([2, 1], "com.google.Chrome"), [false, false]);
  assert.deepEqual(walk(null, DIA_ID), [undefined, undefined]);
});

test("JXA bulk failure walks, and wrong active bulk shape falls back per window", () => {
  const tab = { id: () => "t", title: () => "title", url: () => null, loading: () => false };
  const profile = { name: () => "Alpha", index: () => 1, tabs: () => [tab] };
  const window = { id: () => "w", name: () => "name", profiles: () => [profile], activeProfile: () => profile, activeTab: () => { throw Object.assign(Error("missing active tab"), { errorNumber: -1728 }); } };
  const W = () => [window];
  W.id = () => ["w"]; Object.defineProperty(W, "name", { value: () => ["name"] });
  W.profiles = { name: () => [["Alpha"]], index: () => [[1]], tabs: { id: () => [[["t"]]], title: () => [[["title"]]], url: () => [[[null]]], loading: () => [[[false]]] } };
  W.activeProfile = { name: () => [["bad nested shape"]] }; W.activeTab = { id: () => { throw Object.assign(Error("not bulk readable"), { errorNumber: -1700 }); } };
  const run = () => JSON.parse(runInNewContext(JXA_INVENTORY, { Application: () => ({ windows: W }) }));
  const bulk = run();
  assert.equal(bulk.bulkFallback, false);
  assert.equal(bulk.inventory[0].activeProfile, "Alpha");
  assert.equal(bulk.inventory[0].activeTabId, "");
  W.profiles.tabs.title = () => { throw Object.assign(Error("unsupported collection"), { errorNumber: -1700 }); };
  const walked = run();
  assert.equal(walked.bulkFallback, true);
  assert.deepEqual(walked.inventory, bulk.inventory);
});

test("one-minute cached bound tab resolves with live CDP; missing target cannot resolve or prune bindings", async () => {
  const f = readerFixture(); await f.read(); f.time(60000); f.fail(timeout());
  const bindings = new Map([["native", { profileName: "Alpha", targetId: "live", browserContextId: "alpha" }], ["new-tab", { profileName: "Alpha", targetId: "live", browserContextId: "alpha" }]]);
  let pages = [target], prunes = 0;
  const state = createMappedStateReader({ inventory: f.read, targets: async () => pages, bindings, prune: () => prunes++ });
  const found = await state.tabTarget({ profileName: "Alpha", tabId: "new-tab" });
  assert.equal(found.target, target); assert.equal(found.inventoryStale, true); assert.equal(found.inventoryAgeMs, 60000);
  assert.match(inventoryNote(found).inventory, /stale \(60s\).*timed out/);
  assert.equal((await state.tabTarget({ profileName: "Alpha", targetId: "live" })).target, target);
  pages = [];
  await assert.rejects(state.tabTarget({ profileName: "Alpha", tabId: "native" }), /gone/);
  assert.equal(bindings.size, 2); assert.equal(prunes, 0);
});

for (const stale of [false, true]) for (const knownTab of [false, true]) test(`a missing target requested by targetId names its target and tab (stale=${stale}, knownTab=${knownTab})`, async () => {
  const f = readerFixture();
  if (stale) { await f.read(); f.time(60000); f.fail(timeout()); }
  const bindings = new Map(knownTab ? [["native", { profileName: "Alpha", targetId: "gone-target", browserContextId: "alpha" }]] : []);
  const state = createMappedStateReader({ inventory: f.read, targets: async () => [], bindings });
  await assert.rejects(state.tabTarget({ profileName: "Alpha", targetId: "gone-target" }), error => {
    assert.equal(error.message, `Bound CDP target gone-target (tab ${knownTab ? "native" : "unknown"}) is gone`);
    assert.doesNotMatch(error.message, /undefined/);
    return true;
  });
  assert.equal(bindings.size, stale && knownTab ? 1 : 0);
});

for (const age of [null, 1800000, 1800001]) test(`timeout preserves original error without usable cache (age ${age})`, async () => {
  const f = readerFixture(); if (age !== null) { await f.read(); f.time(age); } const error = timeout(); f.fail(error);
  await assert.rejects(f.read({ allowStale: true }), e => e === error);
});

test("other scripting failures may use cache, ordinary errors may not; target failure never uses cached state", async () => {
  const f = readerFixture(); await f.read(); f.fail(new Error("Unable to read profile inventory through Dia scripting: JXA error"));
  assert.equal((await f.read({ allowStale: true })).inventoryStale, true);
  const error = new Error("unrelated failure"); f.fail(error); await assert.rejects(f.read({ allowStale: true }), e => e === error);
  f.fail(timeout());
  const cdpError = new Error("CDP unavailable");
  await assert.rejects(createMappedStateReader({ inventory: f.read, targets: async () => { throw cdpError; } }).readMappedState(), e => e === cdpError);
});

test("single retry logs each timeout and returns first error on exhaustion", async () => {
  const f = readerFixture(); const error = timeout(); f.fail(error);
  await assert.rejects(f.read({ retry: true }), e => e === error);
  assert.deepEqual(f.waits, [2000]); assert.equal(f.reads(), 2);
  assert.equal(f.logs.length, 2); assert.ok(f.logs.every(l => l.event === "timeout" && l.recovered === false));
});

test("slow reads and bulk fallback log once each; log lines contain required fields and no error contents", async () => {
  let time = 0; const logs = [];
  const read = createInventoryReader({ hotMs: 0, file: null, now: () => time, read: async () => { time += 5001; return { inventory, bulkFallback: true }; }, log: l => logs.push(l) });
  await read({ tool: "dia_profiles" });
  assert.deepEqual(logs.map(l => l.event), ["bulk_to_walk", "slow_read"]);
  const lines = [];
  logContext.run({ write: value => lines.push(safeLine(value)) }, () => { for (const l of logs) logInventory(l); });
  assert.equal(lines.length, 2);
  for (const value of lines) { assert.ok(value.ts); assert.equal(value.tool, "dia"); assert.equal(value.name, "inventory.recovery"); assert.equal(value.props.tool, "dia_profiles"); assert.equal(value.durationMs, 5001); assert.equal(value.props.recovered, true); }
  assert.deepEqual(lines.map(line => line.props.event), ['bulk_to_walk','slow_read']);
});

test("stale note is scoped to the current tool call", async () => {
  const f = readerFixture(); await f.read(); f.time(42000); f.fail(timeout());
  await inventoryCall.run({ tool: "dia_page_state" }, async () => {
    await f.read({ allowStale: true });
    assert.match(inventoryNote(inventoryCall.getStore().stale).inventory, /stale \(42s\)/);
  });
  assert.equal(inventoryCall.getStore(), undefined);
});

test("a previously mapped explicit target survives navigation, while dead target matches disappear", async () => {
  const f = readerFixture(); let pages = [target];
  const state = createMappedStateReader({ inventory: f.read, targets: async () => pages, bindings: new Map() });
  await state.readMappedState(); f.fail(timeout());
  pages = [{ ...target, url: "https://example.test/after-navigation" }];
  assert.equal((await state.tabTarget({ profileName: "Alpha", targetId: "live" })).target, pages[0]);
  pages = [];
  assert.deepEqual((await state.readMappedState()).profiles[0].tabs[0].targetMatches, []);
  await assert.rejects(state.tabTarget({ profileName: "Alpha", targetId: "live" }), /Bound CDP target live \(tab unknown\) is gone/);
});

test("failed bulk-to-walk plus timeout logs each event once without exposing the error payload", async () => {
  const logs = []; const error = timeout(); error.bulkFallback = true;
  const read = createInventoryReader({ hotMs: 0, file: null, read: async () => { throw error; }, log: v => logs.push(v) });
  await assert.rejects(read({ tool: "dia_windows" }), e => e === error);
  assert.deepEqual(logs.map(l => l.event), ["bulk_to_walk", "timeout"]);
  assert.ok(logs.every(l => l.recovered === false));
});

test("targetId alone uses a live creation binding absent from the cached dormant profile", async () => {
  let error;
  const dormant = [{ id: "w", profiles: [{ name: "Alpha", index: 1, tabs: [] }] }];
  const inventory = createInventoryReader({ hotMs: 0, file: null, read: async () => { if (error) throw error; return dormant; }, log: () => {} });
  await inventory(); error = timeout();
  const bindings = new Map([["new-tab", { profileName: "Alpha", targetId: "live", browserContextId: "alpha" }]]);
  const state = createMappedStateReader({ inventory, targets: async () => [target], bindings });
  const found = await state.tabTarget({ profileName: "Alpha", targetId: "live" });
  assert.equal(found.target, target); assert.equal(found.tab, null); assert.equal(found.inventoryStale, true);
  await assert.rejects(state.tabTarget({ profileName: "Charlie", targetId: "live" }), /Unknown Dia profile/);
});

for (const siblingRefresh of [false, true]) test(`stale URLs cannot establish new profile identities (sibling refresh ${siblingRefresh})`, async () => {
  let error;
  const old = [{ id: "w", profiles: [
    { name: "Alpha", index: 1, tabs: [{ id: "p", url: "https://example.test/p" }] },
    { name: "Charlie", index: 2, tabs: [{ id: "e", url: "https://example.test/e" }] }
  ] }];
  const inventory = createInventoryReader({ hotMs: 0, file: null, read: async () => { if (error) throw error; return structuredClone(old); }, log: () => {} });
  let pages = [
    { type: "page", targetId: "alpha-target", browserContextId: "alpha", url: "https://example.test/p" },
    { type: "page", targetId: "charlie-target", browserContextId: "charlie", url: "https://example.test/e" }
  ];
  const state = createMappedStateReader({ inventory, targets: async () => pages, bindings: new Map() });
  await state.readMappedState();
  if (siblingRefresh) await inventory();
  pages = [{ ...pages[0], url: "https://example.test/e" }, { ...pages[1], url: "https://example.test/p" }];
  error = timeout();
  await assert.rejects(state.tabTarget({ profileName: "Alpha", targetId: "charlie-target" }), /not in Dia profile/);
  assert.equal((await state.tabTarget({ profileName: "Alpha", targetId: "alpha-target" })).target.targetId, "alpha-target");
});

test("stale URLs alone cannot prove a context on the first mapped read", async () => {
  const f = readerFixture(); await f.read(); f.fail(timeout());
  const state = createMappedStateReader({ inventory: f.read, targets: async () => [target], bindings: new Map() });
  await assert.rejects(state.tabTarget({ profileName: "Alpha", targetId: "live" }), /could not be mapped/);
});

const collectionRaces = [
  ["stable", () => {}],
  ["window reorder", windows => windows.reverse()],
  ["profile reorder", windows => windows[0].profiles.reverse()],
  ["tab reorder", windows => windows[0].profiles[0].tabs.reverse()],
  ["window insert", windows => windows.push(structuredClone(windows[0]))],
  ["profile insert", windows => windows[0].profiles.push(structuredClone(windows[0].profiles[0]))],
  ["tab insert", windows => windows[0].profiles[0].tabs.push({ id: "added", title: "added", url: "https://example.test/added", loading: false })],
  ["window delete", windows => windows.pop()],
  ["profile delete", windows => windows[0].profiles.pop()],
  ["tab delete", windows => windows[0].profiles[0].tabs.pop()]
];
for (const [name, change] of collectionRaces) test(`bulk inventory verifies collection identities: ${name}`, () => {
  const windows = [0, 1].map(w => ({ id: `w${w}`, name: `window${w}`, profiles: [0, 1].map(p => ({
    name: `profile${p}`, index: p + 1, tabs: [0, 1].map(t => ({ id: `w${w}p${p}t${t}`, title: `title${t}`, url: `https://example.test/${w}/${p}/${t}`, loading: false }))
  })) }));
  const tabRef = tab => Object.fromEntries(Object.entries(tab).map(([key, value]) => [key, () => value]));
  const profileRef = profile => ({ name: () => profile.name, index: () => profile.index, tabs: () => profile.tabs.map(tabRef) });
  const windowRef = window => ({ id: () => window.id, name: () => window.name, profiles: () => window.profiles.map(profileRef), activeProfile: () => profileRef(window.profiles[0]), activeTab: () => tabRef(window.profiles[0].tabs[0]) });
  const W = () => windows.map(windowRef);
  W.id = () => windows.map(w => w.id); Object.defineProperty(W, "name", { value: () => windows.map(w => w.name) });
  W.profiles = { name: () => windows.map(w => w.profiles.map(p => p.name)), index: () => windows.map(w => w.profiles.map(p => p.index)), tabs: {} };
  let changed = false;
  for (const property of ["id", "title", "url", "loading"]) W.profiles.tabs[property] = () => {
    if (property === "title" && !changed) { changed = true; change(windows); }
    return windows.map(w => w.profiles.map(p => p.tabs.map(t => t[property])));
  };
  W.activeProfile = { name: () => windows.map(w => w.profiles[0].name) };
  W.activeTab = { id: () => windows.map(w => w.profiles[0].tabs[0].id) };
  const context = { Application: () => ({ windows: W }), delay() {} };
  const bulk = JSON.parse(runInNewContext(JXA_INVENTORY, context));
  assert.equal(bulk.bulkFallback, false);
  assert.equal(bulk.bulkRetried, name !== 'stable');
  assert.deepEqual(bulk.inventory, JSON.parse(runInNewContext(JXA_INVENTORY_WALK, { ...context })));
});

test("stale shared native target matches still require an explicit targetId", async () => {
  let error;
  const duplicated = structuredClone(inventory); duplicated[0].profiles[0].tabs.push({ ...duplicated[0].profiles[0].tabs[0], id: "other-native" });
  const read = createInventoryReader({ hotMs: 0, file: null, read: async () => { if (error) throw error; return duplicated; }, log: () => {} });
  const state = createMappedStateReader({ inventory: read, targets: async () => [target], bindings: new Map() });
  await state.readMappedState(); error = timeout();
  await assert.rejects(state.tabTarget({ profileName: "Alpha", tabId: "native" }), /provide targetId/);
  assert.equal((await state.tabTarget({ profileName: "Alpha", tabId: "native", targetId: "live" })).target, target);
});

test("deadline during retry still logs the first inventory timeout exactly once", async () => {
  const logs = []; let reads = 0, retryStarted;
  const started = new Promise(resolve => retryStarted = resolve);
  const first = timeout(); const controller = new AbortController();
  const read = createInventoryReader({ hotMs: 0, file: null, read: async () => { if (++reads === 1) throw first; retryStarted(); return new Promise(() => {}); }, wait: async () => {}, log: line => logs.push(line) });
  await inventoryCall.run({ tool: "dia_window_create", signal: controller.signal }, async () => {
    const running = read({ retry: true }); await started; controller.abort(new Error("deadline"));
    await assert.rejects(running, /deadline/);
  });
  assert.equal(logs.length, 1); assert.equal(logs[0].event, "timeout"); assert.equal(logs[0].recovered, false);
});

function bulkDictionary(mode, nativeCode, tabCount = 205, firstMs = 0) {
  let ids = Array.from({ length: tabCount }, (_, i) => `t${i}`), passes = 0, perTabCalls = 0, walkCalls = 0, delays = 0;
  let clock = 1000;
  const lines = [];
  const nativeError = () => Object.assign(new Error('PRIVATE https://secret.test/token'), { errorNumber: nativeCode });
  const tab = id => Object.fromEntries(Object.entries({ id, title: 'title', url: 'https://example.test/', loading: false })
    .map(([key, value]) => [key, () => { perTabCalls++; return value; }]));
  const profile = { name: () => 'Alpha', index: () => 1, tabs: () => ids.map(tab) };
  const window = { id: () => 'w', name: () => 'name', profiles: () => [profile], activeProfile: () => profile, activeTab: () => ({ id: () => ids[0] }) };
  const W = () => { walkCalls++; return [window]; };
  W.id = () => ['w']; Object.defineProperty(W, 'name', { value: () => ['name'] });
  W.profiles = { name: () => [['Alpha']], index: () => [[1]], tabs: {
    id: () => [[ids]], title: () => {
      passes++;
      if (passes === 1) clock += firstMs;
      if (mode === 'error' || (mode === 'retry_error' && passes > 1)) throw nativeError();
      if ((['once', 'retry_error'].includes(mode) && passes === 1) || mode === 'twice') ids = ids.map((id, i) => i ? id : `changed${passes}`);
      return [[ids.map(() => 'title')]];
    }, url: () => [[ids.map(() => 'https://example.test/')]], loading: () => [[ids.map(() => false)]]
  } };
  W.activeProfile = { name: () => ['Alpha'] };
  W.activeTab = { id: () => { if (mode === 'active_error') throw nativeError(); return [ids[0]]; } };
  if (mode === 'missing') delete W.profiles.tabs.title;
  return { run: () => JSON.parse(runInNewContext(JXA_INVENTORY, { Application: () => ({ windows: W }), Date: { now: () => clock },
    delay: seconds => { assert.equal(seconds, 0.1); delays++; }, console: { log: line => lines.push(line) } })),
    stats: () => ({ passes, perTabCalls, walkCalls, delays, lines }) };
}

for (const [mode, code, reason, walk, retried] of [
  ['stable', null, null, false, false], ['once', null, 'identity_changed', false, true],
  ['retry_error', -1700, 'unsupported_shape', true, true], ['error', -1700, 'unsupported_shape', true, false],
  ['error', -1708, 'unsupported_shape', true, false], ['missing', null, 'unsupported_shape', true, false]
]) test(`200-tab bulk policy ${mode}/${code}: ${reason}`, () => {
  const f = bulkDictionary(mode, code), result = f.run(), stats = f.stats();
  assert.equal(result.inventory[0].profiles[0].tabs.length, 205);
  assert.equal(result.bulkFallback, walk); assert.equal(result.fallbackReason, reason); assert.equal(result.bulkRetried, retried);
  assert.equal(result.nativeCode, code);
  assert.equal(result.bulkFirstMs, 0); assert.equal(result.bulkRetrySkipped, false);
  assert.equal(stats.delays, retried ? 1 : 0);
  assert.equal(stats.walkCalls, walk ? 1 : 0);
  assert.equal(stats.perTabCalls, walk ? 205 * 4 : 0);
  assert.doesNotMatch(stats.lines.join('\n'), /PRIVATE|secret|https/);
});

test('second identity change fails without walking any of 205 tabs', () => {
  const f = bulkDictionary('twice');
  assert.throws(f.run, /bulk_failed:identity_changed/);
  const stats = f.stats();
  assert.equal(stats.passes, 2); assert.equal(stats.delays, 1);
  assert.equal(stats.walkCalls, 0); assert.equal(stats.perTabCalls, 0);
  assert.deepEqual(JSON.parse(stats.lines.at(-1).slice('DIA_BULK_METADATA:'.length)), {
    fallbackReason: 'identity_changed', bulkRetried: true, nativeCode: null, bulkFirstMs: 0, bulkRetrySkipped: false
  });
});

for (const firstMs of [BULK_RETRY_MAX_FIRST_MS - 1, BULK_RETRY_MAX_FIRST_MS, BULK_RETRY_MAX_FIRST_MS + 1, 14000]) {
  test(`first identity mismatch at ${firstMs}ms only retries within the first-read budget`, () => {
    const f = bulkDictionary('once', null, 205, firstMs), skipped = firstMs > BULK_RETRY_MAX_FIRST_MS;
    if (skipped) assert.throws(f.run, /bulk_failed:identity_changed/);
    else { const result = f.run(); assert.equal(result.bulkFirstMs, firstMs); assert.equal(result.bulkRetried, true); }
    const stats = f.stats(), metadata = JSON.parse(stats.lines.at(-1).slice('DIA_BULK_METADATA:'.length));
    assert.equal(stats.passes, skipped ? 1 : 2); assert.equal(stats.delays, skipped ? 0 : 1);
    assert.equal(stats.walkCalls, 0); assert.equal(stats.perTabCalls, 0);
    assert.equal(metadata.bulkFirstMs, firstMs); assert.equal(metadata.bulkRetrySkipped, skipped);
    assert.equal(metadata.bulkRetried, !skipped); assert.equal(metadata.fallbackReason, 'identity_changed');
  });
}

test('slow successful bulk read still logs its first duration without skipping anything', () => {
  const f = bulkDictionary('stable', null, 205, 9000), result = f.run();
  assert.equal(result.bulkFirstMs, 9000); assert.equal(result.bulkRetrySkipped, false); assert.equal(result.fallbackReason, null);
  assert.equal(f.stats().passes, 1); assert.equal(f.stats().walkCalls, 0);
  assert.equal(JSON.parse(f.stats().lines.at(-1).slice('DIA_BULK_METADATA:'.length)).bulkFirstMs, 9000);
});

for (const mode of ['error', 'active_error', 'retry_error']) for (const code of [-1712, -600, -609, -1728, -1743, -2700, -12345]) {
  test(`200-tab ${mode} native code ${code} fails without any per-tab calls`, () => {
    const f = bulkDictionary(mode, code);
    const reason = code === -1743 ? 'automation_denied' : [-1712, -600, -609].includes(code) ? 'native_timeout' : 'native_error';
    assert.throws(f.run, new RegExp(`bulk_failed:${reason}`));
    const stats = f.stats(); assert.equal(stats.perTabCalls, 0); assert.equal(stats.walkCalls, 0); assert.equal(stats.delays, mode === 'retry_error' ? 1 : 0);
    assert.doesNotMatch(stats.lines.join('\n'), /PRIVATE|secret|https/);
    assert.ok(stats.lines.some(line => line.includes(`"nativeCode":${code}`)));
  });
}

for (const reason of ['native_timeout', 'native_error', 'identity_changed']) test(`bulk_failed:${reason} allows read-only shared recovery and refuses mutation`, async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { saveInventorySnapshot, inventorySnapshot } = await import('../src/inventory-snapshot.js');
  const dir = mkdtempSync(join(tmpdir(), 'dia45-stale-'));
  try {
    const file = join(dir, 'last-good.json');
    await saveInventorySnapshot(inventorySnapshot(inventory, 1000), file, () => 1000);
    const error = Object.assign(new Error(`Unable to read profile inventory through Dia scripting: bulk_failed:${reason}`),
      { fallbackReason: reason, bulkRetried: false, nativeCode: reason === 'native_timeout' ? -1712 : -1728 });
    const read = createInventoryReader({ hotMs: 0, file, now: () => 2000, read: async () => { throw error; }, log() {} });
    assert.equal((await read({ allowStale: true })).inventoryStale, true);
    await assert.rejects(read({ retry: true }), e => e === error);
    const mapped = createMappedStateReader({ inventory: read, targets: async () => [target] });
    await assert.rejects(mapped.readMappedState({ mutation: true }), e => e === error);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("mutation read retries a skipped bulk identity change once after 100ms and logs the recovery", async () => {
  const f = readerFixture(); const error = skippedIdentity(); f.fail(n => n === 1 ? error : null);
  const result = await f.read({ retry: true, tool: "dia_tab_create" });
  assert.deepEqual(result.inventory, inventory); assert.equal(result.inventoryStale, false);
  assert.deepEqual(f.waits, [100]); assert.equal(f.reads(), 2);
  assert.equal(f.logs.length, 1);
  assert.deepEqual({ ...f.logs[0], durationMs: undefined }, { tool: "dia_tab_create", durationMs: undefined, event: "script_error", recovered: true, recovery: "retry",
    step: "bulk_read", errorClass: "other", causeErrorClass: "other", errorName: "Error", errorCode: null });
});

test("timeout retry keeps its 2000ms back-off and timeout event", async () => {
  const f = readerFixture(); f.fail(n => n === 1 ? timeout() : null);
  await f.read({ retry: true });
  assert.deepEqual(f.waits, [2000]); assert.equal(f.reads(), 2);
  assert.deepEqual(f.logs.map(l => [l.event, l.recovered, l.recovery]), [["timeout", true, "retry"]]);
});

for (const [name, second, secondEvent, reads] of [
  ["skipped identity again", () => skippedIdentity({ bulkFirstMs: 9000 }), "script_error", 3],
  ["timeout", timeout, "timeout", 2],
  ["unskipped identity", () => skippedIdentity({ bulkRetried: true, bulkRetrySkipped: false }), "script_error", 3],
  ["non-script failure", () => new Error("unrelated failure"), null, 2]
]) test(`skipped bulk identity retry exhaustion (${name}) logs each failure and throws the first error`, async () => {
  const f = readerFixture(); const first = skippedIdentity(), retried = second(); f.fail(n => n === 1 ? first : retried);
  await assert.rejects(f.read({ retry: true, tool: "dia_window_create" }), e => e === first);
  assert.deepEqual(f.waits, [100, 200].slice(0, reads - 1)); assert.equal(f.reads(), reads);
  assert.deepEqual(f.logs.map(l => [l.event, l.recovered, l.recovery]), [
    ...Array(reads - 1).fill(["script_error", false, "retry"]), ...(secondEvent ? [[secondEvent, false, undefined]] : [])]);
  assert.ok(f.logs.every(l => l.tool === "dia_window_create"));
});

for (const phase of ["wait", "second read"]) test(`cancellation during the skipped identity retry ${phase} logs the first failure once`, async () => {
  const logs = [], waits = []; let reads = 0, reached;
  const started = new Promise(resolve => reached = resolve);
  const first = skippedIdentity(), controller = new AbortController(), reason = new Error("deadline");
  const read = createInventoryReader({ hotMs: 0, file: null, log: line => logs.push(line),
    wait: async ms => { waits.push(ms); if (phase === "wait") { reached(); return new Promise(() => {}); } },
    read: async () => { if (++reads === 1) throw first; reached(); return new Promise(() => {}); } });
  await inventoryCall.run({ tool: "dia_tab_create", signal: controller.signal }, async () => {
    const running = read({ retry: true }); await started; controller.abort(reason);
    await assert.rejects(running, e => e === reason);
  });
  assert.deepEqual(waits, [100]); assert.equal(reads, phase === "wait" ? 1 : 2);
  assert.deepEqual(logs.map(l => [l.event, l.recovered, l.recovery]), [["script_error", false, "cancelled"]]);
});

for (const [name, error] of [
  ["identity retried in JXA", skippedIdentity({ bulkRetried: true, bulkRetrySkipped: false })],
  ["identity without skip flag", skippedIdentity({ bulkRetrySkipped: undefined })],
  ["identity known by its message alone", skippedIdentity({ fallbackReason: undefined, bulkRetrySkipped: undefined })]
]) test(`mutation read recovers from two bulk identity changes: ${name}`, async () => {
  const f = readerFixture(); f.fail(n => n <= 2 ? error : null);
  const result = await f.read({ retry: true });
  assert.deepEqual(result.inventory, inventory); assert.equal(result.inventoryStale, false);
  assert.deepEqual(f.waits, [100, 200]); assert.equal(f.reads(), 3);
  assert.deepEqual(f.logs.map(l => [l.event, l.recovered, l.recovery]), Array(2).fill(["script_error", true, "retry"]));
});

test("a mutation read whose deadline ends in the second identity retry logs both failures and stops", async () => {
  const logs = [], controller = new AbortController(), reason = new Error("deadline"); let reads = 0;
  const read = createInventoryReader({ hotMs: 0, file: null, log: line => logs.push(line), read: async () => { reads++; throw skippedIdentity(); },
    wait: async ms => { if (ms === 200) controller.abort(reason); } });
  await inventoryCall.run({ signal: controller.signal }, () => assert.rejects(read({ retry: true }), e => e === reason));
  assert.equal(reads, 2); assert.deepEqual(logs.map(l => [l.recovered, l.recovery]), [[false, "retry"], [false, "cancelled"]]);
});

for (const [name, error] of [
  ["native_timeout", skippedIdentity({ fallbackReason: "native_timeout", nativeCode: -1712 })],
  ["native_error", skippedIdentity({ fallbackReason: "native_error", nativeCode: -1728 })],
  ["automation_denied", skippedIdentity({ fallbackReason: "automation_denied", nativeCode: -1743 })],
  ["unsupported_shape", skippedIdentity({ fallbackReason: "unsupported_shape", nativeCode: -1700 })]
]) test(`mutation read does not retry ${name}`, async () => {
  const f = readerFixture(); f.fail(error);
  await assert.rejects(f.read({ retry: true }), e => e === error);
  assert.deepEqual(f.waits, []); assert.equal(f.reads(), 1);
  assert.deepEqual(f.logs.map(l => [l.event, l.recovered, l.recovery]), [["script_error", false, "none"]]);
});

test("read-only skipped bulk identity change recovers from the stale snapshot without retrying", async () => {
  const f = readerFixture(); await f.read(); f.time(5000); f.fail(skippedIdentity());
  const result = await f.read({ allowStale: true });
  assert.equal(result.inventoryStale, true); assert.equal(result.inventoryAgeMs, 5000); assert.equal(result.inventoryTimeout, false);
  assert.deepEqual(f.waits, []); assert.equal(f.reads(), 2);
  assert.deepEqual(f.logs.map(l => [l.event, l.recovered, l.recovery]), [["script_error", true, "stale"]]);
});

test("read-only skipped bulk identity change without a snapshot fails without retrying", async () => {
  const f = readerFixture(); const error = skippedIdentity(); f.fail(error);
  await assert.rejects(f.read({ allowStale: true, retry: false }), e => e === error);
  assert.deepEqual(f.waits, []); assert.equal(f.reads(), 1);
});

test("mapped mutation lookups retry a skipped bulk identity change; read-only lookups use the snapshot", async () => {
  const f = readerFixture(); await f.read();
  const state = createMappedStateReader({ inventory: f.read, targets: async () => [target], bindings: new Map() });
  f.fail(n => n === 2 ? skippedIdentity() : null);
  const mutated = await state.readMappedState({ mutation: true });
  assert.equal(mutated.inventoryStale, false); assert.deepEqual(f.waits, [100]); assert.equal(f.reads(), 3);
  f.fail(skippedIdentity());
  const cached = await state.readMappedState();
  assert.equal(cached.inventoryStale, true); assert.deepEqual(f.waits, [100]); assert.equal(f.reads(), 4);
});

// 0.1.11: while Dia does not answer Apple Events, one doomed read per cooldown is enough.
function cooldownFixture(options = {}) {
  let time = 1000, error, reads = 0; const logs = [];
  const read = createInventoryReader({ hotMs: 0, file: null, now: () => time, wait: async () => {}, log: line => logs.push(line),
    read: async () => { reads++; if (error) throw error; return inventory; }, ...options });
  return { read, logs, reads: () => reads, at: value => time = value, fail: value => error = value };
}
const shared = { allowStale: true };

test("a timeout answers shareable reads from the last good snapshot for 15 s, then probes Dia once", async () => {
  const f = cooldownFixture();
  await f.read(); f.at(31_000); f.fail(timeout());
  assert.equal((await f.read(shared)).inventoryStale, true); assert.equal(f.reads(), 2);
  f.at(45_999);
  const call = { tool: "dia_cdp" };
  const cooled = await inventoryCall.run(call, () => f.read(shared));
  assert.deepEqual(cooled, { inventory, inventoryStale: true, inventoryAgeMs: 44_999, inventoryTimeout: true });
  assert.equal(call.stale, cooled); assert.equal(f.reads(), 2, "no native read");
  assert.deepEqual(f.logs.at(-1), { tool: "dia_cdp", durationMs: 0, event: "timeout", recovered: true, recovery: "stale_cooldown", source: "memory", ageMs: 44_999 });
  f.at(46_000); await f.read(shared); assert.equal(f.reads(), 3, "expired: probed again");
  await f.read(shared); assert.equal(f.reads(), 3, "the failed probe starts a new cooldown");
  f.at(61_000); f.fail(undefined);
  assert.equal((await f.read(shared)).inventoryStale, false); assert.equal(f.reads(), 4);
});

test("a cooldown read's structured log line keeps its recovery kind and is no error", () => {
  const lines = [];
  logContext.run({ write: value => lines.push(safeLine(value)) }, () => logInventory({ tool: "dia_cdp", durationMs: 0, event: "timeout", recovered: true, recovery: "stale_cooldown", source: "shared_file", ageMs: 5 }));
  assert.equal(lines[0].ok, true); assert.equal(lines[0].error, undefined);
  assert.equal(lines[0].props.recovery, "stale_cooldown"); assert.equal(lines[0].props.source, "shared_file"); assert.equal(lines[0].props.ageMs, 5);
});

test("mutations, retries, guarded calls and reuse: false always read natively during a cooldown", async () => {
  const f = cooldownFixture();
  await f.read(); f.fail(timeout()); await f.read(shared); assert.equal(f.reads(), 2);
  await assert.rejects(f.read()); assert.equal(f.reads(), 3);
  await assert.rejects(f.read({ retry: true })); assert.equal(f.reads(), 5);
  await assert.rejects(f.read({ allowStale: true, retry: true })); assert.equal(f.reads(), 7);
  for (const call of [{ trackMutation: () => {} }, { mutationGuardFd: 3 }]) {
    const before = f.reads();
    await assert.rejects(inventoryCall.run(call, () => f.read(shared))); assert.equal(f.reads(), before + 1);
  }
  const before = f.reads();
  assert.equal((await f.read({ allowStale: true, reuse: false })).inventoryStale, true); assert.equal(f.reads(), before + 1);
  // Any native success ends the cooldown at once.
  f.fail(undefined); await f.read(); const after = f.reads();
  assert.equal((await f.read(shared)).inventoryStale, false); assert.equal(f.reads(), after + 1);
});

test("a window or tab change ends the cooldown for one probe", async () => {
  const f = cooldownFixture(); await f.read(); f.fail(timeout()); await f.read(shared);
  await f.read(shared); assert.equal(f.reads(), 2);
  markInventoryChanged();
  await f.read(shared); assert.equal(f.reads(), 3, "the snapshot cannot show the change");
  await f.read(shared); assert.equal(f.reads(), 3, "that probe timed out too: cooling down again");
});

test("no cooldown without a usable snapshot, after a backwards clock, for other script errors, or when disabled", async () => {
  const none = cooldownFixture(); none.fail(timeout());
  await assert.rejects(none.read(shared)); await assert.rejects(none.read(shared)); assert.equal(none.reads(), 2);
  const old = cooldownFixture({ staleMs: 5000 }); await old.read(); old.at(5000); old.fail(timeout());
  await old.read(shared); old.at(6000); await assert.rejects(old.read(shared), /timed out/); assert.equal(old.reads(), 3);
  const back = cooldownFixture(); await back.read(); back.at(9000); back.fail(timeout()); await back.read(shared);
  back.at(8000); await back.read(shared); assert.equal(back.reads(), 3);
  const script = cooldownFixture(); await script.read(); script.fail(new Error("Unable to read profile inventory through Dia scripting: JXA error"));
  await script.read(shared); await script.read(shared); assert.equal(script.reads(), 3);
  for (const timeoutCooldownMs of [0, -1, NaN, Infinity]) {
    const off = cooldownFixture({ timeoutCooldownMs }); await off.read(); off.fail(timeout());
    await off.read(shared); await off.read(shared); assert.equal(off.reads(), 3, String(timeoutCooldownMs));
  }
});

test("DIA_INVENTORY_TIMEOUT_COOLDOWN_MS=0 disables the cooldown", async () => {
  const saved = process.env.DIA_INVENTORY_TIMEOUT_COOLDOWN_MS; process.env.DIA_INVENTORY_TIMEOUT_COOLDOWN_MS = "0";
  try {
    const f = cooldownFixture(); await f.read(); f.fail(timeout());
    await f.read(shared); await f.read(shared); assert.equal(f.reads(), 3);
  } finally { if (saved === undefined) delete process.env.DIA_INVENTORY_TIMEOUT_COOLDOWN_MS; else process.env.DIA_INVENTORY_TIMEOUT_COOLDOWN_MS = saved; }
});

test("a read that succeeded while another was timing out proves Dia answers: no cooldown", async () => {
  let time = 1000, hang; const reads = [];
  const read = createInventoryReader({ hotMs: 0, file: null, now: () => time, log() {}, read: () => { reads.push(time); return hang ? new Promise((_, reject) => { hang = reject; }) : Promise.resolve(inventory); } });
  await read(); hang = true; const slow = read(shared); await new Promise(resolve => setImmediate(resolve));
  const fail = hang; hang = undefined; time = 5000; await read();
  time = 26_000; fail(timeout()); await slow;
  await read(shared); assert.deepEqual(reads, [1000, 1000, 5000, 26_000]);
});

function snapshotPath(t) {
  const dir = mkdtempSync(join(tmpdir(), "dia-cooldown-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "inventory-last-good.json");
}

test("0.1.12 M6: a timeout that lands while a sibling's successful read is still saving its snapshot starts no cooldown", async t => {
  let time = 1000; const file = snapshotPath(t), reads = [];
  const read = createInventoryReader({ hotMs: 0, file, readGuardFile: null, now: () => time, log() {}, read: () => { const call = Promise.withResolvers(); reads.push(call); return call.promise; } });
  const slow = read(shared);
  time = 5000; const sibling = read();
  time = 26_000; reads[1].resolve(inventory);
  for (let turn = 0; turn < 10; turn++) await null;
  reads[0].reject(timeout());
  assert.deepEqual((await slow).inventory, inventory);
  assert.equal(existsSync(file), false, "the snapshot was not saved yet");
  await sibling;
  const next = read(shared); assert.equal(reads.length, 3, "Dia just answered: read natively");
  reads[2].resolve(inventory); assert.equal((await next).inventoryStale, false);
});

test("0.1.12 M6: another process's snapshot newer than the timeout ends the cooldown; an older one does not", async t => {
  const file = snapshotPath(t), f = cooldownFixture({ file });
  const put = (readAt, id) => writeFileSync(file, JSON.stringify(inventorySnapshot([{ ...inventory[0], id }], readAt)), { mode: 0o600 });
  await f.read(); f.at(31_000); f.fail(timeout()); await f.read(shared); assert.equal(f.reads(), 2);
  put(30_500, "older"); f.at(32_000);
  assert.equal((await f.read(shared)).inventory[0].id, "older");
  assert.equal(f.reads(), 2); assert.equal(f.logs.at(-1).recovery, "stale_cooldown"); assert.equal(f.logs.at(-1).source, "shared_file");
  put(31_500, "newer");
  const probed = await f.read(shared);
  assert.equal(f.reads(), 3, "probed natively"); assert.equal(probed.inventory[0].id, "newer"); assert.equal(f.logs.at(-1).recovery, "stale");
  await f.read(shared); assert.equal(f.reads(), 3, "that probe timed out: cooling down again");
  put(32_500, "newest"); f.at(33_000); f.fail(undefined);
  assert.equal((await f.read(shared)).inventoryStale, false); assert.equal(f.reads(), 4);
});

// Two or more bridges, one Dia: readers sharing a file stand in for processes.
async function bridges(t, options = {}) {
  const file = snapshotPath(t), a = cooldownFixture({ file }), b = cooldownFixture({ file, ...options });
  await a.read(); a.at(31_000); a.fail(timeout());
  assert.equal((await a.read(shared)).inventoryStale, true);
  assert.deepEqual(loadInventoryTimeout(inventoryTimeoutFile(file)), { timeoutAt: 31_000, pid: process.pid });
  b.at(32_000);
  return { file, a, b };
}

test("another process's timeout cools this one down without a native read, until it expires", async t => {
  const { b } = await bridges(t);
  assert.deepEqual(await b.read(shared), { inventory, inventoryStale: true, inventoryAgeMs: 31_000, inventoryTimeout: true, inventorySiblingCooldown: true });
  assert.equal(b.reads(), 0); assert.equal(b.logs.at(-1).recovery, "stale_cooldown"); assert.equal(b.logs.at(-1).source, "shared_file");
  b.at(45_999); await b.read(shared); assert.equal(b.reads(), 0);
  b.at(46_000); assert.equal((await b.read(shared)).inventoryStale, false); assert.equal(b.reads(), 1);
});

test("mutations, retries and reuse: false ignore another process's timeout", async t => {
  const { b } = await bridges(t);
  await b.read(); assert.equal(b.reads(), 1);
  const other = await bridges(t); await other.b.read({ retry: true }); assert.equal(other.b.reads(), 1);
  const third = await bridges(t); await third.b.read({ allowStale: true, reuse: false }); assert.equal(third.b.reads(), 1);
});

test("a third process's success after the shared timeout ends the cooldown for all", async t => {
  const { file, a, b } = await bridges(t), c = cooldownFixture({ file });
  await b.read(shared); assert.equal(b.reads(), 0);
  c.at(33_000); await c.read(); b.at(34_000); a.at(34_000); a.fail(undefined);
  assert.equal((await b.read(shared)).inventoryStale, false); assert.equal(b.reads(), 1);
  assert.equal((await a.read(shared)).inventoryStale, false); assert.equal(a.reads(), 3);
});

test("a process that read natively after the shared timeout is not cooled down by it", async t => {
  const { b } = await bridges(t); await b.read();
  b.at(33_000); assert.equal((await b.read(shared)).inventoryStale, false); assert.equal(b.reads(), 2);
  const tie = await bridges(t); tie.b.at(31_000); await tie.b.read();
  tie.b.at(31_001); assert.equal((await tie.b.read(shared)).inventoryStale, false, "nor by one in the same millisecond");
});

test("a window or tab change here ignores another process's timeout until a native read shows it", async t => {
  const { b } = await bridges(t);
  await b.read(shared); assert.equal(b.reads(), 0);
  markInventoryChanged();
  b.fail(timeout()); await b.read(shared); assert.equal(b.reads(), 1, "the shared snapshot cannot show the change");
  await b.read(shared); assert.equal(b.reads(), 1, "its own timeout cools it down");
  markInventoryChanged(); b.fail(undefined); b.at(33_000); await b.read(shared); assert.equal(b.reads(), 2);
});

test("a timeout of a read that began before another process's newer snapshot cools down this process alone", async t => {
  const file = snapshotPath(t); let time = 1000; const calls = [];
  // Without the read guard, as for a bridge that could not get it: reads overlap.
  const slow = createInventoryReader({ hotMs: 0, file, readGuardFile: null, now: () => time, log() {}, read: () => { const call = Promise.withResolvers(); calls.push(call); return call.promise; } });
  const pending = slow(shared); const c = cooldownFixture({ file });
  c.at(9000); await c.read();
  time = 26_000; calls[0].reject(timeout());
  assert.equal((await pending).inventoryStale, true);
  assert.equal(existsSync(inventoryTimeoutFile(file)), false);
  time = 40_999;
  const cooled = await slow(shared);
  assert.equal(calls.length, 1, "it does not wait for another timeout at once");
  assert.equal(cooled.inventoryAgeMs, 31_999, "from the other process's snapshot"); assert.equal(cooled.inventorySiblingCooldown, undefined);
  c.at(27_000); assert.equal((await c.read(shared)).inventoryStale, false); assert.equal(c.reads(), 2, "nor does the other process");
  time = 41_000; const next = slow(shared); assert.equal(calls.length, 2); calls[1].resolve(inventory); await next;
});

test("a cooldown of 0 disables the shared one too, and a cooled-down process without a snapshot still reads", async t => {
  const { b } = await bridges(t, { timeoutCooldownMs: 0 });
  assert.equal((await b.read(shared)).inventoryStale, false); assert.equal(b.reads(), 1);
  const file = snapshotPath(t), alone = cooldownFixture({ file });
  saveInventoryTimeout({ timeoutAt: 900, pid: 1 }, inventoryTimeoutFile(file));
  assert.equal((await alone.read(shared)).inventoryStale, false); assert.equal(alone.reads(), 1);
});

test("a shared timeout from the future neither starts a cooldown nor hides this process's own", async t => {
  const { file, a, b } = await bridges(t);
  saveInventoryTimeout({ timeoutAt: 900_000, pid: 1 }, inventoryTimeoutFile(file));
  const reads = a.reads(); a.at(31_500); await a.read(shared); assert.equal(a.reads(), reads, "its own cooldown holds");
  assert.equal((await b.read(shared)).inventoryStale, false); assert.equal(b.reads(), 1);
  a.at(50_000); await a.read(shared);
  assert.deepEqual(loadInventoryTimeout(inventoryTimeoutFile(file)), { timeoutAt: 50_000, pid: process.pid }, "the next timeout replaces it");
});

test("a cooldown this process also started itself is not marked as another's", async t => {
  const { a, b } = await bridges(t);
  assert.equal((await a.read(shared)).inventorySiblingCooldown, undefined);
  b.at(40_000); b.fail(timeout()); await b.read({ allowStale: true, reuse: false });
  assert.equal((await b.read(shared)).inventorySiblingCooldown, undefined);
  a.at(46_000); assert.equal((await a.read(shared)).inventorySiblingCooldown, true, "its own ended, the other's still holds"); assert.equal(a.reads(), 2);
});

test("another process's answer after this one's timeout leaves only the later timeout of another", async t => {
  const { file, a } = await bridges(t), c = cooldownFixture({ file });
  c.at(33_000); await c.read(); saveInventoryTimeout({ timeoutAt: 35_000, pid: 1 }, inventoryTimeoutFile(file), () => 35_000);
  a.at(36_000); const cooled = await a.read(shared);
  assert.deepEqual([cooled.inventorySiblingCooldown, cooled.inventoryAgeMs, a.reads()], [true, 3000, 2]);
  a.fail(undefined);
  const asked = await Promise.all([1, 2, 3].map(() => a.read({ ...shared, askDespiteSibling: true })));
  assert.ok(asked.every(state => !state.inventoryStale)); assert.equal(a.reads(), 3, "parallel callers join one read");
});

test("askDespiteSibling never skips this process's own cooldown", async t => {
  const { a } = await bridges(t);
  assert.equal((await a.read({ ...shared, askDespiteSibling: true })).inventoryStale, true); assert.equal(a.reads(), 2);
});

test("a cursor page reuse wins over another process's timeout, never over this process's own or a veto", async t => {
  const file = snapshotPath(t), f = cooldownFixture({ file }), page = { ...shared, pageReuseMs: 60_000 };
  await f.read(); saveInventoryTimeout({ timeoutAt: 1500, pid: 1 }, inventoryTimeoutFile(file)); f.at(3000);
  const kept = await f.read(page);
  assert.deepEqual([kept.inventoryShared, kept.inventoryStale, kept.inventoryAgeMs], [true, false, 2000]);
  for (const options of [shared, { ...page, pageReuseMs: 2000 }, { ...page, pageReuseIf: () => false }]) assert.equal((await f.read(options)).inventorySiblingCooldown, true);
  assert.equal(f.reads(), 1);
  f.fail(timeout()); await f.read({ ...shared, reuse: false }); assert.equal(f.reads(), 2);
  assert.equal((await f.read(page)).inventoryStale, true); assert.equal(f.reads(), 2);
});

test("a hot snapshot still answers, not stale, when another process times out right after it", async t => {
  const file = snapshotPath(t), f = cooldownFixture({ file, hotMs: 2000 });
  await f.read(); saveInventoryTimeout({ timeoutAt: 1500, pid: 1 }, inventoryTimeoutFile(file));
  f.at(2500); const hot = await f.read(shared);
  assert.equal(hot.inventoryShared, true); assert.equal(hot.inventoryStale, false);
  f.at(3000); assert.equal((await f.read(shared)).inventoryStale, true); assert.equal(f.reads(), 1);
});

test("file: null keeps timeouts to this process", async () => {
  const f = cooldownFixture(); await f.read(); f.fail(timeout()); await f.read(shared);
  const g = cooldownFixture(); await g.read(shared); assert.equal(g.reads(), 1);
});
