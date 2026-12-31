// Chromium runs some dia_cdp commands on a whole browser context, and on its default
// profile when none is named. dia_cdp must keep them in the selected tab's profile or
// refuse them before anything is sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BROWSER_CONTEXT_SCOPED_METHODS, isBrowserContextScopedCdpMethod, isSessionScopedCdpMethod, mismatchedCdpContextError, refusedCdpMethodError, resolveScopedCdpParams } from '../src/cdp.js';
import { failureMetadata } from '../src/error-metadata.js';
import { errorTag, safeLine } from '../src/toollog.js';
import { createBridge } from '../src/server.js';

const SCOPED = ['Browser.grantPermissions', 'Browser.setPermission', 'Browser.resetPermissions', 'Browser.setDownloadBehavior', 'Browser.cancelDownload'];
const COOKIES = ['Storage.getCookies', 'Storage.setCookies', 'Storage.clearCookies'];
const REFUSED = [...COOKIES, 'Target.createTarget'];
const UNSCOPED = ['Storage.overrideQuotaForOrigin', 'Network.getCookies', 'Network.getAllCookies', 'Network.setCookies', 'Network.setCookie', 'Network.deleteCookies', 'Network.clearBrowserCookies', 'Emulation.setFocusEmulationEnabled', 'Runtime.evaluate', 'Page.setDownloadBehavior'];
const OWN = 'A'.repeat(32), DEFAULT = 'D'.repeat(32), OTHER = 'B'.repeat(32), CREATED = 'C'.repeat(32);
const regular = { browserContextIds: [CREATED], defaultBrowserContextId: DEFAULT };
const refusal = error => error.tag === 'cdp_method_refused' && error.errorClass === 'cdp_method_refused';

// The tab is bound, as one this session opened is, so guardNavigation reads its history.
// With outside, something else has navigated it, and only acknowledgeNavigation: 2 lets a call act.
function bridge({ contextId = OWN, contexts = regular, profileName = 'Alpha', outside = false } = {}) {
  const handlers = new Map(), sent = [], lines = [];
  let contextReads = 0, lookups = 0, historyReads = 0;
  const entries = [{ id: 1, url: 'https://example.com/', transitionType: 'link' }, ...(outside ? [{ id: 2, url: 'https://example.com/out', transitionType: 'typed' }] : [])];
  const binding = { tabId: '101', profileName, targetId: 'abc', browserContextId: contextId || 'default', windowId: '100', nav: { entryId: 1, index: 0, entryIds: [1] },
    ...(outside ? { pendingNavigation: { state: { entryId: 2, index: 1, entryIds: [1, 2] }, change: { kind: 'outside', entryId: 2, transitionType: 'typed' } } } : {}) };
  const target = { type: 'page', targetId: 'abc', ...(contextId === undefined || contextId === null ? {} : { browserContextId: contextId }), url: 'https://example.com/', webSocketDebuggerUrl: 'ws://example.test/' };
  createBridge({ logger: value => lines.push(safeLine(value, new Date())), toolTimeoutMs: 5000, gpuBurst: null, server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    readInventory: async () => { lookups++; return { inventory: [{ id: '100', profiles: [{ name: profileName, index: 1, tabs: [{ id: '101', url: 'https://example.com/' }] }] }] }; },
    windows: { readRegistry: () => [], resolvePendingWindows: async () => ({ registry: [], targets: [] }) },
    tabs: { tabBindings: new Map([['101', binding]]) },
    cdp: { getBrowserTargets: async () => { lookups++; return [target]; }, getVersion: async () => ({}),
      getBrowserContexts: async () => { contextReads++; if (contexts instanceof Error) throw contexts; return contexts; },
      callTarget: async (_target, method, params, _timeoutMs, options) => {
        if (method === 'Page.getNavigationHistory') { historyReads++; return { currentIndex: entries.length - 1, entries }; }
        sent.push({ method, params, options }); return method === 'Page.captureScreenshot' ? { data: '' } : {}; } } });
  return { sent, lines, contextReads: () => contextReads, lookups: () => lookups, historyReads: () => historyReads, binding,
    call: (method, params = {}, acknowledgeNavigation) => handlers.get('dia_cdp')({ profileName, tabId: '101', method, params, acknowledgeNavigation }) };
}
async function refuses(b, method, params, pattern) {
  const result = await b.call(method, params), label = `${method} ${JSON.stringify(params)}`;
  assert.equal(result.isError, true, label);
  assert.match(result.content[0].text, pattern, label);
  assert.ok(!/[ABCD]{32}/.test(result.content[0].text), 'no context id in the reply');
  assert.deepEqual(b.sent, [], `${label}: nothing sent`);
}

test('the context-scoped set is exactly the five Browser commands that fall back to the default profile', () => {
  assert.deepEqual([...BROWSER_CONTEXT_SCOPED_METHODS].sort(), [...SCOPED].sort());
  for (const method of SCOPED) assert.equal(isBrowserContextScopedCdpMethod(method), true, method);
  for (const method of [...UNSCOPED, ...REFUSED, 'browser.grantPermissions', undefined, null]) assert.equal(isBrowserContextScopedCdpMethod(method), false, String(method));
  for (const method of [...SCOPED, ...UNSCOPED]) assert.equal(refusedCdpMethodError(method), null, method);
});

test('another regular Dia profile is refused for every scoped command, with or without its own id', async () => {
  for (const method of SCOPED) for (const params of [{}, { browserContextId: OWN }]) {
    const b = bridge();
    await refuses(b, method, params, /default profile.*Alpha.*keep profiles isolated/);
    assert.equal(b.contextReads(), 1);
  }
});

test('Storage cookie commands and Target.createTarget are refused on every tab, before any lookup', async () => {
  for (const method of REFUSED) for (const contextId of [OWN, DEFAULT, CREATED, null]) for (const params of [{}, { browserContextId: contextId }, { browserContextId: OTHER }, { browserContextId: '' }]) {
    const b = bridge({ contextId });
    await refuses(b, method, params, method === 'Target.createTarget' ? /Use dia_tab_create or dia_window_create/
      : /default profile.*Network\.getAllCookies, Network\.setCookies, Network\.setCookie, Network\.deleteCookies or Network\.clearBrowserCookies/);
    assert.equal(b.lookups(), 0, method); assert.equal(b.contextReads(), 0, method); assert.equal(b.historyReads(), 0, method);
  }
  for (const method of REFUSED) assert.ok(refusal(refusedCdpMethodError(method)), method);
});

test('a browserContextId of another profile is refused for any method, before contexts are read', async () => {
  for (const method of [...SCOPED, ...UNSCOPED, 'Browser.getWindowForTarget', 'Page.navigate', 'Page.captureScreenshot']) for (const other of [OTHER, DEFAULT, CREATED, OWN.toLowerCase(), ` ${OWN}`, 'default']) {
    const b = bridge();
    await refuses(b, method, { browserContextId: other }, /does not match the profile of the selected tab \(Alpha\)/);
    assert.equal(b.contextReads(), 0, method); assert.equal(b.historyReads(), 0, method);
  }
});

test('a blank or non-string browserContextId is refused', async () => {
  for (const method of ['Browser.grantPermissions', 'Network.getAllCookies', 'Browser.getWindowForTarget']) for (const bad of ['', '   ', null, 123, false, [OWN], { id: OWN }]) {
    const b = bridge({ contextId: DEFAULT });
    await refuses(b, method, { browserContextId: bad }, /must be a non-empty string/);
    assert.equal(b.contextReads(), 0); assert.equal(b.historyReads(), 0);
  }
});

test('a refused call leaves an outside navigation unacknowledged; a permitted one acknowledges it', async () => {
  for (const [method, params] of [['Storage.getCookies', {}], ...['Browser.grantPermissions', 'Network.getAllCookies', 'Page.navigate'].flatMap(method => [[method, { browserContextId: OTHER }], [method, { browserContextId: '' }]])]) {
    const b = bridge({ contextId: DEFAULT, outside: true }), result = await b.call(method, params, 2);
    assert.equal(result.isError, true, method);
    assert.ok(b.binding.pendingNavigation, `${method}: still pending`);
    assert.equal(b.historyReads(), 0, method); assert.deepEqual(b.sent, [], method);
  }
  for (const method of ['Browser.grantPermissions', 'Network.getAllCookies']) {
    const b = bridge({ contextId: DEFAULT, outside: true });
    assert.match((await b.call(method, { browserContextId: DEFAULT })).content[0].text, /navigated this tab/, method); assert.deepEqual(b.sent, [], method);
    assert.ok(!(await b.call(method, { browserContextId: DEFAULT }, 2)).isError, method);
    assert.equal(b.binding.pendingNavigation, undefined, method);
    assert.equal(b.historyReads(), 2, method); assert.equal(b.sent.length, 1, method);
  }
});

test('a tab with no known context accepts no explicit id and no scoped command', async () => {
  for (const contextId of [undefined, null, '', '   ', 7]) {
    const target = contextId === undefined ? {} : { browserContextId: contextId };
    for (const id of ['default', DEFAULT]) assert.ok(refusal(mismatchedCdpContextError('Runtime.evaluate', { browserContextId: id }, target, { profileName: 'Alpha' })));
    for (const method of SCOPED) assert.throws(() => resolveScopedCdpParams(method, {}, target, { browserContextIds: ['', '   ', null, 7], defaultBrowserContextId: contextId }, { profileName: 'Alpha' }), refusal);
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

test('the default profile is always named too, on each command\'s usual route', async () => {
  for (const method of SCOPED) for (const given of [{ probe: 1 }, { probe: 1, browserContextId: DEFAULT }, { probe: 1, browserContextId: undefined }]) {
    const b = bridge({ contextId: DEFAULT }), before = { ...given };
    const result = await b.call(method, given);
    assert.ok(!result.isError, `${method}: ${JSON.stringify(result)}`);
    assert.deepEqual(b.sent, [{ method, params: { probe: 1, browserContextId: DEFAULT }, options: isSessionScopedCdpMethod(method) ? { persistSession: true } : undefined }]);
    assert.deepEqual(given, before, 'the caller\'s params are untouched');
    const frozen = Object.freeze({ ...given }), resolved = resolveScopedCdpParams(method, frozen, { browserContextId: DEFAULT }, regular, { profileName: 'Alpha' });
    assert.notEqual(resolved, frozen, 'a fresh object'); assert.deepEqual(resolved, { probe: 1, browserContextId: DEFAULT });
  }
});

test('a missing or malformed context list refuses scoped commands', async () => {
  for (const contexts of [undefined, null, [], [OWN], {}, { browserContextIds: [] }, { browserContextIds: OWN }, { browserContextIds: [], defaultBrowserContextId: '' },
    { browserContextIds: [null, 1], defaultBrowserContextId: { id: OWN } }, { defaultBrowserContextId: [OWN] }])
    for (const method of SCOPED) {
      await refuses(bridge({ contexts: contexts === undefined ? null : contexts }), method, {}, /refuses/);
      assert.throws(() => resolveScopedCdpParams(method, {}, { browserContextId: OWN }, contexts, { profileName: 'Alpha' }), refusal);
    }
});

test('a failed context read sends nothing', async () => {
  const b = bridge({ contextId: DEFAULT, contexts: new Error('context read failed') });
  await refuses(b, 'Browser.resetPermissions', {}, /context read failed/);
});

test('other methods are sent as given and never read contexts', async () => {
  for (const method of UNSCOPED) {
    const b = bridge(), params = { probe: 1 };
    assert.ok(!(await b.call(method, params)).isError, method);
    assert.equal(b.sent.length, 1); assert.equal(b.sent[0].params, params, 'the same object');
    assert.equal(b.historyReads(), 1, `${method}: navigation history read`);
    assert.equal(b.contextReads(), 0);
    assert.equal(resolveScopedCdpParams(method, params, {}, null), params);
  }
  const b = bridge(), params = { targetId: 'abc', browserContextId: OWN };
  assert.ok(!(await b.call('Browser.getWindowForTarget', params)).isError);
  assert.deepEqual(b.sent.map(sent => sent.params), [params], 'the tab\'s own id passes through');
});

test('refusals are classified by their own tag, whatever the method or profile is called', () => {
  for (const profileName of ['Alpha', 'Navigation', 'Modal Labs', 'WebSocket', 'tab not found', 'deadline']) {
    const errors = [...SCOPED, ...UNSCOPED, 'Page.navigate', 'Page.navigateToHistoryEntry', 'Page.getNavigationHistory']
      .map(method => mismatchedCdpContextError(method, { browserContextId: OTHER }, { browserContextId: OWN }, { profileName }));
    for (const method of SCOPED) try { resolveScopedCdpParams(method, {}, { browserContextId: OWN }, regular, { profileName }); assert.fail(method); } catch (error) {
      assert.match(error.message, new RegExp(`^dia_cdp refuses ${method.replace('.', '\\.')}: `)); errors.push(error);
    }
    for (const error of [...errors, ...REFUSED.map(refusedCdpMethodError)]) {
      assert.ok(refusal(error), error.message);
      assert.equal(errorTag(error), 'cdp_method_refused', error.message);
      assert.deepEqual(failureMetadata(error, { tag: errorTag(error) }), { errorClass: 'cdp_method_refused' }, error.message);
    }
  }
});

test('a refused call is logged as refused, without context ids', async () => {
  for (const profileName of ['Alpha', 'Navigation', 'Modal Labs', 'WebSocket'])
    for (const [method, params] of [['Page.navigate', { url: 'https://example.com/b', browserContextId: OTHER }], ['Browser.grantPermissions', {}], ['Storage.getCookies', {}], ['Target.createTarget', { url: 'https://example.com/b' }]]) {
      const b = bridge({ profileName });
      await refuses(b, method, params, /refuses/);
      const line = b.lines.find(({ name }) => name === 'tool.call');
      assert.equal(line.error.tag, 'cdp_method_refused', `${profileName} ${method}`);
      assert.equal(line.error.message, 'CDP method refused');
      assert.equal(line.props.errorClass, 'cdp_method_refused', `${profileName} ${method}`);
      assert.ok(!/[ABCD]{32}/.test(JSON.stringify(b.lines)), 'no context id in the log');
    }
});

test('a cookie value that a reply had hidden is refused before any lookup, and real ones are sent', async () => {
  const hidden = { name: 'session_token', value: '[redacted]', domain: 'private.example' }, real = { name: 'theme', value: 'dark', domain: 'private.example' };
  for (const [method, params] of [['Network.setCookie', hidden], ['Network.setCookie', { ...real, value: 'u=https://h.test/?token=[redacted]' }],
    ['Network.setCookies', { cookies: [hidden] }], ['Network.setCookies', { cookies: [real, hidden] }]]) {
    const b = bridge({ outside: true }), result = await b.call(method, params, 2), label = `${method} ${JSON.stringify(params)}`;
    assert.equal(result.isError, true, label);
    assert.match(result.content[0].text, new RegExp(`^dia_cdp refuses ${method.replace('.', '\\.')}: a cookie value holds \\[redacted\\]`), label);
    assert.ok(!/session_token|private\.example|h\.test/.test(result.content[0].text), 'the cookie is not quoted');
    assert.deepEqual(b.sent, [], label); assert.equal(b.lookups(), 0, label); assert.equal(b.historyReads(), 0, label);
    assert.ok(b.binding.pendingNavigation, `${label}: acknowledgeNavigation not used up`);
    const line = b.lines.find(({ name }) => name === 'tool.call');
    assert.equal(line.error.tag, 'cdp_method_refused'); assert.equal(line.props.errorClass, 'cdp_method_refused');
  }
  for (const [method, params] of [['Network.setCookie', real], ['Network.setCookie', { ...real, value: '' }], ['Network.setCookies', { cookies: [real] }], ['Network.setCookies', { cookies: [] }],
    ['Network.setCookies', {}], ['Network.setCookies', { cookies: [null] }], ['Network.deleteCookies', { name: 'x', value: '[redacted]' }]]) {
    const b = bridge(), result = await b.call(method, params);
    assert.equal(result.isError, undefined, method); assert.deepEqual(b.sent.map(({ method, params }) => ({ method, params })), [{ method, params }]);
  }
});

test('all cookies read and written back never reach Dia with a hidden value', async () => {
  const { redactValue } = await import('../src/redact.js');
  const reply = redactValue({ cookies: [{ name: 'session_token', value: 'S3CR3T' }, { name: 'csrf_token', value: 'S3CR3T' }, { name: 'theme', value: 'dark' }] });
  assert.deepEqual(reply.cookies.map(({ value }) => value), ['[redacted]', '[redacted]', 'dark']);
  const b = bridge();
  assert.equal((await b.call('Network.setCookies', reply)).isError, true); assert.deepEqual(b.sent, []);
  await b.call('Network.setCookies', { cookies: reply.cookies.filter(({ value }) => value !== '[redacted]') });
  assert.deepEqual(b.sent[0].params.cookies, [{ name: 'theme', value: 'dark' }]);
});

test('a cookie whose number a reply showed as a card is refused too', async () => {
  const { redactValue } = await import('../src/redact.js');
  // A millisecond timestamp that passes the card check, as 1 in 10 do.
  const cookies = [{ name: 'theme', value: 'dark' }, { name: '_fbp', value: 'fb.1.1700000000004.123456' }], reply = redactValue({ cookies });
  assert.equal(reply.cookies[1].value, 'fb.1.•••• 0004.123456');
  for (const [method, params] of [['Network.setCookies', reply], ['Network.setCookie', reply.cookies[1]], ['Network.setCookie', { name: 'form', value: 'cvc=•••' }], ['Network.setCookie', { name: 'form', value: 'exp=••/••' }]]) {
    const b = bridge({ outside: true }), result = await b.call(method, params, 2);
    assert.equal(result.isError, true, method); assert.match(result.content[0].text, /a cookie value holds •[•/]*, which replaced a number that looked like card details/);
    assert.ok(!/_fbp|0004/.test(result.content[0].text), 'the cookie is not quoted');
    assert.deepEqual(b.sent, []); assert.equal(b.lookups(), 0); assert.ok(b.binding.pendingNavigation);
  }
  const b = bridge(); await b.call('Network.setCookies', { cookies });
  assert.deepEqual(b.sent[0].params.cookies, cookies, 'the real values are sent whole');
});
