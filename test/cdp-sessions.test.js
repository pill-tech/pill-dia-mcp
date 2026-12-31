// dia_cdp's session-scoped commands (emulation, injected scripts, permissions...)
// run over one long-lived socket per (owner, tab), so Chromium keeps their effect
// after the call returns. Mock DevTools sockets record which socket each command
// used and whether it is still open.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callTarget, evaluateTarget, screenshotTarget, closeTarget, closeTargetViaBrowser, closeDownloadSubscriptions,
  releaseDownloadSubscriptions, isSessionScopedCdpMethod, refusedCdpMethodError, usesOwnerCdpSession, socketTransport, isStaleCdpError, withStaleRetry } from '../src/cdp.js';
import { ownerContext } from '../src/session-owner.js';
import { inventoryCall } from '../src/inventory-context.js';
import { logContext } from '../src/toollog.js';
import { createBridge } from '../src/server.js';
import { maskReply } from './mask-fixture.js';

const page = (id = 'T1') => ({ targetId: id, type: 'page', url: 'https://example.test/', webSocketDebuggerUrl: `ws://mock.test/devtools/page/${id}` });
const ownerA = { pid: 4242, daemonStartedAt: '2026-12-19T00:00:00.000Z', sessionId: 'session-a' };
const ownerB = { pid: 4242, daemonStartedAt: '2026-12-19T00:00:00.000Z', sessionId: 'session-b' };
const persist = (target, method, params = {}) => callTarget(target, method, params, undefined, { persistSession: true });

function fixture(t, { holdOpen = false, hang = new Set(), failing = new Set(), held = new Set(), releases = [] } = {}) {
  const sockets = [], requests = [], opens = [];
  class Socket extends EventTarget {
    readyState = 0;
    constructor(url) {
      super(); this.url = url; sockets.push(this);
      const open = () => { if (this.readyState !== 0) return; this.readyState = 1; this.dispatchEvent(new Event('open')); };
      if (holdOpen) opens.push(open); else queueMicrotask(open);
    }
    send(text) {
      const { id, method, params } = JSON.parse(text), masking = maskReply(method);
      if (masking) { queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result: masking }) }))); return; }
      requests.push({ method, params, socket: this });
      if (hang.has(method) || hang.has(`${method} ${params?.enabled}`)) return;
      if (held.has(method)) { releases.push(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result: {} }) }))); return; }
      if (failing.has(method)) { queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, error: { code: -32000, message: `${method} refused` } }) }))); return; }
      let result = {};
      if (method === 'Page.captureScreenshot') result = { data: 'iVBORw0KGgo=' };
      if (method === 'Runtime.evaluate') result = { result: { type: 'number', value: 390 } };
      if (method === 'Page.getNavigationHistory') result = { currentIndex: 0, entries: [{ id: 1, url: 'https://example.test/', transitionType: 'typed' }] };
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

test('session-scoped methods are the stateful CDP domains and per-session Page, Browser, Security, Input, Runtime and Storage commands', () => {
  for (const method of ['Emulation.setDeviceMetricsOverride', 'Emulation.clearDeviceMetricsOverride', 'Emulation.setTouchEmulationEnabled',
    'Emulation.setEmulatedMedia', 'Network.setExtraHTTPHeaders', 'Overlay.setShowFPSCounter', 'CSS.enable', 'DOM.getDocument',
    'Accessibility.enable', 'Animation.setPlaybackRate', 'Audits.enable', 'Log.enable', 'Performance.enable',
    'DeviceOrientation.setDeviceOrientationOverride', 'DeviceOrientation.clearDeviceOrientationOverride', 'WebAuthn.enable', 'WebAuthn.addVirtualAuthenticator',
    'Page.enable', 'Page.disable',
    'Page.addScriptToEvaluateOnNewDocument', 'Page.removeScriptToEvaluateOnNewDocument', 'Page.setBypassCSP', 'Page.setLifecycleEventsEnabled',
    'Page.setDownloadBehavior', 'Page.setFontFamilies', 'Page.setFontSizes', 'Page.setWebLifecycleState', 'Page.setInterceptFileChooserDialog',
    'Browser.grantPermissions', 'Browser.setPermission', 'Browser.resetPermissions', 'Browser.setDownloadBehavior',
    'Security.setIgnoreCertificateErrors', 'Input.setIgnoreInputEvents', 'Runtime.addBinding', 'Runtime.removeBinding',
    'Storage.overrideQuotaForOrigin', 'Input.dispatchMouseEvent', 'Input.dispatchDragEvent', 'Input.cancelDragging', 'Input.dispatchTouchEvent']) assert.equal(isSessionScopedCdpMethod(method), true, method);
  // Event-driven interception is refused by dia_cdp, never kept on a session.
  for (const method of ['Fetch.enable', 'Fetch.continueRequest', 'Security.setOverrideCertificateErrors', 'Input.dispatchKeyEvent', 'Input.insertText',
    'Input.setInterceptDrags', 'Input.emulateTouchFromMouseEvent'])
    assert.equal(isSessionScopedCdpMethod(method), false, method);
  for (const method of ['Page.navigate', 'Page.captureScreenshot', 'Page.getNavigationHistory', 'Page.reload', 'Runtime.evaluate',
    'Target.closeTarget', 'Browser.getVersion', 'DOMStorage.getDOMStorageItems', 'DOMSnapshot.captureSnapshot',
    'Emulation', '.Emulation', 'emulation.setDeviceMetricsOverride', '', undefined, null, 42]) assert.equal(isSessionScopedCdpMethod(method), false, String(method));
});

test('1: emulation commands share one socket that stays open while dia_evaluate runs on its own and dia_screenshot rides it', async t => {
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
  const evaluate = f.only('Runtime.evaluate');
  assert.notEqual(evaluate, session);
  assert.equal(evaluate.readyState, 3, 'dia_evaluate still uses a transient socket');
  assert.equal(f.only('Page.captureScreenshot'), session, 'dia_screenshot captures on the session that holds the emulation');
  assert.deepEqual(f.requests.filter(request => request.socket === session).map(request => request.method),
    ['Emulation.setDeviceMetricsOverride', 'Emulation.setTouchEmulationEnabled', 'Emulation.setEmulatedMedia', 'Page.captureScreenshot'], 'nothing else rides the session');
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

test('8: Page.navigate keeps its own path beside an open session, and captureScreenshot borrows it only when asked', async t => {
  const f = fixture(t), target = page();
  await persist(target, 'Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  const session = f.only('Emulation.setDeviceMetricsOverride');
  await callTarget(target, 'Page.navigate', { url: 'https://example.test/next' });
  const navigate = f.only('Page.navigate');
  assert.notEqual(navigate, session);
  assert.equal(f.only('Page.enable').url, target.webSocketDebuggerUrl, 'navigation still sets up the download observer');
  assert.notEqual(f.only('Page.enable'), session, 'the download observer stays separate from the session');
  assert.equal(navigate.readyState, 3);
  await callTarget(target, 'Page.captureScreenshot', { format: 'png' }, undefined, { useOwnerSession: true });
  assert.equal(f.only('Page.captureScreenshot'), session);
  await callTarget(target, 'Page.captureScreenshot', { format: 'png' });
  const own = f.socketsFor('Page.captureScreenshot').at(-1);
  assert.ok(own !== session && own.readyState === 3, 'without the option: a transient socket');
  assert.equal(session.readyState, 1);
});

test('8b: dia_cdp sends session-scoped methods with persistSession, captures with useOwnerSession and every other method on its usual path', async t => {
  const handlers = new Map(), sent = [];
  const target = { type: 'page', targetId: 'abc', browserContextId: 'def', url: 'https://example.com/', webSocketDebuggerUrl: 'ws://example.test/' };
  createBridge({ logger: () => {}, toolTimeoutMs: 5000, gpuBurst: null, server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    readInventory: async () => ({ inventory: [{ id: '100', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: '101', url: 'https://example.com/' }] }] }] }),
    windows: { readRegistry: () => [], resolvePendingWindows: async () => ({ registry: [], targets: [] }) },
    cdp: { getBrowserTargets: async () => [target], getBrowserContexts: async () => ({ browserContextIds: [], defaultBrowserContextId: 'def' }), getVersion: async () => ({}),
      callTarget: async (_target, method, params, timeoutMs, options) => { sent.push([method, options?.persistSession === true ? 'persist' : options?.useOwnerSession === true ? 'borrow' : 'usual', timeoutMs, params]); return method === 'Page.captureScreenshot' ? { data: '' } : {}; } } });
  for (const method of ['Emulation.setDeviceMetricsOverride', 'Page.addScriptToEvaluateOnNewDocument', 'Browser.grantPermissions',
    'Page.navigate', 'Page.captureScreenshot', 'Page.printToPDF', 'Page.getLayoutMetrics', 'Runtime.evaluate', 'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent']) {
    const result = await handlers.get('dia_cdp')({ profileName: 'Alpha', tabId: '101', method, params: method === 'Page.navigate' ? { url: 'https://example.com/b' } : {} });
    assert.ok(!result.isError, `${method}: ${JSON.stringify(result)}`);
  }
  assert.deepEqual(sent.filter(([method]) => method !== 'Page.getNavigationHistory').map(([method, route]) => [method, route]), [
    ['Emulation.setDeviceMetricsOverride', 'persist'], ['Page.addScriptToEvaluateOnNewDocument', 'persist'], ['Browser.grantPermissions', 'persist'],
    ['Page.navigate', 'usual'], ['Page.captureScreenshot', 'borrow'], ['Page.printToPDF', 'borrow'], ['Page.getLayoutMetrics', 'borrow'],
    ['Runtime.evaluate', 'usual'], ['Input.dispatchMouseEvent', 'persist'], ['Input.dispatchKeyEvent', 'usual']]);
  assert.ok(sent.filter(([method]) => method !== 'Page.getNavigationHistory').every(([, , timeoutMs]) => timeoutMs === undefined), 'the default CDP timeout applies');
  assert.deepEqual(sent.find(([method]) => method === 'Browser.grantPermissions')[3], { browserContextId: 'def' }, 'the default profile is named');
});

test('P2-1: Page.enable, injected scripts and Page.disable share one persistent session', async t => {
  const f = fixture(t), target = page();
  await persist(target, 'Page.enable');
  const { identifier } = await persist(target, 'Page.addScriptToEvaluateOnNewDocument', { source: 'window.__x = 1' });
  await persist(target, 'Page.removeScriptToEvaluateOnNewDocument', { identifier });
  await persist(target, 'Page.disable');
  const session = f.only('Page.enable');
  for (const method of ['Page.addScriptToEvaluateOnNewDocument', 'Page.removeScriptToEvaluateOnNewDocument', 'Page.disable']) assert.equal(f.only(method), session, method);
  assert.equal(session.readyState, 1);
  assert.equal(f.sockets.length, 1, 'no other socket was opened');
});

const VOLATILE = ['Emulation.setEmulatedMedia', 'Emulation.setDefaultBackgroundColorOverride', 'Emulation.setEmulatedOSTextScale'];
const sentOn = (f, socket, from = 0) => f.requests.slice(from).filter(request => request.socket === socket).map(request => [request.method, request.params]);
const settle = () => new Promise(resolve => setImmediate(resolve));

test('P2-2a: media type with its features, background color and text scale are restored on the session after a transient socket detaches', async t => {
  const f = fixture(t), target = page();
  await persist(target, 'Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await persist(target, 'Emulation.setEmulatedMedia', { media: 'print', features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await persist(target, 'Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  await persist(target, 'Emulation.setEmulatedOSTextScale', { scale: 1.5 });
  const session = f.only('Emulation.setDeviceMetricsOverride');
  let mark = f.requests.length;
  await evaluateTarget(target, 'innerWidth'); // its transient socket closes, which clears them in Blink
  await settle();
  const expected = [['Emulation.setEmulatedMedia', { media: 'print', features: [{ name: 'prefers-color-scheme', value: 'dark' }] }], ['Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } }],
    ['Emulation.setEmulatedOSTextScale', { scale: 1.5 }]];
  assert.deepEqual(sentOn(f, session, mark), expected, 'restored in the background after the detach, media type with the features of the same call');
  mark = f.requests.length;
  await screenshotTarget(target);
  await settle();
  assert.deepEqual(sentOn(f, session, mark).map(([method]) => method), [...VOLATILE, 'Page.captureScreenshot'],
    'restored again before the capture on the session, which detaches nothing and so restores nothing after');
  assert.equal(f.requests.length, mark + VOLATILE.length + 1, 'no other socket was involved');
  await evaluateTarget(target, 'innerWidth');
  await settle();
  mark = f.requests.length;
  await evaluateTarget(target, 'innerWidth');
  const next = f.requests.slice(mark);
  assert.deepEqual(next.slice(0, next.findIndex(({ method }) => method === 'Runtime.evaluate')).filter(({ socket }) => socket === session).map(({ method }) => method), VOLATILE,
    'restored again before the next command on another socket too');
  await settle();
  assert.equal(session.readyState, 1);
  assert.ok(f.requests.every(request => request.socket !== session || request.method.startsWith('Emulation.') || request.method === 'Page.captureScreenshot'),
    'only emulation and captures ride the session');
});

test('P2-2b: cleared overrides are no longer restored', async t => {
  const f = fixture(t), target = page();
  await persist(target, 'Emulation.setEmulatedMedia', { media: 'print' });
  await persist(target, 'Emulation.setDefaultBackgroundColorOverride', { color: { r: 1, g: 2, b: 3, a: 1 } });
  await persist(target, 'Emulation.setEmulatedOSTextScale', { scale: 2 });
  const session = f.only('Emulation.setEmulatedMedia');
  await persist(target, 'Emulation.setEmulatedMedia', { media: '' });
  await persist(target, 'Emulation.setDefaultBackgroundColorOverride', {});
  await persist(target, 'Emulation.setEmulatedOSTextScale', {});
  const mark = f.requests.length;
  await evaluateTarget(target, 'innerWidth');
  await settle();
  await screenshotTarget(target);
  await settle();
  assert.deepEqual(sentOn(f, session, mark), [['Page.captureScreenshot', { format: 'png' }]], 'nothing is sent again once cleared');
});

test('P2-2c: a media type is restored with its features; a call without one clears what is restored', async t => {
  const f = fixture(t), target = page();
  const coarse = [{ name: 'pointer', value: 'coarse' }];
  await persist(target, 'Emulation.setEmulatedMedia', { media: 'print', features: coarse });
  const session = f.only('Emulation.setEmulatedMedia');
  coarse[0].value = 'fine'; // the stored copy is the caller's params as sent, not a live reference
  let mark = f.requests.length;
  await evaluateTarget(target, 'innerWidth');
  await settle();
  assert.deepEqual(sentOn(f, session, mark), [['Emulation.setEmulatedMedia', { media: 'print', features: [{ name: 'pointer', value: 'coarse' }] }]],
    'both the media type and the features are sent again: setEmulatedMedia replaces both');
  // Without a media type Blink clears it itself, and keeps the session's features through other detaches.
  await persist(target, 'Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  mark = f.requests.length;
  await evaluateTarget(target, 'innerWidth');
  await settle();
  await screenshotTarget(target);
  await settle();
  assert.deepEqual(sentOn(f, session, mark), [['Page.captureScreenshot', { format: 'png' }]], 'nothing is restored once a call carries no media type');
  await persist(target, 'Emulation.setEmulatedMedia', { media: 'screen' });
  await persist(target, 'Emulation.setEmulatedMedia', { media: '', features: coarse });
  mark = f.requests.length;
  await evaluateTarget(target, 'innerWidth');
  await settle();
  assert.deepEqual(sentOn(f, session, mark), [], 'an empty media type clears it too');
});

test('P2-2c2: a user agent override with a platform is restored whole; one without a platform is not', async t => {
  const f = fixture(t), target = page();
  const override = { userAgent: 'Mozilla/5.0 (iPhone)', acceptLanguage: 'en-US', platform: 'iPhone' };
  await persist(target, 'Emulation.setUserAgentOverride', override);
  const session = f.only('Emulation.setUserAgentOverride');
  let mark = f.requests.length;
  await evaluateTarget(target, 'innerWidth');
  await settle();
  assert.deepEqual(sentOn(f, session, mark), [['Emulation.setUserAgentOverride', override]], 'the navigator platform Blink reset is sent again');
  await persist(target, 'Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone)' });
  mark = f.requests.length;
  await evaluateTarget(target, 'innerWidth');
  await settle();
  assert.deepEqual(sentOn(f, session, mark), [], 'no platform: nothing for a detach to reset');
  await persist(target, 'Network.setUserAgentOverride', override);
  await persist(target, 'Emulation.setUserAgentOverride', { userAgent: 'x', platform: '' });
  mark = f.requests.length;
  await evaluateTarget(target, 'innerWidth');
  await settle();
  assert.deepEqual(sentOn(f, session, mark), [], 'the latest override wins across Emulation and Network');
});

test('P2-2d: navigation-history reads borrow an attached socket instead of attaching a new one', async t => {
  const f = fixture(t), target = page();
  await persist(target, 'Emulation.setEmulatedMedia', { media: 'print' });
  const session = f.only('Emulation.setEmulatedMedia');
  await callTarget(target, 'Page.getNavigationHistory', {}, undefined, { reuseSession: true });
  assert.equal(f.only('Page.getNavigationHistory'), session, 'with no observer, the session is borrowed');
  assert.equal(f.sockets.length, 1);
  await callTarget(target, 'Page.navigate', { url: 'https://example.test/next' }); // starts the download observer
  const observer = f.only('Page.enable');
  await callTarget(target, 'Page.getNavigationHistory', {}, undefined, { reuseSession: true });
  assert.equal(f.socketsFor('Page.getNavigationHistory').at(-1), observer, 'the observer is preferred');
  assert.equal(session.readyState, 1); assert.equal(observer.readyState, 1);
  await callTarget(page('T2'), 'Page.getNavigationHistory', {}, undefined, { reuseSession: true });
  const fresh = f.socketsFor('Page.getNavigationHistory').at(-1);
  assert.ok(fresh !== session && fresh !== observer && fresh.readyState === 3, 'nothing attached: a transient socket as before');
});

test('P2-3: dia_cdp refuses request interception and certificate overrides before opening any session', async t => {
  for (const method of ['Fetch.enable', 'Fetch.continueRequest', 'Network.setRequestInterception', 'Security.setOverrideCertificateErrors']) {
    const error = refusedCdpMethodError(method);
    assert.ok(error, method);
    assert.match(error.message, /no event stream/);
    assert.match(error.message, /Network\.setBlockedURLs/); assert.match(error.message, /Network\.setExtraHTTPHeaders/); assert.match(error.message, /Security\.setIgnoreCertificateErrors/);
  }
  for (const method of ['Network.setBlockedURLs', 'Network.enable', 'Security.setIgnoreCertificateErrors', 'Emulation.setEmulatedMedia', 'Fetchx.enable', undefined])
    assert.equal(refusedCdpMethodError(method), null, String(method));
  const handlers = new Map(), sent = [];
  let lookups = 0;
  const target = { type: 'page', targetId: 'abc', browserContextId: 'def', url: 'https://example.com/', webSocketDebuggerUrl: 'ws://example.test/' };
  createBridge({ logger: () => {}, toolTimeoutMs: 5000, gpuBurst: null, server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    readInventory: async () => { lookups++; return { inventory: [{ id: '100', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: '101', url: 'https://example.com/' }] }] }] }; },
    windows: { readRegistry: () => [], resolvePendingWindows: async () => ({ registry: [], targets: [] }) },
    cdp: { getBrowserTargets: async () => [target], getBrowserContexts: async () => [], getVersion: async () => ({}),
      callTarget: async (_target, method) => { sent.push(method); return {}; } } });
  const before = lookups;
  for (const method of ['Fetch.enable', 'Network.setRequestInterception', 'Security.setOverrideCertificateErrors']) {
    const result = await handlers.get('dia_cdp')({ profileName: 'Alpha', tabId: '101', method, params: {} });
    assert.equal(result.isError, true, method);
    assert.match(result.content[0].text, /refuses/);
  }
  assert.deepEqual(sent, [], 'no command, and so no persistent session');
  assert.equal(lookups, before, 'refused before the tab is even looked up');
});

test('M7: a dropped socket is evicted and the command retried once on a fresh session', async t => {
  const f = fixture(t), target = page();
  await persist(target, 'Emulation.setTouchEmulationEnabled', { enabled: true });
  const first = f.only('Emulation.setTouchEmulationEnabled');
  const pending = persist(target, 'Emulation.setEmulatedMedia', { media: 'print' });
  first.readyState = 3; // dropped after the session lookup, before the command went out, with no close event
  await pending;
  const retried = f.only('Emulation.setEmulatedMedia');
  assert.ok(retried !== first && retried.readyState === 1, 'sent once, on a new session');
  assert.equal(f.sockets.length, 2);
});

test('M7: a command waiting on a session that was closed on purpose does not reopen one', async t => {
  const f = fixture(t), target = page();
  await ownerContext.run(ownerA, () => persist(target, 'Emulation.setTouchEmulationEnabled', { enabled: true }));
  const session = f.only('Emulation.setTouchEmulationEnabled');
  const pending = ownerContext.run(ownerA, () => persist(target, 'Emulation.setEmulatedMedia', { media: 'print' }));
  releaseDownloadSubscriptions(ownerA); // the MCP session ends while the command waits
  await assert.rejects(pending, /Target closed/);
  assert.equal(session.readyState, 3);
  assert.equal(f.sockets.length, 1, 'no new session for a closed MCP session');
  assert.equal(f.socketsFor('Emulation.setEmulatedMedia').length, 0);

  await persist(page('T5'), 'Emulation.setTouchEmulationEnabled', { enabled: true });
  const tab = f.sockets.at(-1);
  const late = persist(page('T5'), 'Emulation.setEmulatedMedia', { media: 'print' });
  closeDownloadSubscriptions(); // the server exits while the command waits
  await assert.rejects(late, /Target closed/);
  assert.equal(tab.readyState, 3);
  assert.equal(f.sockets.length, 2, 'no new session after server exit');
});

// 0.1.4 review polish (m1, m4, m5).
test('m1: a session closed on purpose rejects with session_closed and a stale retry never reopens it', async t => {
  assert.equal(isStaleCdpError(Error('socket not open')), true);
  assert.equal(isStaleCdpError(Object.assign(Error('socket not open'), { tag: 'session_closed' })), false);
  const f = fixture(t), target = page();
  await ownerContext.run(ownerA, () => persist(target, 'Emulation.setTouchEmulationEnabled', { enabled: true }));
  let attempts = 0;
  const pending = ownerContext.run(ownerA, () => withStaleRetry(() => { attempts++; return persist(target, 'Emulation.setEmulatedMedia', { media: 'print' }); }));
  releaseDownloadSubscriptions(ownerA); // the MCP session ends while the command waits
  await assert.rejects(pending, error => error.tag === 'session_closed' && !isStaleCdpError(error));
  assert.equal(attempts, 1, 'withStaleRetry did not retry');
  assert.equal(f.sockets.length, 1, 'no session reopened');
});

test('m1: a tab closed while its session connects rejects with session_closed', async t => {
  const f = fixture(t, { holdOpen: true });
  const late = withStaleRetry(() => persist(page('T9'), 'Emulation.setEmulatedMedia', { media: 'screen' }));
  await new Promise(resolve => setImmediate(resolve));
  await closeTarget('T9');
  f.opens.shift()();
  await assert.rejects(late, error => error.tag === 'session_closed' && /session closed while connecting/.test(error.message));
  assert.equal(f.sockets.length, 1, 'no retry opened another socket');
});

test('m4: navigator overrides share the navigator platform slot and ad highlights are restored until turned off', async t => {
  const f = fixture(t), target = page();
  await persist(target, 'Emulation.setNavigatorOverrides', { platform: 'iPhone' });
  await persist(target, 'Overlay.setShowAdHighlights', { show: true });
  const session = f.only('Emulation.setNavigatorOverrides');
  let mark = f.requests.length;
  await evaluateTarget(target, 'innerWidth');
  await settle();
  assert.deepEqual(sentOn(f, session, mark), [['Emulation.setNavigatorOverrides', { platform: 'iPhone' }], ['Overlay.setShowAdHighlights', { show: true }]]);
  const agent = { userAgent: 'Mozilla/5.0 (Linux)', platform: 'Linux' };
  await persist(target, 'Emulation.setUserAgentOverride', agent);
  await persist(target, 'Overlay.setShowAdHighlights', { show: false });
  mark = f.requests.length;
  await evaluateTarget(target, 'innerWidth');
  await settle();
  // Restored before the command and again after its detach (the mark stays set); only the latest platform call, never ad highlights off.
  assert.deepEqual([...new Set(sentOn(f, session, mark).map(row => JSON.stringify(row)))], [JSON.stringify(['Emulation.setUserAgentOverride', agent])]);
  await persist(target, 'Emulation.setNavigatorOverrides', { platform: 'MacIntel' });
  await persist(target, 'Emulation.setNavigatorOverrides', { platform: '' });
  mark = f.requests.length;
  await evaluateTarget(target, 'innerWidth');
  await settle();
  assert.deepEqual(sentOn(f, session, mark), [], 'an empty platform clears the slot');
});

test('m5: one refused override does not stop the others from being restored', async t => {
  const failing = new Set();
  const f = fixture(t, { failing }), target = page();
  await persist(target, 'Emulation.setEmulatedMedia', { media: 'print' });
  await persist(target, 'Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  await persist(target, 'Emulation.setEmulatedOSTextScale', { scale: 1.5 });
  const session = f.only('Emulation.setEmulatedMedia');
  failing.add('Emulation.setEmulatedMedia');
  const mark = f.requests.length;
  await evaluateTarget(target, 'innerWidth');
  await settle(); await settle();
  assert.deepEqual(sentOn(f, session, mark).map(([method]) => method), VOLATILE, 'every override was sent again despite the first refusal');
  assert.equal(session.readyState, 1);
});

test('m-a: an override set or cleared while a restore is in flight is never overwritten by that restore', async t => {
  const held = new Set(), releases = [];
  const f = fixture(t, { held, releases }), target = page();
  await persist(target, 'Emulation.setEmulatedMedia', { media: 'print' });
  await persist(target, 'Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  await persist(target, 'Emulation.setEmulatedOSTextScale', { scale: 1.5 });
  const session = f.only('Emulation.setEmulatedMedia');
  held.add('Emulation.setEmulatedMedia');
  const mark = f.requests.length;
  await evaluateTarget(target, 'innerWidth');
  await settle();
  assert.equal(releases.length, 1, 'the background restore waits on its first override');
  held.clear();
  // Newer calls on the session itself land while the restore is paused.
  await persist(target, 'Emulation.setDefaultBackgroundColorOverride', {});
  await persist(target, 'Emulation.setEmulatedOSTextScale', { scale: 3 });
  const restoreFrom = f.requests.length;
  releases.shift()();
  await settle(); await settle();
  assert.deepEqual(sentOn(f, session, restoreFrom), [['Emulation.setEmulatedOSTextScale', { scale: 3 }]],
    'the cleared color is skipped and the newer text scale is sent, never the stale snapshot');
  assert.ok(sentOn(f, session, mark).length >= 4);
});

test('a restore leaves out only the override a caller is changing, and tries again if that change fails', async t => {
  const hang = new Set(), f = fixture(t, { hang }), target = page('CHANGING');
  const media = 'Emulation.setEmulatedMedia', color = 'Emulation.setDefaultBackgroundColorOverride';
  await persist(target, media, { media: 'print' });
  await persist(target, color, { color: { r: 0, g: 0, b: 0, a: 0 } });
  const session = f.only(media);
  await evaluateTarget(target, 'innerWidth'); await settle(); await settle(); // a detach: a restore is due
  hang.add(media);
  const change = assert.rejects(callTarget(target, media, { media: 'screen' }, 150, { persistSession: true }), /Timed out/);
  await settle();
  let mark = f.requests.length;
  await screenshotTarget(target); // captures on the session, so nothing detaches
  assert.deepEqual(sentOn(f, session, mark).map(([method]) => method), [color, 'Page.captureScreenshot']);
  await change; hang.clear();
  mark = f.requests.length;
  await screenshotTarget(target);
  assert.deepEqual(sentOn(f, session, mark).filter(([method]) => method === media), [[media, { media: 'print' }]]);
});

test('a restore leaves out a navigator platform that a caller is changing through another method', async t => {
  const held = new Set(['Network.setUserAgentOverride']), releases = [], f = fixture(t, { held, releases }), target = page('PLATFORM');
  await persist(target, 'Emulation.setUserAgentOverride', { userAgent: 'old', platform: 'iPhone' });
  const session = f.only('Emulation.setUserAgentOverride');
  await evaluateTarget(target, 'innerWidth'); await settle(); await settle();
  const change = persist(target, 'Network.setUserAgentOverride', { userAgent: 'new', platform: 'Android' });
  await settle();
  const mark = f.requests.length;
  await screenshotTarget(target);
  assert.deepEqual(sentOn(f, session, mark).map(([method]) => method), ['Page.captureScreenshot']);
  releases.shift()(); await change; held.clear();
  const after = f.requests.length;
  await screenshotTarget(target);
  assert.deepEqual(sentOn(f, session, after).map(([method]) => method), ['Network.setUserAgentOverride', 'Page.captureScreenshot'], 'the new one is restored next');
});

test('a restore that skipped the only override does not stop later ones', async t => {
  const held = new Set(), releases = [], f = fixture(t, { held, releases }), target = page('ONLY'), media = 'Emulation.setEmulatedMedia';
  await persist(target, media, { media: 'print' });
  const session = f.only(media);
  await evaluateTarget(target, 'innerWidth'); await settle(); await settle();
  held.add(media);
  const change = persist(target, media, { media: 'screen' }); await settle();
  await screenshotTarget(target); // its restore skips the override
  held.clear(); releases.shift()(); await change;
  for (let round = 0; round < 2; round++) {
    const mark = f.requests.length;
    await evaluateTarget(target, 'innerWidth'); await settle(); await settle();
    const sent = sentOn(f, session, mark).filter(([method]) => method === media);
    assert.ok(sent.length > 0, `restored in round ${round}`);
    assert.ok(sent.every(([, params]) => params.media === 'screen'));
  }
});

// 0.1.10: Chromium reads device emulation from the DevTools session a capture arrives
// on, so captures borrow the session that holds this owner's overrides.
const PHONE = { width: 390, height: 844, deviceScaleFactor: 1, mobile: true };
const borrow = (target, method, params = {}, timeoutMs) => callTarget(target, method, params, timeoutMs, { useOwnerSession: true });
// The real tools over mock sockets: dia_cdp and dia_screenshot as an MCP client calls
// them. Idle transient sockets are pooled by address for an MCP session, across tests,
// so each test with one uses its own tab.
function toolbox(target, owner = ownerA) {
  const handlers = new Map();
  createBridge({ owner, logger: () => {}, toolTimeoutMs: 5000, gpuBurst: null, server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    readInventory: async () => ({ inventory: [{ id: '100', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: '101', url: target.url }] }] }] }),
    windows: { readRegistry: () => [], resolvePendingWindows: async () => ({ registry: [], targets: [] }) },
    cdp: { getBrowserTargets: async () => [{ ...target, browserContextId: 'def' }], getBrowserContexts: async () => [], getVersion: async () => ({}) } });
  return (name, args = {}) => ownerContext.run(owner, async () => {
    const result = await handlers.get(name)({ profileName: 'Alpha', tabId: '101', ...args });
    assert.ok(!result.isError, `${name}: ${JSON.stringify(result)}`);
    return result;
  });
}

test('0.1.10: usesOwnerCdpSession covers the captures that read emulation, and none of them is session-scoped', () => {
  for (const method of ['Page.captureScreenshot', 'Page.printToPDF', 'Page.getLayoutMetrics']) {
    assert.equal(usesOwnerCdpSession(method), true, method);
    assert.equal(isSessionScopedCdpMethod(method), false, method);
  }
  for (const method of ['Page.navigate', 'Page.getNavigationHistory', 'Runtime.evaluate', 'Emulation.setDeviceMetricsOverride', '', undefined, null, 42])
    assert.equal(usesOwnerCdpSession(method), false, String(method));
});

test('0.1.10 regression: dia_screenshot and dia_cdp captures run on the session holding the device metrics, not a transient socket or the download observer', async t => {
  const f = fixture(t), target = page('CAPTURE'), tool = toolbox(target);
  await tool('dia_cdp', { method: 'Emulation.setDeviceMetricsOverride', params: PHONE });
  const session = f.only('Emulation.setDeviceMetricsOverride');
  await tool('dia_evaluate', { expression: 'innerWidth', awaitPromise: true, returnByValue: true }); // starts the download observer
  const observer = f.only('Page.enable');
  assert.ok(observer !== session && observer.readyState === 1, 'a download observer is open on the same tab');
  const opened = f.sockets.length, clip = { x: 0, y: 0, width: 390, height: 200, scale: 1 };
  await tool('dia_screenshot', { format: 'png' });
  await tool('dia_cdp', { method: 'Page.captureScreenshot', params: { format: 'png' } });
  await tool('dia_cdp', { method: 'Page.captureScreenshot', params: { format: 'png', clip, captureBeyondViewport: true } });
  const captures = f.requests.filter(({ method }) => method === 'Page.captureScreenshot');
  assert.deepEqual(captures.map(({ params }) => params), [{ format: 'png' }, { format: 'png' }, { format: 'png', clip, captureBeyondViewport: true }]);
  for (const { socket } of captures) assert.equal(socket, session, 'captured on the exact session that set the override');
  assert.equal(f.sockets.length, opened, 'no socket opened for a capture');
  assert.equal(session.readyState, 1); assert.equal(observer.readyState, 1);
});

test('0.1.10: with no session of its own, a capture uses a transient socket and opens no persistent session', async t => {
  for (const other of [false, true]) {
    const f = fixture(t), target = page(other ? 'FOREIGN' : 'NONE'), tool = toolbox(target, ownerB);
    if (other) await ownerContext.run(ownerA, () => persist(target, 'Emulation.setDeviceMetricsOverride', PHONE));
    const foreign = f.sockets[0];
    await tool('dia_screenshot', { format: 'png' });
    await tool('dia_cdp', { method: 'Page.captureScreenshot', params: { format: 'png' } });
    const observer = f.only('Page.enable');
    for (const socket of f.socketsFor('Page.captureScreenshot')) {
      assert.notEqual(socket, foreign, "never another owner's session");
      assert.notEqual(socket, observer, 'never the download observer');
    }
    // Ending the MCP session closes its persistent sessions; none may exist, so its
    // next session-scoped command is the first to open one.
    const before = f.sockets.length;
    await ownerContext.run(ownerB, () => persist(target, 'Emulation.setTouchEmulationEnabled', { enabled: true }));
    assert.equal(f.sockets.length, before + 1, 'the captures left no session behind');
    if (other) assert.equal(foreign.readyState, 1);
    closeDownloadSubscriptions();
    t.mock.restoreAll();
  }
});

test('0.1.10: overrides a detach cleared are restored on the session before the capture, and the capture detaches nothing', async t => {
  const f = fixture(t), target = page();
  await persist(target, 'Emulation.setEmulatedMedia', { media: 'print' });
  const session = f.only('Emulation.setEmulatedMedia');
  for (const method of ['Page.captureScreenshot', 'Page.printToPDF']) {
    await evaluateTarget(target, 'innerWidth'); // its detach clears the media type in Blink
    await settle();
    const mark = f.requests.length;
    await borrow(target, method);
    await settle(); await settle();
    assert.deepEqual(sentOn(f, session, mark), [['Emulation.setEmulatedMedia', { media: 'print' }], [method, {}]],
      'the media type is back before the capture, and nothing is restored after it');
    assert.equal(f.requests.length, mark + 2, 'no other socket was involved');
  }
});

test('0.1.10: a capture waits for a restore in flight on the session', async t => {
  const held = new Set(), releases = [];
  const f = fixture(t, { held, releases }), target = page();
  await persist(target, 'Emulation.setEmulatedMedia', { media: 'print' });
  held.add('Emulation.setEmulatedMedia');
  await evaluateTarget(target, 'innerWidth');
  await settle();
  assert.equal(releases.length, 1, 'the background restore is in flight');
  const capture = borrow(target, 'Page.captureScreenshot');
  await settle();
  assert.equal(f.socketsFor('Page.captureScreenshot').length, 0, 'not captured without the media type');
  held.clear();
  releases.shift()();
  await capture;
  assert.equal(f.only('Page.captureScreenshot'), f.only('Emulation.setEmulatedMedia'));
});

test('0.1.10: an aborted or expired capture keeps the session and its overrides', async t => {
  const f = fixture(t, { hang: new Set(['Page.captureScreenshot']) }), target = page();
  await persist(target, 'Emulation.setDeviceMetricsOverride', PHONE);
  const session = f.only('Emulation.setDeviceMetricsOverride');
  const controller = new AbortController();
  const pending = inventoryCall.run({ signal: controller.signal }, () => screenshotTarget(target));
  await settle();
  assert.equal(f.only('Page.captureScreenshot'), session);
  controller.abort(new Error('tool deadline'));
  await assert.rejects(pending, /tool deadline/);
  assert.equal(session.readyState, 1, 'an aborted capture leaves the session open');
  await assert.rejects(borrow(target, 'Page.captureScreenshot', {}, 20), /Timed out after 20ms/);
  assert.equal(session.readyState, 1, 'an expired capture leaves the session open');
  await persist(target, 'Emulation.clearDeviceMetricsOverride');
  assert.equal(f.only('Emulation.clearDeviceMetricsOverride'), session);
});

test('0.1.10: a session closed on purpose fails a waiting capture with session_closed and is never retried', async t => {
  // closeTarget closes the session a few turns later, once the browser answered, so
  // "before send" holds the capture on a restore in flight until the close is done.
  const closers = { session: () => releaseDownloadSubscriptions(ownerA), tab: () => closeTarget('CLOSED') };
  for (const [name, close] of Object.entries(closers)) for (const phase of ['before send', 'in flight']) {
    const held = new Set(), releases = [];
    const f = fixture(t, { hang: new Set(['Page.captureScreenshot']), held, releases }), target = page('CLOSED');
    await ownerContext.run(ownerA, () => persist(target, 'Emulation.setEmulatedMedia', { media: 'print' }));
    if (phase === 'before send') {
      held.add('Emulation.setEmulatedMedia');
      // Another owner's session leaving the tab makes this one restore its media type.
      await callTarget(target, 'Runtime.evaluate', { expression: '1' });
      await settle();
      assert.equal(releases.length, 1, `${name}: the restore is in flight`);
    }
    const opened = f.sockets.length;
    let attempts = 0;
    const pending = ownerContext.run(ownerA, () => withStaleRetry(() => { attempts++; return screenshotTarget(target); }));
    const rejected = assert.rejects(pending, error => error.tag === 'session_closed' && error.errorClass === 'target_closed'
      && error.step === 'tab_lookup' && !isStaleCdpError(error), `${name}, ${phase}`);
    if (phase === 'in flight') await settle();
    const sent = () => f.requests.filter(({ method }) => method === 'Page.captureScreenshot').length;
    assert.equal(sent(), phase === 'in flight' ? 1 : 0, `${name}, ${phase}`);
    await close();
    await rejected;
    assert.equal(sent(), phase === 'in flight' ? 1 : 0, `${name}, ${phase}: nothing sent after the close`);
    assert.equal(attempts, 1, `${name}, ${phase}: not retried`);
    assert.equal(f.sockets.length, opened, `${name}, ${phase}: no other socket opened`);
    closeDownloadSubscriptions();
    t.mock.restoreAll();
  }
});

test('0.1.10: a tab closed while its session connects fails the waiting capture with session_closed, even if the connection then fails', async t => {
  for (const fails of [false, true]) {
    const f = fixture(t, { holdOpen: true }), target = page('T9');
    const setting = assert.rejects(persist(target, 'Emulation.setDeviceMetricsOverride', PHONE));
    const capture = assert.rejects(withStaleRetry(() => screenshotTarget(target)), error => error.tag === 'session_closed' && !isStaleCdpError(error));
    await settle();
    assert.equal(f.sockets.length, 1, 'the capture waits on the connecting session');
    await closeTarget('T9');
    if (fails) f.sockets[0].drop(); else f.opens.shift()();
    await setting; await capture;
    assert.equal(f.sockets.length, 1, 'no other socket opened');
    t.mock.restoreAll();
  }
});

test('0.1.10: a dropped or replaced session is evicted and the capture sent once on a transient socket', async t => {
  const cases = {
    'dead before the call': { before: session => { session.readyState = 3; } },
    'dropped before the send': { during: session => { session.readyState = 3; } },
    'dropped with a close event': { during: session => session.drop() },
    'recreated target': { url: 'ws://mock.test/devtools/page/T1?again' }
  };
  for (const [name, { before, during, url }] of Object.entries(cases)) {
    const f = fixture(t), target = page();
    await persist(target, 'Emulation.setDeviceMetricsOverride', PHONE);
    const session = f.only('Emulation.setDeviceMetricsOverride');
    before?.(session);
    const pending = screenshotTarget(url ? { ...target, webSocketDebuggerUrl: url } : target);
    during?.(session);
    assert.equal(await pending, 'iVBORw0KGgo=', name);
    const capture = f.only('Page.captureScreenshot');
    assert.ok(capture !== session && capture.readyState === 3, `${name}: a transient socket`);
    assert.equal(session.readyState, 3, `${name}: the old session is closed`);
    await persist(target, 'Emulation.setTouchEmulationEnabled', { enabled: true });
    assert.notEqual(f.only('Emulation.setTouchEmulationEnabled'), session, `${name}: the dead entry was evicted`);
    closeDownloadSubscriptions();
    t.mock.restoreAll();
  }
});

test('0.1.10: Page.printToPDF and Page.getLayoutMetrics borrow an open session, else use a transient socket', async t => {
  const f = fixture(t), target = page('PRINT'), tool = toolbox(target);
  for (const method of ['Page.printToPDF', 'Page.getLayoutMetrics']) await tool('dia_cdp', { method, params: {} });
  await tool('dia_cdp', { method: 'Emulation.setDeviceMetricsOverride', params: PHONE });
  const session = f.only('Emulation.setDeviceMetricsOverride');
  for (const method of ['Page.printToPDF', 'Page.getLayoutMetrics']) {
    await tool('dia_cdp', { method, params: {} });
    const sent = f.requests.filter(request => request.method === method).map(({ socket }) => socket);
    assert.equal(sent.length, 2);
    assert.ok(sent[0] !== session && sent[0] !== f.only('Page.enable'), `${method}: transient without a session`);
    assert.equal(sent[1], session, `${method}: borrowed once one is open`);
  }
  assert.equal(session.readyState, 1);
});

// 0.1.11: a drag Input.dispatchMouseEvent starts must never reach macOS, whose modal drag
// loop blocks Dia. Chromium keeps it in the page only on the session that pressed, until
// that session releases, and the page's drag can arrive after the reply to its move.
const mouse = (type, x, y, extra = {}) => ['Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra }];
const input = (f, from = 0) => f.requests.slice(from).filter(({ method }) => method !== 'Page.enable')
  .map(({ method, params }) => method === 'Input.dispatchMouseEvent' ? params.type : method === 'Input.setInterceptDrags' ? `intercept ${params.enabled}` : method);
const intercepted = socket => socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method: 'Input.dragIntercepted', params: { data: { items: [], dragOperationsMask: 1 } } }) }));

test('0.1.11 regression: a press, its moves and its release over dia_cdp share one session that stays open, and the release is guarded', async t => {
  const f = fixture(t), target = page('DRAG'), tool = toolbox(target);
  for (const [method, params] of [mouse('mousePressed', 60, 60), mouse('mouseMoved', 90, 65), mouse('mouseMoved', 350, 100), mouse('mouseReleased', 400, 120)])
    await tool('dia_cdp', { method, params });
  const session = f.only('Input.dispatchMouseEvent');
  assert.equal(session.readyState, 1);
  assert.notEqual(session, f.only('Page.enable'), 'a click can still start a download the observer sees');
  assert.deepEqual(input(f), ['mousePressed', 'mouseMoved', 'mouseMoved',
    'Runtime.evaluate', 'intercept true', 'mouseReleased', 'Runtime.evaluate', 'Input.dispatchDragEvent', 'intercept false']);
  assert.deepEqual(f.requests.find(({ method }) => method === 'Input.dispatchDragEvent').params, { type: 'dragCancel', x: 60, y: 60, data: { items: [], dragOperationsMask: 0 } },
    'the frame the drag began in is told it ended, wherever it was dropped');
  assert.ok(f.requests.filter(({ method }) => method !== 'Page.enable').every(({ socket }) => socket === session), 'every step on the pressing session');
});

test('0.1.11: a plain click and a hover send nothing but themselves', async t => {
  const f = fixture(t), target = page();
  for (const event of [mouse('mouseMoved', 5, 5, { button: 'none', buttons: 0 }), mouse('mousePressed', 5, 5), mouse('mouseReleased', 5, 5), mouse('mouseWheel', 5, 5, { button: 'none', buttons: 0, deltaX: 0, deltaY: 9 })])
    await persist(target, ...event);
  assert.deepEqual(input(f), ['mouseMoved', 'mousePressed', 'mouseReleased', 'mouseWheel']);
});

test('0.1.11: mouse events sent at once run in order, the release only after the replies to its moves', async t => {
  const held = new Set(['Input.dispatchMouseEvent']), releases = [];
  const f = fixture(t, { held, releases }), target = page();
  const all = Promise.all([mouse('mousePressed', 60, 60), mouse('mouseMoved', 90, 65), mouse('mouseReleased', 400, 120)].map(event => persist(target, ...event)));
  await settle();
  assert.deepEqual(input(f), ['mousePressed']);
  releases.shift()(); await settle();
  assert.deepEqual(input(f), ['mousePressed', 'mouseMoved']);
  releases.shift()(); await settle();
  assert.deepEqual(input(f), ['mousePressed', 'mouseMoved', 'Runtime.evaluate', 'intercept true', 'mouseReleased']);
  releases.shift()(); await all;
  assert.equal(input(f).at(-1), 'intercept false');
});

test('0.1.11: a drag that arrives after the release is cancelled in the page and reported', async t => {
  const held = new Set(), releases = [];
  const f = fixture(t, { held, releases }), target = page();
  await persist(target, ...mouse('mousePressed', 60, 70)); await persist(target, ...mouse('mouseMoved', 90, 75));
  const session = f.only('Input.dispatchMouseEvent');
  intercepted(session); // nothing listens before the guard is up
  assert.equal(f.socketsFor('Input.dispatchDragEvent').length, 0);
  held.add('Input.dispatchMouseEvent');
  const pending = persist(target, ...mouse('mouseReleased', 400, 120));
  await settle();
  intercepted(session);
  held.clear(); releases.shift()();
  assert.deepEqual(await pending, { dragCancelled: true });
  const [cancel, ...more] = f.requests.filter(({ method }) => method === 'Input.dispatchDragEvent');
  assert.deepEqual(more, [], 'ended once');
  assert.deepEqual(cancel.params, { type: 'dragCancel', x: 60, y: 70, data: { items: [], dragOperationsMask: 0 } }, 'at the press, inside the frame that drags');
  assert.equal(cancel.socket, session);
  assert.equal(input(f).at(-1), 'intercept false', 'the guard comes down after the cancel');
  // The next, undisturbed drag is not reported as cancelled.
  for (const event of [mouse('mousePressed', 1, 1), mouse('mouseMoved', 9, 9)]) await persist(target, ...event);
  assert.deepEqual(await persist(target, ...mouse('mouseReleased', 9, 9)), {});
});

test('0.1.11: a button held without a press on this session is guarded until the next press', async t => {
  const f = fixture(t), target = page();
  await persist(target, ...mouse('mousePressed', 60, 60));
  f.only('Input.dispatchMouseEvent').drop(); // Dia dropped the socket mid-drag
  const mark = f.requests.length;
  await persist(target, ...mouse('mouseMoved', 90, 65)); await persist(target, ...mouse('mouseMoved', 95, 65));
  assert.deepEqual(input(f, mark), ['intercept true', 'mouseMoved', 'mouseMoved']);
  await persist(target, ...mouse('mousePressed', 60, 60));
  assert.deepEqual(input(f, mark).slice(3), ['mousePressed', 'intercept false'], 'the press owns the drag before the guard comes down');
});

test('0.1.11: a page that does not answer after the release stays guarded', async t => {
  const hang = new Set(), f = fixture(t, { hang }), target = page();
  await persist(target, ...mouse('mousePressed', 60, 60)); await persist(target, ...mouse('mouseMoved', 90, 65));
  hang.add('Runtime.evaluate');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = persist(target, ...mouse('mouseReleased', 400, 120));
  for (let turn = 0; turn < 4; turn++) { await settle(); t.mock.timers.tick(2000); }
  await pending;
  assert.deepEqual(input(f).slice(2), ['Runtime.evaluate', 'intercept true', 'mouseReleased', 'Runtime.evaluate'], 'the release still goes out, the guard stays up');
});

test('0.1.11: an aborted release leaves the guard up, and a refused guard sends no release', async t => {
  const hang = new Set(), failing = new Set(), f = fixture(t, { hang, failing }), target = page();
  await persist(target, ...mouse('mousePressed', 60, 60)); await persist(target, ...mouse('mouseMoved', 90, 65));
  failing.add('Input.setInterceptDrags');
  await assert.rejects(persist(target, ...mouse('mouseReleased', 400, 120)), /setInterceptDrags refused/);
  assert.equal(input(f).filter(step => step === 'mouseReleased').length, 0);
  failing.clear(); hang.add('Input.dispatchMouseEvent');
  const controller = new AbortController();
  const pending = inventoryCall.run({ signal: controller.signal }, () => persist(target, ...mouse('mouseReleased', 400, 120)));
  await settle();
  controller.abort(new Error('tool deadline'));
  await assert.rejects(pending, /tool deadline/);
  assert.equal(input(f).at(-1), 'mouseReleased');
  assert.equal(f.only('Input.dispatchMouseEvent').readyState, 1);
  hang.clear();
  await persist(target, ...mouse('mousePressed', 5, 5));
  assert.deepEqual(input(f).slice(-2), ['mousePressed', 'intercept false'], 'the queue moves on');
});

test('0.1.11: input sessions are per owner and close with the tab, the MCP session and the server', async t => {
  const f = fixture(t);
  const press = (owner, id) => ownerContext.run(owner, () => persist(page(id), ...mouse('mousePressed', 60, 60)));
  await press(ownerA, 'I1'); await press(ownerB, 'I1'); await press(ownerB, 'I2'); await press(ownerB, 'I3');
  const [a, b1, b2, b3] = f.socketsFor('Input.dispatchMouseEvent');
  assert.equal(new Set([a, b1, b2, b3]).size, 4);
  const states = () => [a, b1, b2, b3].map(socket => socket.readyState);
  releaseDownloadSubscriptions(ownerA); assert.deepEqual(states(), [3, 1, 1, 1]);
  await closeTarget('I1'); assert.deepEqual(states(), [3, 3, 1, 1]);
  await closeTargetViaBrowser('I2'); assert.deepEqual(states(), [3, 3, 3, 1]);
  closeDownloadSubscriptions(); assert.deepEqual(states(), [3, 3, 3, 3]);
});

test('0.1.11: a session that closes mid-drag ends the drag before its socket goes, and waits for nothing else', async t => {
  const held = new Set(), releases = [];
  const f = fixture(t, { held, releases }), cancels = id => f.requests.filter(({ method, socket }) => method === 'Input.cancelDragging' && socket.url.endsWith(id)).length;
  const steps = [mouse('mousePressed', 60, 60), mouse('mouseMoved', 90, 65), mouse('mouseReleased', 90, 65)];
  for (const [id, count, expected] of [['PRESSED', 1, 0], ['DRAGGING', 2, 1], ['RELEASED', 3, 0]]) {
    for (const event of steps.slice(0, count)) await ownerContext.run(ownerA, () => persist(page(id), ...event));
    const session = f.requests.find(({ method, socket }) => method === 'Input.dispatchMouseEvent' && socket.url.endsWith(id)).socket;
    held.add('Input.cancelDragging');
    releaseDownloadSubscriptions(ownerA);
    assert.equal(cancels(id), expected, id); assert.equal(session.readyState, expected ? 1 : 3, id);
    held.clear(); releases.splice(0).forEach(release => release());
    await settle();
    assert.equal(session.readyState, 3, id);
  }
  // Chromium never answers: the socket still goes.
  held.add('Input.cancelDragging');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const event of steps.slice(0, 2)) await ownerContext.run(ownerA, () => persist(page('SILENT'), ...event));
  const silent = f.sockets.filter(({ url }) => url.endsWith('SILENT'));
  let closed = false;
  void closeDownloadSubscriptions().then(() => { closed = true; }); await settle();
  assert.equal(closed, false, 'server exit waits for it');
  assert.ok(silent.some(({ readyState }) => readyState === 1));
  t.mock.timers.tick(500); await settle();
  assert.equal(closed, true);
  assert.ok(silent.every(({ readyState }) => readyState === 3));
});

const cancelsAt = f => f.requests.filter(({ method }) => method === 'Input.dispatchDragEvent').map(({ params }) => [params.x, params.y]);
const startDrag = async target => { await persist(target, ...mouse('mousePressed', 60, 60)); await persist(target, ...mouse('mouseMoved', 90, 65)); };
const expire = async (t, pending) => {
  let done = false; const finished = pending.finally(() => { done = true; });
  for (let turn = 0; turn < 8 && !done; turn++) { await settle(); t.mock.timers.tick(2000); }
  return finished;
};

test('0.1.12 M1: a cancel the page never answers keeps the guard up; the next release sends it again', async t => {
  const hang = new Set(['Input.dispatchDragEvent']), f = fixture(t, { hang }), target = page();
  await startDrag(target);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await expire(t, persist(target, ...mouse('mouseReleased', 400, 120)));
  assert.deepEqual(input(f).slice(-3), ['mouseReleased', 'Runtime.evaluate', 'Input.dispatchDragEvent'], 'interception stays on');
  hang.clear(); const mark = f.requests.length;
  await persist(target, ...mouse('mouseReleased', 400, 120));
  assert.deepEqual(input(f, mark), ['mouseReleased', 'Runtime.evaluate', 'Input.dispatchDragEvent', 'intercept false']);
  assert.deepEqual(cancelsAt(f), [[60, 60], [60, 60]]);
});

test('0.1.12 M1: the next press still takes over from a guard whose cancel was never answered', async t => {
  const hang = new Set(['Input.dispatchDragEvent']), f = fixture(t, { hang }), target = page();
  await startDrag(target);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await expire(t, persist(target, ...mouse('mouseReleased', 400, 120)));
  hang.clear();
  await persist(target, ...mouse('mousePressed', 5, 5));
  assert.deepEqual(input(f).slice(-2), ['mousePressed', 'intercept false']);
});

test('0.1.12 M1: a drag caught while an earlier cancel is pending must be answered too before the guard comes down', async t => {
  const hang = new Set(), held = new Set(['Input.dispatchDragEvent']), releases = [];
  const f = fixture(t, { hang, held, releases }), target = page();
  await startDrag(target);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = persist(target, ...mouse('mouseReleased', 400, 120));
  await settle();
  hang.add('Input.dispatchDragEvent'); intercepted(f.only('Input.dispatchMouseEvent'));
  releases.shift()(); // only the first cancel is answered
  assert.deepEqual(await expire(t, pending), { dragCancelled: true });
  assert.equal(cancelsAt(f).length, 2);
  assert.equal(input(f).includes('intercept false'), false);
  hang.clear(); held.clear(); // closing the guarded session sends one more cancel, and the fake clock has stopped
});

for (const refused of ['Runtime.evaluate', 'Input.dispatchDragEvent']) test(`0.1.12 M2: an error reply to ${refused} is an answer, and the guard comes down`, async t => {
  const failing = new Set([refused]), f = fixture(t, { failing }), target = page();
  await startDrag(target);
  await persist(target, ...mouse('mouseReleased', 400, 120));
  assert.deepEqual(input(f).slice(-4), ['mouseReleased', 'Runtime.evaluate', 'Input.dispatchDragEvent', 'intercept false']);
});

test('0.1.12 M2: a caller that gives up after the release reply does not stop the clean-up, nor a drag caught later', async t => {
  const held = new Set(), releases = [], f = fixture(t, { held, releases }), target = page();
  await startDrag(target);
  held.add('Runtime.evaluate');
  const controller = new AbortController();
  const pending = inventoryCall.run({ signal: controller.signal }, () => persist(target, ...mouse('mouseReleased', 400, 120)));
  await settle(); releases.shift()(); await settle();
  assert.deepEqual(input(f).slice(-2), ['mouseReleased', 'Runtime.evaluate']);
  controller.abort(new Error('tool deadline'));
  inventoryCall.run({ signal: controller.signal }, () => intercepted(f.only('Input.dispatchMouseEvent')));
  releases.shift()();
  assert.deepEqual(await pending, { dragCancelled: true });
  assert.deepEqual(input(f).slice(-2), ['Input.dispatchDragEvent', 'intercept false']);
});

for (const pressed of [true, false]) test(`0.1.12 M3: a session closing with its guard up ends the drag before its socket goes (${pressed ? 'between the release and its cancel' : 'held without a press'})`, async t => {
  const held = new Set(), releases = [], f = fixture(t, { held, releases }), target = page();
  const as = event => ownerContext.run(ownerA, () => persist(target, ...event));
  let pending;
  if (pressed) {
    await as(mouse('mousePressed', 60, 60)); await as(mouse('mouseMoved', 90, 65));
    held.add('Runtime.evaluate');
    pending = as(mouse('mouseReleased', 400, 120));
    await settle(); releases.shift()(); await settle();
    assert.equal(input(f).at(-1), 'Runtime.evaluate');
  } else await as(mouse('mouseMoved', 90, 65));
  const session = f.only('Input.dispatchMouseEvent');
  assert.deepEqual(cancelsAt(f), []);
  held.add('Input.cancelDragging');
  releaseDownloadSubscriptions(ownerA);
  assert.deepEqual(input(f).slice(-2), ['Input.cancelDragging', 'Input.dispatchDragEvent']);
  assert.deepEqual(cancelsAt(f), [pressed ? [60, 60] : [90, 65]]);
  assert.equal(session.readyState, 1);
  held.clear(); releases.splice(0).forEach(release => release());
  await settle(); await pending;
  assert.equal(session.readyState, 3);
});

test('0.1.12 M4: a press whose reply is lost still says where the drag began', async t => {
  const hang = new Set(['Input.dispatchMouseEvent']), f = fixture(t, { hang }), target = page();
  const controller = new AbortController();
  const pending = inventoryCall.run({ signal: controller.signal }, () => persist(target, ...mouse('mousePressed', 60, 60)));
  await settle(); controller.abort(new Error('tool deadline'));
  await assert.rejects(pending, /tool deadline/);
  hang.clear();
  await persist(target, ...mouse('mouseMoved', 90, 65)); await persist(target, ...mouse('mouseReleased', 400, 120));
  assert.deepEqual(cancelsAt(f), [[60, 60]]);
});

test('0.1.12 M4: a plain click leaves no position behind for a later held move', async t => {
  const f = fixture(t), target = page();
  await persist(target, ...mouse('mousePressed', 5, 5)); await persist(target, ...mouse('mouseReleased', 5, 5));
  await persist(target, ...mouse('mouseMoved', 90, 65)); await persist(target, ...mouse('mouseReleased', 400, 120));
  assert.deepEqual(cancelsAt(f), [[90, 65]]);
});

test('a press Chromium refused leaves the earlier press position in place', async t => {
  const failing = new Set(), hang = new Set(), f = fixture(t, { failing, hang });
  const refusedPress = async target => {
    failing.add('Input.dispatchMouseEvent');
    await assert.rejects(persist(target, ...mouse('mousePressed', 60, 60)), error => error.cdpProtocolError === true);
    failing.clear();
  };
  const heldDrag = async target => { await persist(target, ...mouse('mouseMoved', 90, 65)); await persist(target, ...mouse('mouseReleased', 400, 120)); };
  await refusedPress(page('NONE')); await heldDrag(page('NONE'));
  assert.deepEqual(cancelsAt(f), [[90, 65]], 'nothing was pressed: the drag is ended where the held move was seen');
  // A press whose reply was lost may have landed, so its position outlives a refused one.
  hang.add('Input.dispatchMouseEvent');
  const controller = new AbortController();
  const lost = inventoryCall.run({ signal: controller.signal }, () => persist(page('LOST'), ...mouse('mousePressed', 10, 20)));
  await settle(); controller.abort(new Error('tool deadline'));
  await assert.rejects(lost, /tool deadline/);
  hang.clear();
  await refusedPress(page('LOST')); await heldDrag(page('LOST'));
  assert.deepEqual(cancelsAt(f).slice(1), [[10, 20]]);
});

test('a press that timed out keeps its own position', async t => {
  const hang = new Set(['Input.dispatchMouseEvent']), f = fixture(t, { hang }), target = page();
  await assert.rejects(callTarget(target, ...mouse('mousePressed', 60, 60), 20, { persistSession: true }), error => error.cdpProtocolError !== true);
  hang.clear();
  await persist(target, ...mouse('mouseMoved', 90, 65)); await persist(target, ...mouse('mouseReleased', 400, 120));
  assert.deepEqual(cancelsAt(f), [[60, 60]]);
});

test('a guard that outlives the next press ends that press\'s drag, at its position', async t => {
  const hang = new Set(['Input.setInterceptDrags false']), f = fixture(t, { hang }), target = page();
  await startDrag(target);
  const session = f.only('Input.dispatchMouseEvent');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await expire(t, persist(target, ...mouse('mouseReleased', 400, 120)));
  intercepted(session); await settle(); // the first drag, late: ended where it began
  assert.deepEqual(cancelsAt(f), [[60, 60], [60, 60]]);
  await expire(t, persist(target, ...mouse('mousePressed', 5, 7)));
  await persist(target, ...mouse('mouseMoved', 30, 30));
  assert.deepEqual(await expire(t, persist(target, ...mouse('mouseReleased', 40, 40))), {}, 'the first drag is not reported on the second');
  assert.deepEqual(cancelsAt(f).slice(2), [[5, 7]]);
  intercepted(session); await settle();
  assert.deepEqual(cancelsAt(f).slice(3), [[5, 7]], 'a drag caught late too');
  assert.equal(input(f).filter(step => step === 'intercept true').length, 1, 'one guard throughout');
  hang.clear();
  await persist(target, ...mouse('mousePressed', 1, 1));
  assert.equal(input(f).at(-1), 'intercept false');
});

// A press whose reply is lost may have landed, so its release ends its own drag; a refused
// one never did, so the guard still stands for the first drag, ended but not yet reported.
for (const [name, set, position, ended, reported] of [['whose reply is lost', 'hang', [5, 7], [[5, 7]], {}],
  ['Chromium refused', 'failing', [60, 60], [], { dragCancelled: true }]]) test(`a guard still up after a press ${name} ends the right drag`, async t => {
  const sets = { hang: new Set(['Input.setInterceptDrags false']), failing: new Set() }, f = fixture(t, sets), target = page();
  await startDrag(target);
  const session = f.only('Input.dispatchMouseEvent');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await expire(t, persist(target, ...mouse('mouseReleased', 400, 120)));
  intercepted(session); await settle(); // the first drag, late
  assert.deepEqual(cancelsAt(f), [[60, 60], [60, 60]]);
  sets[set].add('Input.dispatchMouseEvent');
  await expire(t, assert.rejects(callTarget(target, ...mouse('mousePressed', 5, 7), 20, { persistSession: true }),
    error => (error.cdpProtocolError === true) === (set === 'failing')));
  sets[set].delete('Input.dispatchMouseEvent');
  await persist(target, ...mouse('mouseMoved', 30, 30));
  assert.deepEqual(await expire(t, persist(target, ...mouse('mouseReleased', 40, 40))), reported);
  assert.deepEqual(cancelsAt(f).slice(2), ended);
  const mark = cancelsAt(f).length;
  intercepted(session); await settle();
  assert.deepEqual(cancelsAt(f).slice(mark), [position], 'a drag caught late');
  assert.equal(input(f).filter(step => step === 'intercept true').length, 1, 'one guard throughout');
  sets.hang.clear(); // closing the guarded session must not wait on a stopped clock
});

test('a guard still up reports a cancelled drag once', async t => {
  const hang = new Set(['Input.setInterceptDrags false']), held = new Set(), releases = [];
  const f = fixture(t, { hang, held, releases }), target = page();
  await startDrag(target);
  held.add('Input.dispatchMouseEvent');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = persist(target, ...mouse('mouseReleased', 400, 120));
  await settle();
  intercepted(f.only('Input.dispatchMouseEvent'));
  held.clear(); releases.shift()();
  assert.deepEqual(await expire(t, pending), { dragCancelled: true });
  assert.deepEqual(await expire(t, persist(target, ...mouse('mouseReleased', 400, 120))), {});
  hang.clear();
  assert.deepEqual(await persist(target, ...mouse('mouseReleased', 400, 120)), {});
  assert.equal(input(f).at(-1), 'intercept false');
});

test('0.1.11: dia_cdp refuses drag interception and mouse-emulated touch', async t => {
  assert.match(refusedCdpMethodError('Input.setInterceptDrags').message, /mousePressed, mouseMoved and mouseReleased/);
  assert.match(refusedCdpMethodError('Input.emulateTouchFromMouseEvent').message, /Input\.dispatchTouchEvent/);
  for (const method of ['Input.dispatchMouseEvent', 'Input.dispatchDragEvent', 'Input.cancelDragging', 'Input.dispatchTouchEvent', 'Input.dispatchKeyEvent'])
    assert.equal(refusedCdpMethodError(method), null, method);
});

const CLIP = { clip: { x: 0, y: 0, width: 10, height: 10, scale: 1 } };
const captures = f => f.requests.filter(({ method }) => method === 'Page.captureScreenshot');

test('M1: captures of one tab run one at a time, on the session and on transient sockets, and other tabs do not wait', async t => {
  for (const owned of [true, false]) {
    const held = new Set(['Page.captureScreenshot']), releases = [], f = fixture(t, { held, releases }), target = page();
    if (owned) await persist(target, 'Emulation.setDeviceMetricsOverride', PHONE);
    const first = borrow(target, 'Page.captureScreenshot', CLIP), second = borrow(target, 'Page.captureScreenshot', {}), third = borrow(target, 'Page.captureScreenshot', CLIP);
    const other = borrow(page('T2'), 'Page.captureScreenshot', CLIP);
    await settle(); await settle();
    assert.deepEqual(captures(f).map(({ socket }) => socket.url.at(-1)).sort(), ['1', '2'], 'one per tab');
    for (const pending of [first, second, third]) {
      const index = captures(f).filter(({ socket }) => socket.url.endsWith('T1')).length;
      releases.splice(0).forEach(release => release());
      await pending; await settle(); await settle();
      assert.equal(captures(f).filter(({ socket }) => socket.url.endsWith('T1')).length, Math.min(3, index + 1));
    }
    await other;
    closeDownloadSubscriptions(); t.mock.restoreAll();
  }
});

test('M1: a capture given up on holds the next one until Chromium answers it or its socket closes', async t => {
  for (const end of ['late reply', 'socket closed']) {
    const held = new Set(['Page.captureScreenshot']), releases = [], f = fixture(t, { held, releases }), target = page();
    await persist(target, 'Emulation.setDeviceMetricsOverride', PHONE);
    await assert.rejects(borrow(target, 'Page.captureScreenshot', CLIP, 20), /Timed out after 20ms/);
    await assert.rejects(borrow(target, 'Page.captureScreenshot', CLIP, 20), /earlier capture of this tab.*was not sent/);
    const retry = borrow(target, 'Page.captureScreenshot', CLIP);
    await settle();
    assert.equal(captures(f).length, 1, 'the retry waits');
    held.clear();
    if (end === 'late reply') releases.shift()(); else f.only('Page.captureScreenshot').drop();
    await retry;
    assert.equal(captures(f).length, 2, end);
    closeDownloadSubscriptions(); t.mock.restoreAll();
  }
});

test('M1: a capture Chromium never answers holds the tab for 30 seconds at most', async t => {
  const hang = new Set(['Page.captureScreenshot']), f = fixture(t, { hang }), target = page();
  await persist(target, 'Emulation.setDeviceMetricsOverride', PHONE);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const expired = assert.rejects(borrow(target, 'Page.captureScreenshot', CLIP, 20), /Timed out/);
  await settle(); t.mock.timers.tick(20); await expired;
  hang.clear();
  const next = borrow(target, 'Page.captureScreenshot', CLIP, 60_000);
  await settle();
  const before = captures(f).length;
  t.mock.timers.tick(29_999); await settle(); assert.equal(captures(f).length, before);
  t.mock.timers.tick(1); await next; assert.equal(captures(f).length, before + 1);
});

test('M2: a target listed without its debugger address keeps the open session', async t => {
  const f = fixture(t), target = page();
  await persist(target, 'Emulation.setDeviceMetricsOverride', PHONE);
  const session = f.only('Emulation.setDeviceMetricsOverride'), unlisted = { ...target, webSocketDebuggerUrl: undefined };
  await screenshotTarget(unlisted);
  await persist(unlisted, 'Emulation.setTouchEmulationEnabled', { enabled: true });
  assert.equal(f.only('Page.captureScreenshot'), session); assert.equal(f.only('Emulation.setTouchEmulationEnabled'), session);
  assert.equal(session.readyState, 1); assert.equal(f.sockets.length, 1);
});

test('M3: a tab closed while its session connects is not retried, even if the connection then fails', async t => {
  const f = fixture(t, { holdOpen: true });
  let attempts = 0;
  const late = withStaleRetry(() => { attempts++; return persist(page('T9'), 'Emulation.setEmulatedMedia', { media: 'screen' }); });
  await settle();
  await closeTarget('T9');
  f.sockets[0].drop();
  await assert.rejects(late, error => error.tag === 'session_closed' && !isStaleCdpError(error));
  assert.equal(attempts, 1); assert.equal(f.sockets.length, 1, 'no fresh session');
});

test('M5: a timeout on a borrowed session reports the host the tab shows now', async t => {
  const f = fixture(t, { hang: new Set(['Page.captureScreenshot', 'Overlay.setShowFPSCounter', 'Page.getNavigationHistory']) }), target = page('MOVED');
  await persist(target, 'Emulation.setDeviceMetricsOverride', PHONE);
  const lines = [];
  for (const [host, method, options] of [['one.example', 'Page.captureScreenshot', { useOwnerSession: true }], ['two.example', 'Overlay.setShowFPSCounter', { persistSession: true }], ['three.example', 'Page.getNavigationHistory', { reuseSession: true }]])
    await logContext.run({ write: line => lines.push(line) }, () => assert.rejects(callTarget({ ...target, url: `https://${host}/` }, method, {}, 20, options), /Timed out/));
  assert.equal(f.sockets.length, 1, 'all three on the session');
  const hosts = lines.filter(line => line.name === 'cdp.command' && line.props?.cdpMethod).map(line => [line.props.cdpMethod, line.props.host]);
  assert.deepEqual(hosts, [['Page.captureScreenshot', 'one.example'], ['Overlay.setShowFPSCounter', 'two.example'], ['Page.getNavigationHistory', 'three.example']]);
});
