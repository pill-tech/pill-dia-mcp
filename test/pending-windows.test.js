import { isolatedSweep, isolatedLifecycle } from "./sweep-fixture.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as windows from "../src/windows.js";
import { createBridge } from "../src/server.js";
import { CdpCommandNotSentError } from "../src/cdp.js";
import { createInventoryReader } from "../src/inventory.js";
import { entryAlive } from "../src/session-owner.js";
import { changesInventory } from "../src/inventory-context.js";

const seed = "about:blank#dia-agent-window-test";
const page = (id, url, profileName = "Alpha") => ({ id, name: id, activeProfile: profileName, profiles: [{ name: profileName, tabs: [{ id: `${id}-tab`, url }] }] });
const deferred = () => { let resolve; const promise = new Promise(done => resolve = done); return { promise, resolve }; };
function registry(t) {
  const dir = mkdtempSync(join(tmpdir(), "dia-pending-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir,
    readRegistry: () => windows.readRegistry(dir),
    registerWindow: (id, options) => windows.registerWindow(id, { ...options, dir }),
    registerPendingWindow: (seed, options) => windows.registerPendingWindow(seed, { ...options, dir }),
    unregisterWindow: id => windows.unregisterWindow(id, dir),
    unregisterPendingWindow: seed => windows.unregisterPendingWindow(seed, dir)
  };
}
// Only a deadline test passes toolTimeoutMs, with mocked timers: on the real clock a busy
// machine can take longer than any short deadline over the disk work of an ordinary call.
function bridge(t, { hotMs = 0, toolTimeoutMs } = {}) {
  const state = registry(t), handlers = new Map(), logs = [];
  const reached = deferred(), release = deferred(), closeReached = deferred(), closeRelease = deferred();
  t.after(() => { release.resolve(); closeRelease.resolve(); });
  const f = { ...state, inventory: [page("user", "https://owner.test/")], targets: [], failRead: false, failClose: false, holdRead: false, holdCreate: false,
    closedTargets: [], closedWindows: [], tabs: 0, creates: 0, mainIds: [], reached: reached.promise, release: release.resolve, closeReached: closeReached.promise, closeRelease: closeRelease.resolve };
  const readInventory = createInventoryReader({ hotMs, file: null, wait: async () => {}, log: () => {}, read: async () => {
    if (f.failRead || f.readFailures > 0) { if (f.readFailures > 0) f.readFailures--; throw new Error("osascript timed out after 15000ms"); }
    if (f.holdRead && f.seed) { reached.resolve(); await release.promise; }
    return f.inventory;
  } });
  const sweepOptions = isolatedSweep();
  const instance = createBridge({ sweepOptions, lifecycleOptions: isolatedLifecycle(), readInventory, windows: state, creationLog: event => logs.push(event), toolTimeoutMs,
    server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    dia: { frontmostApp: async () => null, focusDiaProfile: async (_profile, windowId) => { f.mainIds.push(windowId); return { windowId }; },
      closeDiaWindow: async id => { f.closedWindows.push(id); if (f.holdNativeClose) { closeReached.resolve(); await closeRelease.promise; } if (f.failNativeClose) throw new Error("native close failed"); f.inventory = f.inventory.filter(window => window.id !== id); },
      createDiaTab: async (_profile, url, windowId) => { f.tabs++; if (f.failNativeTab) throw new Error("native tab create failed"); f.mainIds.push(windowId); f.tabSeed = url; return { tabId: "new-tab" }; },
      getDiaActiveProfile: async () => ({ profile: "Alpha" }) },
    tabs: { tabBindings: new Map() },
    cdp: {
      createWindowTarget: async url => {
        assert.equal(state.readRegistry().filter(entry => entry.pending && entry.seed === url).length, 1, "ownership exists before CDP mutation");
        f.creates++;
        if (f.beforeCreateError) {
          if (f.holdBeforeCreate) { reached.resolve(); await release.promise; }
          throw f.beforeCreateError;
        }
        f.seed = url; f.inventory = [page("agent", url), ...f.inventory]; f.targets.push({ type: "page", targetId: "seed-target", url });
        if (f.holdCreate) { reached.resolve(); await release.promise; }
        if (f.rejectCreate) throw f.rejectCreate instanceof Error ? f.rejectCreate : new Error("CDP response lost");
        if (f.failAfterCreate) f.readFailures = 2;
        return { targetId: "seed-target" };
      },
      getBrowserTargets: async () => [...f.targets, ...(f.tabSeed ? [{ type: "page", targetId: "new-target", url: f.tabSeed }] : [])],
      // Like the real one, a close counts as a window change even when it fails.
      closeTarget: id => changesInventory(async () => { f.closedTargets.push(id); if (f.failClose) throw new Error("close failed"); f.targets = f.targets.filter(target => target.targetId !== id); if (f.liveTabOnSeedClose) f.inventory[0].profiles[0].tabs = [{ id: "live", url: "https://bank.test/" }];
        else f.inventory = f.inventory.filter(window => window.id !== "agent"); return { success: true }; }),
      callTarget: async () => ({ currentIndex: 0, entries: [{ id: 1, url: f.tabSeed }] }),
      navigateTarget: async () => ({}), getVersion: async () => ({}), getBrowserContexts: async () => []
    }
  });
  return Object.assign(f, { logs, stateDir: sweepOptions.dir, closeOwnWindows: instance.closeOwnWindows, run: async (tool, args = {}) => {
    const result = await handlers.get(tool)(["dia_profiles", "dia_windows"].includes(tool) ? { detail: "full", ...args } : args);
    return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
  } });
}

for (const failClose of [false, true]) test(`post-create inventory failure, cleanup fails=${failClose}: ownership persists only for retained windows`, async t => {
  const f = bridge(t); f.failAfterCreate = true; f.failClose = failClose;
  const result = await f.run("dia_window_create", { profileName: "Alpha" });
  assert.match(result.error, failClose ? /recorded as an agent window \(pending\).*do not repeat window creation blindly/ : /agent window closed/);
  assert.deepEqual(f.closedTargets, ["seed-target"]);
  if (!failClose) { assert.deepEqual(f.readRegistry(), []); return; }
  assert.match(result.error, /seedTargetId=seed-target, seed=about:blank#dia-agent-window-/);
  assert.equal(f.readRegistry()[0].pending, true); assert.equal(f.readRegistry()[0].reason, "cleanup_failed");
  assert.equal(windows.classifyWindows(f.inventory, f.readRegistry())[0].owner, "this_session");
  assert.equal(windows.mainWindowId(f.inventory, f.readRegistry()), "user");
  f.failRead = false;
  const listing = await f.run("dia_windows");
  assert.equal(listing.windows[0].owner, "this_session"); assert.equal(listing.mainWindowId, "user");
  assert.deepEqual(listing.pendingAgentWindows, []);
  assert.equal(f.readRegistry()[0].pending, undefined);
  assert.deepEqual(await f.run("dia_window_close", { windowId: "agent" }), { windowId: "agent", closed: true, owner: "this_session" });
  assert.deepEqual(f.readRegistry(), []);
});

test("close resolves its own pending seed without a prior listing", async t => {
  const f = bridge(t); f.registerPendingWindow(seed); f.inventory.unshift(page("pending", seed));
  assert.equal((await f.run("dia_window_close", { windowId: "pending" })).closed, true);
  assert.deepEqual(f.closedWindows, ["pending"]); assert.deepEqual(f.readRegistry(), []);
});

test("successful create preserves its seed identity in the resolved registry and removes the pending file", async t => {
  const f = bridge(t);
  assert.equal((await f.run("dia_window_create", { profileName: "Alpha", label: "task", keepOpen: false, url: "about:blank" })).error, undefined);
  const [entry] = f.readRegistry();
  assert.deepEqual(Object.keys(entry).sort(), ["windowId", "pid", "label", "profileName", "keepOpen", "createdAt", "bridgeBuild", "seed", "seedTargetId", "ownerStartTime"].sort());
  assert.ok(Number.isFinite(entry.ownerStartTime));
  assert.match(entry.bridgeBuild, /^[a-f0-9]{8}$/);
  assert.equal(entry.label, "task"); assert.equal(entry.pid, process.pid);
  assert.equal(entry.seed, f.seed); assert.equal(entry.seedTargetId, "seed-target");
  assert.equal(readdirSync(f.dir).some(name => name.startsWith("pending-")), false);
});

for (const stage of ["after CDP creation", "CDP response pending"]) test(`outer deadline ${stage} retains durable ownership and seed diagnostics`, async t => {
  const f = bridge(t, { toolTimeoutMs: 100 }); f.failClose = true;
  if (stage === "after CDP creation") f.holdRead = true; else f.holdCreate = true;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = f.run("dia_window_create", { profileName: "Alpha" });
  await f.reached; t.mock.timers.tick(101);
  const { error } = await running;
  assert.match(error, /timed out after 100ms/); assert.match(error, /seed=about:blank#dia-agent-window-/);
  assert.match(error, /recorded as an agent window \(pending\)/); assert.match(error, /do not repeat window creation blindly/);
  if (stage === "after CDP creation") assert.match(error, /seedTargetId=seed-target/);
  assert.equal(windows.classifyWindows(f.inventory, f.readRegistry())[0].owner, "this_session");
  assert.equal(windows.mainWindowId(f.inventory, f.readRegistry()), "user");
  f.holdRead = false; f.release();
  // Yield through the late CDP identity/cleanup chain without time-based polling.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.tabs, 0);
  assert.equal(f.readRegistry()[0].seedTargetId, "seed-target");
  assert.equal((await f.run("dia_windows")).windows[0].owner, "this_session");
});

for (const count of [1, 2]) test(`navigated pending target with ${count} native URL matches is ${count === 1 ? "promoted" : "unresolved"}`, async t => {
  const f = bridge(t), createdAt = "2026-11-09T00:00:00.000Z", url = "https://bank.test/challenge";
  f.registerPendingWindow(seed, { seedTargetId: "seed-target", pid: 99999999, profileName: "Alpha", label: "payment", createdAt });
  f.targets = [{ type: "page", targetId: "seed-target", url }];
  f.inventory.unshift(...Array.from({ length: count }, (_, i) => page(`bank-${i}`, url)));
  // An identical URL in another profile must not introduce ambiguity.
  f.inventory.push(page("other-profile", url, "lima"));
  const listing = await f.run("dia_windows");
  if (count === 1) {
    assert.equal(listing.windows[0].owner, "orphaned_agent");
    assert.equal(listing.windows[0].createdAt, createdAt); assert.equal(listing.windows[0].label, "payment");
    assert.deepEqual(listing.pendingAgentWindows, []); assert.equal(f.readRegistry()[0].pending, undefined);
  } else {
    assert.equal(f.readRegistry()[0].pending, true); assert.equal(listing.pendingAgentWindows.length, 1);
    assert.equal(listing.pendingAgentWindows[0].seedTargetId, "seed-target"); assert.ok(listing.pendingAgentWindows[0].ageMs > 0);
    assert.equal(listing.windows[0].owner, "unknown"); assert.equal(listing.mainWindowId, "user");
    assert.match((await f.run("dia_window_close", { windowId: "bank-0", force: true })).error, /unresolved/);
  }
  await windows.sweepAgentWindows({ windows: f.inventory, registry: f.readRegistry(), targets: async () => f.targets,
    close: async id => f.closedWindows.push(id), closeTarget: async id => f.closedTargets.push(id), alive: () => false,
    register: f.registerWindow, unregister: f.unregisterWindow, unregisterPending: f.unregisterPendingWindow });
  assert.deepEqual(f.closedTargets, []); assert.deepEqual(f.closedWindows, []);
});

for (const alive of [false, true]) test(`pending seed sweep with live pid=${alive}`, async t => {
  const f = registry(t); f.registerPendingWindow(seed, { pid: 123, seedTargetId: "target", createdAt: "2026-01-01T00:00:00Z" });
  const closed = [];
  await windows.sweepAgentWindows({ windows: [page("agent", seed)], readWindows: async () => [], registry: f.readRegistry(), targets: async () => [{ targetId: "target", url: seed }],
    close: async () => assert.fail("must close exact seed target"), closeTarget: async id => { closed.push(id); return { success: true }; }, alive: () => alive,
    register: f.registerWindow, unregister: f.unregisterWindow, unregisterPending: f.unregisterPendingWindow });
  assert.deepEqual(closed, alive ? [] : ["target"]); assert.equal(f.readRegistry().length, alive ? 1 : 0);
});

test("dead pending target navigated before any listing is preserved across repeated sweeps", async t => {
  const f = registry(t), url = "https://bank.test/challenge";
  f.registerPendingWindow(seed, { pid: 123, seedTargetId: "target", profileName: "Alpha" });
  const options = { windows: [page("agent", url)], targets: async () => [{ targetId: "target", url }], alive: () => false,
    close: async () => assert.fail("must preserve navigated window"), closeTarget: async () => assert.fail("must preserve navigated target"),
    register: f.registerWindow, unregister: f.unregisterWindow, unregisterPending: f.unregisterPendingWindow };
  await windows.sweepAgentWindows({ ...options, registry: f.readRegistry() });
  assert.equal(f.readRegistry()[0].recoveredFromPending, true);
  await windows.sweepAgentWindows({ ...options, registry: f.readRegistry() });
  assert.equal(windows.classifyWindows(options.windows, f.readRegistry(), { alive: () => false })[0].owner, "orphaned_agent");
});

for (const [name, ageMs, live, keepOpen, targetState] of [
  ["stale missing", 600001, false, false, "missing"], ["recent missing", 1, false, false, "missing"],
  ["live stale missing", 600001, true, false, "missing"], ["kept seed", 600001, false, true, "seed"],
  ["ambiguous navigated", 600001, false, false, "navigated"], ["target read fails", 600001, false, false, "error"]
]) test(`pending sweep retention: ${name}`, async t => {
  const f = registry(t); f.registerPendingWindow(seed, { pid: 123, seedTargetId: "target", keepOpen, createdAt: new Date(Date.now() - ageMs).toISOString() });
  await windows.sweepAgentWindows({ windows: [], registry: f.readRegistry(), targets: async () => {
    if (targetState === "error") throw new Error("CDP down");
    return targetState === "missing" ? [] : [{ targetId: "target", url: targetState === "seed" ? seed : "https://bank.test/" }];
  }, alive: () => live, close: async () => assert.fail("no native close"), closeTarget: async () => assert.fail("no target close"),
  register: f.registerWindow, unregister: f.unregisterWindow, unregisterPending: f.unregisterPendingWindow });
  assert.equal(f.readRegistry().length, name === "stale missing" ? 0 : 1);
});

test("session shutdown preserves a navigated pending target", async t => {
  const f = bridge(t), url = "https://bank.test/";
  f.registerPendingWindow(seed, { seedTargetId: "target", profileName: "Alpha" });
  f.targets.push({ targetId: "target", url }); f.inventory.unshift(page("bank", url));
  await f.closeOwnWindows();
  assert.deepEqual(f.closedTargets, []); assert.deepEqual(f.closedWindows, []);
  assert.equal(f.readRegistry()[0].recoveredFromPending, true);
});

test("session shutdown records the window of a pending creation it closed under that window's id", async t => {
  const f = bridge(t); f.registerPendingWindow(seed, { seedTargetId: "target", profileName: "Alpha" });
  f.targets.push({ targetId: "target", url: seed }); f.inventory.unshift(page("agent", seed));
  await f.closeOwnWindows();
  assert.deepEqual(f.closedTargets, ["target"]); assert.deepEqual(f.readRegistry(), []);
  assert.deepEqual(readdirSync(f.stateDir).filter(name => name.startsWith("closed-")), ["closed-agent.state"]);
  assert.equal(windows.closedWindowRecords({ dir: f.stateDir }).get("agent").profileName, "Alpha");
});

for (const tool of ["dia_tab_create", "dia_profile_focus", "dia_profiles"]) test(`${tool} resolves pending ownership before selecting the main window`, async t => {
  const f = bridge(t); f.registerPendingWindow(seed, { profileName: "Alpha" }); f.inventory.unshift(page("pending", seed));
  if (tool === "dia_tab_create") {
    assert.equal((await f.run(tool, { profileName: "Alpha", target: "main", url: "about:blank" })).windowId, "user");
    assert.deepEqual(f.mainIds, ["user"]);
  } else if (tool === "dia_profiles") {
    assert.equal((await f.run(tool)).active.windowId, "user");
  } else {
    assert.equal((await f.run(tool, { profileName: "Alpha" })).windowId, "user");
    assert.deepEqual(f.mainIds, ["user"]);
  }
});

test("an interrupted CDP response with a navigated seed never supplies a guessed main window", async t => {
  const f = bridge(t); f.registerPendingWindow(seed, { profileName: "Alpha" }); f.inventory.unshift(page("unknown-agent", "https://bank.test/"));
  const listing = await f.run("dia_windows");
  assert.equal(listing.mainWindowId, null); assert.equal(listing.pendingAgentWindows.length, 1);
  assert.equal(listing.windows[0].owner, "unknown");
  assert.match((await f.run("dia_tab_create", { profileName: "Alpha", target: "main" })).error, /No identifiable user main window/);
});

for (const failure of ["throw", "false"]) test(`failed seed sweep (${failure}) retains pending ownership`, async t => {
  const f = registry(t); f.registerPendingWindow(seed, { pid: 123, seedTargetId: "target" });
  await windows.sweepAgentWindows({ windows: [page("agent", seed)], registry: f.readRegistry(), targets: async () => [{ targetId: "target", url: seed }], alive: () => false,
    close: async () => assert.fail("no native close"), closeTarget: async () => { if (failure === "throw") throw new Error("dialog"); return { success: false }; },
    register: f.registerWindow, unregisterPending: f.unregisterPendingWindow });
  assert.equal(f.readRegistry().some(entry => entry.pending), true);
});

test("promotion writes resolved ownership before removing pending and preserves original metadata", async t => {
  const f = registry(t), createdAt = "2026-11-09T00:00:00.000Z";
  f.registerPendingWindow(seed, { pid: 123, profileName: "lima", createdAt, label: "original", keepOpen: true });
  await windows.resolvePendingWindows([page("agent", seed)], f.readRegistry(), {
    register: f.registerWindow,
    unregisterPending: seed => {
      assert.equal(f.readRegistry().some(entry => entry.windowId === "agent"), true);
      f.unregisterPendingWindow(seed);
    }
  });
  const [entry] = f.readRegistry();
  assert.equal(entry.createdAt, createdAt); assert.equal(entry.pid, 123); assert.equal(entry.label, "original"); assert.equal(entry.keepOpen, true);
});

for (const tool of ["dia_windows", "dia_profiles"]) test(`${tool} never promotes ownership from stale cached URLs`, async t => {
  const f = bridge(t);
  await f.run(tool);
  f.registerPendingWindow(seed, { profileName: "Alpha", seedTargetId: "target" });
  f.targets = [{ type: "page", targetId: "target", url: "https://owner.test/" }];
  f.failRead = true;
  const result = await f.run(tool);
  assert.equal(result.error, undefined); assert.match(result.inventory, /stale/);
  assert.equal(f.readRegistry()[0].pending, true, "cached owner URL must not become durable agent ownership");
  assert.equal(result.windows[0].owner, "unknown", "stale URL cannot prove agent ownership either");
});

test("sweeping a seed preserves ownership of other live tabs in its window", async t => {
  const f = registry(t); f.registerPendingWindow(seed, { pid: 123, seedTargetId: "target", profileName: "Alpha" });
  const window = page("agent", seed); window.profiles[0].tabs.push({ id: "bank", url: "https://bank.test/" });
  let targets = [{ targetId: "target", url: seed }];
  const options = { windows: [window], targets: async () => targets, alive: () => false,
    close: async () => assert.fail("must preserve bank window"), closeTarget: async () => {
      assert.equal(f.readRegistry().some(entry => entry.windowId === "agent"), true);
      window.profiles[0].tabs.shift(); targets = []; return { success: true };
    }, register: f.registerWindow, unregister: f.unregisterWindow, unregisterPending: f.unregisterPendingWindow };
  await windows.sweepAgentWindows({ ...options, registry: f.readRegistry() });
  assert.equal(f.readRegistry().length, 1); assert.equal(f.readRegistry()[0].recoveredFromPending, true);
  await windows.sweepAgentWindows({ ...options, registry: f.readRegistry() });
  assert.equal(windows.classifyWindows([window], f.readRegistry(), { alive: () => false })[0].owner, "orphaned_agent");
});

test("CDP rejects after opening its window: seed ownership and diagnostics remain", async t => {
  const f = bridge(t); f.rejectCreate = true;
  const result = await f.run("dia_window_create", { profileName: "Alpha" });
  assert.match(result.error, /CDP response lost.*seed=about:blank#dia-agent-window-/);
  assert.match(result.error, /recorded as an agent window \(pending\).*do not repeat window creation blindly/);
  assert.equal(f.readRegistry()[0].pending, true); assert.equal(f.readRegistry()[0].reason, "creation_result_unknown");
  const listing = await f.run("dia_windows");
  assert.equal(listing.windows[0].owner, "this_session"); assert.equal(listing.mainWindowId, "user");
});

test("failure after native window registration retains seed diagnostics and resolved ownership", async t => {
  const f = bridge(t); f.failNativeTab = true; f.failNativeClose = true; f.failClose = true;
  const result = await f.run("dia_window_create", { profileName: "Alpha" });
  assert.match(result.error, /agent window cleanup failed.*windowId=agent, seedTargetId=seed-target, seed=about:blank#dia-agent-window-/);
  assert.match(result.error, /recorded as an agent window.*do not repeat window creation blindly/);
  assert.equal(f.readRegistry()[0].windowId, "agent");
  assert.equal((await f.run("dia_windows")).windows[0].owner, "this_session");
});

// Cross-process recovery matrix: stale listings, missing target ids, promotion
// during a stalled creator, and a crash between promotion and pending deletion.
for (const keepOpen of [false, true]) test(`expiry never forgets a navigated window after a lost target identity, keepOpen=${keepOpen}`, async t => {
  const f = registry(t), inventory = [page("bank", "https://bank.test/")];
  f.registerPendingWindow(seed, { pid: 123, profileName: "Alpha", keepOpen, createdAt: "2026-01-01T00:00:00Z" });
  await windows.sweepAgentWindows({ windows: inventory, registry: f.readRegistry(), targets: async () => [], alive: () => false,
    close: async () => assert.fail("must preserve unknown window"), closeTarget: async () => assert.fail("must preserve unknown target"),
    register: f.registerWindow, unregisterPending: f.unregisterPendingWindow });
  assert.equal(f.readRegistry()[0].pending, true);
  assert.equal(windows.classifyWindows(inventory, f.readRegistry())[0].owner, "unknown");
  assert.equal(windows.mainWindowId(inventory, f.readRegistry()), null);
});

test("failed cleanup restores pending after another bridge promoted the seed", async t => {
  const f = bridge(t, { toolTimeoutMs: 100 }); f.holdRead = true; f.failClose = true;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = f.run("dia_window_create", { profileName: "Alpha" });
  await f.reached;
  await windows.resolvePendingWindows(f.inventory, f.readRegistry(), { register: f.registerWindow, unregisterPending: f.unregisterPendingWindow });
  assert.equal(f.readRegistry().some(entry => entry.pending), false);
  f.targets[0].url = "https://bank.test/"; f.inventory[0].profiles[0].tabs[0].url = "https://bank.test/";
  t.mock.timers.tick(101); await running;
  assert.equal(f.readRegistry().some(entry => entry.pending && entry.seedTargetId === "seed-target"), true);
  f.holdRead = false; f.release(); await new Promise(resolve => setImmediate(resolve));
  await windows.sweepAgentWindows({ windows: f.inventory, registry: f.readRegistry(), targets: async () => f.targets, alive: () => false,
    close: async () => assert.fail("must not close navigated recovered window"), closeTarget: async () => assert.fail("must not close bank target"),
    register: f.registerWindow, unregister: f.unregisterWindow, unregisterPending: f.unregisterPendingWindow });
  assert.equal(f.readRegistry()[0].recoveredFromPending, true);
});

for (const pendingFirst of [false, true]) test(`duplicate promotion records are reconciled before orphan closure, pendingFirst=${pendingFirst}`, async t => {
  const f = registry(t), url = "https://bank.test/", inventory = [page("bank", url)];
  const pending = f.registerPendingWindow(seed, { pid: 123, seedTargetId: "target", profileName: "Alpha" });
  const resolved = f.registerWindow("bank", pending);
  const options = { windows: inventory, targets: async () => [{ targetId: "target", url }], alive: () => false,
    close: async () => assert.fail("must reconcile pending before closing resolved record"), closeTarget: async () => assert.fail("must preserve bank target"),
    register: f.registerWindow, unregister: f.unregisterWindow, unregisterPending: f.unregisterPendingWindow };
  await windows.sweepAgentWindows({ ...options, registry: pendingFirst ? [pending, resolved] : [resolved, pending] });
  await windows.sweepAgentWindows({ ...options, registry: f.readRegistry() });
  assert.equal(f.readRegistry()[0].recoveredFromPending, true);
});

for (const navigated of [false, true]) test(`a lazily promoted seed stays protected if it later navigates=${navigated}`, async t => {
  const f = registry(t), inventory = [page("agent", seed)];
  f.registerPendingWindow(seed, { pid: 123, seedTargetId: "target", profileName: "Alpha" });
  await windows.resolvePendingWindows(inventory, f.readRegistry(), { register: f.registerWindow, unregisterPending: f.unregisterPendingWindow });
  const url = navigated ? "https://bank.test/" : seed;
  inventory[0].profiles[0].tabs[0].url = url;
  const closed = [];
  await windows.sweepAgentWindows({ windows: inventory, readWindows: async () => navigated ? inventory : [], registry: f.readRegistry(), targets: async () => [{ targetId: "target", url }], alive: () => false, pidGraceMs: 0,
    close: async () => assert.fail("recovered windows must not use native whole-window close"), closeTarget: async id => { closed.push(id); return { success: true }; },
    register: f.registerWindow, unregister: f.unregisterWindow, unregisterPending: f.unregisterPendingWindow });
  assert.deepEqual(closed, navigated ? [] : ["target"]);
  assert.equal(f.readRegistry().length, navigated ? 1 : 0);
});

test("shutdown reconciles duplicate resolved/pending ownership before closing a navigated page", async t => {
  const f = bridge(t), url = "https://bank.test/";
  const createdAt = new Date().toISOString();
  f.registerWindow("bank", { profileName: "Alpha", createdAt });
  f.registerPendingWindow(seed, { seedTargetId: "target", profileName: "Alpha", createdAt });
  f.targets.push({ targetId: "target", url }); f.inventory.unshift(page("bank", url));
  await f.closeOwnWindows();
  assert.deepEqual(f.closedWindows, []); assert.deepEqual(f.closedTargets, []);
  assert.equal(f.readRegistry().length, 1); assert.equal(f.readRegistry()[0].recoveredFromPending, true);
});

test("shutdown still closes an ordinary session window and drops its registry entry", async t => {
  const f = bridge(t); f.registerWindow("agent", { profileName: "Alpha" }); f.inventory.unshift(page("agent", "https://task.test/"));
  await f.closeOwnWindows();
  assert.deepEqual(f.closedWindows, ["agent"]); assert.deepEqual(f.readRegistry(), []);
});

test("stalled native cleanup retains pending identity before the outer deadline", async t => {
  const f = bridge(t, { toolTimeoutMs: 100 }); f.failNativeTab = true; f.holdNativeClose = true; f.failNativeClose = true;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = f.run("dia_window_create", { profileName: "Alpha" });
  await f.closeReached;
  assert.equal(f.readRegistry().some(entry => entry.pending && entry.seedTargetId === "seed-target"), true);
  f.targets[0].url = "https://bank.test/"; f.inventory[0].profiles[0].tabs[0].url = "https://bank.test/";
  t.mock.timers.tick(101); const result = await running;
  assert.match(result.error, /cleanup pending.*seedTargetId=seed-target/);
  const sweep = () => windows.sweepAgentWindows({ windows: f.inventory, registry: f.readRegistry(), targets: async () => f.targets, alive: () => false,
    close: async () => assert.fail("must preserve navigated window during stalled creator exit"), closeTarget: async () => assert.fail("must preserve navigated target"),
    register: f.registerWindow, unregister: f.unregisterWindow, unregisterPending: f.unregisterPendingWindow });
  await sweep();
  assert.equal(f.readRegistry().every(entry => entry.closing), true);
  assert.equal(f.readRegistry().some(entry => entry.recoveredFromPending), false);
  f.closeRelease(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.readRegistry().some(entry => entry.closing), false);
  await sweep();
  assert.equal(f.readRegistry()[0].recoveredFromPending, true);
});

// Every sweep target must be read after earlier closures settle. Both record
// forms can coexist across bridge processes and must preserve a newly navigated B.
for (const recovered of [false, true]) test(`sweep refreshes targets after closing a sibling seed, recovered=${recovered}`, async t => {
  const f = registry(t), seedB = "about:blank#dia-agent-window-second";
  f.registerPendingWindow(seed, { pid: 123, profileName: "Alpha", seedTargetId: "target-a" });
  f.registerPendingWindow(seedB, { pid: 123, profileName: "Alpha", seedTargetId: "target-b" });
  const inventory = [page("a", seed), page("b", seedB)];
  if (recovered) await windows.resolvePendingWindows(inventory, f.readRegistry(), { register: f.registerWindow, unregisterPending: f.unregisterPendingWindow });
  let targets = [{ targetId: "target-a", url: seed }, { targetId: "target-b", url: seedB }];
  const closed = [];
  await windows.sweepAgentWindows({ windows: inventory, registry: f.readRegistry().sort((a, b) => a.seed === seed ? -1 : b.seed === seed ? 1 : 0), targets: async () => targets.map(target => ({ ...target })), alive: () => false, pidGraceMs: 0,
    close: async () => assert.fail("no native closure for recovered windows"), closeTarget: async id => {
      closed.push(id);
      assert.equal(id, "target-a", "B has navigated while A's close was pending");
      targets = [{ targetId: "target-b", url: "https://bank.test/" }];
      inventory[1].profiles[0].tabs[0].url = "https://bank.test/";
      return { success: true };
    }, register: f.registerWindow, unregister: f.unregisterWindow, unregisterPending: f.unregisterPendingWindow });
  assert.deepEqual(closed, ["target-a"]);
  assert.equal(f.readRegistry().some(entry => entry.windowId === "b" && entry.recoveredFromPending), true);
});

test("shutdown refreshes ownership restored and promoted during inventory await", async t => {
  const f = bridge(t), url = "https://bank.test/";
  const createdAt = new Date().toISOString();
  f.registerWindow("bank", { profileName: "Alpha", createdAt });
  f.seed = seed; f.holdRead = true; f.inventory.unshift(page("bank", url)); f.targets.push({ targetId: "target", url });
  const shuttingDown = f.closeOwnWindows(); await f.reached;
  f.registerPendingWindow(seed, { seedTargetId: "target", profileName: "Alpha", createdAt });
  await windows.resolvePendingWindows(f.inventory, f.readRegistry(), { targets: async () => f.targets, register: f.registerWindow, unregisterPending: f.unregisterPendingWindow });
  f.holdRead = false; f.release(); await shuttingDown;
  assert.deepEqual(f.closedWindows, []); assert.deepEqual(f.closedTargets, []);
  assert.equal(f.readRegistry()[0].recoveredFromPending, true);
});

for (const promoted of [false, true]) test(`ordinary sweep refreshes ownership changed during a sibling close, promoted=${promoted}`, async t => {
  const f = registry(t), inventory = [page("a", "https://task.test/"), page("b", "https://bank.test/")];
  f.registerWindow("a", { pid: 123, profileName: "Alpha" }); f.registerWindow("b", { pid: 123, profileName: "Alpha" });
  const closed = [];
  await windows.sweepAgentWindows({ windows: inventory, registry: f.readRegistry(), alive: () => false, pidGraceMs: 0,
    refreshRegistry: f.readRegistry, unregister: f.unregisterWindow, close: async id => {
      closed.push(id);
      if (id === "a") {
        f.registerPendingWindow(seed, { pid: 123, seedTargetId: "target", profileName: "Alpha" });
        if (promoted) await windows.resolvePendingWindows([inventory[1]], f.readRegistry(), { targets: async () => [{ targetId: "target", url: "https://bank.test/" }], register: f.registerWindow, unregisterPending: f.unregisterPendingWindow });
      }
    } });
  assert.deepEqual(closed, ["a"]);
  assert.equal(f.readRegistry().some(entry => entry.windowId === "b"), true);
});

for (const recovered of [false, true]) test(`a tab opened during a sibling close retains window ownership, recovered=${recovered}`, async t => {
  const f = registry(t), seedB = "about:blank#dia-agent-window-second";
  f.registerPendingWindow(seed, { pid: 123, profileName: "Alpha", seedTargetId: "target-a" });
  f.registerPendingWindow(seedB, { pid: 123, profileName: "Alpha", seedTargetId: "target-b" });
  const initial = [page("a", seed), page("b", seedB)];
  let current = structuredClone(initial);
  if (recovered) await windows.resolvePendingWindows(initial, f.readRegistry(), { register: f.registerWindow, unregisterPending: f.unregisterPendingWindow });
  let targets = [{ targetId: "target-a", url: seed }, { targetId: "target-b", url: seedB }];
  const closed = [];
  await windows.sweepAgentWindows({ windows: initial, registry: f.readRegistry().sort((a, b) => a.seed === seed ? -1 : b.seed === seed ? 1 : 0),
    targets: async () => targets.map(target => ({ ...target })), readWindows: async () => current, alive: () => false, pidGraceMs: 0,
    close: async () => assert.fail("no native close"), closeTarget: async id => {
      closed.push(id); targets = targets.filter(target => target.targetId !== id);
      if (id === "target-a") {
        current = current.filter(window => window.id !== "a");
        current[0].profiles[0].tabs.push({ id: "live", url: "https://bank.test/" });
      } else current[0].profiles[0].tabs = current[0].profiles[0].tabs.filter(tab => tab.url !== seedB);
      return { success: true };
    }, register: f.registerWindow, unregister: f.unregisterWindow, unregisterPending: f.unregisterPendingWindow });
  assert.deepEqual(closed, ["target-a", "target-b"]);
  assert.equal(f.readRegistry().some(entry => entry.windowId === "b" && entry.recoveredFromPending), true);
  assert.equal(windows.classifyWindows(current, f.readRegistry(), { alive: () => false })[0].owner, "orphaned_agent");
  assert.equal(windows.mainWindowId(current, f.readRegistry()), null);
});

test("pending expiry uses fresh inventory after a sibling close", async t => {
  const f = registry(t), seedB = "about:blank#dia-agent-window-second";
  const first = f.registerPendingWindow(seed, { pid: 123, profileName: "lima", seedTargetId: "target-a" });
  const second = f.registerPendingWindow(seedB, { pid: 123, profileName: "Alpha", createdAt: "2026-01-01T00:00:00Z" });
  const initial = [page("a", seed, "lima")]; let current = initial, targets = [{ targetId: "target-a", url: seed }];
  await windows.sweepAgentWindows({ windows: initial, registry: [first, second], targets: async () => targets, readWindows: async () => current, alive: () => false,
    close: async () => assert.fail("no native close"), closeTarget: async () => { current = [page("bank", "https://bank.test/")]; targets = [{ targetId: "unknown-b", url: "https://bank.test/" }]; return { success: true }; },
    register: f.registerWindow, unregister: f.unregisterWindow, unregisterPending: f.unregisterPendingWindow });
  assert.equal(f.readRegistry().some(entry => entry.pending && entry.seed === seedB), true);
  assert.equal(windows.classifyWindows(current, f.readRegistry())[0].owner, "unknown");
});

for (const recovered of [false, true]) test(`forgetting vanished ownership requires fresh inventory, recovered=${recovered}`, async t => {
  const f = registry(t);
  f.registerWindow("bank", { pid: 123, profileName: "Alpha", recoveredFromPending: recovered, seed, seedTargetId: "target" });
  const current = [page("bank", "https://bank.test/")];
  await windows.sweepAgentWindows({ windows: [], registry: f.readRegistry(), readWindows: async () => current, alive: () => false,
    close: async () => assert.fail("must not close unseen window"), unregister: f.unregisterWindow });
  assert.equal(f.readRegistry()[0].windowId, "bank");
  assert.equal(windows.classifyWindows(current, f.readRegistry(), { alive: () => false })[0].owner, "orphaned_agent");
});

test("creation cleanup retains pending ownership when a live tab survives seed closure", async t => {
  const f = bridge(t); f.failAfterCreate = true; f.liveTabOnSeedClose = true;
  const result = await f.run("dia_window_create", { profileName: "Alpha" });
  assert.match(result.error, /cleanup failed.*seedTargetId=seed-target/);
  assert.match(result.error, /recorded as an agent window \(pending\)/);
  assert.doesNotMatch(result.error, /agent window closed/);
  assert.equal(f.readRegistry().some(entry => entry.pending), true);
  const listing = await f.run("dia_windows");
  assert.equal(listing.windows[0].owner, "unknown"); assert.equal(listing.mainWindowId, null);
  assert.equal(listing.pendingAgentWindows.length, 1);
});

// Failure phase matrix: only explicit transport proof permits removing pending
// ownership. Error text/codes also occur after a send and cannot prove absence.
for (const tool of ["dia_window_create", "dia_tab_create"]) {
  for (const phase of ["discovery ECONNREFUSED", "opening timeout", "socket closed before send"]) test(`${tool}: ${phase} clears pending without masking the existing owner window`, async t => {
    const f = bridge(t);
    f.beforeCreateError = new CdpCommandNotSentError("Target.createTarget", new Error(phase));
    const result = await f.run(tool, { profileName: "Alpha", target: "agent" });
    assert.match(result.error, /Target.createTarget was not sent/);
    assert.doesNotMatch(result.error, /recorded as an agent window|agent window closed/);
    assert.equal(f.creates, 1); assert.equal(f.inventory.length, 1); assert.equal(f.seed, undefined);
    assert.deepEqual(f.readRegistry(), []); assert.deepEqual(f.closedTargets, []); assert.deepEqual(f.closedWindows, []);
    await windows.sweepAgentWindows({ windows: f.inventory, registry: f.readRegistry(), now: Date.now() + 24 * 60 * 60_000, alive: () => false,
      close: async () => assert.fail("no agent window exists"), register: f.registerWindow, unregister: f.unregisterWindow, unregisterPending: f.unregisterPendingWindow });
    const listing = await f.run("dia_windows");
    assert.equal(listing.mainWindowId, "user"); assert.equal(listing.windows[0].owner, "user"); assert.deepEqual(listing.pendingAgentWindows, []);
    assert.equal((await f.run("dia_profile_focus", { profileName: "Alpha" })).windowId, "user");
    assert.equal((await f.run("dia_tab_create", { profileName: "Alpha", target: "main", url: "about:blank" })).windowId, "user");
    assert.deepEqual(f.mainIds, ["user", "user"]); assert.equal(f.creates, 1);
  });
}

for (const message of ["ECONNREFUSED", "ECONNRESET", "Target.createTarget timed out", "CDP response lost"]) test(`ambiguous create outcome retains pending even with connection-like text: ${message}`, async t => {
  const f = bridge(t); f.rejectCreate = Object.assign(new Error(message), { code: message });
  const result = await f.run("dia_window_create", { profileName: "Alpha" });
  assert.match(result.error, /recorded as an agent window \(pending\)/);
  assert.equal(f.readRegistry()[0].pending, true);
  const listing = await f.run("dia_windows");
  assert.equal(listing.windows[0].owner, "this_session"); assert.equal(listing.mainWindowId, "user");
  assert.equal(f.creates, 1);
});

for (const notSent of [true, false]) test(`late creation failure after outer deadline retains pending=${!notSent}`, async t => {
  const f = bridge(t, { toolTimeoutMs: 100 }); f.holdBeforeCreate = true;
  f.beforeCreateError = notSent ? new CdpCommandNotSentError("Target.createTarget", new Error("ECONNREFUSED")) : new Error("ECONNREFUSED after possible send");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = f.run("dia_window_create", { profileName: "Alpha" });
  await f.reached; t.mock.timers.tick(101);
  assert.match((await running).error, /timed out/);
  assert.equal(f.readRegistry()[0].pending, true, "keep ownership until the original creation outcome is known");
  assert.equal(f.readRegistry()[0].reason, null, "a create still waiting for its response has not given up");
  f.release(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.readRegistry().length, notSent ? 0 : 1);
  const listing = await f.run("dia_windows");
  assert.equal(listing.mainWindowId, notSent ? "user" : null);
  assert.equal(listing.windows[0].owner, notSent ? "user" : "unknown");
  assert.equal(f.creates, 1); assert.equal(f.seed, undefined); assert.equal(f.tabs, 0);
});

for (const tool of ['dia_windows', 'dia_profiles']) test(`${tool} never promotes ownership from hot cached URLs`, async t => {
  const f = bridge(t, { hotMs: 2000 });
  await f.run(tool);
  f.registerPendingWindow(seed, { profileName: 'Alpha', seedTargetId: 'target' });
  f.targets = [{ type: 'page', targetId: 'target', url: 'https://owner.test/' }];
  f.failRead = true;
  const result = await f.run(tool);
  assert.equal(result.error, undefined); assert.equal(result.inventory, undefined);
  assert.equal(f.readRegistry()[0].pending, true);
  assert.equal(result.windows[0].owner, 'unknown');
});

// In-flight records belong to the process that wrote them. A later turn of the
// same conversation (same PILL_THREAD_ID, new process) is never locked out by
// a dead turn's unresolved creation or close, and its own sweeps settle them.
const DEAD_PID = 2147483646;
function sameThread(t) {
  const saved = { DIA_OWNER_ID: process.env.DIA_OWNER_ID, PILL_THREAD_ID: process.env.PILL_THREAD_ID };
  delete process.env.DIA_OWNER_ID; process.env.PILL_THREAD_ID = "thr_A";
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
}

for (const [label, ageMs] of [["within its expiry", 60_000], ["past its expiry", 31 * 60_000]]) {
  test(`a dead earlier turn's unresolved pending creation (${label}) never blocks the next turn's create`, async t => {
    sameThread(t);
    const f = bridge(t), stale = "about:blank#dia-agent-window-stale";
    f.registerPendingWindow(stale, { pid: DEAD_PID, logicalOwner: "thr_A", profileName: "Alpha", createdAt: new Date(Date.now() - ageMs).toISOString() });
    assert.equal(f.readRegistry()[0].logicalOwner, "thr_A");
    const result = await f.run("dia_window_create", { profileName: "Alpha" });
    assert.equal(result.error, undefined, result.error);
    assert.equal(result.windowId, "agent");
    const left = f.readRegistry().filter(entry => entry.pending && entry.seed === stale);
    assert.equal(left.length, ageMs > 30 * 60_000 ? 0 : 1, ageMs > 30 * 60_000 ? "expired by this turn's sweep" : "kept until it expires");
  });
}

test("a dead earlier turn's closing marker never blocks the next turn's create, which reconciles it", async t => {
  sameThread(t);
  const f = bridge(t);
  f.registerWindow("old", { pid: DEAD_PID, logicalOwner: "thr_A", profileName: "Alpha", closing: true, createdAt: new Date(Date.now() - 60_000).toISOString() });
  assert.equal(f.readRegistry()[0].closing, true);
  const result = await f.run("dia_window_create", { profileName: "Alpha" });
  assert.equal(result.error, undefined, result.error);
  assert.equal(f.readRegistry().some(entry => entry.windowId === "old"), false, "the dead close was reconciled: no window, no target left");
});

test("the next turn may take over a dead turn's pending record through dia_window_close", async t => {
  sameThread(t);
  const f = bridge(t), stale = "about:blank#dia-agent-window-stale";
  f.registerPendingWindow(stale, { pid: DEAD_PID, logicalOwner: "thr_A", profileName: "Alpha", seedTargetId: "stale-target", createdAt: new Date(Date.now() - 60_000).toISOString() });
  const result = await f.run("dia_window_close", { windowId: "pending-stale" });
  assert.doesNotMatch(result.error || "", /belongs to another session/);
  // Another conversation still may not.
  process.env.PILL_THREAD_ID = "thr_B";
  f.registerPendingWindow("about:blank#dia-agent-window-other", { pid: DEAD_PID, logicalOwner: "thr_A", profileName: "Alpha", seedTargetId: "other-target", createdAt: new Date(Date.now() - 60_000).toISOString() });
  assert.match((await f.run("dia_window_close", { windowId: "pending-other" })).error, /belongs to another session/);
});

test("a takeover stamps its cleanup markers with the live process, so a concurrent sweep never sees them as abandoned", async t => {
  sameThread(t);
  const f = bridge(t), stale = "about:blank#dia-agent-window-stale";
  // The dead turn's seed tab is gone and left one empty window behind: recovery closes it.
  f.inventory = [{ id: "orphan", name: "orphan", activeProfile: "Alpha", profiles: [{ name: "Alpha", tabs: [] }] }, ...f.inventory];
  f.registerPendingWindow(stale, { pid: DEAD_PID, logicalOwner: "thr_A", profileName: "Alpha", seedTargetId: "stale-target", createdAt: new Date(Date.now() - 60_000).toISOString(),
    beforeWindowIds: ["user"], beforeTabsByWindow: [{ id: "user", tabIds: ["user-tab"] }], beforeTargetIds: [] });
  // Snapshot the registry at the native close, while the markers are published.
  let snapshot;
  f.closedWindows.push = (...ids) => { snapshot ??= f.readRegistry(); return Array.prototype.push.apply(f.closedWindows, ids); };
  const result = await f.run("dia_window_close", { windowId: "pending-stale" });
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.state, "closed");
  const markers = snapshot.filter(entry => entry.pending ? entry.seed === stale : entry.windowId === "orphan");
  assert.equal(markers.length, 2, "the pending record and the window claim");
  for (const marker of markers) {
    assert.equal(marker.closing, true);
    assert.equal(marker.pid, process.pid, "stamped with the taking-over process, not the dead creator");
    assert.equal(marker.logicalOwner, "thr_A");
    assert.equal(entryAlive(marker, { dir: f.dir }), true, "alive for a concurrent sweep");
  }
  assert.deepEqual([...f.closedWindows], ["orphan"]);
  assert.equal(f.readRegistry().some(entry => entry.windowId === "orphan" || (entry.pending && entry.seed === stale)), false);
});
