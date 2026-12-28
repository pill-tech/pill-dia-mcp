// Target.* commands and a foreign params.targetId reach tabs of every Dia profile,
// whichever tab they are sent to. dia_cdp must refuse both before anything is sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mismatchedCdpTargetError, refusedCdpMethodError, resolveScopedCdpParams } from '../src/cdp.js';
import { failureMetadata } from '../src/error-metadata.js';
import { errorTag, safeLine } from '../src/toollog.js';
import { createBridge } from '../src/server.js';

const OWN = 'A'.repeat(32), OTHER = 'B'.repeat(32), CONTEXT = 'C'.repeat(32);
const contexts = { browserContextIds: [], defaultBrowserContextId: CONTEXT };
const READS = /Use dia_profiles, dia_windows or dia_page_state\./;
const GENERAL = /across profiles, or need an event stream.*keep profiles isolated and window ownership intact\. Use dia_profiles, dia_windows, dia_page_state, or the dia_tab_\* and dia_window_\* tools\./;
const TARGET_COMMANDS = new Map([
  ['createTarget', /Use dia_tab_create or dia_window_create\./], ['closeTarget', /Use dia_tab_close or dia_window_close\./],
  ['activateTarget', /Use dia_tab_activate or dia_tab_focus\./],
  ['getTargets', READS], ['getTargetInfo', READS], ['getBrowserContexts', READS],
  ...['attachToTarget', 'attachToBrowserTarget', 'detachFromTarget', 'sendMessageToTarget', 'setDiscoverTargets', 'setAutoAttach', 'autoAttachRelated',
    'createBrowserContext', 'disposeBrowserContext', 'setRemoteLocations', 'exposeDevToolsProtocol', 'openDevTools', 'getDevToolsTarget', 'loadTarget', 'futureCommand'].map(name => [name, GENERAL])
].map(([name, hint]) => [`Target.${name}`, hint]));
const ALLOWED = ['Browser.getWindowForTarget', 'Browser.grantPermissions', 'Page.navigate', 'Page.captureScreenshot', 'Runtime.evaluate'];
const MISMATCHED = [OTHER, OWN.toLowerCase(), ` ${OWN}`, `${OWN} `, 'default'], MALFORMED = ['', '   ', null, 123, false, [], [OWN], {}, { id: OWN }];
const PROFILES = ['Alpha', 'Navigation', 'Modal Labs', 'WebSocket', 'tab not found', 'deadline'];
const refusal = error => error.tag === 'cdp_method_refused' && error.errorClass === 'cdp_method_refused';
const noIds = (text, label) => assert.ok(!/[ABC]{32}|a{32}/.test(text), `${label}: no id`);

// A bridge whose tab is bound, as one this session opened is, so guardNavigation reads its
// history. Those reads and context reads are counted. With outside, something else has
// navigated the tab, and only acknowledgeNavigation: 2 lets a call act on it. The params
// arrive as they are given here: the schema is not applied.
function bridge({ profileName = 'Alpha', targetId = OWN, outside = false } = {}) {
  const handlers = new Map(), sent = [], lines = [];
  let contextReads = 0, lookups = 0, historyReads = 0;
  const entries = [{ id: 1, url: 'https://example.com/', transitionType: 'link' }, ...(outside ? [{ id: 2, url: 'https://example.com/out', transitionType: 'typed' }] : [])];
  const binding = { tabId: '101', profileName, targetId, browserContextId: CONTEXT, windowId: '100', nav: { entryId: 1, index: 0, entryIds: [1] },
    ...(outside ? { pendingNavigation: { state: { entryId: 2, index: 1, entryIds: [1, 2] }, change: { kind: 'outside', entryId: 2, transitionType: 'typed' } } } : {}) };
  const target = { type: 'page', targetId, browserContextId: CONTEXT, url: 'https://example.com/', webSocketDebuggerUrl: 'ws://example.test/' };
  createBridge({ logger: value => lines.push(safeLine(value, new Date())), toolTimeoutMs: 5000, gpuBurst: null, server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    readInventory: async () => { lookups++; return { inventory: [{ id: '100', profiles: [{ name: profileName, index: 1, tabs: [{ id: '101', url: 'https://example.com/' }] }] }] }; },
    windows: { readRegistry: () => [], resolvePendingWindows: async () => ({ registry: [], targets: [] }) },
    tabs: { tabBindings: new Map([['101', binding]]) },
    cdp: { getBrowserTargets: async () => { lookups++; return [target]; }, getVersion: async () => ({}),
      getBrowserContexts: async () => { contextReads++; return contexts; },
      callTarget: async (_target, method, params) => {
        if (method === 'Page.getNavigationHistory') { historyReads++; return { currentIndex: entries.length - 1, entries }; }
        sent.push({ method, params }); return method === 'Page.captureScreenshot' ? { data: '' } : {}; } } });
  return { sent, lines, contextReads: () => contextReads, lookups: () => lookups, historyReads: () => historyReads, binding,
    call: (method, params = {}, acknowledgeNavigation) => handlers.get('dia_cdp')({ profileName, tabId: '101', method, params, acknowledgeNavigation }) };
}
async function refuses(b, method, params, pattern) {
  const result = await b.call(method, params), label = `${method} ${JSON.stringify(params)}`;
  assert.equal(result.isError, true, label);
  assert.match(result.content[0].text, pattern, label);
  noIds(result.content[0].text, label);
  assert.deepEqual(b.sent, [], `${label}: nothing sent`);
  assert.equal(b.contextReads(), 0, `${label}: contexts not read`);
  assert.equal(b.historyReads(), 0, `${label}: navigation history not read`);
}

test('every Target.* command is refused with its alternative, before any lookup', async () => {
  for (const [method, hint] of TARGET_COMMANDS) {
    const error = refusedCdpMethodError(method);
    assert.ok(refusal(error), method); assert.match(error.message, hint, method);
    for (const params of [{}, { targetId: OWN }, { targetId: OTHER }, { targetId: '' }, { browserContextId: CONTEXT }]) {
      const b = bridge();
      await refuses(b, method, params, hint);
      assert.equal(b.lookups(), 0, method);
    }
  }
});

test('only the Target domain is refused by its name', () => {
  for (const method of [...ALLOWED, 'Targets.get', 'Page.Target.getTargets', undefined, null, 7]) assert.equal(refusedCdpMethodError(method), null, String(method));
});

test('a targetId of another tab is refused for any method, before the page or contexts are read', async () => {
  for (const method of ALLOWED) for (const targetId of MISMATCHED)
    await refuses(bridge(), method, { targetId, url: 'https://example.com/b' }, /params\.targetId does not match the selected tab \(Alpha\)\./);
});

test('a blank or non-string targetId is refused', async () => {
  for (const method of ALLOWED) for (const targetId of MALFORMED) await refuses(bridge(), method, { targetId }, /params\.targetId must be a non-empty string\. Leave it out/);
});

test('a refused call leaves an outside navigation unacknowledged; a permitted one acknowledges it', async () => {
  for (const [method, params] of [['Target.closeTarget', { targetId: OTHER }], ...ALLOWED.map(method => [method, { targetId: OTHER }]), ...ALLOWED.map(method => [method, { targetId: '' }])]) {
    const b = bridge({ outside: true }), result = await b.call(method, params, 2);
    assert.equal(result.isError, true, method);
    assert.ok(b.binding.pendingNavigation, `${method}: still pending`);
    assert.equal(b.historyReads(), 0, method); assert.deepEqual(b.sent, [], method);
  }
  for (const method of ALLOWED) {
    const b = bridge({ outside: true });
    assert.match((await b.call(method, { targetId: OWN })).content[0].text, /navigated this tab/, method); assert.deepEqual(b.sent, [], method);
    assert.ok(!(await b.call(method, { targetId: OWN }, 2)).isError, method);
    assert.equal(b.binding.pendingNavigation, undefined, method);
    assert.equal(b.historyReads(), 2, method); assert.equal(b.sent.length, 1, method);
  }
});

test('an inherited targetId is checked like an own one', async () => {
  for (const method of ALLOWED) {
    await refuses(bridge(), method, Object.create({ targetId: OTHER }), /does not match the selected tab/);
    await refuses(bridge(), method, Object.create({ targetId: '' }), /must be a non-empty string/);
  }
});

test('a tab with no known target id accepts no explicit one', () => {
  for (const target of [undefined, null, {}, ...['', '   ', null, 7].map(targetId => ({ targetId }))]) {
    for (const targetId of [OWN, 'undefined', 'null', '7', '   ', '']) assert.ok(refusal(mismatchedCdpTargetError('Runtime.evaluate', { targetId }, target, { profileName: 'Alpha' })));
    assert.equal(mismatchedCdpTargetError('Runtime.evaluate', {}, target, { profileName: 'Alpha' }), null);
  }
});

test('the helper that builds scoped params checks the targetId itself', () => {
  const target = { targetId: OWN, browserContextId: CONTEXT };
  for (const method of ALLOWED) for (const targetId of [...MISMATCHED, ...MALFORMED]) assert.throws(() => resolveScopedCdpParams(method, { targetId }, target, contexts, { profileName: 'Alpha' }), refusal);
});

test('the tab\'s own targetId, or none, is sent as given', async () => {
  for (const method of ALLOWED) for (const given of [{ probe: 1 }, { probe: 1, targetId: OWN }, { probe: 1, targetId: undefined }]) {
    const b = bridge(), params = Object.freeze({ ...given }), result = await b.call(method, params);
    assert.ok(!result.isError, `${method}: ${JSON.stringify(result)}`);
    assert.equal(b.historyReads(), 1, `${method}: navigation history read`);
    const calls = b.sent.filter(call => call.method === method && call.params?.probe);
    assert.deepEqual(calls.map(call => call.params), [method === 'Browser.grantPermissions' ? { ...given, browserContextId: CONTEXT } : given]);
    if (method !== 'Browser.grantPermissions') assert.equal(calls[0].params, params, 'the same object');
  }
});

test('refusals are classified by their own tag, whatever the method or profile is called', () => {
  for (const profileName of PROFILES) {
    const errors = [...TARGET_COMMANDS.keys()].map(refusedCdpMethodError);
    for (const method of [...ALLOWED, 'Page.navigateToHistoryEntry', 'Page.getNavigationHistory']) for (const targetId of [OTHER, ''])
      errors.push(mismatchedCdpTargetError(method, { targetId }, { targetId: OWN }, { profileName }));
    for (const error of errors) {
      assert.ok(refusal(error), error.message); noIds(error.message, error.message);
      assert.equal(errorTag(error), 'cdp_method_refused', error.message);
      assert.deepEqual(failureMetadata(error, { tag: errorTag(error) }), { errorClass: 'cdp_method_refused' }, error.message);
    }
  }
});

test('a refused call is logged as refused, without the ids it was given', async () => {
  for (const profileName of PROFILES)
    for (const [method, params] of [['Target.closeTarget', { targetId: OTHER }], ['Target.getTargets', {}], ['Target.futureCommand', { browserContextId: OTHER }],
      ['Browser.getWindowForTarget', { targetId: OTHER }], ['Page.navigate', { url: 'https://example.com/b', targetId: OTHER }], ['Page.captureScreenshot', { targetId: '' }]]) {
      const b = bridge({ profileName });
      await refuses(b, method, params, /refuses/);
      const line = b.lines.find(({ name }) => name === 'tool.call'), label = `${profileName} ${method}`;
      assert.equal(line.error.tag, 'cdp_method_refused', label);
      assert.equal(line.error.message, 'CDP method refused', label);
      assert.equal(line.props.errorClass, 'cdp_method_refused', label);
      assert.ok(!JSON.stringify(b.lines).includes(OTHER), `${label}: no foreign id in the log`);
    }
});
