// Page tools on a tab this session bound refresh their evidence from that tab's own window,
// never from every window and tab, while the window is settled and Dia answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { createBridge } from '../src/server.js';
import { createInventoryReader, createWindowSnapshots } from '../src/inventory.js';
import { inventorySnapshot, saveInventorySnapshot } from '../src/inventory-snapshot.js';
import { inventoryCall, inventoryEpoch, markInventoryChanged } from '../src/inventory-context.js';
import * as windows from '../src/windows.js';
import { safeLine } from '../src/toollog.js';
import { isolatedSweep, isolatedLifecycle } from './sweep-fixture.js';

const REUSE_MS = 60_000, COOLDOWN_MS = 15_000;
const seed = id => `about:blank#dia-agent-window-${id}`;
const timeoutError = () => new Error('Unable to read Dia window agent through Dia scripting: osascript timed out after 10000ms');
const row = id => ({ id, title: '', url: `https://${id}.test/`, loading: false });
const native = (id, tabs, name = 'Alpha') => ({ id, name: '', activeProfile: name, activeTabId: tabs[0], profiles: [{ name, index: 1, tabs: tabs.map(row) }] });
const page = (targetId, url) => ({ type: 'page', targetId, browserContextId: 'ctx', url });
const until = async condition => { for (let i = 0; i < 500 && !condition(); i++) await new Promise(setImmediate); assert.ok(condition(), 'reached'); };

// A bridge on a stand-in Dia: `agent` holds the bound tabs t1 and t2, `other` holds t3.
// events lists the AppleScript reads: 'full', or 'one <window>'.
function fixture(t, { reader = true, file = null } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const sweepOptions = isolatedSweep(), { dir } = sweepOptions, handlers = new Map();
  const f = { dir, events: [], logs: [], memory: [], inventory: [native('user', ['u1']), native('agent', ['t1', 't2']), native('other', ['t3'])],
    pages: [page('p1', 'https://t1.test/'), page('p2', 'https://t2.test/'), page('p3', 'https://t3.test/'), page('pu', 'https://u1.test/')], evaluated: 0 };
  const bind = (tabId, targetId, windowId) => [tabId, { profileName: 'Alpha', targetId, browserContextId: 'ctx', windowId, tabId }];
  f.bindings = new Map([bind('t1', 'p1', 'agent'), bind('t2', 'p2', 'agent'), bind('t3', 'p3', 'other')]);
  f.registry = { readRegistry: () => windows.readRegistry(dir), registerWindow: (id, entry) => windows.registerWindow(id, { ...entry, dir }),
    registerPendingWindow: (id, entry) => windows.registerPendingWindow(id, { ...entry, dir }), unregisterPendingWindow: id => windows.unregisterPendingWindow(id, dir),
    unregisterWindow: id => windows.unregisterWindow(id, dir), requestWindowClose: entry => windows.requestWindowClose(entry, dir) };
  f.entry = f.registry.registerWindow('agent', { profileName: 'Alpha' });
  f.registry.registerWindow('other', { profileName: 'Alpha' });
  f.update = patch => windows.updateWindowLifecycle(f.entry, patch, dir);
  f.reader = createInventoryReader({ hotMs: 0, file, log() {}, read: async () => { f.events.push('full'); await f.onFull?.(); if (f.fullError) throw f.fullError; return structuredClone(f.inventory); } });
  const bridge = createBridge({ logger: line => f.logs.push(safeLine(line)), sweepOptions, lifecycleOptions: isolatedLifecycle(), readInventory: f.reader,
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, windows: f.registry, tabs: { tabBindings: f.bindings },
    memoryStore: { load: () => ({}), remember: async profiles => { f.memory.push(profiles); } },
    dia: { frontmostApp: async () => null, findDiaSeedWindows: async () => ({ stable: false, windows: [] }),
      createDiaTab: async (_profile, url, windowId) => { f.inventory.find(window => window.id === windowId).profiles[0].tabs.push(row('t9')); f.pages.push(page('p9', url)); return { tabId: 't9' }; },
      closeDiaWindow: async id => { f.inventory = f.inventory.filter(window => window.id !== id); return { windowId: id, closed: true, confirmedAbsent: true }; },
      ...(reader ? { getDiaWindowInventory: async (id, options) => { f.events.push(`one ${id}`); f.readOptions = options; f.signal = inventoryCall.getStore()?.signal;
        const seen = structuredClone(f.inventory.filter(window => window.id === id)); await f.onRead?.(); if (f.oneError) throw f.oneError; return f.rows ? f.rows() : seen; } } : {}) },
    cdp: { getBrowserTargets: async () => { await f.onTargets?.(); return f.pages; }, getWindowForTarget: async () => ({ windowId: 1 }),
      callTarget: async (_target, method) => method === 'Page.getNavigationHistory' ? { entries: [{ id: 1, url: 'https://t1.test/', transitionType: 'typed' }], currentIndex: 0 } : { result: { value: '{}' } },
      evaluateTarget: async () => { f.evaluated++; return { result: { value: 2 } }; }, navigateTarget: async () => ({}), screenshotTarget: async () => ({ data: '' }), uploadFilesTarget: async () => ({ files: 1 }) } });
  t.after(() => bridge.stopSweeps());
  f.age = ms => t.mock.timers.tick(ms);
  f.call = async (tool, args = {}, extra) => {
    const response = await handlers.get(tool)({ profileName: 'Alpha', tabId: 't1', ...args }, extra), { text } = response.content[0];
    try { return { isError: Boolean(response.isError), ...JSON.parse(text) }; } catch { return { isError: true, error: text }; }
  };
  f.evaluate = (args, extra) => f.call('dia_evaluate', { expression: '1+1', ...args }, extra);
  f.last = () => f.logs.filter(line => line.name === 'tool.call').at(-1).props;
  f.recoveries = () => f.logs.filter(line => line.name === 'inventory.recovery').map(line => line.props);
  // The state of the report: bound tabs, and this process's last full read too old to reuse.
  f.expire = async () => { await f.reader(); f.age(REUSE_MS + 1); f.events.length = 0; };
  return f;
}

const tools = { dia_evaluate: { expression: '1+1' }, dia_cdp: { method: 'Runtime.evaluate', params: { expression: '1' } }, dia_page_state: {}, dia_screenshot: { format: 'png' },
  dia_navigate: { url: 'https://next.test/' }, dia_upload: { selector: 'input', paths: ['/tmp/nothing'] } };
for (const [tool, args] of Object.entries(tools)) for (const by of [{ tabId: 't1' }, { tabId: undefined, targetId: 'p1' }]) {
  test(`${tool} by ${by.targetId ? 'targetId' : 'tabId'} refreshes only the bound tab's window, then reuses it`, async t => {
    const f = fixture(t); await f.expire();
    const call = async () => { const { path } = await f.call(tool, { ...args, ...by }); if (path) t.after(() => fs.rmSync(path, { force: true })); };
    await call(); assert.deepEqual(f.events, ['one agent']); assert.ok(f.readOptions.timeoutMs <= 10_000);
    await call(); f.age(REUSE_MS); await call(); assert.deepEqual(f.events, ['one agent']);
    f.age(1); await call(); assert.deepEqual(f.events, ['one agent', 'one agent']);
  });
}

test('the refresh logs why it read, and calls on it log a reuse without waiting', async t => {
  const f = fixture(t); await f.expire();
  assert.equal((await f.evaluate()).isError, false); assert.equal(f.last().inventoryReuse, 'too_old');
  f.age(5); const result = await f.evaluate({ tabId: 't2' });
  assert.equal(result.inventory, undefined, 'fresh evidence carries no stale note');
  assert.deepEqual([f.last().inventoryReuse, f.last().inventoryAgeMs, f.last().phaseMs.inventoryWait], ['reused', 5, 0]);
  assert.equal(f.evaluated, 2); assert.deepEqual(f.events, ['one agent']);
});

test('a bound tab needs no full read even when this process never made one', async t => {
  const f = fixture(t); await f.evaluate();
  assert.equal(f.last().inventoryReuse, 'fresh'); assert.deepEqual(f.events, ['one agent']);
});

test('a tab the last full read lacks is looked for in its own window first', async t => {
  const f = fixture(t), full = f.inventory; f.inventory = [native('agent', ['t2'])]; await f.reader(); f.events.length = 0;
  f.inventory = full; await f.evaluate();
  assert.equal(f.last().inventoryReuse, 'not_in_snapshot'); assert.deepEqual(f.events, ['one agent']);
});

test('a tab created through the short read is reused without AppleScript, then refreshed by window', async t => {
  const f = fixture(t), created = await f.call('dia_tab_create', { tabId: undefined, url: 'about:blank', target: 'agent', windowId: 'agent' });
  assert.equal(created.tabId, 't9'); assert.deepEqual(f.events, ['one agent']);
  assert.equal((await f.evaluate({ tabId: 't9' })).isError, false);
  assert.equal(f.last().inventoryReuse, 'reused'); assert.equal(f.last().phaseMs.inventoryWait, 0); assert.deepEqual(f.events, ['one agent']);
  f.age(REUSE_MS + 1); await f.evaluate({ tabId: 't9' });
  assert.deepEqual(f.events, ['one agent', 'one agent']); assert.equal(f.last().inventoryReuse, 'too_old');
});

const freeze = f => f.update({ frozen: { at: 1, windowId: 1, targetIds: ['gone'] } });
for (const [state, prepare] of Object.entries({
  frozen: freeze,
  'asked to close': f => f.registry.requestWindowClose(f.entry),
  closing: f => f.registry.registerWindow('agent', { ...f.entry, closing: true }),
  'recovered from a pending creation': f => f.registry.registerWindow('agent', { ...f.entry, recoveredFromPending: true, seed: seed('11111111') }),
  'named by a pending record too': f => f.registry.registerPendingWindow(seed('22222222'), { profileName: 'Alpha', state: 'pending', closing: true, windowId: 'agent' }),
  "another agent's": f => f.registry.registerWindow('agent', { ...f.entry, pid: 1 }),
  'registered for another profile': f => f.registry.registerWindow('agent', { ...f.entry, profileName: 'Bravo' }),
  'not registered': f => f.registry.unregisterWindow('agent')
})) test(`a window that is ${state} is never read on its own`, async t => {
  const f = fixture(t); await f.expire(); prepare(f); await f.evaluate();
  assert.equal(f.events.some(event => event.startsWith('one')), false); assert.equal(f.events[0], 'full');
});

test("a pending creation of another window does not stop a settled window's refresh", async t => {
  const f = fixture(t); await f.expire(); f.registry.registerPendingWindow(seed('33333333'), { profileName: 'Alpha', state: 'pending' });
  await f.evaluate(); assert.deepEqual(f.events, ['one agent']);
});

for (const [state, prepare] of Object.entries({
  'froze': f => { f.onRead = () => freeze(f); }, 'was asked to close': f => { f.onRead = () => f.registry.requestWindowClose(f.entry); },
  'changed hands': f => { f.onRead = () => f.registry.registerWindow('agent', { ...f.entry, pid: 1 }); },
  'was registered anew': f => { f.onRead = () => { f.registry.unregisterWindow('agent'); f.registry.registerWindow('agent', { profileName: 'Alpha', createdAt: '2020-01-01T00:00:00.000Z' }); }; },
  'closed': f => { f.rows = () => []; }, 'lost the tab': f => { f.rows = () => [native('agent', ['t2'])]; },
  'holds the tab in another profile': f => { f.rows = () => [native('agent', ['t1'], 'Bravo')]; }, 'answered as another window': f => { f.rows = () => [native('other', ['t1'])]; },
  'changed while Dia read it': f => { f.oneError = new Error('Dia window changed during its inventory'); }
})) test(`a refresh whose window ${state} meanwhile goes on to the full read and is not kept`, async t => {
  const f = fixture(t); await f.expire(); prepare(f); await f.evaluate();
  assert.deepEqual(f.events.slice(0, 2), ['one agent', 'full']);
});

test('a tab dragged into the user\'s window is seen as taken over', async t => {
  const f = fixture(t); await f.expire(); f.inventory = [native('user', ['u1', 't1']), native('agent', ['t2']), native('other', ['t3'])];
  await f.evaluate(); assert.deepEqual(f.events, ['one agent', 'full']); assert.equal(f.bindings.get('t1').windowId, undefined);
  assert.equal(f.logs.filter(line => line.name === 'tab.takeover').length, 1);
});

test('breakHang, a mutation and an unbound tab keep the full read', async t => {
  const f = fixture(t), full = () => { assert.deepEqual([...new Set(f.events)], ['full']); f.events.length = 0; f.age(REUSE_MS + 1); };
  await f.expire(); await f.call('dia_page_state', { breakHang: true }); full();
  await f.call('dia_tab_activate'); full(); await f.evaluate({ tabId: 'u1' }); full(); assert.equal(f.last().inventoryReuse, 'no_binding');
});

test('DIA_EVALUATE_INVENTORY_REUSE_MS=0 turns the short read off too', async t => {
  const previous = process.env.DIA_EVALUATE_INVENTORY_REUSE_MS; process.env.DIA_EVALUATE_INVENTORY_REUSE_MS = '0';
  t.after(() => { if (previous === undefined) delete process.env.DIA_EVALUATE_INVENTORY_REUSE_MS; else process.env.DIA_EVALUATE_INVENTORY_REUSE_MS = previous; });
  const f = fixture(t); await f.evaluate(); await f.evaluate();
  assert.deepEqual(f.events, ['full', 'full']); assert.equal(f.last().inventoryReuse, 'disabled');
});

test('a bridge without a window reader reads as before', async t => {
  const f = fixture(t, { reader: false }); await f.expire(); await f.evaluate(); assert.deepEqual(f.events, ['full']);
});

for (const [name, pages] of [['gone', f => f.pages.slice(1)], ['replaced by one with its URL', f => [page('new', 'https://t1.test/'), ...f.pages.slice(1)]],
  ['in another context', f => [{ ...f.pages[0], browserContextId: 'else' }, ...f.pages.slice(1)]]]) test(`a bound page that is ${name} is reported closed after a refresh, never looked up by URL`, async t => {
  const f = fixture(t); await f.expire(); f.pages = pages(f);
  const result = await f.evaluate(); assert.equal(result.isError, true); assert.match(result.error, /Bound CDP target for tab t1 is gone/);
  assert.equal(f.last().errorClass, 'target_closed'); assert.equal(f.evaluated, 0); assert.deepEqual(f.events, ['one agent']);
});

for (const during of ['the window read', 'the page lookup']) test(`a binding that changes during ${during} is checked against a full read`, async t => {
  const f = fixture(t); await f.expire();
  const change = () => { f.bindings.set('t1', { ...f.bindings.get('t1'), windowId: undefined }); };
  if (during === 'the window read') f.onRead = change; else f.onTargets = () => { f.onTargets = undefined; change(); };
  assert.equal((await f.evaluate()).isError, false); assert.deepEqual(f.events, ['one agent', 'full']);
});

test('a refresh leaves other windows\' bindings, the mapping memory and the last-good file alone', async t => {
  const dir = isolatedSweep().dir, file = join(dir, 'inventory-last-good.json'), f = fixture(t, { file }); await f.expire();
  const before = fs.readFileSync(file, 'utf8'); f.memory.length = 0;
  await f.evaluate(); await f.evaluate();
  assert.deepEqual(f.events, ['one agent']); assert.deepEqual([...f.bindings.keys()], ['t1', 't2', 't3']); assert.deepEqual(f.memory, []);
  assert.equal(fs.readFileSync(file, 'utf8'), before); assert.equal(f.reader.staleSnapshot().inventory.length, 3);
});

test('a shared snapshot never counts as a fresh one of this process', async t => {
  const dir = isolatedSweep().dir, file = join(dir, 'inventory-last-good.json'), f = fixture(t, { file });
  await saveInventorySnapshot(inventorySnapshot(f.inventory, Date.now(), Date.now()), file);
  await f.evaluate(); assert.equal(f.last().inventoryReuse, 'fresh'); assert.deepEqual(f.events, ['one agent']);
});

test('a newer full read replaces the window\'s snapshot', async t => {
  const f = fixture(t); await f.expire(); await f.evaluate(); f.age(1);
  f.inventory = [native('user', ['u1', 't1']), native('agent', ['t2'])]; await f.reader(); f.events.length = 0;
  await f.evaluate(); assert.equal(f.last().inventoryReuse, 'reused', 'by the full read, which lists the tab elsewhere'); assert.deepEqual(f.events, []);
});

test('closing the window forgets its snapshot', async t => {
  const f = fixture(t); await f.expire(); await f.evaluate();
  assert.equal((await f.call('dia_window_close', { windowId: 'agent' })).closed, true);
  f.events.length = 0; await f.evaluate();
  assert.notEqual(f.last().inventoryReuse, 'reused'); assert.equal(f.events[0], 'full');
});

test('parallel calls on one expired window share one read, and one that leaves does not end it for the other', async t => {
  const f = fixture(t); await f.expire();
  let open; f.onRead = () => new Promise(resolve => { open = resolve; });
  const leaving = new AbortController();
  const first = f.evaluate({}, { signal: leaving.signal }), second = f.evaluate({ tabId: 't2' });
  await until(() => open); await new Promise(setImmediate);
  leaving.abort(new Error('caller left')); assert.equal((await first).isError, true); assert.equal(f.signal.aborted, false);
  open(); assert.equal((await second).isError, false); assert.deepEqual(f.events, ['one agent']); assert.equal(f.evaluated, 1);
});

test('the shared read stops once its last caller has left', async t => {
  const f = fixture(t); await f.expire(); f.onRead = () => new Promise(() => {});
  const leaving = new AbortController(), calls = [f.evaluate({}, { signal: leaving.signal }), f.evaluate({ tabId: 't2' }, { signal: leaving.signal })];
  await until(() => f.signal); await new Promise(setImmediate); leaving.abort(new Error('callers left'));
  await Promise.all(calls); assert.equal(f.signal.aborted, true); assert.deepEqual(f.events, ['one agent']);
  f.onRead = undefined; assert.equal((await f.evaluate()).isError, false); assert.deepEqual(f.events, ['one agent', 'one agent']);
});

test('a timed-out refresh answers from the last snapshot, says so, and is not repeated while Dia cools down', async t => {
  const f = fixture(t); await f.expire(); f.oneError = timeoutError(); f.onRead = () => f.age(10_000);
  const first = await f.evaluate(); assert.equal(first.isError, false); assert.equal(first.inventory, 'stale (70s), AppleScript timed out');
  f.onRead = undefined; const second = await f.evaluate({ tabId: 't2' });
  assert.match(second.inventory, /^stale \(70s\), AppleScript timed out$/); assert.equal(f.last().inventoryReuse, 'too_old'); assert.ok(f.last().phaseMs.inventoryWait < 50);
  assert.deepEqual(f.events, ['one agent'], 'and no full read');
  assert.deepEqual(f.recoveries().map(({ recovery, source, event, recovered, tool }) => [recovery, source, event, recovered, tool]),
    [['stale', 'memory', 'timeout', true, 'dia_evaluate'], ['stale_cooldown', 'memory', 'timeout', true, 'dia_evaluate']]);
  assert.deepEqual(f.logs.filter(line => line.name === 'inventory.recovery').map(line => line.durationMs), [10_000, 0]);
  f.oneError = undefined; f.age(COOLDOWN_MS); const third = await f.evaluate();
  assert.equal(third.inventory, undefined); assert.deepEqual(f.events, ['one agent', 'one agent']);
});

test('a refresh marks its window used, a stale answer does not', async t => {
  const f = fixture(t), used = () => f.registry.readRegistry().find(entry => entry.windowId === 'agent').lastUsedAt;
  await f.expire(); f.oneError = timeoutError(); await f.evaluate(); assert.equal(used(), undefined);
  f.oneError = undefined; f.age(COOLDOWN_MS); await f.evaluate(); assert.ok(used());
});

for (const [name, answer] of Object.entries({ 'a window or tab change': async () => { markInventoryChanged(); }, 'a full read that succeeds': async f => { await f.call('dia_windows', { detail: 'full' }); f.age(REUSE_MS + 1); } })) {
  test(`${name} ends the cooldown`, async t => {
    process.env.DIA_INVENTORY_TIMEOUT_COOLDOWN_MS = '1000000'; t.after(() => { delete process.env.DIA_INVENTORY_TIMEOUT_COOLDOWN_MS; });
    const f = fixture(t); await f.expire(); f.oneError = timeoutError(); await f.evaluate(); await f.evaluate(); assert.deepEqual(f.events, ['one agent']);
    f.oneError = undefined; f.age(1); await answer(f); f.events.length = 0; await f.evaluate(); assert.deepEqual(f.events, ['one agent']);
  });
}

test('after a timeout the shared file may answer, marked stale', async t => {
  const dir = isolatedSweep().dir, file = join(dir, 'inventory-last-good.json'), f = fixture(t, { file });
  await saveInventorySnapshot(inventorySnapshot(f.inventory, Date.now(), Date.now()), file); f.age(1000); f.oneError = timeoutError();
  const result = await f.evaluate(); assert.equal(result.isError, false); assert.match(result.inventory, /^stale/);
  assert.equal(f.recoveries()[0].source, 'shared_file'); assert.deepEqual(f.events, ['one agent']);
});

for (const [name, prepare] of Object.entries({ 'nothing was read before': async () => {}, 'the last snapshot is too old': async f => { await f.reader(); f.age(1_800_000); },
  'the last snapshot lists the tab in another window': async f => { const full = f.inventory; f.inventory = [native('agent', ['t2']), native('user', ['t1'])]; await f.reader(); f.age(REUSE_MS + 1); f.inventory = full; } })) {
  test(`a timed-out refresh reads everything when ${name}`, async t => {
    const f = fixture(t); await prepare(f); f.events.length = 0; f.oneError = timeoutError();
    assert.equal((await f.evaluate()).isError, false); assert.deepEqual(f.events, ['one agent', 'full']);
  });
}

test('a window that froze during a timed-out refresh is left to the full read', async t => {
  const f = fixture(t); await f.expire(); f.oneError = timeoutError(); f.onRead = () => freeze(f);
  await f.evaluate(); assert.deepEqual(f.events.slice(0, 2), ['one agent', 'full']);
});

test('a stale answer still needs the live page', async t => {
  const f = fixture(t); await f.expire(); f.oneError = timeoutError(); f.pages = f.pages.slice(1);
  const result = await f.evaluate(); assert.match(result.error, /Bound CDP target for tab t1 is gone/); assert.deepEqual(f.events, ['one agent']);
});

// The snapshots alone, with their own clock.
function store(options = {}) {
  const f = { at: 1000, reads: 0 };
  f.snapshots = createWindowSnapshots({ now: () => f.at, log() {}, read: async () => { f.reads++; if (f.error) throw f.error; return [native('agent', ['t1'])]; }, fresh: () => f.full, ...options });
  f.keep = (inventoryEpoch, readAt, tab) => f.snapshots.record({ window: native('agent', [tab]), readAt, inventoryEpoch });
  f.tab = () => f.snapshots.newest('agent')?.inventory[0].profiles[0].tabs[0].id;
  return f;
}

test('a window snapshot is replaced only by one whose read began later, or ended later within the same epoch', () => {
  const f = store(); f.keep(5, 100, 'a'); f.keep(4, 200, 'older epoch'); assert.equal(f.tab(), 'a');
  f.keep(5, 99, 'older read'); assert.equal(f.tab(), 'a'); f.keep(5, 100, 'b'); assert.equal(f.tab(), 'b'); f.keep(6, 50, 'c'); assert.equal(f.tab(), 'c');
});

test('the newest snapshot is chosen by epoch, then by time', () => {
  const full = (inventoryEpoch, readAt) => ({ inventory: [native('agent', ['full'])], readAt, inventoryEpoch });
  const f = store(); f.keep(5, 100, 'own'); f.full = full(4, 200); assert.equal(f.tab(), 'own'); f.full = full(5, 99); assert.equal(f.tab(), 'own');
  f.full = full(5, 101); assert.equal(f.tab(), 'full'); f.full = undefined; assert.equal(f.tab(), undefined, 'and the superseded one is dropped');
  f.keep(5, 100, 'own'); f.full = full(6, 50); assert.equal(f.tab(), 'full');
});

test('a full read prunes the snapshots it covers and those of windows it does not list', () => {
  const f = store(), all = [native('agent', ['t1'])];
  f.keep(5, 100, 'a'); f.snapshots.prune(all, 4); assert.equal(f.tab(), 'a'); f.snapshots.prune(all, 5); assert.equal(f.tab(), undefined);
  f.keep(5, 100, 'a'); f.snapshots.prune([], 4); assert.equal(f.tab(), undefined);
});

test('a refresh does not join a read that began before a window or tab changed', async () => {
  const opens = [], f = store({ read: () => new Promise(resolve => { opens.push(() => resolve([native('agent', ['t1'])])); }) });
  const before = f.snapshots.refresh('agent'), joined = f.snapshots.refresh('agent'); assert.equal(opens.length, 1);
  const epoch = inventoryEpoch(); markInventoryChanged(); const after = f.snapshots.refresh('agent'); assert.equal(opens.length, 2);
  opens.forEach(open => open());
  assert.deepEqual((await Promise.all([before, joined, after])).map(result => result.inventoryEpoch), [epoch, epoch, epoch + 1]);
});

test('a timeout starts no cooldown when Dia answered since that read began, or when it is turned off', async () => {
  let fail; const f = store({ read: () => new Promise((_, reject) => { f.reads++; fail = reject; }) });
  const slow = f.snapshots.refresh('agent'); f.at += 10; f.snapshots.answered(); fail(timeoutError());
  assert.deepEqual(await slow, { timeout: true, durationMs: 10 }); const next = f.snapshots.refresh('agent'); assert.equal(f.reads, 2); fail(timeoutError());
  await next; assert.equal((await f.snapshots.refresh('agent')).cooldown, true);
  f.at += 1; f.snapshots.answered(); const answered = f.snapshots.refresh('agent'); assert.equal(f.reads, 3, 'an answer ends it'); fail(timeoutError()); await answered;
  const off = store({ timeoutCooldownMs: 0 }); off.error = timeoutError(); await off.snapshots.refresh('agent'); await off.snapshots.refresh('agent'); assert.equal(off.reads, 2);
});
