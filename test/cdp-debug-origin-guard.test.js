// Dia's debugging endpoint lists and controls the tabs of every profile. A tab opened there
// could read and use it, so no tool may navigate one to it, however the address is written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CDP_PORT, callTarget, navigateTarget, refusedNavigationUrlError, socketTransport } from '../src/cdp.js';
import { failureMetadata } from '../src/error-metadata.js';
import { errorTag, safeLine } from '../src/toollog.js';
import { createBridge } from '../src/server.js';

const TARGET = 'A'.repeat(32), CONTEXT = 'C'.repeat(32), P = CDP_PORT, SECRET = 'path-secret';
const HOSTS = ['127.0.0.1', '127.0.0.2', '127.255.255.254', '127.1', '2130706433', '0x7f000001', '0x7f.1', '0177.0.0.1', '127.0.0.1.', '%31%32%37.0.0.1', '１２７.0.0.1', '127。0。0。1', '0.0.0.0', '0',
  'localhost', 'LOCALHOST', 'localhost.', 'a.localhost', 'a.b.localhost.', '[::1]', '[0:0:0:0:0:0:0:1]', '[::]', '[::ffff:127.0.0.1]', '[::ffff:7f00:2]', '[::ffff:0.0.0.0]', 'user:pass@127.0.0.1'];
const DEBUG = [...HOSTS.map(host => `http://${host}:${P}/json/${SECRET}?t=${SECRET}`),
  ...['https', 'ws', 'wss', 'HTTP'].map(scheme => `${scheme}://127.0.0.1:${P}/devtools/browser/${SECRET}`),
  `http:127.0.0.1:${P}/${SECRET}`, `http:\\\\127.0.0.1:${P}\\${SECRET}`, ` \thttp://127.0.\n0.1:${P}/${SECRET}`,
  `view-source:http://127.0.0.1:${P}/${SECRET}`, `VIEW-SOURCE: http://localhost:${P}/${SECRET}`, `view-source:view-source:view-source:http://[::1]:${P}/${SECRET}`];
const FINE = [`http://127.0.0.1:${P + 1}/`, 'http://localhost:3000/', 'http://localhost/', 'https://localhost/', `http://example.com:${P}/`, `http://127.0.0.1.example.com:${P}/`, `http://localhost.example.com:${P}/`,
  `http://notlocalhost:${P}/`, `http://128.0.0.1:${P}/`, `http://10.0.0.1:${P}/`, `http://[::2]:${P}/`, `http://[::ffff:10.0.0.1]:${P}/`, `https://example.com/?next=http://127.0.0.1:${P}/`, `view-source:http://127.0.0.1:${P + 1}/`,
  'view-source:', 'about:blank', `data:text/html,http://127.0.0.1:${P}/`, `file:///127.0.0.1:${P}`, 'not a url', '', `127.0.0.1:${P}/json/list`];
const refusal = error => error?.tag === 'cdp_method_refused' && error.errorClass === 'cdp_method_refused';

function bridge({ profileName = 'Alpha' } = {}) {
  const handlers = new Map(), lines = [], did = [];
  const note = (name, value) => async () => { did.push(name); return typeof value === 'function' ? value() : value; };
  const binding = { tabId: '101', profileName, targetId: TARGET, browserContextId: CONTEXT, windowId: '100', nav: { entryId: 1, index: 0, entryIds: [1] },
    pendingNavigation: { state: { entryId: 2, index: 1, entryIds: [1, 2] }, change: { kind: 'outside', entryId: 2, transitionType: 'typed' } } };
  createBridge({ logger: value => lines.push(safeLine(value, new Date())), toolTimeoutMs: 5000, gpuBurst: null, server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    readInventory: note('inventory', () => ({ inventory: [{ id: '100', profiles: [{ name: profileName, index: 1, tabs: [{ id: '101', url: 'https://example.com/' }] }] }] })),
    dia: { createDiaTab: note('createDiaTab'), frontmostApp: note('frontmostApp') },
    windows: { readRegistry: () => { did.push('registry'); return []; }, registerPendingWindow: () => { did.push('registerPendingWindow'); }, resolvePendingWindows: async () => ({ registry: [], targets: [] }) },
    tabs: { tabBindings: new Map([['101', binding]]) },
    cdp: { getBrowserTargets: note('targets', () => [{ type: 'page', targetId: TARGET, browserContextId: CONTEXT, url: 'https://example.com/', webSocketDebuggerUrl: 'ws://example.test/' }]), getVersion: async () => ({}),
      createWindowTarget: note('createWindowTarget'),
      navigateTarget: async (_target, url) => { did.push(`navigate ${url}`); return {}; },
      callTarget: async (_target, method, params) => {
        did.push(method === 'Page.getNavigationHistory' ? 'history' : `${method} ${params.url}`);
        return method === 'Page.getNavigationHistory' ? { currentIndex: 1, entries: [{ id: 1, url: 'https://example.com/', transitionType: 'link' }, { id: 2, url: 'https://example.com/out', transitionType: 'typed' }] } : {}; } } });
  const tab = { profileName, tabId: '101', acknowledgeNavigation: 2 };
  return { did, lines, binding, tools: {
    dia_navigate: url => handlers.get('dia_navigate')({ ...tab, url }),
    dia_cdp: url => handlers.get('dia_cdp')({ ...tab, method: 'Page.navigate', params: { url } }),
    'dia_cdp, inherited url': url => handlers.get('dia_cdp')({ ...tab, method: 'Page.navigate', params: Object.create({ url }) }),
    dia_window_create: url => handlers.get('dia_window_create')({ profileName, url, keepOpen: false }),
    dia_tab_create: url => handlers.get('dia_tab_create')({ profileName, url, target: 'agent' }),
    'dia_tab_create, main': url => handlers.get('dia_tab_create')({ profileName, url, target: 'main' })
  } };
}

test('every spelling of the debugging endpoint is refused, without quoting it', () => {
  for (const url of DEBUG) {
    const error = refusedNavigationUrlError(url);
    assert.ok(refusal(error), url);
    assert.match(error.message, /^dia_navigate refuses this address: it is Dia's own debugging endpoint.*Use dia_profiles, dia_windows or dia_page_state/);
    assert.ok(!error.message.includes(SECRET) && !error.message.includes(String(P)), error.message);
    assert.equal(errorTag(error), 'cdp_method_refused');
    assert.deepEqual(failureMetadata(error, { tag: errorTag(error) }), { errorClass: 'cdp_method_refused' });
  }
  assert.match(refusedNavigationUrlError(DEBUG[0], { tool: 'dia_tab_create' }).message, /^dia_tab_create refuses/);
});

test('other ports, other hosts and other schemes stay allowed', () => {
  for (const url of [...FINE, undefined, null, 7, {}, [DEBUG[0]]]) assert.equal(refusedNavigationUrlError(url), null, String(url));
});

test('a custom endpoint is matched by its own host and port', () => {
  const refused = (url, endpoint) => refusal(refusedNavigationUrlError(url, { endpoint }));
  for (const [endpoint, yes, no] of [
    ['http://debug.example:9555', ['http://debug.example:9555/json', 'https://DEBUG.example.:9555/', 'view-source:http://debug.example:9555/'], ['http://127.0.0.1:9555/', 'http://localhost:9555/', 'http://a.debug.example:9555/', 'http://debug.example/', 'http://debug.example:9222/']],
    ['http://debug.example.', ['http://debug.example/', 'ws://debug.example:80/', 'https://debug.example:80/'], ['https://debug.example/']],
    ['https://debug.example', ['https://debug.example/', 'wss://debug.example/', 'http://debug.example:443/'], ['http://debug.example/']],
    ['http://localhost:9333', ['http://127.0.0.1:9333/', 'http://[::1]:9333/', 'http://0.0.0.0:9333/'], ['http://127.0.0.1:9222/']],
    ['http://[::1]:9333', ['http://localhost:9333/', 'http://127.0.0.1:9333/'], ['http://[::2]:9333/']],
    ['http://10.1.2.3:9333', ['http://10.1.2.3:9333/', 'http://167838211:9333/'], ['http://127.0.0.1:9333/']],
    ['not a url', [`http://127.0.0.1:${P}/`], [`http://127.0.0.1:${P + 1}/`]]
  ]) {
    for (const url of yes) assert.ok(refused(url, endpoint), `${endpoint} ${url}`);
    for (const url of no) assert.ok(!refused(url, endpoint), `${endpoint} ${url}`);
  }
});

test('DIA_CDP_ENDPOINT and DIA_CDP_PORT set the endpoint that is refused', async () => {
  const { DIA_CDP_ENDPOINT, DIA_CDP_PORT } = process.env;
  const restore = (key, value) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  try {
    process.env.DIA_CDP_ENDPOINT = 'http://localhost:9777';
    const named = await import('../src/cdp.js?endpoint');
    delete process.env.DIA_CDP_ENDPOINT; process.env.DIA_CDP_PORT = '9778';
    const port = await import('../src/cdp.js?port');
    assert.ok(refusal(named.refusedNavigationUrlError('http://127.0.0.1:9777/'))); assert.equal(named.refusedNavigationUrlError('http://127.0.0.1:9778/'), null);
    assert.ok(refusal(port.refusedNavigationUrlError('http://localhost:9778/'))); assert.equal(port.refusedNavigationUrlError('http://127.0.0.1:9777/'), null);
  } finally { restore('DIA_CDP_ENDPOINT', DIA_CDP_ENDPOINT); restore('DIA_CDP_PORT', DIA_CDP_PORT); }
});

test('every tool that opens an address refuses it before any lookup, creation or send', async () => {
  for (const url of DEBUG) for (const tool of Object.keys(bridge().tools)) {
    const b = bridge(), result = await b.tools[tool](url), label = `${tool} ${url}`;
    assert.equal(result.isError, true, label);
    assert.match(result.content[0].text, new RegExp(`^${tool.split(',')[0]} refuses this address: it is Dia's own debugging endpoint`), label);
    assert.ok(!result.content[0].text.includes(SECRET), label);
    assert.deepEqual(b.did.filter(step => step !== 'registry'), [], label);
    assert.ok(b.binding.pendingNavigation, `${label}: acknowledgeNavigation not used up`);
  }
});

test('a refused address is logged as refused, without its path or query', async () => {
  for (const profileName of ['Alpha', 'Navigation', 'ECONNREFUSED', 'fetch failed', 'deadline']) for (const tool of Object.keys(bridge().tools)) {
    const b = bridge({ profileName });
    await b.tools[tool](DEBUG[0]);
    const line = b.lines.find(({ name }) => name === 'tool.call');
    assert.equal(line.error.tag, 'cdp_method_refused', tool); assert.equal(line.error.message, 'CDP method refused', tool);
    assert.equal(line.props.errorClass, 'cdp_method_refused', tool);
    assert.ok(!JSON.stringify(b.lines).includes(SECRET), tool);
    assert.ok(!b.lines.some(({ name }) => name === 'cdp.reconnect'), tool);
  }
});

test('another local port is navigated to as before', async () => {
  const url = `http://127.0.0.1:${P + 1}/app`;
  for (const tool of ['dia_navigate', 'dia_cdp']) {
    const b = bridge(), result = await b.tools[tool](url);
    assert.ok(!result.isError, `${tool}: ${JSON.stringify(result)}`);
    assert.equal(b.did.at(-1), tool === 'dia_cdp' ? `Page.navigate ${url}` : `navigate ${url}`);
    assert.equal(b.binding.pendingNavigation, undefined);
  }
});

test('the transport refuses it too, for any caller, before a socket opens', async t => {
  const create = socketTransport.create; let opened = 0;
  socketTransport.create = () => { opened++; throw new Error('opened'); };
  t.after(() => { socketTransport.create = create; });
  const target = { type: 'page', targetId: TARGET, webSocketDebuggerUrl: 'ws://example.test/' };
  for (const send of [url => navigateTarget(target, url), url => callTarget(target, 'Page.navigate', { url }), url => callTarget(target, 'Page.navigate', { url }, 1000, { persistSession: true }), url => callTarget(target, 'Page.navigate', { url }, 1000, { reuseSession: true })])
    for (const url of DEBUG) await assert.rejects(send(url), refusal, url);
  assert.equal(opened, 0);
  await assert.rejects(navigateTarget(target, `http://127.0.0.1:${P + 1}/`), error => !refusal(error));
  assert.equal(opened > 0, true, 'another port reaches the transport');
});

test('dia_tab_recreate creates nothing for a tab already on the endpoint, and keeps it', async () => {
  const { isolatedSweep, isolatedLifecycle } = await import('./sweep-fixture.js');
  for (const [url, creations] of [[DEBUG[0], 0], [`http://127.0.0.1:${P + 1}/`, 1]]) {
    const handlers = new Map(), created = [], closed = [];
    const registry = ['1234', '5678'].map(windowId => ({ windowId, pid: process.pid, profileName: 'Alpha', keepOpen: false, createdAt: 'now', lifecycleTargets: windowId === '1234' ? [{ tabId: 'abcd', targetId: TARGET }] : [] }));
    const inventory = registry.map(({ windowId }) => ({ id: windowId, profiles: [{ name: 'Alpha', tabs: windowId === '1234' ? [{ id: 'abcd', url }] : [] }] }));
    createBridge({ server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, logger: () => {}, gpuBurst: null, sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(),
      readInventory: async () => ({ inventory: structuredClone(inventory) }), windows: { readRegistry: () => registry, registerWindow: () => {} },
      tabs: { tabBindings: new Map([['abcd', { tabId: 'abcd', targetId: TARGET, windowId: '1234', profileName: 'Alpha' }]]), createMappedTab: async (_profile, to) => { created.push(to); throw new Error('stop here'); } },
      dia: { frontmostApp: async () => null, closeDiaWindow: async id => { closed.push(id); } },
      cdp: { getBrowserTargets: async () => [{ type: 'page', targetId: TARGET, url }], getWindowForTarget: async () => ({ windowId: 1 }), createWindowTarget: async () => { created.push('window'); }, closeTargetViaBrowser: async id => { closed.push(id); } } });
    const result = await handlers.get('dia_tab_recreate')({ tabId: 'abcd', closeOld: true });
    assert.equal(result.isError, true); assert.match(result.content[0].text, /old tab kept/); assert.ok(!result.content[0].text.includes(SECRET));
    assert.equal(created.length, creations, url); assert.deepEqual(closed, []);
  }
});
