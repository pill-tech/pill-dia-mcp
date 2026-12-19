// dia_cdp's session-scoped commands (emulation, injected scripts, permissions...)
// run over one long-lived socket per (owner, tab), so Chromium keeps their effect
// after the call returns. Mock DevTools sockets record which socket each command
// used and whether it is still open.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callTarget, evaluateTarget, screenshotTarget, closeTarget, closeTargetViaBrowser, closeDownloadSubscriptions,
  releaseDownloadSubscriptions, isSessionScopedCdpMethod, socketTransport } from '../src/cdp.js';
import { ownerContext } from '../src/session-owner.js';
import { inventoryCall } from '../src/inventory-context.js';
import { createBridge } from '../src/server.js';

const page = (id = 'T1') => ({ targetId: id, type: 'page', url: 'https://example.test/', webSocketDebuggerUrl: `ws://mock.test/devtools/page/${id}` });
const ownerA = { pid: 4242, daemonStartedAt: '2026-12-19T00:00:00.000Z', sessionId: 'session-a' };
const ownerB = { pid: 4242, daemonStartedAt: '2026-12-19T00:00:00.000Z', sessionId: 'session-b' };
const persist = (target, method, params = {}) => callTarget(target, method, params, undefined, { persistSession: true });

function fixture(t, { holdOpen = false, hang = new Set() } = {}) {
  const sockets = [], requests = [], opens = [];
  class Socket extends EventTarget {
    readyState = 0;
    constructor(url) {
      super(); this.url = url; sockets.push(this);
      const open = () => { if (this.readyState !== 0) return; this.readyState = 1; this.dispatchEvent(new Event('open')); };
      if (holdOpen) opens.push(open); else queueMicrotask(open);
    }
    send(text) {
      const { id, method, params } = JSON.parse(text);
      requests.push({ method, params, socket: this });
      if (hang.has(method)) return;
      let result = {};
      if (method === 'Page.captureScreenshot') result = { data: 'iVBORw0KGgo=' };
      if (method === 'Runtime.evaluate') result = { result: { type: 'number', value: 390 } };
      if (method === 'Page.navigate') result = { frameId: 'frame', loaderId: 'loader' };
      if (method === 'Page.addScriptToEvaluateOnNewDocument') result = { identifier: '1' };
      if (method === 'Target.closeTarget') result = { success: true };
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) })));
    }
    drop() { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new Event('close')); }
    close() { this.drop(); }
    terminate() { this.drop(); }
  }
  t.mock.method(socketTransport, 'create', url => new Socket(url));
  t.mock.method(globalThis, 'fetch', async url => {
    if (/\/json\/version$/.test(url)) return new Response(JSON.stringify({ webSocketDebuggerUrl: 'ws://mock.test/devtools/browser/b' }));
    if (/\/json\/close\//.test(url)) return new Response('Target is closing');
    return new Response(JSON.stringify([]));
  });
  t.after(closeDownloadSubscriptions);
  const socketsFor = method => [...new Set(requests.filter(request => request.method === method).map(request => request.socket))];
  const only = method => { const found = socketsFor(method); assert.equal(found.length, 1, method); return found[0]; };
  return { sockets, requests, opens, socketsFor, only };
}

test('session-scoped methods are the stateful CDP domains and per-session Page, Browser, Security, Runtime and Storage commands', () => {
  for (const method of ['Emulation.setDeviceMetricsOverride', 'Emulation.clearDeviceMetricsOverride', 'Emulation.setTouchEmulationEnabled',
    'Emulation.setEmulatedMedia', 'Network.setExtraHTTPHeaders', 'Overlay.setShowFPSCounter', 'Fetch.enable', 'CSS.enable', 'DOM.getDocument',
    'Accessibility.enable', 'Animation.setPlaybackRate', 'Audits.enable', 'Log.enable', 'Performance.enable',
    'Page.addScriptToEvaluateOnNewDocument', 'Page.removeScriptToEvaluateOnNewDocument', 'Page.setBypassCSP', 'Page.setLifecycleEventsEnabled',
    'Page.setDownloadBehavior', 'Page.setFontFamilies', 'Page.setFontSizes', 'Page.setWebLifecycleState', 'Page.setInterceptFileChooserDialog',
    'Browser.grantPermissions', 'Browser.setPermission', 'Browser.resetPermissions', 'Browser.setDownloadBehavior',
    'Security.setIgnoreCertificateErrors', 'Security.setOverrideCertificateErrors', 'Runtime.addBinding', 'Runtime.removeBinding',
    'Storage.overrideQuotaForOrigin']) assert.equal(isSessionScopedCdpMethod(method), true, method);
  for (const method of ['Page.navigate', 'Page.captureScreenshot', 'Page.getNavigationHistory', 'Page.reload', 'Runtime.evaluate',
    'Input.dispatchMouseEvent', 'Target.closeTarget', 'Browser.getVersion', 'DOMStorage.getDOMStorageItems', 'DOMSnapshot.captureSnapshot',
    'Emulation', '.Emulation', 'emulation.setDeviceMetricsOverride', '', undefined, null, 42]) assert.equal(isSessionScopedCdpMethod(method), false, String(method));
});

test('1: emulation commands share one socket that stays open while dia_evaluate and dia_screenshot run on their own', async t => {
  const f = fixture(t), target = page();
  await persist(target, 'Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await persist(target, 'Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await persist(target, 'Emulation.setEmulatedMedia', { features: [{ name: 'pointer', value: 'coarse' }] });
  const session = f.only('Emulation.setDeviceMetricsOverride');
  assert.equal(f.only('Emulation.setTouchEmulationEnabled'), session);
  assert.equal(f.only('Emulation.setEmulatedMedia'), session);
  assert.equal(session.readyState, 1, 'the session stays open after dia_cdp returns');
  assert.equal((await evaluateTarget(target, 'innerWidth')).result.value, 390);
  assert.equal(session.readyState, 1, 'dia_evaluate leaves the session open');
  assert.equal(await screenshotTarget(target), 'iVBORw0KGgo=');
  assert.equal(session.readyState, 1, 'dia_screenshot leaves the session open');
  const evaluate = f.only('Runtime.evaluate'), capture = f.only('Page.captureScreenshot');
  assert.notEqual(evaluate, session); assert.notEqual(capture, session);
  assert.equal(evaluate.readyState, 3, 'dia_evaluate still uses a transient socket');
  assert.equal(capture.readyState, 3, 'dia_screenshot still uses a transient socket');
  assert.deepEqual(f.requests.filter(request => request.socket === session).map(request => request.method),
    ['Emulation.setDeviceMetricsOverride', 'Emulation.setTouchEmulationEnabled', 'Emulation.setEmulatedMedia'], 'nothing else rides the session');
});

test('2: clearDeviceMetricsOverride goes over the exact socket that set the override', async t => {
  const f = fixture(t), target = page();
  await persist(target, 'Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await evaluateTarget(target, 'innerWidth');
  await persist(target, 'Emulation.clearDeviceMetricsOverride');
  assert.equal(f.only('Emulation.clearDeviceMetricsOverride'), f.only('Emulation.setDeviceMetricsOverride'));
  assert.equal(f.only('Emulation.clearDeviceMetricsOverride').readyState, 1);
});

test('3: injected scripts are added and removed over the same socket', async t => {
  const f = fixture(t), target = page();
  const { identifier } = await persist(target, 'Page.addScriptToEvaluateOnNewDocument', { source: 'window.__x = 1' });
  await persist(target, 'Page.removeScriptToEvaluateOnNewDocument', { identifier });
  assert.equal(f.only('Page.removeScriptToEvaluateOnNewDocument'), f.only('Page.addScriptToEvaluateOnNewDocument'));
  assert.equal(f.only('Page.addScriptToEvaluateOnNewDocument').readyState, 1);
});

test('4: releasing one MCP session closes only its own sessions', async t => {
  const f = fixture(t), target = page();
  await ownerContext.run(ownerA, () => persist(target, 'Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true }));
  await ownerContext.run(ownerB, () => persist(target, 'Emulation.setDeviceMetricsOverride', { width: 834, height: 1194, deviceScaleFactor: 2, mobile: true }));
  const [a, b] = f.socketsFor('Emulation.setDeviceMetricsOverride');
  assert.ok(a && b && a !== b, 'each owner has its own session on the same tab');
  releaseDownloadSubscriptions(ownerA);
  assert.equal(a.readyState, 3, "owner A's session closed");
  assert.equal(b.readyState, 1, "owner B's session stays open");
  await ownerContext.run(ownerB, () => persist(target, 'Emulation.clearDeviceMetricsOverride'));
  assert.equal(f.only('Emulation.clearDeviceMetricsOverride'), b);
});

test('5: process shutdown closes every session', async t => {
  const f = fixture(t);
  await persist(page('T1'), 'Emulation.setEmulatedMedia', { media: 'print' });
  await ownerContext.run(ownerA, () => persist(page('T2'), 'Browser.grantPermissions', { permissions: ['geolocation'] }));
  const sessions = [f.only('Emulation.setEmulatedMedia'), f.only('Browser.grantPermissions')];
  assert.deepEqual(sessions.map(socket => socket.readyState), [1, 1]);
  closeDownloadSubscriptions();
  assert.deepEqual(sessions.map(socket => socket.readyState), [3, 3]);
});

test('6: closing a tab, by HTTP or through the browser, closes its sessions for every owner and no other tab', async t => {
  const f = fixture(t);
  await persist(page('T1'), 'Emulation.setTouchEmulationEnabled', { enabled: true });
  await ownerContext.run(ownerA, () => persist(page('T1'), 'Emulation.setTouchEmulationEnabled', { enabled: true }));
  await persist(page('T2'), 'Emulation.setTouchEmulationEnabled', { enabled: true });
  await persist(page('T3'), 'Emulation.setTouchEmulationEnabled', { enabled: true });
  const [t1, t1a, t2, t3] = f.socketsFor('Emulation.setTouchEmulationEnabled');
  await closeTarget('T1');
  assert.deepEqual([t1, t1a, t2, t3].map(socket => socket.readyState), [3, 3, 1, 1]);
  await closeTargetViaBrowser('T2');
  assert.deepEqual([t2, t3].map(socket => socket.readyState), [3, 1]);
  await persist(page('T3'), 'Emulation.setTouchEmulationEnabled', { enabled: false });
  assert.equal(f.socketsFor('Emulation.setTouchEmulationEnabled').at(-1), t3, 'the untouched tab keeps its session');
});

test('7: a dropped socket is evicted and the next call opens a fresh session', async t => {
  const f = fixture(t), target = page();
  await persist(target, 'Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  const first = f.only('Emulation.setDeviceMetricsOverride');
  first.drop(); // tab crash, Dia restart
  await persist(target, 'Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  const [, second] = f.socketsFor('Emulation.setDeviceMetricsOverride');
  assert.ok(second && second !== first && second.readyState === 1);
  // A socket that closed without a close event is not reused either.
  second.readyState = 3;
  await persist(target, 'Emulation.setEmulatedMedia', { media: 'screen' });
  const third = f.only('Emulation.setEmulatedMedia');
  assert.ok(third !== second && third.readyState === 1);
});

test('7b: an aborted or expired command keeps the session and its overrides', async t => {
  const f = fixture(t, { hang: new Set(['Overlay.setShowFPSCounter']) }), target = page();
  await persist(target, 'Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  const session = f.only('Emulation.setDeviceMetricsOverride');
  const controller = new AbortController();
  const pending = inventoryCall.run({ signal: controller.signal }, () => persist(target, 'Overlay.setShowFPSCounter', { show: true }));
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(new Error('tool deadline'));
  await assert.rejects(pending, /tool deadline/);
  assert.equal(session.readyState, 1, 'cancelling one command does not revert the others');
  await assert.rejects(callTarget(target, 'Overlay.setShowFPSCounter', { show: true }, 20, { persistSession: true }), /Timed out after 20ms/);
  assert.equal(session.readyState, 1, 'a timed-out command does not revert the others');
  await persist(target, 'Emulation.clearDeviceMetricsOverride');
  assert.equal(f.only('Emulation.clearDeviceMetricsOverride'), session);
});

test('7c: concurrent first calls share one open, and a tab closed mid-open never keeps the late socket', async t => {
  const f = fixture(t, { holdOpen: true }), target = page();
  const both = Promise.all([persist(target, 'Emulation.setTouchEmulationEnabled', { enabled: true }), persist(target, 'Emulation.setEmulatedMedia', { media: 'print' })]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sockets.length, 1, 'one socket for both callers');
  f.opens.shift()();
  await both;
  assert.equal(f.only('Emulation.setTouchEmulationEnabled'), f.only('Emulation.setEmulatedMedia'));

  const late = persist(page('T9'), 'Emulation.setEmulatedMedia', { media: 'screen' });
  await new Promise(resolve => setImmediate(resolve));
  const opening = f.sockets.at(-1);
  await closeTarget('T9');
  f.opens.shift()();
  await assert.rejects(late, /session closed while connecting/);
  assert.equal(opening.readyState, 3, 'the late socket is closed, not retained');
  const retry = persist(page('T9'), 'Emulation.setEmulatedMedia', { media: 'screen' });
  await new Promise(resolve => setImmediate(resolve));
  f.opens.shift()();
  await retry;
  assert.notEqual(f.requests.at(-1).socket, opening);
});

test('8: Page.navigate and Page.captureScreenshot keep their own paths and leave an open session alone', async t => {
  const f = fixture(t), target = page();
  await persist(target, 'Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  const session = f.only('Emulation.setDeviceMetricsOverride');
  await callTarget(target, 'Page.navigate', { url: 'https://example.test/next' });
  const navigate = f.only('Page.navigate');
  assert.notEqual(navigate, session);
  assert.equal(f.only('Page.enable').url, target.webSocketDebuggerUrl, 'navigation still sets up the download observer');
  assert.notEqual(f.only('Page.enable'), session, 'the download observer stays separate from the session');
  await callTarget(target, 'Page.captureScreenshot', { format: 'png' });
  assert.notEqual(f.only('Page.captureScreenshot'), session);
  assert.equal(session.readyState, 1);
  assert.equal(navigate.readyState, 3); assert.equal(f.only('Page.captureScreenshot').readyState, 3);
});

test('8b: dia_cdp sends session-scoped methods with persistSession and every other method on its usual path', async t => {
  const handlers = new Map(), sent = [];
  const target = { type: 'page', targetId: 'abc', browserContextId: 'def', url: 'https://example.com/', webSocketDebuggerUrl: 'ws://example.test/' };
  createBridge({ logger: () => {}, toolTimeoutMs: 5000, gpuBurst: null, server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    readInventory: async () => ({ inventory: [{ id: '100', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: '101', url: 'https://example.com/' }] }] }] }),
    windows: { readRegistry: () => [], resolvePendingWindows: async () => ({ registry: [], targets: [] }) },
    cdp: { getBrowserTargets: async () => [target], getBrowserContexts: async () => [], getVersion: async () => ({}),
      callTarget: async (_target, method, params, timeoutMs, options) => { sent.push([method, options?.persistSession === true, timeoutMs]); return method === 'Page.captureScreenshot' ? { data: '' } : {}; } } });
  for (const method of ['Emulation.setDeviceMetricsOverride', 'Page.addScriptToEvaluateOnNewDocument', 'Browser.grantPermissions',
    'Page.navigate', 'Page.captureScreenshot', 'Runtime.evaluate', 'Input.dispatchMouseEvent']) {
    const result = await handlers.get('dia_cdp')({ profileName: 'Alpha', tabId: '101', method, params: method === 'Page.navigate' ? { url: 'https://example.com/b' } : {} });
    assert.ok(!result.isError, `${method}: ${JSON.stringify(result)}`);
  }
  assert.deepEqual(sent.filter(([method]) => method !== 'Page.getNavigationHistory').map(([method, persisted]) => [method, persisted]), [
    ['Emulation.setDeviceMetricsOverride', true], ['Page.addScriptToEvaluateOnNewDocument', true], ['Browser.grantPermissions', true],
    ['Page.navigate', false], ['Page.captureScreenshot', false], ['Runtime.evaluate', false], ['Input.dispatchMouseEvent', false]]);
  assert.ok(sent.filter(([method]) => method !== 'Page.getNavigationHistory').every(([, , timeoutMs]) => timeoutMs === undefined), 'the default CDP timeout applies');
});
