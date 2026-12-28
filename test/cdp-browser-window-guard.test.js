// Browser.* works on the whole browser from any tab, and its window commands act on
// whichever window a small, guessable integer names. dia_cdp allows a fixed list, and lets
// the window commands name only the selected tab's own window. Tracing.*, SystemInfo.*,
// Tethering.*, PWA.* and some of Memory.* reach further than the tab too, and are refused outright.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BROWSER_CONTEXT_SCOPED_METHODS, BROWSER_WINDOW_SCOPED_METHODS, invalidCdpWindowIdError, isBrowserWindowScopedCdpMethod, isStaleCdpError, mismatchedCdpContextError, mismatchedCdpTargetError,
  mismatchedCdpWindowError, refusedCdpMethodError, withStaleRetry } from '../src/cdp.js';
import { failureMetadata } from '../src/error-metadata.js';
import { errorTag, safeLine } from '../src/toollog.js';
import { createBridge } from '../src/server.js';

const TARGET = 'A'.repeat(32), CONTEXT = 'C'.repeat(32), OWN = 7340021, OTHER = 7340022;
const WINDOW = ['Browser.getWindowBounds', 'Browser.setWindowBounds', 'Browser.setContentsSize'];
const ALLOWED = [...BROWSER_CONTEXT_SCOPED_METHODS, ...WINDOW, 'Browser.getWindowForTarget', 'Browser.getVersion'];
const CLOSES = /every profile.*Use dia_tab_close or dia_window_close/;
const GENERAL = /allows only the Browser\.\* commands that stay in the selected tab's profile, window or target, to keep profiles isolated and prevent browser-wide side effects: .*Browser\.getVersion\./;
const REFUSED = new Map([
  ['Browser.close', CLOSES], ['Browser.crash', CLOSES], ['Browser.crashGpuProcess', CLOSES], ['Browser.setDockTile', /Dock tile, which every profile shares/],
  ...['executeBrowserCommand', 'getHistograms', 'getHistogram', 'getBrowserCommandLine', 'addMockCamera', 'addPrivacySandboxEnrollmentOverride', 'addPrivacySandboxCoordinatorKeyConfig',
    'getGlobalPrivacyControl', 'setGlobalPrivacyControl', 'futureCommand', '', 'getVersion ', 'getversion', '__proto__', 'constructor'].map(name => [`Browser.${name}`, GENERAL])
]);
const TRACING = /records the whole browser.*Performance\.getMetrics/, SYSTEM = /describes the browser and this Mac.*Use dia_profiles/, PRESSURE = /processes every profile shares.*HeapProfiler\.collectGarbage/;
for (const [domain, hint, names] of [
  ['Tracing', TRACING, ['start', 'end', 'clone', 'flush', 'getCategories', 'getTrackEventDescriptor', 'recordClockSyncMarker', 'requestMemoryDump', 'futureCommand']],
  ['SystemInfo', SYSTEM, ['getInfo', 'getProcessInfo', 'getFeatureState', 'futureCommand']],
  ['Memory', PRESSURE, ['simulatePressureNotification', 'setPressureNotificationsSuppressed']], ['Memory', /profiles the browser process.*Memory\.getAllTimeSamplingProfile/, ['getBrowserSamplingProfile']],
  ['Memory', /leaves the tab unresponsive.*Memory\.getDOMCounters/, ['prepareForLeakDetection']],
  ['Tethering', /opens network ports on this Mac/, ['bind', 'unbind', 'futureCommand']],
  ['PWA', /web apps on this Mac.*Open the app's address with dia_tab_create/, ['getOsAppState', 'install', 'uninstall', 'launch', 'launchFilesInApp', 'openCurrentPageInApp', 'changeAppUserSettings', 'futureCommand']]
]) for (const name of names) REFUSED.set(`${domain}.${name}`, hint);
// Chromium 159 and 161 keep these in the tab's own page or profile.
const ISOLATED = ['Memory.getDOMCounters', 'Memory.startSampling', 'Memory.stopSampling', 'Memory.getSamplingProfile', 'Memory.getAllTimeSamplingProfile', 'Memory.forciblyPurgeJavaScriptMemory',
  'ServiceWorker.enable', 'ServiceWorker.unregister', 'ServiceWorker.stopAllWorkers', 'Performance.getMetrics', 'HeapProfiler.collectGarbage', 'Tracings.start', 'PWAs.install', 'Tetherings.bind', 'Memory.getDOMCountersForLeakDetection'];
const MALFORMED = [undefined, null, String(OWN), OWN + 0.5, NaN, Infinity, -Infinity, 2 ** 53, true, false, [OWN], { windowId: OWN }, ''];
const PROFILES = ['Alpha', 'Navigation', 'Modal Labs', 'WebSocket', 'tab not found', 'deadline', 'ECONNREFUSED', 'fetch failed', 'Unable to open'];
const refusal = error => error?.tag === 'cdp_method_refused' && error.errorClass === 'cdp_method_refused';
const noIds = (text, label) => assert.ok(!/734002\d/.test(text), `${label}: no window id`);

// The tab is bound, as one this session opened is, so guardNavigation reads its history.
// With outside, something else has navigated it, and only acknowledgeNavigation: 2 lets a
// call act. log is the order of what the call did. The schema is not applied to params.
function bridge(options = {}) {
  const { profileName = 'Alpha', outside = false } = options;
  const ownWindow = 'ownWindow' in options ? options.ownWindow : { windowId: OWN, bounds: {} }; // An undefined one is kept.
  const handlers = new Map(), sent = [], lines = [], log = [];
  const entries = [{ id: 1, url: 'https://example.com/', transitionType: 'link' }, ...(outside ? [{ id: 2, url: 'https://example.com/out', transitionType: 'typed' }] : [])];
  const binding = { tabId: '101', profileName, targetId: TARGET, browserContextId: CONTEXT, windowId: '100', nav: { entryId: 1, index: 0, entryIds: [1] },
    ...(outside ? { pendingNavigation: { state: { entryId: 2, index: 1, entryIds: [1, 2] }, change: { kind: 'outside', entryId: 2, transitionType: 'typed' } } } : {}) };
  createBridge({ logger: value => lines.push(safeLine(value, new Date())), toolTimeoutMs: 5000, gpuBurst: null, server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    readInventory: async () => { log.push('lookup'); return { inventory: [{ id: '100', profiles: [{ name: profileName, index: 1, tabs: [{ id: '101', url: 'https://example.com/' }] }] }] }; },
    windows: { readRegistry: () => [], resolvePendingWindows: async () => ({ registry: [], targets: [] }) },
    tabs: { tabBindings: new Map([['101', binding]]) },
    cdp: { getBrowserTargets: async () => { log.push('lookup'); return [{ type: 'page', targetId: TARGET, browserContextId: CONTEXT, url: 'https://example.com/', webSocketDebuggerUrl: 'ws://example.test/' }]; }, getVersion: async () => ({}),
      getBrowserContexts: async () => { log.push('contexts'); return { browserContextIds: [], defaultBrowserContextId: CONTEXT }; },
      getWindowForTarget: async targetId => { assert.equal(targetId, TARGET); log.push('window'); if (ownWindow instanceof Error) throw ownWindow; return ownWindow; },
      callTarget: async (_target, method, params) => {
        if (method === 'Page.getNavigationHistory') { log.push('history'); return { currentIndex: entries.length - 1, entries }; }
        log.push('send'); sent.push({ method, params }); return {}; } } });
  return { sent, lines, binding, did: what => log.filter(step => step === what).length, order: () => log.filter(step => step !== 'lookup'),
    call: (method, params = {}, acknowledgeNavigation) => handlers.get('dia_cdp')({ profileName, tabId: '101', method, params, acknowledgeNavigation }) };
}
async function refuses(b, method, params, pattern) {
  const result = await b.call(method, params), label = `${method} ${String(params?.windowId)}`;
  assert.equal(result.isError, true, label);
  assert.match(result.content[0].text, pattern, label);
  noIds(result.content[0].text, label);
  assert.deepEqual(b.sent, [], `${label}: nothing sent`);
  assert.equal(b.did('history'), 0, `${label}: navigation history not read`);
  assert.equal(b.did('contexts'), 0, `${label}: contexts not read`);
  assert.ok(!b.lines.some(line => line.name === 'cdp.reconnect'), `${label}: not retried`);
}

test('every browser-wide command is refused with its alternative, before any lookup', async () => {
  for (const [method, hint] of REFUSED) {
    const error = refusedCdpMethodError(method);
    assert.ok(refusal(error), method); assert.match(error.message, hint, method);
    for (const params of [{}, { windowId: OWN }, { targetId: TARGET }, { browserContextId: CONTEXT }]) {
      const b = bridge();
      await refuses(b, method, params, hint);
      assert.equal(b.did('lookup'), 0, method); assert.equal(b.did('window'), 0, method);
    }
  }
});

test('the allowlist is exactly the ten scoped commands, and only the Browser domain is held to it', () => {
  assert.equal(new Set(ALLOWED).size, 10);
  assert.deepEqual(refusedCdpMethodError('Browser.futureCommand').message.match(/Browser\.[a-z]\w+/gi).slice(1).sort(), [...ALLOWED].sort());
  for (const method of [...ALLOWED, ...ISOLATED, 'Browsers.close', 'browser.close', 'Page.Browser.close', 'Page.close', undefined, null, 7]) assert.equal(refusedCdpMethodError(method), null, String(method));
  assert.deepEqual([...BROWSER_WINDOW_SCOPED_METHODS].sort(), [...WINDOW].sort());
  for (const method of WINDOW) assert.equal(isBrowserWindowScopedCdpMethod(method), true, method);
  for (const method of ['Browser.getWindowForTarget', 'Browser.getVersion', 'Browser.grantPermissions', 'Page.navigate', 'browser.getWindowBounds', undefined, null]) assert.equal(isBrowserWindowScopedCdpMethod(method), false, String(method));
});

test('a missing or non-integer windowId is refused before the tab\'s window is read', async () => {
  for (const method of WINDOW) {
    for (const params of [{}, ...MALFORMED.map(windowId => ({ windowId })), Object.create({ windowId: String(OWN) })]) {
      const b = bridge();
      await refuses(b, method, params, /params\.windowId must be the integer windowId of the selected tab \(from Browser\.getWindowForTarget\)\./);
      assert.equal(b.did('window'), 0, method);
    }
    for (const params of [undefined, null]) assert.ok(refusal(invalidCdpWindowIdError(method, params)));
  }
});

test('another window\'s id is refused before the page or contexts are read, own or inherited', async () => {
  for (const method of WINDOW) for (const windowId of [OTHER, 0, -OWN, 1, 100]) for (const params of [{ windowId }, Object.create({ windowId })]) {
    const b = bridge();
    await refuses(b, method, params, /params\.windowId does not match the window of the selected tab \(Alpha\)\./);
    assert.equal(b.did('window'), 1, method);
  }
});

test('a window that cannot be told is refused, and a failed window read sends nothing', async () => {
  for (const method of WINDOW) {
    for (const ownWindow of [undefined, null, {}, [], { windowId: null }, { windowId: String(OWN) }, { windowId: OWN + 0.5 }, { windowId: NaN }, String(OWN), NaN])
      await refuses(bridge({ ownWindow }), method, { windowId: OWN }, /does not match the window of the selected tab/);
    await refuses(bridge({ ownWindow: new Error('window read failed') }), method, { windowId: OWN }, /^window read failed$/);
  }
});

test('the tab\'s own window is sent as given, after the window check and then the navigation guard', async () => {
  for (const method of WINDOW) {
    const b = bridge(), params = Object.freeze({ windowId: OWN, bounds: Object.freeze({ width: 900 }) }), result = await b.call(method, params);
    assert.ok(!result.isError, `${method}: ${JSON.stringify(result)}`);
    assert.equal(b.sent[0].params, params, 'the same object');
    assert.deepEqual(b.order(), ['window', 'history', 'send'], method);
  }
});

test('no other command reads the tab\'s window', async () => {
  for (const method of [...ALLOWED.filter(method => !WINDOW.includes(method)), 'Runtime.evaluate']) {
    const b = bridge();
    assert.ok(!(await b.call(method, { windowId: OTHER })).isError, method);
    assert.equal(b.did('window'), 0, method); assert.equal(b.sent.length, 1, method);
  }
});

test('a refused call leaves an outside navigation unacknowledged; a permitted one acknowledges it', async () => {
  for (const [method, params] of [['Browser.close', {}], ['Tracing.start', {}], ...WINDOW.flatMap(method => [[method, {}], [method, { windowId: OTHER }]])]) {
    const b = bridge({ outside: true });
    assert.equal((await b.call(method, params, 2)).isError, true, method);
    assert.ok(b.binding.pendingNavigation, `${method}: still pending`);
    assert.equal(b.did('history'), 0, method); assert.deepEqual(b.sent, [], method);
  }
  for (const method of WINDOW) {
    const b = bridge({ outside: true });
    assert.match((await b.call(method, { windowId: OWN })).content[0].text, /navigated this tab/, method); assert.deepEqual(b.sent, [], method);
    assert.ok(!(await b.call(method, { windowId: OWN }, 2)).isError, method);
    assert.equal(b.binding.pendingNavigation, undefined, method); assert.equal(b.sent.length, 1, method);
  }
});

test('the window helper takes a reply or a bare id, and passes over other methods', () => {
  for (const method of WINDOW) {
    for (const own of [OWN, { windowId: OWN }]) {
      assert.equal(mismatchedCdpWindowError(method, { windowId: OWN }, own, { profileName: 'Alpha' }), null);
      assert.ok(refusal(mismatchedCdpWindowError(method, { windowId: OTHER }, own, { profileName: 'Alpha' })));
    }
    for (const windowId of MALFORMED) assert.match(mismatchedCdpWindowError(method, { windowId }, windowId).message, /must be the integer/);
  }
  for (const method of ['Browser.getVersion', 'Runtime.evaluate']) {
    assert.equal(mismatchedCdpWindowError(method, { windowId: OTHER }, OWN), null); assert.equal(invalidCdpWindowIdError(method, {}), null);
  }
});

test('a refusal is never taken for a stale connection, whatever it quotes', async () => {
  const errors = PROFILES.flatMap(profileName => [mismatchedCdpWindowError('Browser.getWindowBounds', { windowId: OTHER }, OWN, { profileName }),
    mismatchedCdpTargetError('Browser.getWindowForTarget', { targetId: 'B' }, { targetId: TARGET }, { profileName }),
    mismatchedCdpContextError('Runtime.evaluate', { browserContextId: 'B' }, { browserContextId: CONTEXT }, { profileName })]);
  for (const name of ['ECONNREFUSED', 'fetch failed', 'Unable to open', 'socket not open', 'Unknown CDP page target']) errors.push(refusedCdpMethodError(`Target.${name}`), refusedCdpMethodError(`Browser.${name}`));
  for (const error of errors) {
    let runs = 0;
    assert.equal(isStaleCdpError(error), false, error.message);
    await assert.rejects(withStaleRetry(async () => { runs++; throw error; }), failure => failure === error);
    assert.equal(runs, 1, error.message);
  }
  assert.equal(isStaleCdpError(new Error('connect ECONNREFUSED 127.0.0.1')), true, 'a real one still is');
  for (const profileName of ['ECONNREFUSED', 'fetch failed']) {
    const b = bridge({ profileName });
    await refuses(b, 'Browser.setWindowBounds', { windowId: OTHER }, /does not match/);
    assert.equal(b.did('window'), 1);
  }
});

test('refusals are classified and logged by their own tag, without window ids', async () => {
  for (const profileName of PROFILES) for (const [method, params] of [['Browser.close', {}], ['Browser.navigate deadline', {}], ['Browser.setWindowBounds', { windowId: OTHER }], ['Browser.getWindowBounds', { windowId: String(OTHER) }]]) {
    const error = refusedCdpMethodError(method) || mismatchedCdpWindowError(method, params, OWN, { profileName });
    assert.equal(errorTag(error), 'cdp_method_refused', error.message);
    assert.deepEqual(failureMetadata(error, { tag: errorTag(error) }), { errorClass: 'cdp_method_refused' }, error.message);
    const b = bridge({ profileName });
    await refuses(b, method, params, /refuses/);
    const line = b.lines.find(({ name }) => name === 'tool.call'), label = `${profileName} ${method}`;
    assert.equal(line.error.tag, 'cdp_method_refused', label);
    assert.equal(line.error.message, 'CDP method refused', label);
    assert.equal(line.props.errorClass, 'cdp_method_refused', label);
    noIds(JSON.stringify(b.lines), label);
  }
});
