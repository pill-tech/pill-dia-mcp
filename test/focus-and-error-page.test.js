// dia_tab_focus / dia_profile_focus report focused:true only when macOS says Dia
// is the frontmost app, and dia_page_state reports the address a failed load
// tried to reach instead of Chromium's chrome-error:// document.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";

// Guard before importing dia.js so a missing injection cannot reach real macOS.
const forbidNative = () => assert.fail("native subprocess forbidden in focus tests");
const guardedExecFile = mock.fn(forbidNative);
guardedExecFile[promisify.custom] = forbidNative;
childProcess.execFile = guardedExecFile;
syncBuiltinESMExports();
const { activateDiaApp, closeDiaTab, executeDiaJavascript, focusDiaTab, focusDiaProfile, verifyDiaFocus, OPEN_ACTIVATE_TIMEOUT_MS, FOCUS_VERIFY_TIMEOUT_MS, FOCUS_RETRY_AFTER_POLLS, FOCUS_RETRY_GRACE_MS, FOCUS_RAISE_ATTEMPTS } = await import("../src/dia.js");
const { inventoryCall } = await import("../src/inventory-context.js");
const { SCRIPT_STEPS } = await import("../src/osascript-metadata.js");
const { createBridge } = await import("../src/server.js");
const { createInventoryReader } = await import("../src/inventory.js");

const DIA = { name: "Dia", bundleId: "company.thebrowser.dia", pid: 4242 };
const CHROME = { name: "Google Chrome", bundleId: "com.google.Chrome", pid: 77 };

// A fake clock: sleep advances it, so polling never waits for real time.
function clock() {
  let time = 1_000;
  const sleeps = [];
  return { now: () => time, sleep: async ms => { sleeps.push(ms); time += ms; }, sleeps };
}
function fronts(...apps) {
  const reads = [];
  return { reads, frontmost: async () => { const app = apps.length > 1 ? apps.shift() : apps[0]; reads.push(app); if (app instanceof Error) throw app; return app; } };
}

test("verifyDiaFocus: Dia already in front is focused with one read, no activation and no wait", async () => {
  const c = clock(), f = fronts(DIA), activate = mock.fn(async () => {});
  const result = await verifyDiaFocus({ windowId: "w1", windowIndex: 1, tabActive: true, diaPid: 4242 }, { frontmost: f.frontmost, activate, ...c });
  assert.deepEqual(result, { windowId: "w1", focused: true, appFrontmost: true, windowFrontmost: true, tabActive: true, frontmostApp: { name: "Dia", bundleId: "company.thebrowser.dia" } });
  assert.equal(f.reads.length, 1); assert.equal(activate.mock.callCount(), 0); assert.deepEqual(c.sleeps, []);
});

test("verifyDiaFocus: another app staying in front is never focused; one activation retry, bounded polling", async () => {
  const c = clock(), f = fronts(CHROME), activate = mock.fn(async () => {});
  const result = await verifyDiaFocus({ windowId: "w1", windowIndex: 1, tabActive: true, diaPid: 4242 }, { frontmost: f.frontmost, activate, ...c });
  assert.equal(result.focused, false);
  assert.equal(result.appFrontmost, false); assert.equal(result.windowFrontmost, false);
  assert.deepEqual(result.frontmostApp, { name: "Google Chrome", bundleId: "com.google.Chrome" });
  assert.match(result.warning, /Google Chrome is still the frontmost app/);
  assert.match(result.warning, /Do not send desktop keystrokes or clicks/);
  assert.deepEqual(activate.mock.calls.map(call => call.arguments), [[4242]]);
  assert.equal(c.sleeps.reduce((a, b) => a + b, 0), FOCUS_VERIFY_TIMEOUT_MS, "polls up to the timeout");
  assert.ok(c.sleeps.every(ms => ms === 50));
  assert.equal(f.reads.length, FOCUS_VERIFY_TIMEOUT_MS / 50 + 1);
});

test("verifyDiaFocus: the activation retry bringing Dia forward ends the poll as focused", async () => {
  const c = clock(), f = fronts(CHROME, CHROME, CHROME, DIA), activate = mock.fn(async () => {});
  const result = await verifyDiaFocus({ windowId: "w1", windowIndex: 1, tabActive: true, diaPid: 4242 }, { frontmost: f.frontmost, activate, ...c });
  assert.equal(result.focused, true); assert.equal(result.warning, undefined);
  assert.equal(activate.mock.callCount(), 1); assert.equal(f.reads.length, 4); assert.deepEqual(c.sleeps, [50, 50, 50]);
});

test("verifyDiaFocus: Dia settling on the first or second poll needs no activation retry", async () => {
  assert.equal(FOCUS_RETRY_AFTER_POLLS, 2);
  for (const sequence of [[CHROME, DIA], [CHROME, CHROME, DIA]]) {
    const c = clock(), f = fronts(...sequence), activate = mock.fn(async () => {});
    const result = await verifyDiaFocus({ windowId: "w1", windowIndex: 1, tabActive: true, diaPid: 4242 }, { frontmost: f.frontmost, activate, ...c });
    assert.equal(result.focused, true);
    assert.equal(activate.mock.callCount(), 0, `settled after ${sequence.length - 1} poll(s) without a retry`);
    assert.equal(f.reads.length, sequence.length); assert.deepEqual(c.sleeps, sequence.slice(1).map(() => 50));
  }
});

test("verifyDiaFocus: two missed polls trigger the single retry, before the deadline only", async () => {
  const c = clock(), order = [];
  const f = fronts(CHROME, CHROME, CHROME, CHROME, DIA);
  const frontmost = async () => { order.push("read"); return f.frontmost(); };
  const activate = mock.fn(async () => { order.push("activate"); });
  const result = await verifyDiaFocus({ windowIndex: 1, diaPid: 4242 }, { frontmost, activate, ...c });
  assert.equal(result.focused, true);
  assert.deepEqual(order, ["read", "read", "read", "activate", "read", "read"], "the retry follows the second missed poll, once");
  // A deadline reached before two polls end means no retry at all: nothing would read its result.
  const short = mock.fn(async () => {});
  await verifyDiaFocus({ windowIndex: 1, diaPid: 4242 }, { frontmost: fronts(CHROME).frontmost, activate: short, ...clock(), timeoutMs: 100 });
  assert.equal(short.mock.callCount(), 0);
});

test("verifyDiaFocus: slow frontmost reads still get the activation retry once the same wait has passed in time", async () => {
  // Each read takes 275 ms (the JXA fallback under load), so the wait for two
  // polls has passed in time before a single poll has been counted.
  const c = clock(), order = [];
  let activated = false;
  const frontmost = async () => { order.push("read"); c.sleep(275); c.sleeps.pop(); return activated ? DIA : CHROME; };
  const activate = mock.fn(async pid => { order.push("activate"); assert.equal(pid, 4242); activated = true; });
  const result = await verifyDiaFocus({ windowIndex: 1, diaPid: 4242 }, { frontmost, activate, ...c });
  assert.equal(result.focused, true);
  assert.deepEqual(order, ["read", "activate", "read"]);
  assert.deepEqual(c.sleeps, [50]);
  // Still a single retry when Dia never comes forward.
  const c2 = clock(), never = mock.fn(async () => {});
  const missed = await verifyDiaFocus({ windowIndex: 1, diaPid: 4242 }, { frontmost: async () => { c2.sleep(275); c2.sleeps.pop(); return CHROME; }, activate: never, ...c2 });
  assert.equal(missed.focused, false); assert.equal(never.mock.callCount(), 1);
  // A first read that already passes the deadline leaves no time for a retry.
  const c3 = clock(), late = mock.fn(async () => {});
  await verifyDiaFocus({ windowIndex: 1, diaPid: 4242 }, { frontmost: async () => { c3.sleep(FOCUS_VERIFY_TIMEOUT_MS + 100); c3.sleeps.pop(); return CHROME; }, activate: late, ...c3 });
  assert.equal(late.mock.callCount(), 0);
});

test("verifyDiaFocus: an activation retry that used up the timeout still gets its polls", async () => {
  const native = { windowId: "w1", windowIndex: 1, tabActive: true, diaPid: 4242 };
  // open takes 2 s, then macOS another 270 ms to switch apps.
  const slow = async (landsAfter, outcome = { activated: true, method: "open" }, readMs = 0) => {
    const c = clock(); let sentAt = null, after = 0;
    const activate = mock.fn(async () => { await c.sleep(2_000); c.sleeps.pop(); sentAt = c.now(); return outcome; });
    const frontmost = async () => { if (sentAt !== null) after++; const app = sentAt !== null && c.now() - sentAt >= landsAfter ? DIA : CHROME; if (readMs) { await c.sleep(readMs); c.sleeps.pop(); } return app; };
    const result = await verifyDiaFocus(native, { frontmost, activate, ...c });
    assert.equal(activate.mock.callCount(), 1); return { result, after, waited: c.now() - sentAt };
  };
  assert.equal((await slow(270)).result.focused, true);
  // Bounded when Dia never comes forward.
  const never = await slow(Infinity); assert.equal(never.result.focused, false); assert.equal(never.waited, FOCUS_RETRY_GRACE_MS);
  // Reads slower than the grace period still get a second one.
  const reads = await slow(300, undefined, 275); assert.equal(reads.result.focused, true); assert.equal(reads.after, 2);
  // Nothing was sent to a Dia that is gone, so nothing is waited for.
  assert.equal((await slow(Infinity, { activated: false, skipped: "not_running" })).after, 1);
});

test("verifyDiaFocus reports how the activation retry went, once", async () => {
  const native = { windowId: "w1", windowIndex: 1, tabActive: true, diaPid: 4242, diaWasFrontmost: true };
  const retries = async (activate, apps = [CHROME], state = native, options = {}) => { const seen = []; await verifyDiaFocus(state, { frontmost: fronts(...apps).frontmost, activate, onRetry: retry => seen.push(retry), ...clock(), ...options }); return seen; };
  const through = options => pid => activateDiaApp(pid, { execute: async () => ({}), alive: () => true, ...options });
  assert.deepEqual(await retries(through()), ["open"]);
  assert.deepEqual(await retries(through({ alive: () => false })), ["not_running"]);
  for (const fallback of [async () => ({ activated: true }), async () => ({ activated: false }), async () => { throw new Error("AppKit failed"); }]) {
    assert.deepEqual(await retries(through({ execute: async () => { throw new Error("open failed"); }, fallback })), ["fallback"]);
  }
  assert.deepEqual(await retries(through(), [DIA]), ["none"]); assert.deepEqual(await retries(through(), [CHROME, DIA]), ["none"]);
  assert.deepEqual(await retries(through(), [CHROME], { ...native, diaPid: null }), ["none"]);
  assert.deepEqual(await retries(null), ["none"]);
  // A focus cancelled during the retry does not know how it went.
  const controller = new AbortController(), seen = [];
  await assert.rejects(inventoryCall.run({ signal: controller.signal }, () => verifyDiaFocus(native, { frontmost: fronts(CHROME).frontmost, onRetry: retry => seen.push(retry), ...clock(),
    activate: async () => { controller.abort(new Error("cancelled")); return new Promise(() => {}); } })), /cancelled/);
  assert.deepEqual(seen, []);
});

test("verifyDiaFocus: an activation retry that lands 650 ms later is still seen before the deadline", async () => {
  assert.equal(FOCUS_VERIFY_TIMEOUT_MS, 1_500);
  const c = clock();
  let activatedAt = null;
  const activate = mock.fn(async () => { activatedAt = c.now(); });
  const frontmost = async () => activatedAt !== null && c.now() - activatedAt >= 650 ? DIA : CHROME;
  const result = await verifyDiaFocus({ windowId: "w1", windowIndex: 1, tabActive: true, diaPid: 4242 }, { frontmost, activate, ...c });
  assert.equal(result.focused, true); assert.equal(result.warning, undefined);
  assert.equal(activate.mock.callCount(), 1);
  assert.equal(c.sleeps.reduce((a, b) => a + b, 0), 750, "two polls before the retry, then its 650 ms");
});

test("activateDiaApp brings a running Dia forward with open -b, without the fallback", async () => {
  const execute = mock.fn(async () => ({ stdout: "", stderr: "" })), fallback = mock.fn(async () => {}), alive = mock.fn(() => true);
  const controller = new AbortController();
  const result = await inventoryCall.run({ signal: controller.signal }, () => activateDiaApp(4242, { execute, fallback, alive }));
  assert.deepEqual(result, { activated: true, method: "open" });
  assert.deepEqual(alive.mock.calls.map(call => call.arguments), [[4242]]);
  assert.equal(OPEN_ACTIVATE_TIMEOUT_MS, 2_000);
  assert.deepEqual(execute.mock.calls.map(call => call.arguments), [["/usr/bin/open", ["-b", "company.thebrowser.dia"],
    { timeout: OPEN_ACTIVATE_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 64 * 1024, signal: controller.signal }]]);
  assert.equal(fallback.mock.callCount(), 0);
});

test("activateDiaApp never launches a Dia that is not running", async t => {
  const kill = t.mock.method(process, "kill", () => { throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" }); });
  const execute = mock.fn(async () => {}), fallback = mock.fn(async () => {});
  for (const pid of [4242, null, undefined, 0, -1, 1.5, NaN, "4242"]) {
    assert.deepEqual(await activateDiaApp(pid, { execute, fallback }), { activated: false, skipped: "not_running" }, String(pid));
  }
  assert.deepEqual(kill.mock.calls.map(call => call.arguments), [[4242, 0]], "only a real pid is probed, and only with signal 0");
  assert.equal(execute.mock.callCount(), 0); assert.equal(fallback.mock.callCount(), 0);
  // A process this user may not signal is still running; any other error is not proof of one.
  for (const [code, calls] of [["EPERM", 1], ["EINVAL", 0]]) {
    kill.mock.mockImplementation(() => { throw Object.assign(new Error(code), { code }); });
    execute.mock.resetCalls();
    await activateDiaApp(4242, { execute, fallback });
    assert.equal(execute.mock.callCount(), calls, code);
  }
  kill.mock.mockImplementation(() => true);
  assert.deepEqual(await activateDiaApp(4242, { execute, fallback }), { activated: true, method: "open" });
});

test("activateDiaApp falls back to AppKit activation when open fails, but not when the tool was cancelled", async () => {
  const fallback = mock.fn(async () => ({ activated: true })), alive = () => true;
  assert.deepEqual(await activateDiaApp(4242, { execute: async () => { throw new Error("open failed"); }, fallback, alive }), { activated: true });
  assert.deepEqual(fallback.mock.calls.map(call => call.arguments), [[4242]]);
  fallback.mock.resetCalls();
  // Cancelled while open hangs, and open failing because of the cancellation.
  for (const stage of ["hangs", "throws"]) {
    const controller = new AbortController(), cancelled = new Error(`tool cancelled while open ${stage}`);
    const execute = async () => { controller.abort(cancelled); if (stage === "throws") throw new Error("open killed"); return new Promise(() => {}); };
    await assert.rejects(inventoryCall.run({ signal: controller.signal }, () => activateDiaApp(4242, { execute, fallback, alive })), cancelled);
  }
  // Cancelled before it started: nothing runs at all.
  const controller = new AbortController(), execute = mock.fn(async () => {});
  controller.abort(new Error("already cancelled"));
  await assert.rejects(inventoryCall.run({ signal: controller.signal }, () => activateDiaApp(4242, { execute, fallback, alive })), /already cancelled/);
  assert.equal(execute.mock.callCount(), 0); assert.equal(fallback.mock.callCount(), 0);
});

test("verifyDiaFocus: cancelling the tool interrupts an in-flight frontmost read or activation", async () => {
  const hang = () => new Promise(() => {});
  for (const stage of ["frontmost", "activate"]) {
    const controller = new AbortController(), c = clock();
    let started;
    const reached = new Promise(resolve => { started = resolve; });
    const frontmost = stage === "frontmost" ? async () => { started(); return hang(); } : fronts(CHROME).frontmost;
    const activate = async () => { started(); return hang(); };
    const pending = inventoryCall.run({ signal: controller.signal }, () =>
      verifyDiaFocus({ windowIndex: 1, diaPid: 4242 }, { frontmost, activate, ...c }));
    await reached;
    controller.abort(new Error(`tool cancelled during ${stage}`));
    await assert.rejects(pending, new RegExp(`tool cancelled during ${stage}`));
  }
});

test("verifyDiaFocus: no Dia pid means no activation retry; a failing activation still polls", async () => {
  let c = clock(), activate = mock.fn(async () => {});
  await verifyDiaFocus({ windowIndex: 1, diaPid: null }, { frontmost: fronts(CHROME).frontmost, activate, ...c, timeoutMs: 100 });
  assert.equal(activate.mock.callCount(), 0);
  c = clock(); activate = mock.fn(async () => { throw new Error("activation refused"); });
  const result = await verifyDiaFocus({ windowIndex: 1, diaPid: 4242 }, { frontmost: fronts(CHROME, CHROME, CHROME, DIA).frontmost, activate, ...c });
  assert.equal(activate.mock.callCount(), 1); assert.equal(result.focused, true);
});

test("verifyDiaFocus: Dia in front but the window or tab did not surface is not focused", async () => {
  const back = await verifyDiaFocus({ windowId: "w2", windowIndex: 2, tabActive: true }, { frontmost: fronts(DIA).frontmost, ...clock() });
  assert.equal(back.appFrontmost, true); assert.equal(back.windowFrontmost, false); assert.equal(back.focused, false);
  assert.match(back.warning, /this window did not become its front window/);
  const tab = await verifyDiaFocus({ windowId: "w1", windowIndex: 1, tabActive: false }, { frontmost: fronts(DIA).frontmost, ...clock() });
  assert.equal(tab.tabActive, false); assert.equal(tab.focused, false);
  assert.match(tab.warning, /this tab did not become the active tab/);
  // A profile focus has no tab to check.
  const profile = await verifyDiaFocus({ windowId: "w1", windowIndex: 1, tabActive: false }, { kind: "profile", frontmost: fronts(DIA).frontmost, ...clock() });
  assert.equal(profile.tabActive, true); assert.equal(profile.focused, true);
  // Unknown window index or tab state falls back to the app check.
  const unknown = await verifyDiaFocus({ windowId: null, windowIndex: null, tabActive: null }, { frontmost: fronts(DIA).frontmost, ...clock() });
  assert.equal(unknown.windowFrontmost, true); assert.equal(unknown.tabActive, true); assert.equal(unknown.focused, true);
});

test("verifyDiaFocus: an unreadable frontmost app is never focused", async () => {
  const c = clock();
  const result = await verifyDiaFocus({ windowIndex: 1, diaPid: 4242 }, { frontmost: fronts(new Error("lsappinfo failed")).frontmost, activate: async () => {}, ...c });
  assert.equal(result.focused, false); assert.equal(result.frontmostApp, null);
  assert.match(result.warning, /Could not confirm that Dia is the frontmost app/);
});

// $.NSWorkspace with bundleId as the frontmost app; null: the read throws.
function workspace(bundleId) {
  return { get sharedWorkspace() { if (bundleId === null) throw new Error("NSWorkspace unavailable"); return { frontmostApplication: { bundleIdentifier: bundleId } }; } };
}

// A JXA stand-in for one Dia window with one profile and two tabs. Each run gets
// fresh globals, like each osascript process: a focus and its recheck both
// declare const Dia.
// frontmostBefore: the bundle id NSWorkspace reports as frontmost before the
// focus script activates Dia; null makes that read fail.
function jxaFixture({ objc = true, activateFn = true, windowIndex = 2, activeTabAfterFocus = true, focusTakes = () => activeTabAfterFocus, activeTabReadable = () => true, indexReadable = () => true, listed = () => true, frontmostBefore = DIA.bundleId } = {}) {
  const calls = [];
  let index = windowIndex, active = "t1";
  const tabs = ["t1", "t2"].map(id => ({ id: () => id, focus: () => { calls.push(["focus", id]); if (focusTakes()) active = id; } }));
  const profile = { name: () => "Alpha", tabs: () => tabs, focus: () => calls.push(["profileFocus"]) };
  const window = { id: () => "win-1", profiles: () => [profile], activeTab: () => { if (!activeTabReadable()) throw Object.assign(new Error("AppleEvent timed out."), { errorNumber: -1712 }); return tabs.find(tab => tab.id() === active); } };
  Object.defineProperty(window, "index", {
    get: () => Object.assign(() => { if (!indexReadable()) throw new Error("Can't get index."); return index; }, {}),
    set: value => { calls.push(["index", value]); index = value; }
  });
  const windows = Object.assign(() => listed() ? [window] : [], { profiles: { tabs: { id: () => [[tabs.map(tab => tab.id())]] } }, 0: window });
  windows[0].profiles[0] = profile;
  const Dia = { windows };
  if (activateFn) Dia.activate = () => calls.push(["activate"]);
  const app = { isNil: () => false, processIdentifier: 4242, activateWithOptions: option => { calls.push(["appKit", option]); return true; } };
  const context = {
    Application: bundleId => { assert.equal(bundleId, "company.thebrowser.dia"); return Dia; },
    console: { log: () => {} }
  };
  if (objc) {
    context.ObjC = { import: name => calls.push(["import", name]), unwrap: value => value };
    context.$ = { NSWorkspace: workspace(frontmostBefore), NSApplicationActivateIgnoringOtherApps: 2, NSRunningApplication: { runningApplicationsWithBundleIdentifier: id => {
      calls.push(["lookup", id]); return { count: 1, objectAtIndex: () => app };
    } } };
  }
  // The lookup indexes Dia.windows[w].profiles[p].tabs[t] after the bulk read.
  window.profiles[0] = Object.assign(profile, { tabs: Object.assign(() => tabs, { 0: tabs[0], 1: tabs[1] }) });
  return { calls, run: async source => JSON.parse(runInNewContext(source, { ...context })) };
}

test("focusDiaTab raises the window, activates Dia through its dictionary and AppKit, and verifies", async () => {
  const j = jxaFixture();
  const result = await focusDiaTab("t2", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() });
  assert.deepEqual(result, { tabId: "t2", profile: "Alpha", windowId: "win-1", focused: true, appFrontmost: true, windowFrontmost: true, tabActive: true,
    frontmostApp: { name: "Dia", bundleId: "company.thebrowser.dia" } });
  // The front app is sampled before focus(), which brings Dia forward by itself.
  assert.deepEqual(j.calls, [["import", "AppKit"], ["focus", "t2"], ["index", 1], ["activate"], ["lookup", "company.thebrowser.dia"], ["appKit", 2]]);
});

test("focusDiaTab passes Dia's pid for the retry and reports an unsurfaced tab", async () => {
  const j = jxaFixture({ activeTabAfterFocus: false });
  const activate = mock.fn(async () => {});
  const result = await focusDiaTab("t2", { run: j.run, frontmost: fronts(CHROME, CHROME, CHROME, DIA).frontmost, activate, ...clock() });
  assert.deepEqual(activate.mock.calls.map(call => call.arguments), [[4242]]);
  assert.equal(result.appFrontmost, true); assert.equal(result.tabActive, false); assert.equal(result.focused, false);
});

test("focusDiaTab without ObjC or Dia.activate still focuses and verifies", async () => {
  const j = jxaFixture({ objc: false, activateFn: false, windowIndex: 1 });
  const result = await focusDiaTab("t1", { run: j.run, frontmost: fronts(CHROME).frontmost, ...clock() });
  assert.deepEqual(j.calls, [["focus", "t1"]], "an already-front window is not reordered");
  assert.equal(result.focused, false); assert.match(result.warning, /Google Chrome/);
});

test("focusDiaProfile activates Dia and returns verified focus for the window", async () => {
  const j = jxaFixture();
  const result = await focusDiaProfile("Alpha", "win-1", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() });
  assert.deepEqual(result, { profile: "Alpha", windowId: "win-1", focused: true, appFrontmost: true, windowFrontmost: true, tabActive: true,
    frontmostApp: { name: "Dia", bundleId: "company.thebrowser.dia" } });
  assert.deepEqual(j.calls.slice(0, 4), [["import", "AppKit"], ["profileFocus"], ["index", 1], ["activate"]]);
  const behind = await focusDiaProfile("Alpha", "win-1", { run: jxaFixture().run, frontmost: fronts(CHROME).frontmost, activate: async () => {}, ...clock() });
  assert.equal(behind.focused, false);
});

// Dia with the user's window in front and an agent window behind it. Every
// specifier resolves when used, like JXA's: Dia.windows[i] (and the profile and
// tab specifiers under it) names whichever window is at index i at that moment,
// so a window raised by focus() moves out from under it. Dia.windows.byId names
// one window wherever it sits. Dia's dictionary makes index read-only.
// raiseOn: { at: "minimized" | "profileName" | "tabId", tab?, window } raises that
// window once, the first time the script reads the named property (for tabId,
// of that tab): a reorder landing mid-script, like an async Genie un-minimize or
// the user clicking a window. at may also be "windowId" (id: the window whose id
// read triggers it) or "focus" (after a tab or profile focus()); close: true
// closes that window instead of raising it. globalBulk false removes Dia's bulk
// tab-id read, so the lookup takes its walk. A window or tab that no longer
// resolves throws JXA's "Invalid index." (errNumber -1719); missingError replaces
// that error, standing in for Dia failing some other way at the same point.
// tabIdReads records every tab id() read as [window id, tab id] apart from calls,
// with [null, null] for a read whose tab no longer resolved. frontmostBefore is
// the app NSWorkspace reports before the focus script activates Dia (null: the
// read throws); idUnreadable lists windows whose id() read throws.
// indexZero stands in for real Dia's read-only window index: index() reads 0 for
// every open window and setting it throws -10006. bulkWindowIds adds Dia's bulk
// Dia.windows.id() read, front to back (without it the order comes from a walk).
// focusActivatesDia: a tab or profile focus() brings Dia in front of other apps,
// as Dia's does, so NSWorkspace reports Dia frontmost from then on.
const invalidIndex = () => Object.assign(new Error("Invalid index."), { errorNumber: -1719 });
function multiWindowFixture({ missingError = invalidIndex, focusRaises = true, indexWritable = false, minimized = false, unminimizeRaises = false, raiseOnMinimizedRead = null, bulkPerWindow = false,
  raiseOn = raiseOnMinimizedRead ? { at: "minimized", window: raiseOnMinimizedRead } : null, globalBulk = true, agentInFront = false, userProfile = "Personal",
  activationRaises = null, frontmostBefore = DIA.bundleId, idUnreadable = [], indexZero = false, bulkWindowIds = false, focusActivatesDia = false } = {}) {
  const calls = [], tabIdReads = [];
  let frontBundle = frontmostBefore;
  const focusedDia = () => { if (focusActivatesDia) frontBundle = DIA.bundleId; };
  const USER = { id: "user-win", profile: userProfile, tabs: ["u1", "u2"], active: "u1", minimized: false };
  const AGENT = { id: "agent-win", profile: "pill.dev", tabs: ["a1", "a2"], active: "a1", minimized };
  let order = agentInFront ? [AGENT, USER] : [USER, AGENT];
  const raise = (win, why) => { calls.push(["raise", win.id, why]); order = [win, ...order.filter(w => w !== win)]; };
  const close = win => { calls.push(["close", win.id]); order = order.filter(w => w !== win); };
  const hook = (at, subject) => {
    const wanted = raiseOn && (raiseOn.tab ?? raiseOn.id);
    if (!raiseOn || raiseOn.at !== at || (wanted && wanted !== subject)) return;
    const target = order.find(w => w.id === raiseOn.window), closing = raiseOn.close; raiseOn = null;
    if (closing) close(target); else raise(target, "concurrent");
  };
  const indexed = (list, at, extra = {}) => new Proxy(Object.assign(list, extra), {
    get: (target, key) => typeof key === "string" && /^\d+$/.test(key) ? at(Number(key)) : Reflect.get(target, key)
  });
  const tabSpec = (resolve, ti) => {
    const tab = () => { const win = resolve(), id = win.tabs[ti]; if (!id) throw missingError(); return { win, id }; };
    return { id: () => { const read = [null, null]; tabIdReads.push(read); const { win, id } = tab(); read[0] = win.id; read[1] = id; hook("tabId", id); return id; },
      title: () => `title ${tab().id}`, url: () => "about:blank",
      close: () => { const { win, id } = tab(); calls.push(["tabClose", win.id, id]); win.tabs = win.tabs.filter(other => other !== id); },
      execute: () => { const { win, id } = tab(); calls.push(["tabExecute", win.id, id]); return 42; },
      focus: () => { const { win, id } = tab(); calls.push(["tabFocus", win.id, id]); win.active = id; focusedDia(); if (focusRaises) raise(win, "focus"); hook("focus"); } };
  };
  const windowSpec = resolveWindow => {
    const resolve = () => { const win = resolveWindow(); if (!win) throw missingError(); return win; };
    const profile = { name: () => { const name = resolve().profile; hook("profileName"); return name; },
      focus: () => { const win = resolve(); calls.push(["profileFocus", win.id, win.profile]); focusedDia(); if (focusRaises) raise(win, "focus"); hook("focus"); },
      tabs: indexed(() => resolve().tabs.map((_, ti) => tabSpec(resolve, ti)), ti => tabSpec(resolve, ti)) };
    const profiles = indexed(() => [profile], pi => pi === 0 ? profile : undefined,
      bulkPerWindow ? { tabs: { id: () => { calls.push(["windowBulkRead", resolve().id]); return [resolve().tabs.slice()]; } } } : {});
    // A function's own name is read-only, so the bulk name read is defined, not assigned.
    if (bulkPerWindow) Object.defineProperty(profiles, "name", { value: () => { calls.push(["windowProfileNames", resolve().id]); return [resolve().profile]; } });
    const spec = { id: () => { const id = resolve().id; if (idUnreadable.includes(id)) throw new Error("Can't get id."); hook("windowId", id); return id; }, activeTab: () => ({ id: () => resolve().active }), profiles };
    Object.defineProperty(spec, "index", { get: () => () => indexZero ? (resolve(), 0) : order.indexOf(resolve()) + 1, set: value => {
      calls.push(["setIndex", resolve().id, value]);
      if (indexZero) throw Object.assign(new Error("Can't set index of window. Access not allowed."), { errorNumber: -10006 });
      if (!indexWritable) throw new Error("Can't set index of window. Access not allowed.");
      if (value === 1) raise(resolve(), "index");
    } });
    // raiseOnMinimizedRead stands in for a reorder that lands between the lookup
    // and focus(): an async Genie un-minimize or the user clicking a window.
    Object.defineProperty(spec, "minimized", { get: () => () => {
      const win = resolve();
      hook("minimized");
      return win.minimized;
    }, set: value => {
      const win = resolve(); calls.push(["minimized", win.id, value]); win.minimized = value; if (!value && unminimizeRaises) raise(win, "unminimize");
    } });
    return spec;
  };
  const positional = i => windowSpec(() => order[i]);
  const windows = indexed(() => order.map((_, i) => positional(i)), positional, {
    byId: id => windowSpec(() => order.find(win => win.id === id)),
    ...(globalBulk ? { profiles: { tabs: { id: () => order.map(win => [win.tabs.slice()]) } } } : {}),
    ...(bulkWindowIds ? { id: () => { calls.push(["windowIds"]); if (order.some(win => idUnreadable.includes(win.id))) throw new Error("Can't get id."); return order.map(win => win.id); } } : {})
  });
  // activationRaises: activating Dia brings that window (Dia's previous front window) forward again.
  const activated = () => { if (activationRaises) raise(order.find(win => win.id === activationRaises), "activate"); };
  const Dia = { windows, activate: () => { calls.push(["activate"]); activated(); } };
  const app = { isNil: () => false, processIdentifier: 4242, activateWithOptions: () => { calls.push(["appKit"]); activated(); return true; } };
  const context = { Application: () => Dia, console: { log: () => {} }, ObjC: { import: () => {}, unwrap: value => value },
    $: { get NSWorkspace() { return workspace(frontBundle); }, NSApplicationActivateIgnoringOtherApps: 2, NSRunningApplication: { runningApplicationsWithBundleIdentifier: () => ({ count: 1, objectAtIndex: () => app }) } } };
  return { calls, tabIdReads, USER, AGENT, order: () => order.map(win => win.id), run: async source => JSON.parse(runInNewContext(source, { ...context })), context,
    raise: id => raise(order.find(win => win.id === id), "later"), setFocusRaises: value => { focusRaises = value; } };
}

for (const variant of [
  { name: "focus() raises the window (Dia's behaviour)", options: { focusRaises: true, indexWritable: false } },
  { name: "focus() leaves the order and index = 1 raises it", options: { focusRaises: false, indexWritable: true } }
]) {
  test(`focusDiaTab on a window behind the user's reports the target window, not the one that slid into its index: ${variant.name}`, async () => {
    const j = multiWindowFixture(variant.options);
    const result = await focusDiaTab("a2", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() });
    assert.deepEqual(result, { tabId: "a2", profile: "pill.dev", windowId: "agent-win", focused: true, appFrontmost: true, windowFrontmost: true, tabActive: true,
      frontmostApp: { name: "Dia", bundleId: "company.thebrowser.dia" } });
    assert.deepEqual(j.order(), ["agent-win", "user-win"]);
    assert.equal(j.USER.active, "u1", "the user's window keeps its tab");
    assert.ok(!j.calls.some(call => call[1] === "user-win"), "nothing touches the user's window");
  });

  test(`focusDiaProfile on a window behind the user's reports the target window and profile: ${variant.name}`, async () => {
    const j = multiWindowFixture(variant.options);
    const result = await focusDiaProfile("pill.dev", "agent-win", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() });
    assert.deepEqual(result, { profile: "pill.dev", windowId: "agent-win", focused: true, appFrontmost: true, windowFrontmost: true, tabActive: true,
      frontmostApp: { name: "Dia", bundleId: "company.thebrowser.dia" } });
    assert.deepEqual(j.order(), ["agent-win", "user-win"]);
    assert.ok(!j.calls.some(call => call[1] === "user-win"), "nothing touches the user's window");
  });
}

test("focus on a window that never comes forward reports it honestly as not focused", async () => {
  for (const focus of [
    j => focusDiaTab("a2", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() }),
    j => focusDiaProfile("pill.dev", "agent-win", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() })
  ]) {
    const j = multiWindowFixture({ focusRaises: false, indexWritable: false });
    const result = await focus(j);
    assert.equal(result.windowId, "agent-win"); assert.equal(result.profile, "pill.dev");
    assert.equal(result.windowFrontmost, false); assert.equal(result.focused, false);
    assert.match(result.warning, /this window did not become its front window/);
    assert.deepEqual(j.order(), ["user-win", "agent-win"]);
  }
});

// Activating Dia can bring Dia's previous front window (the user's) forward over
// a target raised before activation: the raise is redone once Dia is active.
for (const variant of [
  { name: "focus() raises the window (Dia's behaviour)", options: { focusRaises: true, indexWritable: false }, focuses: 2, setIndex: 1 },
  { name: "index = 1 raises the window", options: { focusRaises: false, indexWritable: true }, focuses: 1, setIndex: 2 }
]) {
  for (const action of [
    { name: "focusDiaTab", focus: j => focusDiaTab("a2", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() }), focusCall: "tabFocus" },
    { name: "focusDiaProfile", focus: j => focusDiaProfile("pill.dev", "agent-win", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() }), focusCall: "profileFocus" }
  ]) {
    test(`${action.name} raises the target again after activation brings another Dia window forward: ${variant.name}`, async () => {
      const j = multiWindowFixture({ ...variant.options, activationRaises: "user-win" });
      const result = await action.focus(j);
      assert.equal(result.windowId, "agent-win"); assert.equal(result.profile, "pill.dev");
      assert.equal(result.appFrontmost, true); assert.equal(result.windowFrontmost, true); assert.equal(result.focused, true);
      assert.equal(result.warning, undefined);
      assert.deepEqual(j.order(), ["agent-win", "user-win"]);
      assert.ok(j.calls.some(call => call[0] === "raise" && call[1] === "user-win" && call[2] === "activate"), "activation did reorder the windows");
      // The raise came after activation, on the target window only.
      const lastActivation = j.calls.findLastIndex(call => call[0] === "appKit");
      assert.ok(j.calls.slice(lastActivation + 1).some(call => call[0] === "raise" && call[1] === "agent-win"));
      assert.equal(j.calls.filter(call => call[0] === action.focusCall).length, variant.focuses);
      assert.equal(j.calls.filter(call => call[0] === "setIndex").length, variant.setIndex);
      assert.ok(!j.calls.some(call => ["tabFocus", "profileFocus", "setIndex"].includes(call[0]) && call[1] === "user-win"), "nothing raises the user's window");
      assert.equal(j.USER.active, "u1", "the user's window keeps its tab");
    });
  }
}

test("the post-activation raise is bounded and honest when the target never comes forward", async () => {
  const j = multiWindowFixture({ focusRaises: false, indexWritable: false, activationRaises: "user-win" });
  const result = await focusDiaTab("a2", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() });
  assert.equal(result.appFrontmost, true); assert.equal(result.windowFrontmost, false); assert.equal(result.focused, false);
  assert.match(result.warning, /this window did not become its front window/);
  assert.deepEqual(j.order(), ["user-win", "agent-win"]);
  // One focus, then FOCUS_RAISE_ATTEMPTS re-raises in the focus script and as many in the recheck.
  assert.equal(j.calls.filter(call => call[0] === "tabFocus").length, 1 + 2 * FOCUS_RAISE_ATTEMPTS);
  assert.ok(!j.calls.some(call => ["tabFocus", "setIndex"].includes(call[0]) && call[1] === "user-win"));
});

test("the post-activation raise leaves a window whose order cannot be read alone", async () => {
  const j = jxaFixture({ indexReadable: () => false });
  const result = await focusDiaTab("t2", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() });
  assert.deepEqual(j.calls.filter(call => call[0] === "focus"), [["focus", "t2"]], "no blind re-focus");
  assert.equal(result.appFrontmost, true);
});

test("focus rechecks the window once Dia is in front when activation landed after the focus script read the order", async () => {
  for (const [name, focus, focusCall] of [
    ["tab", (j, frontmost) => focusDiaTab("a2", { run: j.run, frontmost, activate: async () => {}, ...clock() }), "tabFocus"],
    ["profile", (j, frontmost) => focusDiaProfile("pill.dev", "agent-win", { run: j.run, frontmost, activate: async () => {}, ...clock() }), "profileFocus"]
  ]) {
    // The script saw the target at index 1; Dia's activation then landed after it
    // returned and brought the user's window forward again.
    const j = multiWindowFixture({ focusRaises: true });
    const reads = [CHROME, DIA];
    const frontmost = async () => { const app = reads.length > 1 ? reads.shift() : reads[0]; if (app === DIA && j.order()[0] !== "user-win" && !j.calls.some(call => call[2] === "later")) j.raise("user-win"); return app; };
    const result = await focus(j, frontmost);
    assert.equal(result.focused, true, `${name}: the recheck raised the target again`);
    assert.equal(result.windowFrontmost, true);
    assert.deepEqual(j.order(), ["agent-win", "user-win"]);
    assert.equal(j.calls.filter(call => call[0] === focusCall).length, 2);

    // Without the recheck the stale index 1 would read as focused; when the target
    // cannot be raised again it is reported as not in front.
    const k = multiWindowFixture({ focusRaises: true });
    const stuck = [CHROME, DIA];
    const late = async () => { const app = stuck.length > 1 ? stuck.shift() : stuck[0]; if (app === DIA && !k.calls.some(call => call[2] === "later")) { k.raise("user-win"); k.setFocusRaises(false); } return app; };
    const behind = await focus(k, late);
    assert.equal(behind.appFrontmost, true); assert.equal(behind.windowFrontmost, false); assert.equal(behind.focused, false, `${name}: never focused on a stale read`);
    assert.match(behind.warning, /this window did not become its front window/);
    assert.deepEqual(k.order(), ["user-win", "agent-win"]);
    assert.ok(!k.calls.some(call => [focusCall, "setIndex"].includes(call[0]) && call[1] === "user-win"));
  }
});

test("verifyDiaFocus: Dia in front with another Dia window in front rechecks once and trusts only the fresh read", async () => {
  const recheckWith = value => mock.fn(async () => { if (value instanceof Error) throw value; return value; });
  // Raised again: focused, after a fresh frontmost read.
  let recheck = recheckWith({ windowIndex: 1, tabActive: true }), f = fronts(DIA);
  let result = await verifyDiaFocus({ windowId: "w1", windowIndex: 2, tabActive: true, diaPid: 4242 }, { frontmost: f.frontmost, recheck, ...clock() });
  assert.equal(recheck.mock.callCount(), 1); assert.equal(f.reads.length, 2);
  assert.deepEqual(result, { windowId: "w1", focused: true, appFrontmost: true, windowFrontmost: true, tabActive: true, frontmostApp: { name: "Dia", bundleId: "company.thebrowser.dia" } });
  // Still behind, unreadable, or a failed recheck: appFrontmost true, windowFrontmost false.
  for (const answer of [{ windowIndex: 2, tabActive: true }, { windowIndex: null, tabActive: true }, { tabActive: true }, null, new Error("osascript failed")]) {
    recheck = recheckWith(answer);
    result = await verifyDiaFocus({ windowId: "w1", windowIndex: 2, tabActive: true }, { frontmost: fronts(DIA).frontmost, recheck, ...clock() });
    assert.equal(recheck.mock.callCount(), 1);
    assert.equal(result.appFrontmost, true); assert.equal(result.windowFrontmost, false); assert.equal(result.focused, false, JSON.stringify(answer));
    assert.match(result.warning, /this window did not become its front window/);
  }
  // The recheck's tab read counts too.
  result = await verifyDiaFocus({ windowId: "w1", windowIndex: 2, tabActive: true }, { frontmost: fronts(DIA).frontmost, recheck: recheckWith({ windowIndex: 1, tabActive: false }), ...clock() });
  assert.equal(result.windowFrontmost, true); assert.equal(result.tabActive, false); assert.equal(result.focused, false);
  // Dia losing the front during the recheck is not focused.
  result = await verifyDiaFocus({ windowId: "w1", windowIndex: 2, tabActive: true }, { frontmost: fronts(DIA, CHROME).frontmost, recheck: recheckWith({ windowIndex: 1, tabActive: true }), ...clock() });
  assert.equal(result.appFrontmost, false); assert.equal(result.focused, false); assert.match(result.warning, /Google Chrome/);
});

test("verifyDiaFocus: the recheck runs only when Dia is in front and the window read may be stale", async () => {
  const cases = [
    // A fresh index 1 read with Dia already in front, before and after the focus script, needs no second script.
    { native: { windowId: "w1", windowIndex: 1, tabActive: true, diaWasFrontmost: true }, apps: [DIA], calls: 0, focused: true },
    // Dia in front at the first read, but the script itself activated Dia (or
    // could not tell): that activation may land after its index 1 read.
    { native: { windowId: "w1", windowIndex: 1, tabActive: true, diaWasFrontmost: false }, apps: [DIA], calls: 1, focused: true },
    { native: { windowId: "w1", windowIndex: 1, tabActive: true, diaWasFrontmost: null }, apps: [DIA], calls: 1, focused: true },
    { native: { windowId: "w1", windowIndex: 1, tabActive: true }, apps: [DIA], calls: 1, focused: true },
    // Dia came forward only after polling: the script's index 1 read predates activation.
    { native: { windowId: "w1", windowIndex: 1, tabActive: true, diaWasFrontmost: true }, apps: [CHROME, DIA], calls: 1, focused: true },
    { native: { windowId: "w1", windowIndex: 1, tabActive: true }, apps: [CHROME, DIA], calls: 1, focused: true },
    // A closed target (index 0) or an unknown order has nothing to raise.
    { native: { windowId: "w1", windowIndex: 0, tabActive: false }, apps: [DIA], calls: 0, focused: false },
    { native: { windowId: null, windowIndex: null, tabActive: null }, apps: [DIA], calls: 0, focused: true },
    // Dia never in front: no recheck, never focused.
    { native: { windowId: "w1", windowIndex: 2, tabActive: true, diaPid: 4242 }, apps: [CHROME], calls: 0, focused: false }
  ];
  for (const { native, apps, calls, focused } of cases) {
    const recheck = mock.fn(async () => ({ windowIndex: 1, tabActive: true }));
    const result = await verifyDiaFocus(native, { frontmost: fronts(...apps).frontmost, activate: async () => {}, recheck, ...clock() });
    assert.equal(recheck.mock.callCount(), calls, JSON.stringify({ native, apps: apps.map(app => app.name) }));
    assert.equal(result.focused, focused);
  }
});

test("verifyDiaFocus: a recheck that fails or returns nothing leaves the window unconfirmed, never focused on the stale read", async () => {
  for (const [label, native, apps] of [
    ["Dia came forward after polling", { windowId: "w1", windowIndex: 1, tabActive: true, diaPid: 4242, diaWasFrontmost: true }, [CHROME, DIA]],
    ["the focus script activated Dia", { windowId: "w1", windowIndex: 1, tabActive: true, diaWasFrontmost: false }, [DIA]]
  ]) {
    for (const answer of [new Error("osascript failed"), null, undefined, "not an object"]) {
      const recheck = mock.fn(async () => { if (answer instanceof Error) throw answer; return answer; });
      const result = await verifyDiaFocus(native, { frontmost: fronts(...apps).frontmost, activate: async () => {}, recheck, ...clock() });
      const what = `${label}: ${answer instanceof Error ? "throws" : JSON.stringify(answer)}`;
      assert.equal(recheck.mock.callCount(), 1, what);
      assert.equal(result.appFrontmost, true, what); assert.equal(result.windowFrontmost, false, what); assert.equal(result.focused, false, what);
      assert.match(result.warning, /this window did not become its front window/, what);
    }
  }
  // Cancelling the tool during the recheck still rejects, whether the recheck hangs or fails because of it.
  for (const stage of ["hangs", "throws"]) {
    const controller = new AbortController();
    let started;
    const reached = new Promise(resolve => { started = resolve; });
    const recheck = stage === "hangs"
      ? async () => { started(); return new Promise(() => {}); }
      : async () => { controller.abort(new Error(`tool cancelled while the recheck ${stage}`)); started(); throw new Error("osascript killed"); };
    const pending = inventoryCall.run({ signal: controller.signal }, () =>
      verifyDiaFocus({ windowId: "w1", windowIndex: 1, tabActive: true, diaWasFrontmost: false }, { frontmost: fronts(DIA).frontmost, recheck, ...clock() }));
    await reached;
    if (stage === "hangs") controller.abort(new Error(`tool cancelled while the recheck ${stage}`));
    await assert.rejects(pending, new RegExp(`tool cancelled while the recheck ${stage}`));
  }
});

test("verifyDiaFocus: an inactive tab in an already-front window is rechecked, and only for a tab focus", async () => {
  const native = { windowId: "w1", windowIndex: 1, tabActive: false, diaPid: 4242, diaWasFrontmost: true };
  const verify = (answer, options = {}, state = native) => {
    const recheck = mock.fn(async () => { if (answer instanceof Error) throw answer; return answer; });
    return verifyDiaFocus(state, { frontmost: fronts(DIA).frontmost, recheck, ...clock(), ...options }).then(result => ({ result, calls: recheck.mock.callCount() }));
  };
  const recovered = await verify({ windowIndex: 1, tabActive: true });
  assert.equal(recovered.calls, 1); assert.equal(recovered.result.tabActive, true); assert.equal(recovered.result.focused, true);
  assert.equal(recovered.result.warning, undefined);
  // Still inactive, unreadable, or a recheck that failed: not focused. The window
  // order was already trusted, so the tab is what the answer blames.
  const answers = [{ windowIndex: 1, tabActive: false }, { windowIndex: 1, tabActive: null }, { windowIndex: 1, tabActive: undefined }, { windowIndex: null, tabActive: null }, { windowIndex: null, tabActive: true }, null, new Error("osascript failed")];
  for (const answer of answers) {
    const { result, calls } = await verify(answer), what = answer instanceof Error ? "throws" : JSON.stringify(answer);
    assert.equal(calls, 1, what); assert.equal(result.windowFrontmost, true, what); assert.equal(result.tabActive, false, what); assert.equal(result.focused, false, what);
    assert.match(result.warning, /this tab did not become the active tab/, what);
  }
  // A recheck that did read another window in front is believed.
  const behind = await verify({ windowIndex: 2, tabActive: true });
  assert.equal(behind.result.windowFrontmost, false); assert.equal(behind.result.focused, false);
  // With a window read that may be stale too, a failed recheck still leaves the window unconfirmed.
  for (const answer of [null, new Error("osascript failed"), { windowIndex: null, tabActive: null }]) {
    for (const [state, apps] of [[{ ...native, diaWasFrontmost: false }, [DIA]], [{ ...native, windowIndex: 2 }, [DIA]], [native, [CHROME, DIA]]]) {
      const { result, calls } = await verify(answer, { frontmost: fronts(...apps).frontmost }, state);
      assert.equal(calls, 1); assert.equal(result.appFrontmost, true); assert.equal(result.windowFrontmost, false);
      assert.equal(result.tabActive, false); assert.equal(result.focused, false);
      assert.match(result.warning, /this window did not become its front window/);
    }
  }
  // Nor does an unreadable tab hide a known inactive one once the window is confirmed.
  const stale = await verify({ windowIndex: 1, tabActive: null }, {}, { ...native, diaWasFrontmost: false });
  assert.equal(stale.result.windowFrontmost, true); assert.equal(stale.result.tabActive, false); assert.equal(stale.result.focused, false);
  // A profile focus has no tab to recheck; a closed or unknown window has nothing to refocus.
  const profile = await verify({ windowIndex: 1, tabActive: true }, { kind: "profile" });
  assert.equal(profile.calls, 0); assert.equal(profile.result.focused, true);
  for (const windowIndex of [0, null]) {
    const { result, calls } = await verify({ windowIndex: 1, tabActive: true }, {}, { ...native, windowIndex });
    assert.equal(calls, 0, String(windowIndex)); assert.equal(result.focused, false);
  }
});

test("focusDiaTab refocuses a tab that did not become active in Dia's front window, without reordering windows", async () => {
  // focus() takes effect only from the given call on; earlier ones leave t1 active.
  const focusesTab = from => { let count = 0; return () => ++count >= from; };
  for (const [from, focuses, runs, focused] of [[2, 2, 1, true], [1 + FOCUS_RAISE_ATTEMPTS + 1, 1 + FOCUS_RAISE_ATTEMPTS + 1, 2, true], [Infinity, 1 + 2 * FOCUS_RAISE_ATTEMPTS, 2, false]]) {
    const j = jxaFixture({ windowIndex: 1, focusTakes: focusesTab(from) });
    let scripts = 0;
    const result = await focusDiaTab("t2", { run: source => { scripts++; return j.run(source); }, frontmost: fronts(DIA).frontmost, ...clock() });
    const what = `focus works from call ${from}`;
    assert.equal(j.calls.filter(call => call[0] === "focus").length, focuses, what);
    assert.equal(scripts, runs, what);
    assert.ok(!j.calls.some(call => call[0] === "index"), `${what}: the front window is never reordered`);
    assert.equal(result.windowFrontmost, true, what); assert.equal(result.tabActive, focused, what); assert.equal(result.focused, focused, what);
    if (!focused) assert.match(result.warning, /this tab did not become the active tab/);
  }
});

test("focusDiaTab stays not focused when the recheck cannot read the active tab of a window whose tab was inactive", async () => {
  // t2's focus() never takes effect, and activeTab() throws throughout the second script.
  let scripts = 0;
  const j = jxaFixture({ windowIndex: 1, activeTabAfterFocus: false, activeTabReadable: () => scripts < 2 }), answers = [];
  const run = async source => { scripts++; const value = await j.run(source); answers.push(value); return value; };
  const result = await focusDiaTab("t2", { run, frontmost: fronts(DIA).frontmost, ...clock() });
  assert.deepEqual(answers.map(({ windowIndex, tabActive }) => ({ windowIndex, tabActive })), [{ windowIndex: 1, tabActive: false }, { windowIndex: 1, tabActive: null }]);
  assert.equal(result.windowFrontmost, true); assert.equal(result.tabActive, false); assert.equal(result.focused, false);
  assert.match(result.warning, /this tab did not become the active tab/);
});

test("a tab-only recheck blames the window only when it closed, not when its order cannot be read", async () => {
  for (const [name, options, answer, windowFrontmost, warning] of [
    ["unreadable order", second => ({ indexReadable: () => !second() }), { windowIndex: null, tabActive: false }, true, /this tab did not become the active tab/],
    ["closed window", second => ({ listed: () => !second() }), { windowIndex: 0, tabActive: false }, false, /this window did not become its front window/]
  ]) {
    let scripts = 0; const answers = [];
    const j = jxaFixture({ windowIndex: 1, activeTabAfterFocus: false, ...options(() => scripts >= 2) });
    const run = async source => { scripts++; const value = await j.run(source); answers.push(value); return value; };
    const result = await focusDiaTab("t2", { run, frontmost: fronts(DIA).frontmost, ...clock() });
    assert.equal(scripts, 2, name); assert.deepEqual(answers[1], answer, name);
    assert.equal(result.windowFrontmost, windowFrontmost, name); assert.equal(result.tabActive, false, name); assert.equal(result.focused, false, name);
    assert.match(result.warning, warning, name);
  }
});

test("an activation retry through open -b that brings the user's window forward is followed by a re-raise of the target", async () => {
  const j = multiWindowFixture({ focusRaises: true, frontmostBefore: CHROME.bundleId }), r = recorded(j);
  let front = CHROME;
  const execute = mock.fn(async () => { front = DIA; j.raise("user-win"); return { stdout: "", stderr: "" }; });
  const fallback = mock.fn(async () => {});
  const result = await focusDiaTab("a2", { run: r.run, frontmost: async () => front, activate: pid => activateDiaApp(pid, { execute, fallback, alive: () => true }), ...clock() });
  assert.equal(execute.mock.callCount(), 1); assert.equal(fallback.mock.callCount(), 0);
  assert.deepEqual(r.runs.map(([label]) => label), ["focus tab a2", "refocus tab a2"]);
  assert.equal(r.runs[1][1].windowIndex, 1);
  assert.equal(result.focused, true); assert.equal(result.windowId, "agent-win"); assert.equal(result.warning, undefined);
  assert.deepEqual(j.order(), ["agent-win", "user-win"]);
  assert.equal(j.USER.active, "u1", "the user's window keeps its tab");
});

// The focus script activated Dia from another app and read the target at index 1,
// and Dia is in front by the first read, without polling: macOS's activation
// landed in between and brought the user's window forward again.
for (const action of [
  { name: "focusDiaTab", focus: (j, frontmost) => focusDiaTab("a2", { run: j.run, frontmost, activate: async () => {}, ...clock() }), focusCall: "tabFocus" },
  { name: "focusDiaProfile", focus: (j, frontmost) => focusDiaProfile("pill.dev", "agent-win", { run: j.run, frontmost, activate: async () => {}, ...clock() }), focusCall: "profileFocus" }
]) {
  test(`${action.name} rechecks a window read at index 1 when it activated Dia itself, even with Dia in front at the first read`, async () => {
    const j = multiWindowFixture({ focusRaises: true, frontmostBefore: CHROME.bundleId });
    const reads = [];
    const frontmost = async () => { reads.push(j.order()[0]); if (reads.length === 1) j.raise("user-win"); return DIA; };
    const result = await action.focus(j, frontmost);
    assert.equal(reads[0], "agent-win", "the focus script left the target in front");
    assert.equal(result.focused, true); assert.equal(result.windowFrontmost, true); assert.equal(result.warning, undefined);
    assert.deepEqual(j.order(), ["agent-win", "user-win"], "the recheck raised the target back over the user's window");
    assert.equal(j.calls.filter(call => call[0] === action.focusCall).length, 2, "one focus, one re-raise in the recheck");
    assert.ok(!j.calls.some(call => [action.focusCall, "setIndex"].includes(call[0]) && call[1] === "user-win"), "nothing raises the user's window");

    // When the target cannot be raised again, the answer is honest instead of the stale index 1.
    const k = multiWindowFixture({ focusRaises: true, frontmostBefore: CHROME.bundleId });
    let first = true;
    const stuck = async () => { if (first) { first = false; k.raise("user-win"); k.setFocusRaises(false); } return DIA; };
    const behind = await action.focus(k, stuck);
    assert.equal(behind.appFrontmost, true); assert.equal(behind.windowFrontmost, false); assert.equal(behind.focused, false);
    assert.match(behind.warning, /this window did not become its front window/);
    assert.deepEqual(k.order(), ["user-win", "agent-win"]);
  });
}

test("focus reports whether Dia was frontmost before activating it, and an unreadable front app fails closed", async () => {
  for (const [frontmostBefore, expected] of [[DIA.bundleId, true], [CHROME.bundleId, false], [null, null], ["", null]]) {
    const j = multiWindowFixture({ focusRaises: true, frontmostBefore }), runs = [];
    const run = async (source, label) => { const value = await j.run(source); runs.push([label, value]); return value; };
    const result = await focusDiaTab("a2", { run, frontmost: fronts(DIA).frontmost, ...clock() });
    const what = JSON.stringify(frontmostBefore);
    assert.equal(result.focused, true, what);
    assert.equal(runs[0][1].diaWasFrontmost, expected, what);
    // Only a Dia that was already frontmost skips the recheck's second osascript.
    assert.deepEqual(runs.map(([label]) => label), expected === true ? ["focus tab a2"] : ["focus tab a2", "refocus tab a2"], what);
    assert.equal("diaWasFrontmost" in result, false, "an internal read, not part of the tool result");
  }
});

test("without a readable window id the post-activation raise never re-raises or refocuses a positional window", async () => {
  // The target's id() cannot be read, so the lookup holds Dia.windows[1]. focus()
  // raises the target to index 1, and Dia.windows[1] then names the user's window.
  const j = multiWindowFixture({ focusRaises: true, indexWritable: true, idUnreadable: ["agent-win"] });
  const result = await focusDiaTab("a2", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() });
  assert.deepEqual(j.calls.filter(call => call[0] === "tabFocus"), [["tabFocus", "agent-win", "a2"]], "only the lookup's own focus()");
  assert.ok(!j.calls.some(call => ["tabFocus", "setIndex"].includes(call[0]) && call[1] === "user-win"), "the user's window is never raised or refocused");
  assert.equal(j.USER.active, "u1", "the user's window keeps its tab");
  assert.deepEqual(j.order(), ["agent-win", "user-win"]);
  assert.equal(result.windowId, null);
});

// M1: without a readable window id the focus script can only read the window
// order positionally. When this script activated Dia (it was not frontmost),
// activation can bring the user's window forward into that position, and a
// positional read of index 1 would report the user's window as the target.
test("without a readable window id, focus from another app fails closed instead of reading the user's window by position", async () => {
  for (const [name, focus] of [
    ["tab", j => focusDiaTab("a2", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() })],
    // No windowId: the profile is found under Dia.windows[0], held positionally.
    ["profile", j => focusDiaProfile("pill.dev", null, { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() })]
  ]) {
    const j = multiWindowFixture({ agentInFront: true, idUnreadable: ["agent-win"], frontmostBefore: CHROME.bundleId, activationRaises: "user-win" }), runs = [];
    const run = async source => { const value = await j.run(source); runs.push(value); return value; };
    const result = await focus({ run });
    assert.deepEqual(j.order(), ["user-win", "agent-win"], `${name}: activation brought the user's window forward into index 1`);
    assert.equal(runs[0].windowUnconfirmed, true, name);
    assert.equal(runs[0].windowIndex, null, `${name}: the positional window was never read`);
    assert.equal(runs.length, 1, `${name}: no id, so no recheck`);
    assert.equal(result.windowId, null, name);
    assert.equal(result.appFrontmost, true, name);
    assert.equal(result.windowFrontmost, false, name);
    assert.equal(result.focused, false, name);
    assert.match(result.warning, /this window's id could not be read, so it could not be confirmed as Dia's front window/, name);
    assert.match(result.warning, /Do not send desktop keystrokes or clicks/, name);
    assert.equal("windowUnconfirmed" in result, false, `${name}: an internal read, not part of the tool result`);
    assert.ok(!j.calls.some(call => ["tabFocus", "profileFocus", "setIndex"].includes(call[0]) && call[1] === "user-win"), `${name}: nothing raises or refocuses the user's window`);
    assert.equal(j.USER.active, "u1", `${name}: the user's window keeps its tab`);
  }
  // An unreadable front app before activation is not proof Dia was frontmost either.
  const k = multiWindowFixture({ agentInFront: true, idUnreadable: ["agent-win"], frontmostBefore: null });
  const unknown = await focusDiaProfile("pill.dev", null, { run: k.run, frontmost: fronts(DIA).frontmost, ...clock() });
  assert.equal(unknown.focused, false); assert.match(unknown.warning, /id could not be read/);
});

test("without a readable window id, focus while Dia is already frontmost keeps its best-effort positional read", async () => {
  // Dia was in front, so the focus script's activation reordered nothing and the
  // agent window it held at Dia.windows[0] is still there.
  for (const [name, focus] of [
    ["tab", j => focusDiaTab("a2", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() })],
    ["profile", j => focusDiaProfile("pill.dev", null, { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() })]
  ]) {
    const j = multiWindowFixture({ agentInFront: true, idUnreadable: ["agent-win"] });
    const result = await focus(j);
    assert.equal(result.windowId, null, name);
    assert.equal(result.focused, true, name); assert.equal(result.windowFrontmost, true, name); assert.equal(result.warning, undefined, name);
    assert.deepEqual(j.order(), ["agent-win", "user-win"], name);
  }
});

test("verifyDiaFocus fails closed on an unconfirmed window even when Dia is in front", async () => {
  const unconfirmed = await verifyDiaFocus({ windowId: null, windowIndex: null, tabActive: null, diaWasFrontmost: false, windowUnconfirmed: true }, { frontmost: fronts(DIA).frontmost, ...clock() });
  assert.equal(unconfirmed.appFrontmost, true); assert.equal(unconfirmed.windowFrontmost, false); assert.equal(unconfirmed.focused, false);
  assert.match(unconfirmed.warning, /id could not be read/);
  // Another app still in front keeps its own, more useful warning.
  const behind = await verifyDiaFocus({ windowId: null, windowIndex: null, tabActive: null, diaWasFrontmost: false, windowUnconfirmed: true }, { frontmost: fronts(CHROME).frontmost, ...clock(), timeoutMs: 0 });
  assert.equal(behind.focused, false); assert.match(behind.warning, /Google Chrome is still the frontmost app/);
});

// Real Dia: window index is read-only and reads 0 for every open window, while
// Dia.windows (and its bulk id read) lists windows front to back. The order is
// read from that list instead, so a 0 no longer reads as a closed window.
const zeroIndexFocus = [
  { name: "focusDiaTab", focus: (j, run, frontmost) => focusDiaTab("a2", { run, frontmost, activate: async () => {}, ...clock() }), focusCall: "tabFocus", refocus: "refocus tab a2" },
  { name: "focusDiaProfile", focus: (j, run, frontmost) => focusDiaProfile("pill.dev", "agent-win", { run, frontmost, activate: async () => {}, ...clock() }), focusCall: "profileFocus", refocus: "refocus profile pill.dev" }
];
const recorded = j => { const runs = []; return { runs, run: async (source, label) => { const value = await j.run(source); runs.push([label, value]); return value; } }; };

for (const action of zeroIndexFocus) {
  for (const bulkWindowIds of [true, false]) {
    const via = bulkWindowIds ? "bulk window ids" : "windows walk";
    test(`${action.name} with Dia's constant-zero window index: a target behind the user's window that focus() raises is focused (${via})`, async () => {
      for (const frontmostBefore of [DIA.bundleId, CHROME.bundleId]) {
        const j = multiWindowFixture({ indexZero: true, bulkWindowIds, focusRaises: true, frontmostBefore }), r = recorded(j);
        const result = await action.focus(j, r.run, fronts(DIA).frontmost);
        const what = `${via}, ${frontmostBefore}`;
        assert.equal(result.windowId, "agent-win", what);
        assert.equal(result.focused, true, what); assert.equal(result.windowFrontmost, true, what); assert.equal(result.warning, undefined, what);
        assert.equal(r.runs[0][1].windowIndex, 1, `${what}: the 0 index resolved from Dia's front-to-back window list`);
        // Only a Dia that was already frontmost skips the recheck.
        const rechecked = frontmostBefore !== DIA.bundleId;
        assert.deepEqual(r.runs.map(([label]) => label).slice(1), rechecked ? [action.refocus] : [], what);
        if (rechecked) assert.equal(r.runs[1][1].windowIndex, 1, what);
        assert.equal(j.calls.some(call => call[0] === "windowIds"), bulkWindowIds, what);
        assert.deepEqual(j.order(), ["agent-win", "user-win"], what);
        assert.ok(!j.calls.some(call => [action.focusCall, "setIndex"].includes(call[0]) && call[1] === "user-win"), `${what}: nothing raises the user's window`);
      }
    });

    test(`${action.name} with Dia's constant-zero window index: a target that never rises is retried a bounded number of times and not focused (${via})`, async () => {
      const j = multiWindowFixture({ indexZero: true, bulkWindowIds, focusRaises: false, frontmostBefore: CHROME.bundleId }), r = recorded(j);
      const result = await action.focus(j, r.run, fronts(DIA).frontmost);
      assert.equal(result.appFrontmost, true); assert.equal(result.windowFrontmost, false); assert.equal(result.focused, false);
      assert.match(result.warning, /this window did not become its front window/);
      assert.equal(r.runs[0][1].windowIndex, 2, "the target sits behind the user's window");
      // One focus, then FOCUS_RAISE_ATTEMPTS re-raises in the focus script and as many in the recheck: no early break on index 0.
      assert.equal(j.calls.filter(call => call[0] === action.focusCall).length, 1 + 2 * FOCUS_RAISE_ATTEMPTS);
      // index = 1 is tried (and refused, -10006) before activation and on every re-raise.
      assert.equal(j.calls.filter(call => call[0] === "setIndex" && call[1] === "agent-win").length, 1 + 2 * FOCUS_RAISE_ATTEMPTS);
      assert.deepEqual(j.order(), ["user-win", "agent-win"]);
      assert.ok(!j.calls.some(call => [action.focusCall, "setIndex"].includes(call[0]) && call[1] === "user-win"));
    });
  }

  test(`${action.name} with Dia's constant-zero window index: a target that closes mid-focus is reported closed, not focused`, async () => {
    for (const bulkWindowIds of [true, false]) {
      const j = multiWindowFixture({ indexZero: true, bulkWindowIds, focusRaises: true, frontmostBefore: CHROME.bundleId, raiseOn: { at: "focus", window: "agent-win", close: true } }), r = recorded(j);
      const result = await action.focus(j, r.run, fronts(DIA).frontmost);
      assert.deepEqual(j.calls.filter(call => call[0] === "close"), [["close", "agent-win"]]);
      assert.equal(r.runs[0][1].windowIndex, 0);
      assert.equal(r.runs.length, 1, "a closed window has nothing to recheck");
      assert.equal(result.windowFrontmost, false); assert.equal(result.focused, false);
      assert.match(result.warning, /this window did not become its front window/);
    }
  });
}

test("with Dia's constant-zero window index and an unreadable window id, the order is unknown (never closed): fail closed from another app, best effort when Dia was frontmost", async () => {
  for (const [name, focus] of [
    ["tab", (run) => focusDiaTab("a2", { run, frontmost: fronts(DIA).frontmost, ...clock() })],
    ["profile", (run) => focusDiaProfile("pill.dev", null, { run, frontmost: fronts(DIA).frontmost, ...clock() })]
  ]) {
    for (const bulkWindowIds of [true, false]) {
      const what = `${name}, ${bulkWindowIds ? "bulk" : "walk"}`;
      // Another app was in front: the positional window is never read.
      const j = multiWindowFixture({ indexZero: true, bulkWindowIds, agentInFront: true, idUnreadable: ["agent-win"], frontmostBefore: CHROME.bundleId, activationRaises: "user-win" }), r = recorded(j);
      const closed = await focus(r.run);
      assert.equal(r.runs[0][1].windowUnconfirmed, true, what); assert.equal(r.runs[0][1].windowIndex, null, what);
      assert.equal(closed.focused, false, what); assert.match(closed.warning, /id could not be read/, what);
      // Dia was already frontmost: the positional read stays best effort, and its 0 reads as unknown, not closed.
      const k = multiWindowFixture({ indexZero: true, bulkWindowIds, agentInFront: true, idUnreadable: ["agent-win"] }), q = recorded(k);
      const best = await focus(q.run);
      assert.equal(q.runs[0][1].windowUnconfirmed, false, what);
      assert.equal(q.runs[0][1].windowIndex, null, `${what}: index 0 without an id is an unknown order, not a closed window`);
      assert.equal(q.runs.length, 1, `${what}: no id, so no recheck`);
      assert.equal(best.focused, true, what); assert.equal(best.windowFrontmost, true, what); assert.equal(best.warning, undefined, what);
      assert.ok(!k.calls.some(call => call[0] === "setIndex"), `${what}: an unknown order is never re-raised`);
    }
  }
});

// N1: Dia's tab and profile focus() bring Dia in front of other apps themselves,
// so the front app is sampled before them; a read after focus() would always say
// Dia was frontmost and skip the recheck.
test("diaWasFrontmost is sampled before focus(), which brings Dia forward by itself, so the recheck still runs", async () => {
  for (const action of zeroIndexFocus) {
    for (const indexZero of [false, true]) {
      for (const before of [CHROME.bundleId, "com.apple.finder"]) {
        const what = `${action.name}, indexZero ${indexZero}, ${before}`;
        const j = multiWindowFixture({ indexZero, bulkWindowIds: indexZero, focusRaises: true, focusActivatesDia: true, frontmostBefore: before }), r = recorded(j);
        const result = await action.focus(j, r.run, fronts(DIA).frontmost);
        assert.equal(j.context.$.NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier, DIA.bundleId, `${what}: focus() did bring Dia forward`);
        assert.equal(r.runs[0][1].diaWasFrontmost, false, what);
        assert.deepEqual(r.runs.map(([label]) => label).slice(1), [action.refocus], `${what}: the refocus recheck ran`);
        assert.equal(result.focused, true, what);
      }
    }
  }
});

test("the focus recheck runs as its own refocus osascript step, so its latency is logged apart from the focus script", async () => {
  for (const [label, focus] of [
    ["refocus tab a2", run => focusDiaTab("a2", { run, frontmost: fronts(DIA).frontmost, ...clock() })],
    ["refocus profile pill.dev", run => focusDiaProfile("pill.dev", "agent-win", { run, frontmost: fronts(DIA).frontmost, ...clock() })]
  ]) {
    const j = multiWindowFixture({ frontmostBefore: CHROME.bundleId }), steps = [];
    await focus(async (source, operation, step) => { steps.push([operation, step]); return j.run(source); });
    assert.deepEqual(steps.at(-1), [label, "refocus"]);
    assert.notEqual(steps[0][1], "refocus");
  }
  assert.ok(SCRIPT_STEPS.has("refocus"), "an allowlisted step, so osascript.call keeps it instead of folding it into other");
});

test("focus un-minimizes the target window and finds its tab or profile again if that reordered the windows", async () => {
  for (const unminimizeRaises of [false, true]) {
    let j = multiWindowFixture({ minimized: true, unminimizeRaises });
    const tab = await focusDiaTab("a2", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() });
    assert.equal(j.AGENT.minimized, false); assert.equal(j.AGENT.active, "a2"); assert.equal(j.USER.active, "u1");
    assert.deepEqual(j.calls.find(call => call[0] === "tabFocus"), ["tabFocus", "agent-win", "a2"]);
    assert.equal(tab.focused, true); assert.equal(tab.windowId, "agent-win"); assert.equal(tab.profile, "pill.dev");
    j = multiWindowFixture({ minimized: true, unminimizeRaises });
    const profile = await focusDiaProfile("pill.dev", "agent-win", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() });
    assert.equal(j.AGENT.minimized, false);
    assert.deepEqual(j.calls.find(call => call[0] === "profileFocus"), ["profileFocus", "agent-win", "pill.dev"]);
    assert.equal(profile.focused, true); assert.equal(profile.windowId, "agent-win");
    assert.deepEqual(j.order(), ["agent-win", "user-win"]);
  }
});

test("a window reorder between the tab lookup and focus() cannot move the focus onto the user's window", async () => {
  // The agent window sits behind the user's at index 2 when the lookup resolves
  // it; something raises it before focus(), so index 2 then names the user's window.
  const j = multiWindowFixture({ focusRaises: true, raiseOnMinimizedRead: "agent-win" });
  const result = await focusDiaTab("a2", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() });
  assert.deepEqual(j.calls.find(call => call[0] === "tabFocus"), ["tabFocus", "agent-win", "a2"]);
  assert.equal(j.USER.active, "u1", "the user's window keeps its tab");
  assert.equal(j.AGENT.active, "a2");
  assert.equal(result.windowId, "agent-win"); assert.equal(result.profile, "pill.dev"); assert.equal(result.focused, true);
  assert.ok(!j.calls.some(call => call[0] === "tabFocus" && call[1] === "user-win"), "nothing focuses a tab in the user's window");
});

test("the un-minimize re-find resolves the tab through the anchored window's own bulk id read", async () => {
  const j = multiWindowFixture({ minimized: true, unminimizeRaises: true, bulkPerWindow: true });
  const result = await focusDiaTab("a2", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() });
  assert.ok(j.calls.some(call => call[0] === "windowBulkRead" && call[1] === "agent-win"));
  assert.deepEqual(j.calls.find(call => call[0] === "tabFocus"), ["tabFocus", "agent-win", "a2"]);
  assert.equal(result.focused, true); assert.equal(result.windowId, "agent-win"); assert.equal(j.USER.active, "u1");
});

// Close and execute act right after the lookup, so a reorder landing between the
// two must not send the action to the tab at the same offsets in the user's window.
const tabActions = [
  { name: "closeDiaTab", call: "tabClose", invoke: (j, id) => closeDiaTab(id, { run: j.run }) },
  { name: "executeDiaJavascript", call: "tabExecute", invoke: (j, id) => executeDiaJavascript(id, "1", {
    run: async source => { const lines = []; const out = runInNewContext(source, { ...j.context, console: { log: line => lines.push(line) } }); return { ...JSON.parse(out), lines }; } }) }
];
for (const action of tabActions) for (const globalBulk of [true, false]) {
  test(`${action.name}: a window reorder after the lookup cannot act on the user's window (${globalBulk ? "bulk read" : "walk"})`, async () => {
    const j = multiWindowFixture({ focusRaises: false, globalBulk, raiseOn: { at: "profileName", window: "agent-win" } });
    await action.invoke(j, "a2");
    assert.deepEqual(j.calls.filter(call => call[0] === action.call), [[action.call, "agent-win", "a2"]]);
    assert.ok(j.calls.some(call => call[0] === "raise" && call[2] === "concurrent"), "the reorder happened");
    assert.deepEqual(j.USER.tabs, ["u1", "u2"], "the user's tabs are untouched");
  });
}

test("a reorder between the walk's id match and its anchor fails cleanly instead of acting on stale specifiers", async () => {
  for (const action of tabActions) {
    // The walk matches a2 at window offset 2; the agent window is raised before the
    // anchor reads that window's id, so offset 2 then names the user's window.
    const j = multiWindowFixture({ focusRaises: false, globalBulk: false, raiseOn: { at: "tabId", tab: "a2", window: "agent-win" } });
    // Not "Unknown Dia tab": the tab still exists, so the tool log must not file it as tab_not_found.
    await assert.rejects(action.invoke(j, "a2"), /^Error: Dia windows changed during lookup for tab a2; retry$/);
    assert.ok(!j.calls.some(call => call[0] === action.call), `${action.name} acted on nothing`);
    assert.deepEqual(j.USER.tabs, ["u1", "u2"]);
  }
});

test("a window closing between the walk's id read and its anchor never falls back to the walk's positional specifiers", async () => {
  const lookups = [...tabActions, { name: "focusDiaTab", call: "tabFocus", invoke: (j, id) => focusDiaTab(id, { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() }) }];
  // The walk matches the tab and reads its window's id ("agent-win"); the window
  // closes before diaWindowById resolves it. The tab is gone with it, but the
  // windows changed under the lookup, so it fails with the retry message whatever
  // is left of the walk's stale snapshot.
  const shapes = [
    // S1: the agent window is last and the match is its last tab.
    { name: "S1 [user, agent] a2", tab: "a2", agentInFront: false },
    // S2: the agent window is in front. On 743fee5 the walk's positional window 0
    // then named the user's window, and the action landed on the user's u2.
    { name: "S2 [agent, user] a2", tab: "a2", agentInFront: true },
    // S3: the match is not the window's last tab, so the walk's captured tabs run on.
    { name: "S3 [user, agent] a1", tab: "a1", agentInFront: false }
  ];
  for (const shape of shapes) for (const action of lookups) {
    const j = multiWindowFixture({ focusRaises: false, globalBulk: false, agentInFront: shape.agentInFront,
      raiseOn: { at: "windowId", id: "agent-win", window: "agent-win", close: true } });
    const label = `${action.name} ${shape.name}`;
    await assert.rejects(action.invoke(j, shape.tab), new RegExp(`^Error: Dia windows changed during lookup for tab ${shape.tab}; retry$`), label);
    assert.deepEqual(j.calls.filter(call => call[0] === "close"), [["close", "agent-win"]], `${label}: the window closed mid-walk`);
    assert.ok(!j.calls.some(call => call[0] === action.call), `${label}: acted on nothing`);
    assert.ok(!j.calls.some(call => call[1] === "user-win"), `${label}: nothing touches the user's window`);
    assert.deepEqual(j.USER.tabs, ["u1", "u2"], label); assert.equal(j.USER.active, "u1", label);
  }
  // On the bulk path the anchor of a closed window is skipped, not passed on; the
  // walk then finds no such tab, which is a genuinely unknown tab.
  for (const action of lookups) {
    const j = multiWindowFixture({ focusRaises: false, globalBulk: true, raiseOn: { at: "windowId", id: "agent-win", window: "agent-win", close: true } });
    await assert.rejects(action.invoke(j, "a2"), /^Error: Unknown Dia tab: a2$/);
    assert.ok(!j.calls.some(call => call[0] === action.call), `${action.name} acted on nothing`);
    assert.ok(!j.calls.some(call => call[1] === "user-win"), "nothing touches the user's window");
  }
});

const tabLookups = [...tabActions, { name: "focusDiaTab", call: "tabFocus", invoke: (j, id) => focusDiaTab(id, { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() }) }];
const closesAgentOnIdRead = { at: "windowId", id: "agent-win", window: "agent-win", close: true };

test("a window closing after the walk's id match moves the walk to the next window without reading the closed window's other tabs", async () => {
  for (const action of tabLookups) {
    // [agent, user]: the match is the agent window's first tab. Once it closes, the
    // walk's captured tabs[1] resolves positional window 0, now the user's window,
    // so reading it would probe the user's u2.
    const front = multiWindowFixture({ focusRaises: false, globalBulk: false, agentInFront: true, raiseOn: { ...closesAgentOnIdRead } });
    await assert.rejects(action.invoke(front, "a1"), /^Error: Dia windows changed during lookup for tab a1; retry$/, action.name);
    assert.deepEqual(front.tabIdReads, [["agent-win", "a1"]], `${action.name} [agent, user]: no tab id is read in the user's window`);
    assert.ok(!front.calls.some(call => call[0] === action.call), `${action.name} [agent, user]: acted on nothing`);
    // [user, agent] (S3): the vanished window's second tab is never read at all.
    const back = multiWindowFixture({ focusRaises: false, globalBulk: false, raiseOn: { ...closesAgentOnIdRead } });
    await assert.rejects(action.invoke(back, "a1"), /^Error: Dia windows changed during lookup for tab a1; retry$/, action.name);
    assert.deepEqual(back.tabIdReads, [["user-win", "u1"], ["user-win", "u2"], ["agent-win", "a1"]], `${action.name} [user, agent]: the closed window's a2 is never read`);
    assert.ok(!back.calls.some(call => call[0] === action.call), `${action.name} [user, agent]: acted on nothing`);
  }
});

test("after a window closes mid-walk only Dia's index errors read as the retry race; other errors keep their own", async () => {
  // [agent, user]: the agent window closes on its id read, so the walk's snapshot
  // then runs past the end and resolving its second window fails with this error.
  const failures = [
    { errorNumber: -1719, message: "Invalid index.", race: true },
    { errorNumber: -1728, message: "Can't get object.", race: true },
    { errorNumber: -600, message: "Application isn't running.", race: false },
    { errorNumber: -1712, message: "AppleEvent timed out.", race: false }
  ];
  for (const failure of failures) for (const action of tabLookups) {
    const label = `${action.name} ${failure.errorNumber}`;
    const j = multiWindowFixture({ focusRaises: false, globalBulk: false, agentInFront: true, raiseOn: { ...closesAgentOnIdRead },
      missingError: () => Object.assign(new Error(failure.message), { errorNumber: failure.errorNumber }) });
    if (failure.race) await assert.rejects(action.invoke(j, "a1"), /^Error: Dia windows changed during lookup for tab a1; retry$/, label);
    else await assert.rejects(action.invoke(j, "a1"), error => error.message === failure.message && error.errorNumber === failure.errorNumber, label);
    assert.deepEqual(j.calls.filter(call => call[0] === "close"), [["close", "agent-win"]], `${label}: the window closed mid-walk`);
    assert.ok(!j.calls.some(call => call[0] === action.call), `${label}: acted on nothing`);
    assert.deepEqual(j.USER.tabs, ["u1", "u2"], label);
  }
});

test("an index error mid-walk before any anchored miss is rethrown unchanged", async () => {
  for (const action of tabLookups) {
    // The agent window closes while the walk reads the user's u1, before any match,
    // so resolving the walk's second window fails with nothing anchored yet.
    const j = multiWindowFixture({ focusRaises: false, globalBulk: false, raiseOn: { at: "tabId", tab: "u1", window: "agent-win", close: true } });
    await assert.rejects(action.invoke(j, "a1"), error => error.message === "Invalid index." && error.errorNumber === -1719, action.name);
    assert.deepEqual(j.calls.filter(call => call[0] === "close"), [["close", "agent-win"]], `${action.name}: the window closed mid-walk`);
    assert.deepEqual(j.tabIdReads, [["user-win", "u1"], ["user-win", "u2"]], action.name);
    assert.ok(!j.calls.some(call => call[0] === action.call), `${action.name}: acted on nothing`);
  }
});

test("focusDiaProfile without a window id: a front window that closes after its id read throws instead of focusing the user's window", async () => {
  // The agent window is Dia.windows[0] when its id is read and closes before
  // diaWindowById resolves it, so Dia.windows[0] then names the user's window,
  // which here has a profile of the same name.
  const j = multiWindowFixture({ agentInFront: true, userProfile: "pill.dev", raiseOn: { at: "windowId", id: "agent-win", window: "agent-win", close: true } });
  await assert.rejects(focusDiaProfile("pill.dev", undefined, { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() }), /Unknown Dia window/);
  assert.deepEqual(j.calls.filter(call => call[0] === "close"), [["close", "agent-win"]]);
  assert.ok(!j.calls.some(call => call[0] === "profileFocus"), "no profile is focused");
  assert.ok(!j.calls.some(call => call[1] === "user-win"), "nothing touches the user's window");
  assert.deepEqual(j.order(), ["user-win"]);
  // With the window still there, the no-window-id path focuses the front window as before.
  const k = multiWindowFixture({ agentInFront: true });
  const result = await focusDiaProfile("pill.dev", undefined, { run: k.run, frontmost: fronts(DIA).frontmost, ...clock() });
  assert.deepEqual(k.calls.filter(call => call[0] === "profileFocus"), [["profileFocus", "agent-win", "pill.dev"]]);
  assert.equal(result.focused, true);
});

test("a target window that closes between focus() and the post-check is reported as not focused", async () => {
  for (const { focus, tabActive } of [
    // The tab closed with its window, so it is not active either.
    { focus: j => focusDiaTab("a2", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() }), tabActive: false },
    // A profile focus has no tab to check.
    { focus: j => focusDiaProfile("pill.dev", "agent-win", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() }), tabActive: true }
  ]) {
    const j = multiWindowFixture({ focusRaises: true, raiseOn: { at: "focus", window: "agent-win", close: true } });
    const result = await focus(j);
    assert.deepEqual(j.calls.filter(call => call[0] === "close"), [["close", "agent-win"]], "the window closed after focus()");
    assert.equal(result.windowId, "agent-win"); assert.equal(result.profile, "pill.dev");
    assert.equal(result.appFrontmost, true);
    assert.equal(result.windowFrontmost, false); assert.equal(result.focused, false);
    assert.equal(result.tabActive, tabActive);
    assert.match(result.warning, /this window did not become its front window/);
    assert.ok(!j.calls.some(call => call[1] === "user-win"), "nothing touches the user's window");
  }
});

test("focusDiaProfile anchors its window and profile by id: a reorder before focus() cannot focus the user's window", async () => {
  for (const bulkPerWindow of [false, true]) {
    const j = multiWindowFixture({ focusRaises: true, bulkPerWindow, raiseOn: { at: "minimized", window: "agent-win" } });
    const result = await focusDiaProfile("pill.dev", "agent-win", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() });
    assert.deepEqual(j.calls.filter(call => call[0] === "profileFocus"), [["profileFocus", "agent-win", "pill.dev"]]);
    assert.equal(result.windowId, "agent-win"); assert.equal(result.profile, "pill.dev"); assert.equal(result.focused, true);
    assert.equal(j.calls.some(call => call[0] === "windowProfileNames" && call[1] === "agent-win"), bulkPerWindow);
  }
  // An unknown profile in the anchored window is an error, not another window's profile.
  const j = multiWindowFixture();
  await assert.rejects(focusDiaProfile("Personal", "agent-win", { run: j.run, frontmost: fronts(DIA).frontmost, ...clock() }), /Unknown Dia profile: Personal/);
  assert.ok(!j.calls.some(call => call[0] === "profileFocus"));
});

test("focus with an injected runner and no frontmost reader never reaches native macOS", async () => {
  const result = await focusDiaProfile("Alpha", "win-1", { run: jxaFixture().run });
  assert.equal(guardedExecFile.mock.callCount(), 0);
  assert.equal(result.focused, false);
});

// dia_page_state on a Chromium error page.
const FAILED = "http://127.0.0.1:51180/callback?code=from-history";
const LISTED = "http://127.0.0.1:51180/callback?code=from-target-list";
function pageBridge({ bound = true, doc, history = () => ({ currentIndex: 0, entries: [{ id: 1, url: FAILED, transitionType: "typed" }] }), targetUrl = LISTED, evaluate } = {}) {
  const calls = { history: 0 };
  const native = { id: "tab", title: "", url: targetUrl, loading: false };
  const bindings = new Map(bound ? [["tab", { profileName: "Alpha", targetId: "target", browserContextId: "context" }]] : []);
  const readInventory = createInventoryReader({ hotMs: 0, file: null, now: () => 0, wait: async () => {}, log: () => {},
    read: async () => [{ id: "user-window", name: "window", activeProfile: "Alpha", activeTabId: "tab", profiles: [{ name: "Alpha", index: 1, tabs: [native] }] }] });
  const handlers = new Map();
  createBridge({ readInventory, server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    windows: { registerPendingWindow: () => ({}), unregisterPendingWindow: () => {}, readRegistry: () => [], sweepAgentWindows: async () => [], registerWindow: () => {}, unregisterWindow: () => {} },
    tabs: { tabBindings: bindings },
    dia: { frontmostApp: async () => null },
    cdp: { getBrowserTargets: async () => [{ type: "page", targetId: "target", browserContextId: "context", url: targetUrl }],
      getVersion: async () => ({}), getBrowserContexts: async () => [],
      evaluateTarget: evaluate || (async () => ({ result: { value: doc } })),
      callTarget: async (_target, method) => { assert.equal(method, "Page.getNavigationHistory"); calls.history++; return history(); } } });
  return { calls, run: async (args = {}) => {
    const result = await handlers.get("dia_page_state")({ profileName: "Alpha", tabId: "tab", ...args });
    return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
  } };
}
const errorDoc = { url: "chrome-error://chromewebdata/", title: "127.0.0.1", readyState: "complete", text: "This site can't be reached" };

test("dia_page_state on an error page reports the navigation URL from the guard's history read", async () => {
  const f = pageBridge({ doc: errorDoc });
  const result = await f.run();
  assert.equal(result.error, undefined, result.error);
  assert.deepEqual(result.result, { ...errorDoc, url: FAILED, documentUrl: "chrome-error://chromewebdata/", isErrorPage: true });
  assert.equal(f.calls.history, 1, "the guard's read is reused, not repeated");
  assert.equal(result.currentUrl, undefined, "nothing extra leaks into the tool result");
});

test("dia_page_state on an unbound error page reads the history once, then falls back to the target URL", async () => {
  let f = pageBridge({ bound: false, doc: errorDoc });
  let result = await f.run();
  assert.equal(result.result.url, FAILED); assert.equal(result.result.isErrorPage, true); assert.equal(f.calls.history, 1);
  f = pageBridge({ bound: false, doc: errorDoc, history: () => { throw new Error("history unavailable"); } });
  result = await f.run();
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.result.url, LISTED); assert.equal(result.result.documentUrl, "chrome-error://chromewebdata/");
  f = pageBridge({ bound: false, doc: errorDoc, history: () => ({ currentIndex: 0, entries: [{ id: 1, url: "chrome-error://chromewebdata/" }] }) });
  assert.equal((await f.run()).result.url, LISTED, "an error URL in the history is skipped");
});

test("dia_page_state on a bound tab whose history read failed uses the target URL without a second read", async () => {
  const f = pageBridge({ doc: errorDoc, history: () => { throw new Error("history unavailable"); } });
  const result = await f.run();
  assert.equal(result.result.url, LISTED); assert.equal(result.result.isErrorPage, true);
  assert.equal(f.calls.history, 1);
});

test("dia_page_state keeps the raw error URL when nothing better is known", async () => {
  const f = pageBridge({ doc: errorDoc, targetUrl: "chrome-error://chromewebdata/", history: () => { throw new Error("history unavailable"); } });
  const result = await f.run();
  assert.equal(result.error, undefined, result.error);
  assert.deepEqual(result.result, { ...errorDoc, isErrorPage: true });
  assert.equal(f.calls.history, 1);
});

test("dia_page_state leaves ordinary pages untouched and adds no history read", async () => {
  const doc = { url: "https://example.test/", title: "Example", readyState: "complete", text: "hello" };
  const f = pageBridge({ bound: false, doc, targetUrl: "https://example.test/" });
  const result = await f.run();
  assert.deepEqual(result.result, doc);
  assert.equal(f.calls.history, 0);
});

test("dia_page_state still surfaces a failing evaluation instead of masking it with a URL", async () => {
  const f = pageBridge({ bound: false, evaluate: async () => { throw new Error("Renderer is not responding"); } });
  const result = await f.run();
  assert.match(result.error, /not responding/);
  assert.equal(f.calls.history, 0);
});
