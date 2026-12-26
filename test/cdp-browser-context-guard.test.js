// Chromium runs some dia_cdp commands on a whole browser context, and on its default
// profile when none is named. dia_cdp must keep them in the selected tab's profile or
// refuse them before anything is sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BROWSER_CONTEXT_SCOPED_METHODS, isBrowserContextScopedCdpMethod, isSessionScopedCdpMethod, mismatchedCdpContextError, resolveScopedCdpParams } from '../src/cdp.js';
import { errorTag } from '../src/toollog.js';
import { createBridge } from '../src/server.js';

const SCOPED = ['Browser.grantPermissions', 'Browser.setPermission', 'Browser.resetPermissions', 'Browser.setDownloadBehavior', 'Browser.cancelDownload',
  'Storage.getCookies', 'Storage.setCookies', 'Storage.clearCookies'];
const UNSCOPED = ['Storage.overrideQuotaForOrigin', 'Network.getCookies', 'Emulation.setFocusEmulationEnabled', 'Runtime.evaluate', 'Page.setDownloadBehavior'];
const OWN = 'A'.repeat(32), DEFAULT = 'D'.repeat(32), OTHER = 'B'.repeat(32), CREATED = 'C'.repeat(32);
const regular = { browserContextIds: [CREATED], defaultBrowserContextId: DEFAULT };
const refusal = error => error.tag === 'cdp_method_refused' && error.errorClass === 'cdp_method_refused';

function bridge({ contextId = OWN, contexts = regular } = {}) {
  const handlers = new Map(), sent = [];
  let contextReads = 0;
  const target = { type: 'page', targetId: 'abc', ...(contextId === undefined || contextId === null ? {} : { browserContextId: contextId }), url: 'https://example.com/', webSocketDebuggerUrl: 'ws://example.test/' };
  createBridge({ logger: () => {}, toolTimeoutMs: 5000, gpuBurst: null, server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    readInventory: async () => ({ inventory: [{ id: '100', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: '101', url: 'https://example.com/' }] }] }] }),
    windows: { readRegistry: () => [], resolvePendingWindows: async () => ({ registry: [], targets: [] }) },
    cdp: { getBrowserTargets: async () => [target], getVersion: async () => ({}),
      getBrowserContexts: async () => { contextReads++; if (contexts instanceof Error) throw contexts; return contexts; },
      callTarget: async (_target, method, params, _timeoutMs, options) => { sent.push({ method, params, options }); return method === 'Page.captureScreenshot' ? { data: '' } : {}; } } });
  return { sent, contextReads: () => contextReads, call: (method, params = {}) => handlers.get('dia_cdp')({ profileName: 'Alpha', tabId: '101', method, params }) };
}
async function refuses(b, method, params, pattern) {
  const result = await b.call(method, params), label = `${method} ${JSON.stringify(params)}`;
  assert.equal(result.isError, true, label);
  assert.match(result.content[0].text, pattern, label);
  assert.ok(!/[ABCD]{32}/.test(result.content[0].text), 'no context id in the reply');
  assert.deepEqual(b.sent, [], `${label}: nothing sent`);
}

test('the context-scoped set is exactly the eight commands that fall back to the default profile', () => {
  assert.deepEqual([...BROWSER_CONTEXT_SCOPED_METHODS].sort(), [...SCOPED].sort());
  for (const method of SCOPED) assert.equal(isBrowserContextScopedCdpMethod(method), true, method);
  for (const method of [...UNSCOPED, 'Target.createTarget', 'browser.grantPermissions', undefined, null]) assert.equal(isBrowserContextScopedCdpMethod(method), false, String(method));
});

test('another regular Dia profile is refused for every scoped command, with or without its own id', async () => {
  for (const method of SCOPED) for (const params of [{}, { browserContextId: OWN }]) {
    const b = bridge();
    await refuses(b, method, params, method.startsWith('Storage.')
      ? /default profile.*Alpha.*Network\.getCookies, Network\.setCookie or Network\.deleteCookies/ : /default profile.*Alpha.*keep profiles isolated/);
    assert.equal(b.contextReads(), 1);
  }
});

test('a browserContextId of another profile is refused for any method, before contexts are read', async () => {
  for (const method of [...SCOPED, ...UNSCOPED, 'Target.createTarget', 'Page.navigate', 'Page.captureScreenshot']) for (const other of [OTHER, DEFAULT, CREATED, OWN.toLowerCase(), ` ${OWN}`, 'default']) {
    const b = bridge();
    await refuses(b, method, { browserContextId: other }, /does not match the profile of the selected tab \(Alpha\)/);
    assert.equal(b.contextReads(), 0, method);
  }
});

test('a blank or non-string browserContextId is refused', async () => {
  for (const method of ['Browser.grantPermissions', 'Storage.getCookies', 'Target.createTarget']) for (const bad of ['', '   ', null, 123, false, [OWN], { id: OWN }]) {
    const b = bridge({ contextId: DEFAULT });
    await refuses(b, method, { browserContextId: bad }, /must be a non-empty string/);
    assert.equal(b.contextReads(), 0);
  }
});

test('a tab with no known context accepts no explicit id and no scoped command', async () => {
  for (const contextId of [undefined, null, '']) {
    const target = contextId === undefined ? {} : { browserContextId: contextId };
    for (const id of ['default', DEFAULT]) assert.ok(refusal(mismatchedCdpContextError('Runtime.evaluate', { browserContextId: id }, target, { profileName: 'Alpha' })));
    for (const method of SCOPED) assert.throws(() => resolveScopedCdpParams(method, {}, target, { browserContextIds: [''], defaultBrowserContextId: '' }, { profileName: 'Alpha' }), refusal);
  }
  await refuses(bridge({ contextId: null }), 'Browser.grantPermissions', {}, /default profile/);
});

test('a listed context is always named, even when it is also the default', async () => {
  for (const contexts of [regular, { browserContextIds: [CREATED], defaultBrowserContextId: CREATED }, { browserContextIds: [CREATED] }])
    for (const method of SCOPED) for (const given of [{ probe: 1 }, { probe: 1, browserContextId: CREATED }, { probe: 1, browserContextId: undefined }]) {
      const b = bridge({ contextId: CREATED, contexts }), before = { ...given };
      const result = await b.call(method, given);
      assert.ok(!result.isError, `${method}: ${JSON.stringify(result)}`);
      assert.deepEqual(b.sent.map(({ params }) => params), [{ probe: 1, browserContextId: CREATED }]);
      assert.deepEqual(given, before, 'the caller\'s params are untouched');
    }
});

test('the default profile is reached by omission, on each command\'s usual route', async () => {
  for (const method of SCOPED) for (const given of [{ probe: 1 }, { probe: 1, browserContextId: DEFAULT }]) {
    const b = bridge({ contextId: DEFAULT }), before = { ...given };
    const result = await b.call(method, given);
    assert.ok(!result.isError, `${method}: ${JSON.stringify(result)}`);
    assert.equal(b.sent.length, 1);
    assert.deepEqual(b.sent[0].params, { probe: 1 });
    assert.ok(!Object.hasOwn(b.sent[0].params, 'browserContextId'));
    assert.deepEqual(b.sent[0].options, isSessionScopedCdpMethod(method) ? { persistSession: true } : undefined, method);
    assert.deepEqual(given, before, 'the caller\'s params are untouched');
  }
});

test('a missing or malformed context list refuses scoped commands', async () => {
  for (const contexts of [undefined, null, [], [OWN], {}, { browserContextIds: [] }, { browserContextIds: OWN }, { browserContextIds: [], defaultBrowserContextId: '' },
    { browserContextIds: [null, 1], defaultBrowserContextId: { id: OWN } }, { defaultBrowserContextId: [OWN] }])
    for (const method of ['Browser.setDownloadBehavior', 'Storage.clearCookies']) {
      await refuses(bridge({ contexts: contexts === undefined ? null : contexts }), method, {}, /refuses/);
      assert.throws(() => resolveScopedCdpParams(method, {}, { browserContextId: OWN }, contexts, { profileName: 'Alpha' }), refusal);
    }
});

test('a failed context read sends nothing', async () => {
  const b = bridge({ contextId: DEFAULT, contexts: new Error('context read failed') });
  await refuses(b, 'Storage.clearCookies', {}, /context read failed/);
});

test('other methods are sent as given and never read contexts', async () => {
  for (const method of UNSCOPED) {
    const b = bridge(), params = { probe: 1 };
    assert.ok(!(await b.call(method, params)).isError, method);
    assert.equal(b.sent.length, 1); assert.equal(b.sent[0].params, params, 'the same object');
    assert.equal(b.contextReads(), 0);
    assert.equal(resolveScopedCdpParams(method, params, {}, null), params);
  }
  const b = bridge(), params = { url: 'about:blank', browserContextId: OWN };
  assert.ok(!(await b.call('Target.createTarget', params)).isError);
  assert.deepEqual(b.sent.map(sent => sent.params), [params], 'the tab\'s own id passes through');
});

test('refusals carry the refused class and are not logged as tab, navigation or connection failures', () => {
  for (const method of SCOPED) {
    let error;
    try { resolveScopedCdpParams(method, {}, { browserContextId: OWN }, regular, { profileName: 'Alpha' }); } catch (caught) { error = caught; }
    assert.ok(refusal(error)); assert.match(error.message, new RegExp(`^dia_cdp refuses ${method.replace('.', '\\.')}: `));
    assert.equal(errorTag(error), 'operation_failed');
    assert.equal(errorTag(mismatchedCdpContextError(method, { browserContextId: OTHER }, { browserContextId: OWN }, { profileName: 'Alpha' })), 'operation_failed');
  }
});
