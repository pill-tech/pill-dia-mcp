import { test } from "node:test";
import assert from "node:assert/strict";
import { unlink } from "node:fs/promises";
import { createBridge } from "../src/server.js";
import { safeLine } from "../src/toollog.js";
import { createMappedTab } from "../src/tabs.js";
import { checkTargetNavigation, recordNavigationIntent, navIntents } from "../src/navguard.js";
import { sweepAgentWindows } from "../src/windows.js";
import { ownerContext } from "../src/session-owner.js";

function fixture({ bound = true, focusError, focusPending, toolTimeoutMs, historyRead, owner, navigate } = {}) {
  const handlers = new Map(), actions = [], logs = [], historyReads = [], closedWindows = [];
  const entry = (id, transitionType = "typed") => ({ id, url: `https://example.com/${id}?private=secret`, transitionType, userTypedURL: `https://example.com/${id}?private=secret` });
  let entries = [entry(1), entry(2)], currentIndex = 1, readError;
  const binding = { tabId: "a", profileName: "Alpha", targetId: "b", browserContextId: "context", windowId: "c", nav: { entryId: 1, index: 0, entryIds: [1] } };
  const bindings = new Map(bound ? [["a", binding]] : []);
  const inventory = [{ id: "c", activeProfile: "Alpha", profiles: [{ name: "Alpha", index: 1, tabs: [{ id: "a", url: entries[1].url }] }] }];
  const targets = [{ targetId: "b", type: "page", browserContextId: "context", url: entries[1].url }];
  const histories = new Map();
  let registry = [{ windowId: "c", pid: process.pid, ...owner, profileName: "Alpha", label: "task", createdAt: "2026-11-13T12:00:00Z", keepOpen: false }];
  const action = name => async () => { actions.push(name); return { result: { value: { title: "Read the page" } } }; };
  const bridge = createBridge({ toolTimeoutMs, owner,
    server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    logger: line => logs.push(safeLine(line)),
    readInventory: async () => ({ inventory }), tabs: { tabBindings: bindings },
    windows: { readRegistry: () => registry, resolvePendingWindows: async (_inventory, registry) => ({ registry }),
      registerWindow: (windowId, entry) => { const kept = { ...entry, windowId }; registry = registry.filter(entry => entry.windowId !== windowId).concat(kept); return kept; },
      unregisterWindow: windowId => { registry = registry.filter(entry => entry.windowId !== windowId); } },
    dia: { executeDiaJavascript: action("execute"), closeDiaTab: action("native-close"), closeDiaWindow: async id => { closedWindows.push(id); return action("window-close")(); },
      focusDiaTab: async () => { if (focusPending) return focusPending; if (focusError) throw focusError; return { focused: true }; } },
    cdp: { getBrowserTargets: async () => targets, closeDownloadSubscriptions: () => {},
      callTarget: async (target, method, params) => { if (method === "Page.getNavigationHistory") { historyReads.push(method); if (readError) throw readError; return historyRead ? historyRead(target) : histories.get(target.targetId) || { entries, currentIndex }; } if (method === "Page.navigate" && navigate) return navigate(target, params.url); return action("cdp")(); },
      evaluateTarget: action("evaluate"), navigateTarget: navigate || action("navigate"), uploadFilesTarget: action("upload"), closeTarget: action("cdp-close"),
      screenshotTarget: async () => { actions.push("screenshot"); return ""; } }
  });
  return { actions, logs, binding, bindings, bridge, historyReads, closedWindows, inventory, targets, readRegistry: () => registry,
    addTab: (tabId, targetId, entryId, windowId = "c") => {
      let window = inventory.find(window => window.id === windowId);
      if (!window) {
        window = { id: windowId, profiles: [{ name: "Alpha", tabs: [] }] }; inventory.push(window);
        registry.push({ ...registry[0], windowId });
      }
      window.profiles[0].tabs.push({ id: tabId, url: entry(entryId).url });
      targets.push({ ...targets[0], targetId, url: entry(entryId).url });
      const added = { ...binding, tabId, targetId, windowId, nav: { entryId: entryId - 1, index: 0, entryIds: [entryId - 1] } };
      delete added.pendingNavigation;
      bindings.set(tabId, added);
      histories.set(targetId, { entries: [entry(entryId - 1), entry(entryId)], currentIndex: 1 });
      return added;
    },
    entry: (id, type) => { entries.push(entry(id, type)); currentIndex = entries.length - 1; },
    back: () => currentIndex = 0, failRead: error => readError = error,
    run: async (name, args = {}) => {
      const result = await handlers.get(name)({ profileName: "Alpha", tabId: "a", ...args });
      let value;
      try { value = JSON.parse(result.content[0].text); } catch { value = { error: result.content[0].text }; }
      return { ...value, isError: result.isError };
    } };
}

const mutations = [
  ["dia_navigate", { url: "https://example.com/new" }, "navigate"],
  ["dia_evaluate", { expression: "1" }, "evaluate"],
  ["dia_cdp", { method: "Runtime.evaluate", params: { expression: "1" } }, "cdp"],
  ["dia_upload", { selector: "input", paths: ["/unused"] }, "upload"],
  ["dia_tab_execute", { javascript: "1" }, "execute"],
  ["dia_tab_close", {}, "native-close"],
  ["dia_tab_close", { targetId: "b" }, "cdp-close"],
  ["dia_tab_close", { tabId: undefined, targetId: "b" }, "cdp-close"]
];

const peerNavigations = [
  ["dia_navigate", { url: "https://example.com/2?private=secret" }],
  ["dia_cdp", { method: "Page.navigate", params: { url: "https://example.com/2?private=secret" } }]
];
const peerMutations = [...mutations, ["dia_window_close", { windowId: "c" }, "window-close"]];
for (const [peerTool, peerArgs] of peerNavigations) for (const [tool, args, action] of peerMutations) {
  const route = args.targetId ? (Object.hasOwn(args, "tabId") ? "target only" : "tab and target") : "tab";
  test(`HTTP peer ${peerTool} remains outside for ${tool} ${action} by ${route} until acknowledged`, async t => {
    const ownerA = { pid: process.pid, daemonStartedAt: "2026-11-17T12:00:00Z", sessionId: `${peerTool}-${tool}-${action}-a` };
    const ownerB = { ...ownerA, sessionId: `${ownerA.sessionId}-b` };
    const a = fixture({ owner: ownerA });
    const b = fixture({ owner: ownerB, bound: false, navigate: async (target, url) => {
      recordNavigationIntent(target.targetId, url); return {};
    } });
    t.after(async () => { await a.bridge.closeOwnWindows(); await b.bridge.closeOwnWindows(); navIntents.clear(); });
    assert.equal((await b.run(peerTool, peerArgs)).isError, undefined);
    const blocked = await a.run(tool, args);
    assert.equal(blocked.actionPerformed, false);
    assert.equal(blocked.navigatedOutsideSession.entryId, 2);
    assert.deepEqual(a.actions, []);
    assert.equal((await a.run(tool, { ...args, acknowledgeNavigation: 2 })).isError, undefined);
    assert.deepEqual(a.actions, [action]);
  });
}

test("closing an HTTP bridge releases only its navigation intents, even without windows", async t => {
  const ownerA = { pid: process.pid, daemonStartedAt: "2026-11-17T12:00:00Z", sessionId: "navigation-cleanup-a" };
  const ownerB = { ...ownerA, sessionId: "navigation-cleanup-b" };
  const a = fixture({ owner: ownerA }), b = fixture({ owner: ownerB });
  a.readRegistry().length = 0; b.readRegistry().length = 0;
  t.after(async () => { await b.bridge.closeOwnWindows(); navIntents.clear(); });
  const target = { targetId: "cleanup-target" }, url = "https://example.com/cleanup";
  const read = async () => ({ entries: [{ id: 1, url: "about:blank" }, { id: 2, url, transitionType: "typed" }], currentIndex: 1 });
  for (const owner of [ownerA, ownerB, { pid: process.pid }]) {
    ownerContext.run(owner, () => recordNavigationIntent(target.targetId, url));
  }
  await a.bridge.closeOwnWindows();
  const observe = owner => ownerContext.run(owner, () => checkTargetNavigation(target, { nav: { entryId: 1, entryIds: [1], index: 0 } }, read));
  assert.equal((await observe(ownerA)).change.kind, "outside");
  assert.equal((await observe(ownerB)).change.kind, "page");
  assert.equal((await observe({ pid: process.pid })).change.kind, "page");
});

for (const [peerTool, peerArgs] of peerNavigations) test(`HTTP shutdown retains a window navigated by peer ${peerTool}`, async t => {
  const ownerA = { pid: process.pid, daemonStartedAt: "2026-11-17T12:00:00Z", sessionId: `shutdown-${peerTool}-a` };
  const ownerB = { ...ownerA, sessionId: `${ownerA.sessionId}-b` };
  const a = fixture({ owner: ownerA }), b = fixture({ owner: ownerB, bound: false, navigate: async (target, url) => {
    recordNavigationIntent(target.targetId, url); return {};
  } });
  t.after(() => b.bridge.closeOwnWindows());
  assert.equal((await b.run(peerTool, peerArgs)).isError, undefined);
  await a.bridge.closeOwnWindows();
  assert.deepEqual(a.closedWindows, []);
  assert.equal(a.readRegistry()[0].keepOpen, true);
  assert.equal(a.logs.filter(line => line.name === "window.kept_after_outside_navigation").length, 1);
});

for (const [tool, args, action] of mutations) test(`${tool} ${action} blocks before acting, rejects stale ack, and runs after current ack`, async () => {
  const f = fixture();
  const blocked = await f.run(tool, args);
  assert.equal(blocked.isError, undefined); assert.equal(blocked.actionPerformed, false);
  assert.equal(blocked.navigatedOutsideSession.entryId, 2);
  assert.deepEqual(f.actions, []);
  assert.match((await f.run(tool, { ...args, acknowledgeNavigation: 1 })).error, /current entry 2/);
  assert.deepEqual(f.actions, []);
  const acknowledged = await f.run(tool, { ...args, acknowledgeNavigation: 2 });
  assert.equal(acknowledged.isError, undefined); assert.deepEqual(f.actions, [action]);
  assert.equal(f.binding.nav.entryId, 2);
});

for (const [tool, args, action] of mutations) test(`${tool} ${action} leaves unbound targets unchanged`, async () => {
  const f = fixture({ bound: false });
  assert.equal((await f.run(tool, args)).isError, undefined);
  assert.deepEqual(f.actions, [action]); assert.deepEqual(f.historyReads, []);
});

test("targetId alone still guards evaluate on a bound target", async () => {
  const f = fixture();
  assert.equal((await f.run("dia_evaluate", { tabId: undefined, targetId: "b", expression: "1" })).actionPerformed, false);
  assert.deepEqual(f.actions, []);
});

test("read-only tools return the page/flag without acknowledging or repeating the outside log", async () => {
  const f = fixture();
  for (let i = 0; i < 2; i++) {
    const page = await f.run("dia_page_state");
    assert.equal(page.result.title, "Read the page"); assert.equal(page.navigatedOutsideSession.entryId, 2);
    const screenshot = await f.run("dia_screenshot", { format: "png" });
    assert.equal(screenshot.navigatedOutsideSession.entryId, 2); await unlink(screenshot.path);
    const cdp = await f.run("dia_cdp", { method: "Page.getNavigationHistory" });
    assert.equal(cdp.result.currentIndex, 1); assert.equal(cdp.navigatedOutsideSession.entryId, 2);
  }
  assert.equal(f.binding.nav.entryId, 1);
  const logs = f.logs.filter(line => line.name === "tab.navigated_outside_session");
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0].props, { tool: "dia_page_state", profile: "Alpha", profileSource: "argument", host: "example.com", entryId: 2, transitionType: "typed", fromHost: "example.com", toHost: "example.com" });
  assert.ok(!JSON.stringify(f.logs).includes("secret"));
});

test("history traversal is reported without blocking mutation", async () => {
  const f = fixture(); f.binding.nav = { entryId: 2, index: 1, entryIds: [1, 2] }; f.back();
  const page = await f.run("dia_page_state");
  assert.equal(page.navigationChange.kind, "history"); assert.equal(page.navigatedOutsideSession, undefined);
  assert.equal((await f.run("dia_evaluate", { expression: "1" })).actionPerformed, undefined);
});

const acknowledgedLogs = f => f.logs.filter(line => line.name === "tab.navigation_acknowledged").length;
const traversed = () => {
  const f = fixture(); f.binding.nav = { entryId: 2, index: 1, entryIds: [1, 2] }; f.back(); return f;
};

for (const [tool, args, action] of mutations) test(`${tool} ${action} accepts the entry a history change reported, and still rejects a stale one`, async () => {
  const f = traversed();
  const { navigationChange } = await f.run("dia_page_state");
  assert.equal(navigationChange.kind, "history"); assert.equal(navigationChange.entryId, 1);
  f.actions.length = 0;
  assert.match((await f.run(tool, { ...args, acknowledgeNavigation: 2 })).error, /acknowledgeNavigation 2 doesn't match the current entry 1; read the page again/);
  assert.deepEqual(f.actions, []);
  assert.equal((await f.run(tool, { ...args, acknowledgeNavigation: navigationChange.entryId })).isError, undefined);
  assert.deepEqual(f.actions, [action]); assert.equal(acknowledgedLogs(f), 0);
});

test("repeating an acknowledgement at the same entry succeeds and logs once", async () => {
  const f = fixture();
  assert.equal((await f.run("dia_evaluate", { expression: "1" })).actionPerformed, false);
  for (let i = 0; i < 2; i++) assert.equal((await f.run("dia_evaluate", { expression: "1", acknowledgeNavigation: 2 })).isError, undefined);
  assert.deepEqual(f.actions, ["evaluate", "evaluate"]); assert.equal(acknowledgedLogs(f), 1);
  // It covers that entry only: a later outside navigation blocks again.
  f.entry(3);
  assert.match((await f.run("dia_evaluate", { expression: "1", acknowledgeNavigation: 2 })).error, /current entry 3/);
  assert.equal((await f.run("dia_evaluate", { expression: "1" })).actionPerformed, false);
  assert.equal(f.actions.length, 2);
});

test("an acknowledging call that is first to see a history change still reports it", async () => {
  const f = traversed();
  const result = await f.run("dia_evaluate", { expression: "1", acknowledgeNavigation: 1 });
  assert.equal(result.isError, undefined); assert.deepEqual(f.actions, ["evaluate"]);
  assert.equal(result.navigationChange.kind, "history"); assert.equal(result.navigationChange.entryId, 1);
  assert.equal(acknowledgedLogs(f), 0);
});

test("a raw history reply cuts both addresses of a change seen by an acknowledging call", async () => {
  const callback = id => `https://example.com/callback?code=private-${id}&state=private-${id}`;
  const entries = [1, 2].map(id => ({ id, url: callback(id), userTypedURL: callback(id), transitionType: "link", title: "Page" }));
  const f = fixture({ historyRead: () => ({ entries, currentIndex: 0 }) });
  f.binding.nav = { entryId: 2, index: 1, entryIds: [1, 2] };
  const result = await f.run("dia_cdp", { method: "Page.getNavigationHistory", acknowledgeNavigation: 1 });
  assert.equal(result.isError, undefined); assert.equal(result.navigationChange.kind, "history");
  assert.match(result.navigationChange.from, /^https:\/\/example\.com\/callback/); assert.match(result.navigationChange.to, /^https:\/\/example\.com\/callback/);
  assert.doesNotMatch(JSON.stringify(result), /private-/);
});

test("failed history reads fail open but cannot accept an old acknowledgement", async () => {
  const f = fixture(); await f.run("dia_page_state"); f.failRead(new Error("unavailable"));
  const result = await f.run("dia_evaluate", { expression: "1" });
  assert.equal(result.isError, undefined); assert.deepEqual(f.actions, ["evaluate", "evaluate"]);
  assert.match((await f.run("dia_evaluate", { expression: "1", acknowledgeNavigation: 2 })).error, /current entry unknown/);
  assert.equal(f.actions.length, 2);
});

test("an ack is checked against a newly changed entry before executing", async () => {
  const f = fixture(); await f.run("dia_page_state"); f.entry(3);
  assert.match((await f.run("dia_evaluate", { expression: "1", acknowledgeNavigation: 2 })).error, /current entry 3/);
  assert.deepEqual(f.actions, ["evaluate"]);
});

const windowHint = ids => `Something outside this session navigated a tab in this window (the user, another app or another agent). Read it with dia_page_state or dia_screenshot. To close the window anyway, repeat dia_window_close with acknowledgeNavigation: [${ids.join(", ")}].`;

test("window close reports its retry hint and closes once with the reported integer", async () => {
  const f = fixture();
  const blocked = await f.run("dia_window_close", { windowId: "c" });
  assert.equal(blocked.actionPerformed, false); assert.deepEqual(blocked.tabIds, ["a"]); assert.deepEqual(f.actions, []);
  assert.equal(blocked.hint, windowHint([2]));
  assert.equal(blocked.tabs[0].hint, blocked.hint);
  assert.equal((await f.run("dia_window_close", { windowId: "c", acknowledgeNavigation: 2 })).closed, true);
  assert.deepEqual(f.actions, ["window-close"]);
  assert.equal(f.binding.nav.entryId, 2);
});

test("window close with two flagged tabs acknowledges only the supplied ids", async () => {
  const f = fixture(); f.addTab("d", "e", 4);
  const first = await f.run("dia_window_close", { windowId: "c" });
  assert.deepEqual(first.tabIds, ["a", "d"]); assert.equal(first.hint, windowHint([2, 4]));
  const partial = await f.run("dia_window_close", { windowId: "c", acknowledgeNavigation: 2 });
  assert.deepEqual(partial.tabIds, ["d"]); assert.equal(partial.hint, windowHint([4]));
  assert.deepEqual(partial.tabs.map(tab => tab.navigatedOutsideSession.entryId), [4]);
  assert.equal(partial.navigatedOutsideSession.entryId, 4); assert.deepEqual(f.actions, []);
  assert.equal((await f.run("dia_window_close", { windowId: "c", acknowledgeNavigation: [2, 4] })).closed, true);
  assert.deepEqual(f.actions, ["window-close"]);
});

test("window close accepts both ids together and ignores unrelated ids", async () => {
  const f = fixture(); f.addTab("d", "e", 4);
  assert.equal((await f.run("dia_window_close", { windowId: "c", acknowledgeNavigation: [99] })).actionPerformed, false);
  assert.deepEqual(f.actions, []);
  assert.equal((await f.run("dia_window_close", { windowId: "c", acknowledgeNavigation: [99, 2, 4, 2] })).closed, true);
  assert.deepEqual(f.actions, ["window-close"]);
});

test("window close rejects a reported id that became stale before the retry", async () => {
  const f = fixture(); await f.run("dia_window_close", { windowId: "c" }); f.entry(3);
  const stale = await f.run("dia_window_close", { windowId: "c", acknowledgeNavigation: 2 });
  assert.equal(stale.isError, true); assert.match(stale.error, /acknowledgeNavigation 2 doesn't match the current entry 3/);
  assert.deepEqual(f.actions, []);
});

test("window close force bypasses navigation checks and clean windows need no ack", async () => {
  const forced = fixture();
  assert.equal((await forced.run("dia_window_close", { windowId: "c", force: true })).closed, true);
  assert.deepEqual(forced.historyReads, []);
  assert.deepEqual(forced.actions, ["window-close"]);
  const clean = fixture(); clean.binding.nav = { entryId: 2, index: 1, entryIds: [1, 2] };
  assert.equal((await clean.run("dia_window_close", { windowId: "c" })).closed, true);
  assert.deepEqual(clean.actions, ["window-close"]);
});

test("shutdown keeps flagged windows with their registry fields, closes clean ones, and logs hosts only", async () => {
  const f = fixture();
  const clean = f.addTab("d", "e", 4, "f"); clean.nav = { entryId: 4, index: 1, entryIds: [3, 4] };
  const original = { ...f.readRegistry()[0] };
  // Membership follows the inventory even after the tab moves to another window.
  f.binding.windowId = "old-window";
  await f.bridge.closeOwnWindows();
  assert.deepEqual(f.actions, ["window-close"]);
  assert.deepEqual(f.closedWindows, ["f"]);
  assert.deepEqual(f.readRegistry(), [{ ...original, keepOpen: true }]);
  const kept = f.logs.filter(line => line?.name === "window.kept_after_outside_navigation");
  assert.equal(kept.length, 1);
  assert.equal(kept[0].component, "windows"); const { pid: _pid, build: _build, origin: _origin, ...callerIds } = kept[0].ids; assert.deepEqual(callerIds, { windowId: "c" });
  assert.deepEqual(kept[0].props, { tabCount: 1, toHosts: ["example.com"] });
  assert.doesNotMatch(JSON.stringify(f.logs), /private|secret|https:/);
  assert.equal(f.binding.nav.entryId, 1); assert.equal(f.binding.pendingNavigation.change.entryId, 2);
  await f.bridge.closeOwnWindows(); assert.deepEqual(f.actions, ["window-close"]);
  await sweepAgentWindows({ windows: f.inventory, registry: f.readRegistry(), alive: () => false,
    close: async () => assert.fail("later orphan sweeps must keep the flagged window") });
});

test("shutdown aggregates flagged tabs in one window into one kept event", async () => {
  const f = fixture(); f.addTab("d", "e", 4);
  await f.bridge.closeOwnWindows();
  assert.deepEqual(f.actions, []);
  const kept = f.logs.filter(line => line?.name === "window.kept_after_outside_navigation");
  assert.equal(kept.length, 1); assert.deepEqual(kept[0].props, { tabCount: 2, toHosts: ["example.com"] });
});

test("shutdown history errors fall through to ordinary window cleanup", async () => {
  const f = fixture(); f.failRead(new Error("unavailable"));
  await f.bridge.closeOwnWindows();
  assert.deepEqual(f.actions, ["window-close"]); assert.deepEqual(f.readRegistry(), []);
});

test("shutdown bounds stalled history reads and never registers a late result", async t => {
  let entered, release;
  const started = new Promise(resolve => entered = resolve);
  const f = fixture({ historyRead: () => new Promise(resolve => { release = resolve; entered(); }) });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const shutdown = f.bridge.closeOwnWindows(); await started;
  t.mock.timers.tick(2_001); await shutdown;
  assert.deepEqual(f.actions, ["window-close"]); assert.deepEqual(f.readRegistry(), []);
  release({ entries: [{ id: 1, url: "https://example.com/" }, { id: 2, url: "https://other.example.com/", transitionType: "typed" }], currentIndex: 1 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.readRegistry(), []);
  assert.equal(f.logs.some(line => line?.name === "window.kept_after_outside_navigation"), false);
});

test("shutdown has one navigation-check budget across all bound tabs", async t => {
  let entered, release;
  const firstRead = new Promise(resolve => entered = resolve);
  const secondRead = new Promise(resolve => release = resolve);
  let reads = 0;
  const f = fixture({ historyRead: async () => {
    reads++;
    if (reads === 1) {
      entered(); await new Promise(resolve => setTimeout(resolve, 1_500));
      return { entries: [{ id: 2, url: "https://example.com/" }], currentIndex: 0 };
    }
    release(); return new Promise(() => {});
  } });
  f.binding.nav = { entryId: 2, index: 0, entryIds: [2] };
  f.addTab("d", "e", 4);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const shutdown = f.bridge.closeOwnWindows(); await firstRead;
  t.mock.timers.tick(1_500); await secondRead;
  t.mock.timers.tick(501); await shutdown;
  assert.equal(reads, 2); assert.deepEqual(f.closedWindows, ["c"]);
});

for (const focusError of [undefined, new Error("focus failed")]) test(`focus advisory survives ${focusError ? "error" : "success"}`, async () => {
  const f = fixture({ focusError }); const result = await f.run("dia_tab_focus");
  assert.equal(result.externalLinkRoutingRisk, true); assert.match(result.note, /links from other apps/);
  assert.equal(result.isError, focusError ? true : undefined);
});

test("focus advisory survives timeout", async t => {
  let entered;
  const started = new Promise(resolve => entered = resolve);
  const f = fixture({ toolTimeoutMs: 1000, focusPending: { then: () => entered() } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = f.run("dia_tab_focus"); await started; t.mock.timers.tick(1001);
  const result = await pending;
  assert.equal(result.isError, true); assert.match(result.error, /timed out/);
  assert.equal(result.externalLinkRoutingRisk, true); assert.match(result.note, /links from other apps/);
});

for (const keepRoot of [true, false]) test(`redirected tab creation retires its intent before a later outside navigation (root retained=${keepRoot})`, async t => {
  const start = "https://example.com/start", end = "https://example.com/end";
  let seed, mutations = 0;
  const entries = [...(keepRoot ? [{ id: 1, url: start, userTypedURL: start, transitionType: "typed" }] : []),
    { id: 2, url: end, userTypedURL: "", transitionType: "link" }];
  const read = async () => ({ entries, currentIndex: entries.length - 1 });
  const target = { type: "page", targetId: "redirected-target", browserContextId: "context" };
  const bindings = new Map(), handlers = new Map();
  t.after(() => navIntents.delete(target.targetId));
  await createMappedTab("Alpha", start, {
    bindings, create: async (_, url) => { seed = url; return { tabId: "created" }; },
    targets: async () => [{ ...target, url: seed }],
    navigate: async (_, url) => { recordNavigationIntent(target.targetId, url); return {}; },
    checkNavigation: (target, binding) => checkTargetNavigation(target, binding, read)
  });
  assert.equal(bindings.get("created").nav.entryId, 2);
  createBridge({
    logger: () => {}, server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    readInventory: async () => ({ inventory: [{ id: "window", profiles: [{ name: "Alpha", index: 1,
      tabs: [{ id: "created", url: entries.at(-1).url }] }] }] }),
    tabs: { tabBindings: bindings }, windows: { readRegistry: () => [] },
    cdp: { getBrowserTargets: async () => [{ ...target, url: entries.at(-1).url }],
      callTarget: read, evaluateTarget: async () => { mutations++; return { result: { value: "executed" } }; } }
  });
  entries.push({ id: 3, url: start, userTypedURL: start, transitionType: "typed" });
  const evaluate = acknowledgeNavigation => handlers.get("dia_evaluate")({ profileName: "Alpha", tabId: "created", expression: "1", acknowledgeNavigation });
  const blocked = await evaluate();
  assert.equal(blocked.isError, undefined);
  const value = JSON.parse(blocked.content[0].text);
  assert.equal(value.actionPerformed, false);
  assert.equal(value.navigatedOutsideSession.entryId, 3);
  assert.equal(mutations, 0);
  assert.equal((await evaluate(3)).isError, undefined);
  assert.equal(mutations, 1);
});
