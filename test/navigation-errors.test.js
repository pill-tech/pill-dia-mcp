import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBridge } from "../src/server.js";
import { closeDownloadSubscriptions, navigateTarget, socketTransport } from "../src/cdp.js";
import * as tabs from "../src/tabs.js";
import * as windows from "../src/windows.js";
import { safeLine } from "../src/toollog.js";

const url = "https://example.test/attachment";
const page = (id, url) => ({ id, activeProfile: "Charlie", profiles: [{ name: "Charlie", tabs: [{ id: `${id}-tab`, url }] }] });

function fixture(t, navigate, { existing = false, recovered = false, creationFailure, toolTimeoutMs } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dia-navigation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const registry = {
    readRegistry: () => windows.readRegistry(dir),
    registerWindow: (id, options) => windows.registerWindow(id, { ...options, dir }),
    registerPendingWindow: (seed, options) => windows.registerPendingWindow(seed, { ...options, dir }),
    unregisterWindow: id => windows.unregisterWindow(id, dir),
    unregisterPendingWindow: seed => windows.unregisterPendingWindow(seed, dir)
  };
  const bindings = new Map(), handlers = new Map(), logs = [];
  let tabFailed, windowCleaned, tabCleaned;
  const f = { inventory: [page("user", "https://example.test/")], targets: [], closedWindows: [], closedTargets: [], closedTabs: [],
    tabFailed: new Promise(resolve => { tabFailed = resolve; }),
    windowCleaned: new Promise(resolve => { windowCleaned = resolve; }),
    tabCleaned: new Promise(resolve => { tabCleaned = resolve; }),
    inventoryReads: 0, targetReads: 0, navigations: 0, windowCreates: 0, ...registry, bindings, logs };
  if (existing) {
    f.inventory.unshift(page("agent", "https://example.test/existing"));
    registry.registerWindow("agent", { profileName: "Charlie" });
  }
  if (recovered) {
    const seed = "about:blank#dia-agent-window-navigation-recovery";
    const window = page("agent", seed);
    window.profiles[0].tabs.push({ id: "sibling", url: "https://example.test/existing-work" });
    f.inventory.unshift(window);
    f.targets.push({ type: "page", targetId: "seed-target", url: seed },
      { type: "page", targetId: "sibling-target", url: "https://example.test/existing-work" });
    registry.registerPendingWindow(seed, { profileName: "Charlie", seedTargetId: "seed-target", beforeWindowIds: ["user"] });
  }
  const bridge = createBridge({ toolTimeoutMs, logger: line => logs.push(line), windows: registry,
    creationLog: event => {
      if (event.event === "creation_cleanup_closed") {
        if (event.kind === "agent window") windowCleaned();
        if (event.kind === "tab") tabCleaned();
      }
    }, tabs: { tabBindings: bindings,
    createMappedTab: async (...args) => {
      try { return await tabs.createMappedTab(...args); }
      catch (error) { f.tabError = error; tabFailed(); throw error; }
    }
  }, server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    readInventory: async () => { f.inventoryReads++; return { inventory: f.inventory }; },
    dia: {
      frontmostApp: async () => null,
      createDiaTab: async (profileName, seed, windowId) => {
        if (creationFailure === "native") throw new Error("native tab creation failed");
        f.inventory.find(window => window.id === windowId).profiles[0].tabs.push({ id: "created", url: seed });
        f.targets.push({ type: "page", targetId: "created-target", url: seed, webSocketDebuggerUrl: "ws://mock.test/created-target" });
        if (creationFailure === "ambiguous") f.targets.push({ type: "page", targetId: "duplicate-target", url: seed });
        return { tabId: "created", profileName };
      },
      closeDiaWindow: async id => { f.closedWindows.push(id); f.inventory = f.inventory.filter(window => window.id !== id); },
      closeDiaTab: async id => {
        f.closedTabs.push(id);
        for (const window of f.inventory) for (const profile of window.profiles) profile.tabs = profile.tabs.filter(tab => tab.id !== id);
      },
      getDiaActiveProfile: async () => assert.fail("extra native profile read")
    }, cdp: {
      closeDownloadSubscriptions: () => {},
      createWindowTarget: async seed => {
        f.windowCreates++;
        f.inventory.unshift(page("agent", seed));
        f.targets.push({ type: "page", targetId: "seed-target", url: seed });
        return { targetId: "seed-target" };
      },
      getBrowserTargets: async () => { f.targetReads++; return f.targets; },
      closeTarget: async id => {
        f.closedTargets.push(id);
        f.targets = f.targets.filter(target => target.targetId !== id);
        for (const window of f.inventory) for (const profile of window.profiles) profile.tabs = profile.tabs.filter(tab => tab.id !== "agent-tab");
        return { success: true };
      },
      navigateTarget: async (target, destination) => {
        f.navigations++;
        assert.equal(target.targetId, "created-target"); assert.equal(destination, url);
        return navigate(target, destination);
      },
      activateTarget: async id => ({ activated: id === "created-target" }),
      evaluateTarget: async target => target.targetId
    }
  });
  f.closeOwnWindows = bridge.closeOwnWindows;
  f.run = async (tool, args) => {
    const result = await handlers.get(tool)(args);
    return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
  };
  return f;
}

const failures = [
  ["returned download error", "net::ERR_ABORTED", false],
  ["thrown download error", "net::ERR_ABORTED", true],
  ["returned prefixed download error", "Navigation failed: net::ERR_ABORTED", false, "net::ERR_ABORTED"],
  ["thrown prefixed download error", "Navigation failed: net::ERR_ABORTED", true, "net::ERR_ABORTED"],
  ["returned navigation error", "net::ERR_NAME_NOT_RESOLVED", false],
  ["thrown navigation error", "navigation socket failed", true],
  ["returned prefixed navigation error", "Navigation failed: net::ERR_NAME_NOT_RESOLVED", false, "net::ERR_NAME_NOT_RESOLVED"],
  ["thrown prefixed navigation error", "Navigation failed: net::ERR_NAME_NOT_RESOLVED", true, "net::ERR_NAME_NOT_RESOLVED"],
  ["download code within unrelated text", "navigation response mentions net::ERR_ABORTED unexpectedly", true]
];
const routes = [
  ["dia_window_create", false],
  ["dia_tab_create", false],
  ["dia_tab_create", true],
  ["dia_tab_create", true, "agent"]
];

for (const [tool, existing, windowId] of routes) for (const [name, errorText, throws, normalizedErrorText = errorText] of failures) {
  test(`${tool} existing=${existing} explicit=${Boolean(windowId)} keeps the window and binding on ${name}`, async t => {
    const f = fixture(t, async () => { if (throws) throw new Error(errorText); return { errorText }; }, { existing });
    const result = await f.run(tool, { profileName: "Charlie", url, target: "agent", windowId });
    assert.match(result.error, /; agent window agent kept open with tab created$/);
    assert.ok(f.tabError instanceof tabs.TabNavigationError);
    assert.deepEqual([f.tabError.tabId, f.tabError.targetId, f.tabError.profileName, f.tabError.url, f.tabError.errorText],
      ["created", "created-target", "Charlie", url, normalizedErrorText]);
    assert.match(result.error, /^Created Dia tab created \(target created-target\) in profile Charlie, but navigation failed:/);
    if (normalizedErrorText === "net::ERR_ABORTED") assert.ok(result.error.includes("this usually means the URL is a file download (Dia doesn't render it); open the page that links or embeds it instead, or fetch it with dia_evaluate from a tab on that site."));
    else assert.doesNotMatch(result.error, /file download/);
    assert.deepEqual(f.closedWindows, []);
    assert.deepEqual(f.closedTabs, []);
    assert.deepEqual(f.closedTargets, existing ? [] : ["seed-target"]);
    assert.equal(f.windowCreates, existing ? 0 : 1);
    assert.equal(f.navigations, 1);
    assert.equal(f.inventoryReads, existing ? 1 : 2);
    assert.equal(f.targetReads, existing ? 1 : 4);
    const { createdEpoch, createdAt, newWindow, ...binding } = f.bindings.get("created");
    assert.ok(Number.isInteger(createdEpoch)); assert.ok(Number.isFinite(createdAt)); assert.equal(newWindow, existing ? undefined : true);
    assert.deepEqual(binding, { tabId: "created", profileName: "Charlie", targetId: "created-target", browserContextId: "default", windowId: "agent" });
    const [entry] = f.readRegistry();
    assert.equal(entry.windowId, "agent"); assert.equal(entry.pending, undefined); assert.equal(entry.pid, process.pid);
    assert.equal(windows.classifyWindows(f.inventory, f.readRegistry())[0].owner, "this_session");
    assert.ok(f.logs.some(line => line.name === "tool.call" && line.error?.tag === "navigation_error"));
    assert.equal((await f.run("dia_evaluate", { profileName: "Charlie", targetId: "created-target", expression: "1" })).result, "created-target");
    assert.equal((await f.run("dia_tab_activate", { profileName: "Charlie", tabId: "created" })).activated, true);
    assert.equal((await f.run("dia_window_close", { windowId: "agent" })).closed, true);
    assert.deepEqual(f.closedWindows, ["agent"]); assert.deepEqual(f.readRegistry(), []);
  });
}

for (const tool of ["dia_window_create", "dia_tab_create"]) for (const errorText of ["net::ERR_ABORTED", "net::ERR_NAME_NOT_RESOLVED"]) test(`${tool} preserves an adopted window and the specific navigation error: ${errorText}`, async t => {
  const f = fixture(t, async () => ({ errorText }), { recovered: true });
  const result = await f.run(tool, { profileName: "Charlie", url, target: "agent" });
  assert.ok(f.tabError instanceof tabs.TabNavigationError);
  assert.match(result.error, /; agent window agent kept open with tab created$/);
  assert.doesNotMatch(result.error, /recovered agent window preserved|agent window closed|cleanup failed/);
  assert.equal(f.windowCreates, 0); assert.equal(f.navigations, 1);
  assert.deepEqual(f.closedWindows, []); assert.deepEqual(f.closedTabs, []); assert.deepEqual(f.closedTargets, []);
  assert.equal(f.bindings.get("created").targetId, "created-target");
  assert.ok(f.inventory.find(window => window.id === "agent").profiles[0].tabs.some(tab => tab.id === "sibling"));
  const [entry] = f.readRegistry();
  assert.equal(entry.windowId, "agent"); assert.equal(entry.recoveredFromPending, true); assert.equal(entry.adopted, true);
  assert.equal(windows.classifyWindows(f.inventory, f.readRegistry())[0].owner, "this_session");
  assert.ok(f.logs.some(line => line.name === "tool.call" && line.error?.tag === "navigation_error"));
});

function navigationSockets(t, errorText, { holdNavigation = false, downloadBegin, isDownload, historyFailure = false, holdHistory = false } = {}) {
  const sockets = [], requests = [];
  let navigationStarted, replyNavigation, historyStarted;
  const navigating = new Promise(resolve => { navigationStarted = resolve; });
  const readingHistory = new Promise(resolve => { historyStarted = resolve; });
  class Socket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = Socket.CONNECTING;
    constructor(endpoint) {
      super(); assert.equal(endpoint, "ws://mock.test/created-target"); sockets.push(this);
      queueMicrotask(() => { this.readyState = Socket.OPEN; this.dispatchEvent(new Event("open")); });
    }
    send(text) {
      const { id, method, params } = JSON.parse(text); requests.push({ method, params });
      assert.ok(["Page.enable", "Page.navigate", "Page.getNavigationHistory"].includes(method));
      const result = method === "Page.navigate" ? { errorText, ...(isDownload === undefined ? {} : { isDownload }) }
        : method === 'Page.getNavigationHistory' ? { currentIndex: 0, entries: [{ id: 1, url: 'about:blank' }] } : {};
      const reply = () => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, result }) }));
      const begin = () => {
        const observer = sockets[1];
        observer.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method: 'Page.downloadWillBegin', params: {
          guid: 'download-id', url: 'https://objects.example.test/PRIVATE_PATH/PRIVATE_NAME.zip?token=SECRET', suggestedFilename: 'PRIVATE_NAME.zip'
        } }) }));
      };
      if (method === "Page.navigate") {
        replyNavigation = reply; navigationStarted();
        if (holdNavigation) return;
        if (downloadBegin === 'before') queueMicrotask(begin);
        if (downloadBegin === 'after') setImmediate(begin);
      }
      if (method === 'Page.getNavigationHistory' && historyFailure) throw new Error('history baseline unavailable');
      if (method === 'Page.getNavigationHistory' && holdHistory) { historyStarted(); return; }
      queueMicrotask(reply);
    }
    close() {
      if (this.readyState === Socket.CLOSED) return;
      this.readyState = Socket.CLOSED; this.dispatchEvent(new Event("close"));
    }
    terminate() { this.close(); }
  }
  const original = socketTransport.create;
  socketTransport.create = endpoint => new Socket(endpoint);
  t.after(() => { closeDownloadSubscriptions(); for (const socket of sockets) socket.close(); socketTransport.create = original; });
  return { sockets, requests, navigating, readingHistory, setDownloadBegin: value => { downloadBegin = value; }, replyNavigation: () => replyNavigation() };
}

for (const tool of ['dia_window_create', 'dia_tab_create']) for (const downloadBegin of ['before', 'after']) {
  test(`${tool} returns success for a download event ${downloadBegin} ERR_ABORTED and keeps its binding`, async t => {
    const { requests } = navigationSockets(t, 'net::ERR_ABORTED', { downloadBegin, isDownload: true });
    const f = fixture(t, navigateTarget);
    const result = await f.run(tool, { profileName: 'Charlie', url, target: 'agent' });
    assert.equal(result.downloadStarted, true); assert.equal(result.tabId, 'created');
    assert.equal(result.windowId, 'agent'); assert.equal(f.bindings.get('created').targetId, 'created-target');
    assert.deepEqual(f.closedWindows, []); assert.deepEqual(f.closedTabs, []);
    assert.equal(requests.filter(request => request.method === 'Page.navigate').length, 1);
    const navigation = safeLine(f.logs.find(line => line.name === 'tab.navigate'));
    assert.equal(navigation.ok, true);
    assert.deepEqual([navigation.props.downloadStarted, navigation.props.tabClosedAfter, navigation.props.resultToCaller, navigation.props.fileExtension], [true, false, 'ok', 'zip']);
    assert.equal(f.logs.find(line => line.name === 'tool.call').ok, true);
    assert.equal(f.logs.find(line => line.name === 'tool.call').props.downloadStarted, true);
    assert.doesNotMatch(JSON.stringify(f.logs.map(line => safeLine(line))), /PRIVATE_PATH|PRIVATE_NAME|SECRET|objects\.example/);
    assert.equal((await f.run('dia_window_close', { windowId: 'agent' })).closed, true);
  });
}

test('an unobserved download remains an error with the retained window and explicit false metadata', async t => {
  navigationSockets(t, 'net::ERR_ABORTED', { isDownload: true });
  const f = fixture(t, navigateTarget);
  const result = await f.run('dia_tab_create', { profileName: 'Charlie', url, target: 'agent' });
  assert.match(result.error, /file download.*agent window agent kept open with tab created/);
  const navigation = safeLine(f.logs.find(line => line.name === 'tab.navigate'));
  assert.equal(navigation.ok, false); assert.equal(navigation.props.downloadStarted, false);
  assert.equal(navigation.props.tabClosedAfter, false); assert.equal(navigation.props.resultToCaller, 'error');
  assert.deepEqual(f.closedWindows, []); assert.equal(f.bindings.get('created').targetId, 'created-target');
});

for (const tool of ['dia_navigate', 'dia_cdp']) test(`${tool} returns download success and never reuses an earlier start event`, async t => {
  const { setDownloadBegin } = navigationSockets(t, 'net::ERR_ABORTED', { downloadBegin: 'before', isDownload: true });
  const f = fixture(t, navigateTarget);
  await f.run('dia_tab_create', { profileName: 'Charlie', url, target: 'agent' });
  const args = { profileName: 'Charlie', targetId: 'created-target', url, method: 'Page.navigate', params: { url } };
  const result = await f.run(tool, args);
  assert.equal(result.result.downloadStarted, true);
  setDownloadBegin(undefined);
  const failure = await f.run(tool, args);
  assert.match(failure.error, /Navigation failed/);
  const calls = f.logs.filter(line => line.name === 'tool.call');
  assert.equal(calls.at(-1).ok, false); assert.equal(calls.at(-1).props.downloadStarted, false);
  assert.equal(calls.at(-1).props.resultToCaller, 'error');
  assert.equal(f.logs.filter(line => line.name === 'tab.navigate').length, 3);
});

test('a deadline after a download start still cleans up creation and records the actual closure and caller error', async t => {
  const { readingHistory } = navigationSockets(t, 'net::ERR_ABORTED', { downloadBegin: 'before', isDownload: true, holdHistory: true });
  const f = fixture(t, navigateTarget, { toolTimeoutMs: 1000 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = f.run('dia_tab_create', { profileName: 'Charlie', url, target: 'agent' });
  await readingHistory;
  t.mock.timers.tick(1001);
  const result = await running;
  await Promise.all([f.tabFailed, f.windowCleaned, f.tabCleaned]);
  assert.match(result.error, /timed out.*agent window closed/);
  const navigation = f.logs.find(line => line.name === 'tab.navigate');
  assert.equal(navigation.props.downloadStarted, true);
  assert.equal(navigation.props.resultToCaller, 'error'); assert.equal(navigation.props.tabClosedAfter, true);
  assert.deepEqual(f.closedWindows, ['agent']); assert.equal(f.bindings.size, 0);
});

test('download navigation records the actual caller error if a later history baseline fails', async t => {
  navigationSockets(t, 'net::ERR_ABORTED', { downloadBegin: 'before', isDownload: true, historyFailure: true });
  const f = fixture(t, navigateTarget);
  const result = await f.run('dia_tab_create', { profileName: 'Charlie', url, target: 'agent' });
  assert.match(result.error, /kept open/);
  const navigation = safeLine(f.logs.find(line => line.name === 'tab.navigate'));
  assert.equal(navigation.ok, true); assert.equal(navigation.props.downloadStarted, true);
  assert.equal(navigation.props.resultToCaller, 'error'); assert.equal(navigation.props.tabClosedAfter, false);
});

test('a download event cannot suppress an unrelated navigation failure', async t => {
  navigationSockets(t, 'net::ERR_NAME_NOT_RESOLVED', { downloadBegin: 'before' });
  const f = fixture(t, navigateTarget);
  const result = await f.run('dia_tab_create', { profileName: 'Charlie', url, target: 'agent' });
  assert.match(result.error, /ERR_NAME_NOT_RESOLVED/);
  const call = f.logs.find(line => line.name === 'tool.call');
  assert.equal(call.ok, false); assert.equal(call.props.errorClass, 'net_dns');
  assert.equal(call.props.downloadStarted, true); assert.equal(call.props.resultToCaller, 'error');
});

for (const errorText of ["net::ERR_ABORTED", "net::ERR_NAME_NOT_RESOLVED"]) test(`real navigateTarget preserves the window and normalizes the socket reply ${errorText}`, async t => {
  const { sockets, requests } = navigationSockets(t, errorText);
  const f = fixture(t, navigateTarget);
  const result = await f.run("dia_window_create", { profileName: "Charlie", url });
  assert.match(result.error, /; agent window agent kept open with tab created$/);
  if (errorText === "net::ERR_ABORTED") assert.match(result.error, /this usually means the URL is a file download/);
  else assert.doesNotMatch(result.error, /file download/);
  assert.ok(f.tabError instanceof tabs.TabNavigationError);
  assert.equal(f.tabError.cause.message, `Navigation failed: ${errorText}`);
  assert.equal(f.tabError.errorText, errorText);
  assert.ok(result.error.includes(`but navigation failed: ${errorText}.`));
  assert.deepEqual(f.closedWindows, []); assert.deepEqual(f.closedTargets, ["seed-target"]);
  assert.deepEqual(f.closedTabs, []);
  assert.equal(f.readRegistry()[0].windowId, "agent"); assert.equal(f.readRegistry()[0].pending, undefined);
  assert.equal(f.bindings.get("created").targetId, "created-target");
  assert.deepEqual(requests, [{ method: "Page.enable", params: {} }, { method: "Page.navigate", params: { url } }]);
  assert.equal(sockets.length, 2);
  assert.ok(f.logs.some(line => line.name === "tool.call" && line.error?.tag === "navigation_error"));
  assert.equal((await f.run("dia_tab_activate", { profileName: "Charlie", tabId: "created" })).activated, true);
  assert.equal((await f.run("dia_window_close", { windowId: "agent" })).closed, true);
  assert.deepEqual(f.readRegistry(), []);
});

for (const tool of ["dia_window_create", "dia_tab_create"]) test(`${tool} deadline during real navigateTarget closes the window before a late download error`, async t => {
  const { sockets, requests, navigating, replyNavigation } = navigationSockets(t, "net::ERR_ABORTED", { holdNavigation: true });
  const f = fixture(t, navigateTarget, { toolTimeoutMs: 1000 });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = f.run(tool, { profileName: "Charlie", url, target: "agent" });
  await navigating;
  assert.equal(f.bindings.get("created").targetId, "created-target");
  t.mock.timers.tick(1001);
  const result = await running;
  await Promise.all([f.tabFailed, f.windowCleaned, f.tabCleaned]);
  assert.match(result.error, new RegExp(`${tool} timed out after 1000ms.*agent window closed`));
  assert.doesNotMatch(result.error, /kept open|file download/);
  assert.equal(f.tabError instanceof tabs.TabNavigationError, false);
  assert.equal(f.tabError.message, `${tool} timed out after 1000ms`);
  assert.deepEqual(f.closedWindows, ["agent"]); assert.deepEqual(f.closedTabs, ["created"]);
  assert.deepEqual(f.readRegistry(), []); assert.equal(f.bindings.size, 0);
  assert.deepEqual(requests, [{ method: "Page.enable", params: {} }, { method: "Page.navigate", params: { url } }]);
  assert.equal(sockets.length, 2); assert.ok(sockets.every(socket => socket.readyState === 3));
  replyNavigation();
  assert.deepEqual(f.closedWindows, ["agent"]); assert.equal(f.bindings.size, 0); assert.equal(f.navigations, 1);
  const call = f.logs.find(line => line.name === "tool.call");
  assert.equal(call.error.tag, "deadline"); assert.equal(call.props.deadlineHit, true);
});

for (const creationFailure of ["native", "ambiguous"]) for (const tool of ["dia_window_create", "dia_tab_create"]) {
  test(`${tool} still closes a newly created window after ${creationFailure} tab creation fails`, async t => {
    const f = fixture(t, () => assert.fail("must not navigate"), { creationFailure });
    const result = await f.run(tool, { profileName: "Charlie", url, target: "agent" });
    assert.match(result.error, /agent window closed$/); assert.doesNotMatch(result.error, /kept open|file download/);
    assert.equal(f.tabError instanceof tabs.TabNavigationError, false);
    assert.deepEqual(f.closedWindows, ["agent"]); assert.deepEqual(f.readRegistry(), []); assert.equal(f.bindings.size, 0);
  });
}

test("navigation failure leaves an ordinary owned window for session cleanup", async t => {
  const f = fixture(t, async () => ({ errorText: "net::ERR_ABORTED" }));
  await f.run("dia_window_create", { profileName: "Charlie", url });
  assert.deepEqual(f.closedWindows, []); assert.equal(f.readRegistry().length, 1);
  await f.closeOwnWindows();
  assert.deepEqual(f.closedWindows, ["agent"]); assert.deepEqual(f.readRegistry(), []);
});
