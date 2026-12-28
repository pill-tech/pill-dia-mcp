import { test } from "node:test";
import assert from "node:assert/strict";
import { createBridge } from "../src/server.js";
import { createInventoryReader } from "../src/inventory.js";
import { createMappedTab } from "../src/tabs.js";

const timeout = () => new Error("Unable to read profile inventory through Dia scripting: osascript timed out after 15000ms");
const skippedIdentity = () => Object.assign(new Error("Unable to read profile inventory through Dia scripting: execution error: Error: Error: bulk_failed:identity_changed (-2700)"),
  { fallbackReason: "identity_changed", bulkRetried: false, nativeCode: null, bulkFirstMs: 23063, bulkRetrySkipped: true, step: "bulk_read" });
const native = { id: "tab", title: "page", url: "https://example.test/", loading: false };
const initial = () => [{ id: "user-window", name: "window", activeProfile: "Alpha", activeTabId: "tab", profiles: [{ name: "Alpha", index: 1, tabs: [native] }] }];

function fixture({ toolTimeoutMs, inventoryFactory = initial, hotMs = 0 } = {}) {
  let time = 0, failure, seed, nativeSeed, reads = 0, cdpFailure, pendingRead;
  let enteredRead, finishedRead;
  const postReadStarted = new Promise(resolve => enteredRead = resolve);
  const postReadFinished = new Promise(resolve => finishedRead = resolve);
  const calls = { windows: 0, tabs: 0, closes: [], nativeCloses: [], focus: 0, activate: 0, waits: [], logs: [], navigations: 0 };
  const bindings = new Map([["tab", { profileName: "Alpha", targetId: "target", browserContextId: "context" }]]);
  let pages = [{ type: "page", targetId: "target", browserContextId: "context", url: native.url }];
  const readInventory = createInventoryReader({ hotMs, file: null, now: () => time, wait: async ms => calls.waits.push(ms), log: line => calls.logs.push(line), read: async () => {
    reads++;
    const error = typeof failure === "function" ? failure(reads, Boolean(seed)) : failure;
    if (error) throw error;
    if (seed && pendingRead) { enteredRead(); await pendingRead; finishedRead(); }
    const inventory = inventoryFactory();
    if (seed) inventory.unshift({ id: "agent-window", name: "agent", activeProfile: "Alpha", activeTabId: "seed", profiles: [{ name: "Alpha", index: 1, tabs: [{ id: "seed", url: seed }] }] });
    return inventory;
  } });
  const handlers = new Map();
  createBridge({ readInventory, toolTimeoutMs, server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    windows: { registerPendingWindow: () => ({}), unregisterPendingWindow: () => {}, readRegistry: () => [], sweepAgentWindows: async () => [], registerWindow: () => { calls.registered = (calls.registered || 0) + 1; }, unregisterWindow: () => { calls.unregistered = (calls.unregistered || 0) + 1; } },
    tabs: { tabBindings: bindings, createMappedTab: (profile, url, options) => createMappedTab(profile, url, { ...options, now: () => time }) },
    dia: { frontmostApp: async () => null, getDiaActiveProfile: async () => assert.fail("extra AppleScript read"),
      createDiaTab: async (profileName, url) => { calls.tabs++; nativeSeed = url; return { tabId: "created", profileName, url }; },
      closeDiaWindow: async id => calls.nativeCloses.push(id), focusDiaTab: async () => { calls.focus++; return { focused: true }; }, focusDiaProfile: async () => { calls.focus++; return { focused: true }; }, closeDiaTab: async () => { calls.nativeCloses.push("tab"); return { closed: true }; } },
    cdp: { getBrowserTargets: async () => { if (cdpFailure) throw cdpFailure; return [...pages, ...(nativeSeed ? [{ type: "page", targetId: "new-target", browserContextId: "context", url: nativeSeed }] : [])]; },
      getVersion: async () => ({}), getBrowserContexts: async () => [],
      createWindowTarget: async url => { calls.windows++; seed = url; return { targetId: "seed-target" }; },
      closeTarget: async id => { calls.closes.push(id); if (id === "seed-target") seed = undefined; return { success: true }; },
      navigateTarget: async () => { calls.navigations++; return {}; },
      evaluateTarget: async target => { calls.evaluated = target.targetId; return { result: { value: { title: "live page" } } }; },
      activateTarget: async () => { calls.activate++; return { activated: true }; },
      callTarget: async () => ({ currentIndex: 0, entries: [{ id: 1, url: "about:blank" }] }), screenshotTarget: async () => "", uploadFilesTarget: async () => ({}) }
  });
  return { readInventory, calls, bindings, postReadStarted, postReadFinished, cdpFail: e => cdpFailure = e, pending: p => pendingRead = p, time: v => time = v, fail: e => failure = e, pages: v => pages = v, reads: () => reads,
    run: async (name, args = {}) => {
      const result = await handlers.get(name)(args);
      return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
    } };
}

for (const tool of ["dia_profiles", "dia_windows", "dia_page_state", "dia_evaluate"]) {
  test(`${tool} returns live CDP results/cached inventory marked stale inside TTL`, async () => {
    const f = fixture(); await f.readInventory(); f.time(60001); f.fail(timeout());
    const result = await f.run(tool, { profileName: "Alpha", tabId: "tab", expression: "1" });
    assert.equal(result.error, undefined); assert.match(result.inventory, /stale \(60s\).*timed out/);
    if (tool === "dia_profiles") assert.deepEqual(result.active, { windowId: "user-window", profile: "Alpha", tabId: "tab" });
    assert.equal(f.calls.logs.length, 1); assert.equal(f.calls.logs[0].tool, tool); assert.equal(f.calls.logs[0].recovered, true);
  });
}
for (const tool of ["dia_profiles", "dia_windows"]) for (const age of [null, 1800001]) {
  test(`${tool} reports original error without cache or outside TTL (${age})`, async () => {
    const f = fixture(); if (age !== null) { await f.readInventory(); f.time(age); } const error = timeout(); f.fail(error);
    const result = await f.run(tool); assert.equal(result.error, error.message);
  });
}

for (const tool of ["dia_window_create", "dia_tab_create"]) {
  test(`${tool} retries only the pre-mutation read once, creates exactly one window and tab`, async () => {
    const f = fixture(); f.fail(n => n === 1 ? timeout() : null);
    const result = await f.run(tool, { profileName: "Alpha", target: "agent", url: "about:blank" });
    assert.equal(result.error, undefined); assert.equal(result.windowId, "agent-window");
    assert.equal(f.calls.windows, 1); assert.equal(f.calls.tabs, 1); assert.equal(f.calls.navigations, 1);
    assert.deepEqual(f.calls.waits, [2000]); assert.equal(f.calls.logs.length, 1); assert.equal(f.calls.logs[0].recovered, true);
  });
  test(`${tool} fails after two pre-mutation timeouts without creating anything`, async () => {
    const f = fixture(); const error = timeout(); f.fail(error);
    const result = await f.run(tool, { profileName: "Alpha", target: "agent", url: "about:blank" });
    assert.equal(result.error, error.message); assert.equal(f.reads(), 2); assert.equal(f.calls.windows, 0); assert.equal(f.calls.tabs, 0);
  });
  test(`${tool} retries a skipped bulk identity change on its pre-mutation read and creates exactly once`, async () => {
    const f = fixture(); f.fail(n => n === 1 ? skippedIdentity() : null);
    const result = await f.run(tool, { profileName: "Alpha", target: "agent", url: "about:blank" });
    assert.equal(result.error, undefined); assert.equal(result.windowId, "agent-window");
    assert.equal(f.calls.windows, 1); assert.equal(f.calls.tabs, 1); assert.equal(f.calls.navigations, 1);
    assert.deepEqual(f.calls.waits, [100]);
    assert.deepEqual(f.calls.logs.map(l => [l.tool, l.event, l.recovered, l.recovery]), [[tool, "script_error", true, "retry"]]);
  });
  test(`${tool} fails cleanly after three bulk identity changes without creating anything`, async () => {
    const f = fixture(); f.fail(() => skippedIdentity());
    const result = await f.run(tool, { profileName: "Alpha", target: "agent", url: "about:blank" });
    // The fixture is already wrapped, so pin the message passes through unchanged; marker
    // stripping on real stderr is covered end to end in osascript-metadata.test.js.
    assert.equal(result.error, skippedIdentity().message);
    assert.equal(f.reads(), 3); assert.equal(f.calls.windows, 0); assert.equal(f.calls.tabs, 0); assert.deepEqual(f.calls.closes, []);
    assert.deepEqual(f.calls.waits, [100, 200]);
    assert.deepEqual(f.calls.logs.map(l => [l.event, l.recovered, l.recovery]), [["script_error", false, "retry"], ["script_error", false, "retry"], ["script_error", false, undefined]]);
  });
  test(`${tool} closes the sole seed target on two post-creation inventory timeouts`, async () => {
    const f = fixture(); f.fail((_, created) => created ? timeout() : null);
    const result = await f.run(tool, { profileName: "Alpha", target: "agent", url: "about:blank" });
    assert.match(result.error, /agent window closed/); assert.equal(f.calls.windows, 1); assert.equal(f.calls.tabs, 0);
    assert.deepEqual(f.calls.closes, ["seed-target"]); assert.deepEqual(f.calls.waits, [2000]); assert.equal(f.calls.logs.length, 2);
  });
}

for (const [tool, args] of [
  ["dia_profile_focus", { profileName: "Alpha", windowId: "user-window" }],
  ["dia_tab_focus", { tabId: "tab" }],
  ["dia_tab_close", { profileName: "Alpha", tabId: "tab" }],
  ["dia_tab_close", { profileName: "Alpha", targetId: "target" }],
  ["dia_tab_activate", { profileName: "Alpha", tabId: "tab" }],
  ["dia_window_close", { windowId: "user-window" }]
]) test(`${tool} never accepts stale inventory`, async () => {
  const f = fixture(); await f.readInventory(); f.fail(timeout());
  assert.match((await f.run(tool, args)).error, /osascript timed out/);
  assert.equal(f.calls.focus + f.calls.activate + f.calls.closes.length + f.calls.nativeCloses.length, 0);
  assert.deepEqual(f.calls.waits, [2000]);
});

test("page tools reject a missing bound CDP target even when another page has the same URL", async () => {
  const f = fixture(); await f.readInventory(); f.fail(timeout()); f.pages([{ type: "page", targetId: "other", browserContextId: "context", url: native.url }]);
  assert.match((await f.run("dia_page_state", { profileName: "Alpha", tabId: "tab" })).error, /gone/);
});

for (const tool of ["dia_windows", "dia_profiles"]) test(`${tool} rejects stale data when live CDP is unavailable`, async () => {
  const f = fixture(); await f.readInventory(); f.fail(timeout()); f.cdpFail(new Error("CDP unavailable"));
  assert.match((await f.run(tool)).error, /CDP unavailable/);
});

for (const tool of ["dia_window_create", "dia_tab_create"]) test(`${tool} deadline closes the seed before replying and never resumes creation`, async t => {
  const f = fixture({ toolTimeoutMs: 1000 });
  let release;
  const held = new Promise(resolve => release = resolve); f.pending(held);
  t.after(() => release());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = f.run(tool, { profileName: "Alpha", target: "agent", url: "about:blank" });
  await f.postReadStarted;
  assert.equal(f.calls.windows, 1);
  t.mock.timers.tick(1001);
  const result = await running;
  assert.match(result.error, /timed out.*agent window closed/);
  assert.deepEqual(f.calls.closes, ["seed-target"]);
  assert.equal(f.calls.tabs, 0); assert.equal(f.calls.registered || 0, 0);
  release();
  await f.postReadFinished;
  assert.equal(f.calls.tabs, 0); assert.equal(f.calls.registered || 0, 0);
});

test("page handler keeps proved Alpha identity through a fresh windows read and a stale URL swap", async () => {
  const f = fixture({ inventoryFactory: () => [{ id: "user-window", name: "main", activeProfile: "Alpha", activeTabId: "p", profiles: [
    { name: "Alpha", index: 1, tabs: [{ id: "p", url: "https://example.test/p" }] },
    { name: "Charlie", index: 2, tabs: [{ id: "e", url: "https://example.test/e" }] }
  ] }] });
  f.bindings.clear();
  const pages = [
    { type: "page", targetId: "alpha-target", browserContextId: "alpha", url: "https://example.test/p" },
    { type: "page", targetId: "charlie-target", browserContextId: "charlie", url: "https://example.test/e" }
  ];
  f.pages(pages); assert.equal((await f.run("dia_profiles")).error, undefined);
  assert.equal((await f.run("dia_windows")).error, undefined);
  f.pages([{ ...pages[0], url: pages[1].url }, { ...pages[1], url: pages[0].url }]); f.fail(timeout());
  const result = await f.run("dia_evaluate", { profileName: "Alpha", targetId: "charlie-target", expression: "1" });
  assert.match(result.error, /not in Dia profile/); assert.equal(f.calls.evaluated, undefined);
  assert.equal((await f.run("dia_evaluate", { profileName: "Alpha", targetId: "alpha-target", expression: "1" })).error, undefined);
  assert.equal(f.calls.evaluated, "alpha-target");
});

test('a page lookup immediately after window creation keeps the new tab binding through hot reuse', async () => {
  const f = fixture({ hotMs: 2000 });
  const created = await f.run('dia_window_create', { profileName: 'Alpha', url: 'about:blank' });
  assert.equal(created.error, undefined); assert.equal(created.tabId, 'created');
  const reads = f.reads(); assert.ok(f.bindings.has('created'));
  const result = await f.run('dia_page_state', { profileName: 'Alpha', tabId: 'created' });
  assert.equal(result.error, undefined); assert.equal(f.calls.evaluated, 'new-target');
  assert.ok(f.bindings.has('created')); assert.equal(f.reads(), reads);
});
