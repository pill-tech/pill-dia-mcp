import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, utimesSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as windows from '../src/windows.js';
import { completeInventory, reopenTabs, observeWindows, reconcileGoneWindows, recentlyGone, goneRecords, restartEvidence } from '../src/gone-windows.js';
import { createWindowSweeper } from '../src/window-sweep.js';
import { createWindowLifecycle } from '../src/window-lifecycle.js';
import { createBridge } from '../src/server.js';
import { safeLine } from '../src/toollog.js';
import { summarizeDay } from '../src/log-rollup.js';
import { formatReport } from '../src/log-report.js';

const now = Date.now(), seen = now - 3_600_000, createdAt = new Date(seen - 60_000).toISOString();
const page = { id: 'A123', profiles: [{ name: 'Alpha', tabs: [{ id: 'tab', url: 'https://example.test/capture?token=hidden', title: 'Capture' }] }] };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-gone-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const register = (id = page.id, args = {}) => {
    const entry = windows.registerWindow(id, { dir, pid: process.pid, createdAt, keepOpen: true, profileName: 'Alpha', label: 'capture', ...args });
    utimesSync(join(dir, `${id}.json`), new Date(seen), new Date(seen));
    return entry;
  };
  register();
  const logs = [], read = () => windows.readRegistry(dir), unregister = id => windows.unregisterWindow(id, dir);
  return { dir, register, logs, read, unregister, options: { dir, now, read, unregister,
    evidence: async () => ({}), log: options => logs.push(safeLine({ component: 'windows', kind: 'event', name: 'window.gone', ...options })) } };
}

for (const [cause, facts] of [
  ['host_rebooted', { bootTime: seen + 1000, diaStartTime: seen + 2000 }],
  ['dia_restarted', { bootTime: seen - 1000, diaStartTime: seen + 2000 }],
  ['dia_restarted', { diaStartTime: seen - 1000, relaunchedAt: seen + 2000 }],
  ['closed_outside_bridge', { bootTime: seen - 2000, diaStartTime: seen - 1000 }]
]) test(`missing keepOpen window becomes ${cause}, once, and both tools expose recovery`, async t => {
  const f = fixture(t);
  observeWindows([page], { dir: f.dir, now: seen });
  const sweep = createWindowSweeper({ dir: f.dir, now: () => now, readRegistry: f.read, unregister: f.unregister,
    readInventory: async () => ({ inventory: [] }), targets: async () => [], sweepAgentWindows: windows.sweepAgentWindows,
    goneEvidence: async () => facts, logger: input => f.logs.push(safeLine(input)) });
  await sweep.run('startup'); await sweep.run('create'); await sweep.stop();
  assert.deepEqual(f.read(), []);
  assert.equal(existsSync(join(f.dir, `${page.id}.json`)), false);
  const [gone] = goneRecords(f.dir);
  assert.equal(gone.cause, cause); assert.equal(gone.lastSeenAt, new Date(seen).toISOString());
  assert.deepEqual(gone.tabs, [{ url: 'https://example.test/capture', title: 'Capture' }]);
  assert.equal(statSync(join(f.dir, `gone-${page.id}.state`)).mode & 0o777, 0o600);
  const event = f.logs.filter(line => line?.name === 'window.gone');
  assert.equal(event.length, 1); assert.equal(event[0].props.cause, cause); assert.equal(event[0].ids.ownerPid, process.pid);
  assert.equal(JSON.stringify(event).includes('example.test'), false);
  const handlers = new Map();
  const bridge = createBridge({ server: { tool: (name, _description, _schema, fn) => handlers.set(name, fn) }, logger: () => {},
    readInventory: async () => ({ inventory: [] }), windows: { readRegistry: f.read }, sweepOptions: { dir: f.dir },
    cdp: { getBrowserTargets: async () => [], getVersion: async () => ({}), getBrowserContexts: async () => [] } });
  t.after(() => bridge.stopSweeps());
  for (const tool of ['dia_windows', 'dia_profiles']) {
    const compact = JSON.parse((await handlers.get(tool)({})).content[0].text);
    if (tool === 'dia_profiles') { assert.equal(compact.recentlyGone[0].cause, cause); assert.match(compact.recentlyGone[0].note, /Reopen with dia_window_create/); assert.equal(compact.recentlyGone[0].reopenTabs, 1); }
    else assert.equal(compact.recentlyGone, 1);
    const reply = await handlers.get(tool)({ detail: 'full' }); assert.equal(reply.isError, undefined, reply.content[0].text);
    const result = JSON.parse(reply.content[0].text);
    assert.equal(result.recentlyGone[0].cause, cause); assert.match(result.recentlyGone[0].note, /Reopen with dia_window_create/);
    assert.deepEqual(result.recentlyGone[0].tabs, gone.tabs);
    if (cause === 'host_rebooted') assert.match(result.recentlyGone[0].note, /Mac rebooted.*Dia did not restore/);
  }
});

for (const [shape, state] of [
  ['failed', { ok: false, inventory: [] }], ['stale', { inventoryStale: true, inventory: [] }],
  ['truncated', { inventory: [], truncated: true }], ['partial', { inventory: [], partial: true }],
  ['fallback', { inventory: [], fallback: true }], ['native walk fallback', { inventory: Object.assign([], { bulkFallback: true }) }],
  ['fallback reason', { inventory: Object.assign([], { fallbackReason: 'unsupported_shape' }) }]
]) test(`${shape} inventory cannot remove or tombstone a record`, async t => {
  const f = fixture(t); assert.equal(completeInventory(state), false);
  await reconcileGoneWindows(state, { ...f.options, evidence: async () => assert.fail('must not read evidence') });
  const sweep = createWindowSweeper({ dir: f.dir, now: () => now, readRegistry: f.read, unregister: f.unregister,
    readInventory: async () => state, sweepAgentWindows: () => assert.fail('must not sweep'), logger: () => {} });
  await sweep.run('startup'); await sweep.stop();
  assert.equal(f.read().length, 1); assert.equal(goneRecords(f.dir).length, 0);
});

test('pending create, new claims, and sightings after the snapshot remain live', async t => {
  const f = fixture(t);
  windows.registerPendingWindow('about:blank#dia-agent-window-pending', { dir: f.dir, pid: process.pid, profileName: 'Alpha', createdAt });
  await reconcileGoneWindows({ inventory: [] }, f.options);
  assert.equal(goneRecords(f.dir).length, 0);
  windows.unregisterPendingWindow('about:blank#dia-agent-window-pending', f.dir);
  await reconcileGoneWindows({ inventory: [] }, { ...f.options, readAt: seen - 1000 });
  assert.equal(goneRecords(f.dir).length, 0);
  await reconcileGoneWindows({ inventory: [] }, { ...f.options, evidence: async () => {
    observeWindows([page], { dir: f.dir, now: now + 1 }); return {};
  } });
  assert.equal(goneRecords(f.dir).length, 0);
});

test('a native window remains live when CDP has no targets', async t => {
  const f = fixture(t);
  await reconcileGoneWindows({ inventory: [page] }, { ...f.options, evidence: async () => assert.fail('not missing') });
  assert.equal(f.read().length, 1); assert.deepEqual(goneRecords(f.dir), []);
});

for (const binding of [false, true]) test(`shared native profile tabs require a persisted binding: ${binding}`, t => {
  const f = fixture(t);
  if (binding) windows.updateWindowLifecycle(f.read()[0], { lifecycleTargets: [{ tabId: 'tab', targetId: 'target' }] }, f.dir);
  const exclusive = { id: 'exclusive', url: 'https://example.test/exclusive', title: 'Exclusive' };
  const inventory = [{ ...page, profiles: [{ name: 'Alpha', tabs: [page.profiles[0].tabs[0], exclusive, exclusive] }] },
    { ...page, id: 'user' }];
  observeWindows(inventory, { dir: f.dir, now: seen });
  assert.deepEqual(f.read()[0].tabs, [
    ...(binding ? [{ url: 'https://example.test/capture', title: 'Capture' }] : []),
    { url: exclusive.url, title: exclusive.title }
  ]);
});

test('deferred bridge close is classified and successful sweep close removes ownership', async t => {
  const f = fixture(t); windows.requestWindowClose(f.read()[0], f.dir);
  await reconcileGoneWindows({ inventory: [] }, f.options);
  assert.equal(goneRecords(f.dir)[0].cause, 'closed_by_bridge');
  f.register('B123', { keepOpen: false, pid: 999999 });
  const sweep = createWindowSweeper({ dir: f.dir, now: () => now, alive: () => false, readRegistry: f.read, unregister: f.unregister,
    readInventory: async () => ({ inventory: [{ ...page, id: 'B123' }] }), targets: async () => [],
    close: async () => {}, sweepAgentWindows: windows.sweepAgentWindows, logger: () => {} });
  await sweep.run('create'); await sweep.stop(); assert.deepEqual(f.read(), []);
});

test('dia_window_close removes the live record and its captured URLs', async t => {
  const f = fixture(t), handlers = new Map(), closed = [];
  const bridge = createBridge({ server: { tool: (name, _description, _schema, fn) => handlers.set(name, fn) }, logger: () => {},
    readInventory: async () => ({ inventory: [page] }),
    windows: { readRegistry: f.read, unregisterWindow: f.unregister }, sweepOptions: { dir: f.dir },
    dia: { closeDiaWindow: async id => closed.push(id) }, cdp: { getBrowserTargets: async () => [] } });
  t.after(() => bridge.stopSweeps());
  const reply = await handlers.get('dia_window_close')({ windowId: page.id, force: true });
  assert.equal(reply.isError, undefined, reply.content[0].text);
  assert.equal(JSON.parse(reply.content[0].text).closed, true);
  assert.deepEqual(closed, [page.id]); assert.deepEqual(f.read(), []);
  assert.equal(existsSync(join(f.dir, `sighting-${page.id}.state`)), false);
});

test('tab capture filters seeds and chrome, caps tabs/titles/URLs, cuts every secret query name', t => {
  const secrets = ['token', 'code', 'key', 'secret', 'password', 'session', 'auth', 'ToKeN', '%74oken'];
  for (const key of secrets) assert.equal(reopenTabs([{ url: `https://e.test/p?safe=1&${key}=hidden#fragment` }])[0].url, 'https://e.test/p');
  assert.deepEqual(reopenTabs([{ url: 'chrome://settings' }, { url: 'about:blank#dia-agent-window-id' }, { url: 'data:text/html,private' }]), []);
  const tabs = reopenTabs(Array.from({ length: 25 }, () => ({ url: 'https://e.test/' + 'x'.repeat(3000), title: 'y'.repeat(300) })));
  assert.equal(tabs.length, 20); assert.equal(tabs[0].url.length, 2048); assert.equal(tabs[0].title.length, 200);
  assert.ok(Buffer.byteLength(reopenTabs([{ url: 'https://e.test/' + '界'.repeat(3000) }])[0].url) <= 2048);
  const f = fixture(t); let browserCalls = 0;
  const lifecycle = createWindowLifecycle({ dir: f.dir, read: f.read, now: () => seen,
    targets: async () => { browserCalls++; return []; }, callTarget: async () => { browserCalls++; } });
  return lifecycle.inventory([page]).then(() => {
    assert.equal(browserCalls, 0); assert.deepEqual(f.read()[0].tabs, [{ url: 'https://example.test/capture', title: 'Capture' }]);
    assert.equal(windows.registryLastSeen(f.read()[0]), new Date(seen).toISOString());
  });
});

test('tombstones expire at seven days; listings use 24h, newest first, ten at most', async t => {
  const f = fixture(t);
  for (let i = 0; i < 13; i++) writeFileSync(join(f.dir, `gone-C${i}.state`), JSON.stringify({ windowId: `C${i}`, goneAt: new Date(now - i * 1000).toISOString() }));
  assert.equal(recentlyGone(f.dir, now).length, 10); assert.equal(recentlyGone(f.dir, now)[0].windowId, 'C0');
  await reconcileGoneWindows({ inventory: [] }, f.options);
  assert.equal(recentlyGone(f.dir, now + 86_400_001).length, 0);
  await reconcileGoneWindows({ inventory: [] }, { ...f.options, now: now + 7 * 86_400_000 });
  assert.ok(goneRecords(f.dir).some(row => row.windowId === 'C0'));
  await reconcileGoneWindows({ inventory: [] }, { ...f.options, now: now + 7 * 86_400_000 + 1 });
  assert.deepEqual(goneRecords(f.dir), []);
});

test('restart evidence reads boot and real Dia process start without matching shell arguments', async () => {
  const calls = [];
  const result = await restartEvidence({ exec: async (bin, args) => {
    calls.push([bin, args]);
    return { stdout: bin.endsWith('sysctl') ? '{ sec = 1795255948, usec = 0 }' :
      'Sat Nov 21 10:16:07 2026 /bin/sh -c /Applications/Dia.app/Contents/MacOS/Dia\nSat Nov 21 10:17:07 2026 /Applications/Dia.app/Contents/MacOS/Dia --remote-debugging-port=9222' };
  } });
  assert.equal(result.bootTime, '2026-11-21T10:12:28.000Z');
  assert.equal(result.diaStartTime, new Date('Sat Nov 21 10:17:07 2026').toISOString());
  assert.equal(calls.length, 2);
});

test('gone window logs roll up by cause and keepOpen, and the report includes labels', async t => {
  const f = fixture(t), day = new Date(now).toISOString().slice(0, 10);
  await reconcileGoneWindows({ inventory: [] }, f.options);
  writeFileSync(join(f.dir, `${day}.ndjson`), f.logs.map(line => JSON.stringify(line)).join('\n') + '\n');
  const result = await summarizeDay(day, f.dir, { now: new Date(now), origin: 'all' });
  assert.deepEqual(result.resources.goneWindows, { count: 1, keepOpen: 1,
    byCause: { closed_outside_bridge: { count: 1, keepOpen: 1 } }, labels: ['capture'] });
  assert.match(formatReport(result), /Gone windows: 1 \(keepOpen 1\).*closed_outside_bridge 1.*capture/);
});

test('reopen tabs never keep a URL secret, in the address or the title', () => {
  const hub = 'abcdefghijklmnopqrstuvwxyz234567', key = 'S3CR3T'.repeat(4);
  const urls = [
    [`https://h.test/p?_token=${key}`, 'https://h.test/p'], [`https://h.test/p?%5ftoken=${key}`, 'https://h.test/p'],
    [`https://h.test/p?_token=${key}#k=hpk_a&t=pd_${key}`, 'https://h.test/p'], [`https://h.test/p#k=hpk_a&t=pd_${key}`, 'https://h.test/p'],
    ...['access_token', 'x-session-token', 'api_key', 'apikey', 'client_secret', 'sig', 'signature', 'X-Amz-Signature', 'X-Amz-Credential', 'X-Goog-Signature']
      .flatMap(name => [[`https://h.test/p?a=1&${name}=${key}`, 'https://h.test/p'], [`https://h.test/p?a=1#${name}=${key}`, 'https://h.test/p?a=1']]),
    [`https://h.test/p?next=https%3A%2F%2Fi.test%2F%3Ftoken%3D${key}`, 'https://h.test/p'],
    ...['#/', '#!', '#!/'].flatMap(mark => ['access_token', 'accessToken', 'code'].map(name => [`https://h.test/p${mark}${name}=${key}&x=1`, 'https://h.test/p'])),
    ...['%26amp%3B', '%26amp;', '&amp%3B', '%26%2338%3B'].map(amp => [`https://h.test/p?a=1${amp}token=${key}`, 'https://h.test/p']),
    [`https://h.test/p?a=1&#038;token=${key}`, 'https://h.test/p?a=1&'],
    [`https://h.test/p?next=https%3A%2F%2Fi.test%2F%3Fx%3D1%26amp%3Btoken%3D${key}`, 'https://h.test/p'],
    [`https://h.test/p?token=12|${key}`, 'https://h.test/p'], [`https://h.test/p#access_token=123|${key}&x=1`, 'https://h.test/p'],
    [`https://h.test/p?password="${key}!"`, 'https://h.test/p'], [`https://h.test/p#t="pd_${key}"`, 'https://h.test/p'],
    [`https://h.test/d/${hub}/${key}/a.zip`, `https://h.test/d/${hub}/[redacted]/a.zip`],
    ['https://h.test/watch?v=abc#t=120', 'https://h.test/watch?v=abc#t=120'], ['https://h.test/?q=1', 'https://h.test/?q=1']
  ];
  for (const [url, expected] of urls) {
    const [tab] = reopenTabs([{ url, title: `${'T'.repeat(180)} ${url}` }]);
    assert.equal(tab.url, expected);
    assert.equal(JSON.stringify(tab).includes('S3CR3T'), false, JSON.stringify(tab));
    assert.ok(tab.title.length <= 200);
    assert.deepEqual(reopenTabs([tab]), [tab]);
  }
  // Cut before the length limit, which could otherwise leave part of a key.
  const [long] = reopenTabs([{ url: `https://h.test/${'a'.repeat(1980)}/d/${hub}/${key}`, title: '' }]);
  assert.equal(long.url.includes('S3CR3T'), false);
});

test('a keepOpen sighting on disk holds no URL secret', t => {
  const f = fixture(t), tab = { id: 'tab', url: 'https://h.test/app?_token=S3CR3T#k=hpk_a&t=pd_S3CR3T', title: 'h.test/app?_token=S3CR3T' };
  observeWindows([{ ...page, profiles: [{ name: 'Alpha', tabs: [tab] }] }], { dir: f.dir, now: seen });
  assert.equal(readFileSync(join(f.dir, `sighting-${page.id}.state`), 'utf8').includes('S3CR3T'), false);
  assert.deepEqual(f.read()[0].tabs, [{ url: 'https://h.test/app', title: 'h.test/app?_token=[redacted]' }]);
});

test('a title in a closed-window record is cut as a snapshot title is, and stays the same when read back', t => {
  const f = fixture(t), card = '4111 1111 1111 1111';
  const cases = [
    ['https://shop.test/pay', `Card ${card} CVC 123, exp 12/29`, 'Card •••• 1111 CVC •••, exp ••/••'],
    // An untitled page's title is its address, which loses its whole query.
    ['https://h.test/cb?code=S3CR3T&state=S3CR3T', 'h.test/cb?code=S3CR3T&state=S3CR3T', 'h.test/cb?code=[redacted]&state=[redacted]'],
    ['https://h.test/app?key=S3CR3T', 'h.test/app?key=S3CR3T', 'h.test/app?key=[redacted]'],
    ['https://h.test/', `${'T'.repeat(185)} ${card}`, `${'T'.repeat(185)} •••• 1111`],
    ['https://h.test/issues/4111111111111111', 'Issue 42: state=open', 'Issue 42: state=open']
  ];
  const tabs = cases.map(([url, title], i) => ({ id: `tab${i}`, url, title }));
  observeWindows([{ ...page, profiles: [{ name: 'Alpha', tabs }] }], { dir: f.dir, now: seen });
  const [entry] = f.read();
  assert.deepEqual(entry.tabs.map(tab => tab.title), cases.map(([, , title]) => title));
  assert.equal(entry.tabs.at(-1).url, 'https://h.test/issues/4111111111111111');
  assert.deepEqual(reopenTabs(entry.tabs), entry.tabs);
  const stored = readFileSync(join(f.dir, `sighting-${page.id}.state`), 'utf8');
  assert.equal(stored.includes('S3CR3T') || stored.includes(card), false);
  return reconcileGoneWindows({ inventory: [] }, f.options).then(() => assert.deepEqual(goneRecords(f.dir)[0].tabs, entry.tabs));
});
