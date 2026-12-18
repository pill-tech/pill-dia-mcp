import { isolatedSweep, isolatedLifecycle } from "./sweep-fixture.js";
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridge } from '../src/server.js';
import * as windows from '../src/windows.js';

const deferred = () => { let resolve; const promise = new Promise(done => resolve = done); return { promise, resolve }; };
const page = (id, url) => ({ id, profiles: [{ name: 'Alpha', tabs: [{ id: `${id}-tab`, url }] }] });
function fixture(t, outcome = 'success', holdProfileTab = false) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-closing-test-'));
  const started = deferred(), released = deferred(), settled = deferred(), tabStarted = deferred(), tabReleased = deferred();
  t.after(() => { released.resolve(); tabReleased.resolve(); rmSync(dir, { recursive: true, force: true }); });
  const f = { inventory: [page('owner', 'https://owner.test/')], targets: [], tabCalls: 0, creates: 0, closed: [], snapshot: null };
  const registry = {
    readRegistry: () => windows.readRegistry(dir),
    registerWindow: (id, value) => { const result = windows.registerWindow(id, { ...value, dir }); if (!f.snapshot) f.snapshot = registry.readRegistry(); return result; },
    registerPendingWindow: (seed, value) => windows.registerPendingWindow(seed, { ...value, dir }),
    unregisterWindow: id => windows.unregisterWindow(id, dir),
    unregisterPendingWindow: seed => windows.unregisterPendingWindow(seed, dir),
    sweepAgentWindows: async () => []
  };
  const handlers = new Map();
  createBridge({ sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(), logger: () => {}, creationLog: event => { if (/creation_cleanup_(closed|failed)/.test(event.event)) settled.resolve(); }, toolTimeoutMs: 100,
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, windows: registry,
    readInventory: async () => ({ inventory: f.inventory }),
    dia: { frontmostApp: async () => null, closeDiaWindow: async id => {
      started.resolve(); await released.promise;
      if (outcome === 'failure') throw Error('native close failed');
      f.closed.push(id); f.inventory = f.inventory.filter(window => window.id !== id); f.targets = [];
    } },
    cdp: { getBrowserTargets: async () => f.targets, createWindowTarget: async seed => {
      const id = `agent-${++f.creates}`; f.inventory.unshift(page(id, seed)); f.targets.push({ type: 'page', targetId: `seed-${f.creates}`, url: seed }); return { targetId: `seed-${f.creates}` };
    }, closeTarget: async id => { f.targets = f.targets.filter(target => target.targetId !== id); return { success: true }; } },
    tabs: { createMappedTab: async (_p, _url, { windowId }) => {
      if (++f.tabCalls === 1) { tabStarted.resolve(); if (holdProfileTab) await tabReleased.promise; throw Error('original profile-tab creation failed'); }
      f.inventory.find(window => window.id === windowId).profiles[0].tabs.push({ id: 'successful-tab', url: 'https://work.test/success' });
      return { tabId: 'successful-tab', targetId: 'successful-target' };
    } }
  });
  return Object.assign(f, { registry, started, released, settled, tabStarted, tabReleased, call: (tool, args = {}) => handlers.get(tool)({ profileName: 'Alpha', target: 'agent', url: 'about:blank', ...args }) });
}

const entries = [
  ['default tab', 'dia_tab_create', {}],
  ['explicit tab', 'dia_tab_create', { windowId: 'agent-1' }],
  ['main with explicit agent window', 'dia_tab_create', { target: 'main', windowId: 'agent-1' }],
  ['new window', 'dia_window_create', {}],
  ['duplicate close', 'dia_window_close', { windowId: 'agent-1' }]
];
for (const outcome of ['success', 'failure']) for (const [label, tool, args] of entries) test(`timed-out native close blocks ${label} until ${outcome} settles`, async t => {
  const f = fixture(t, outcome); t.mock.timers.enable({ apis: ['setTimeout'] });
  const original = f.call('dia_window_create'); await f.started.promise;
  t.mock.timers.tick(101); assert.equal((await original).isError, true);
  const closing = f.registry.readRegistry();
  assert.equal(closing.filter(entry => entry.closing).length, 2, 'both pending and resolved identity remain closing');
  const blocked = await f.call(tool, args);
  assert.equal(blocked.isError, true, JSON.stringify(blocked)); assert.match(blocked.content[0].text, /closing/);
  assert.equal(f.tabCalls, 1); assert.equal(f.creates, 1); assert.deepEqual(f.closed, []);
  assert.equal(f.registry.readRegistry().some(entry => entry.adopted), false);
  const listing = JSON.parse((await f.call('dia_windows', { detail: 'full' })).content[0].text);
  assert.equal(listing.windows.find(window => window.id === 'agent-1').closing, true);
  assert.notEqual(listing.windows.find(window => window.id === 'agent-1').owner, 'user');
  f.released.resolve(); await f.settled.promise; await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.registry.readRegistry().some(entry => entry.closing), false);
  const next = await f.call('dia_tab_create'); assert.ok(!next.isError, JSON.stringify(next));
  const nextWindow = JSON.parse(next.content[0].text).windowId;
  assert.equal(nextWindow, outcome === 'success' ? 'agent-2' : 'agent-1');
  assert.equal(f.tabCalls, 2);
  assert.ok(f.inventory.find(window => window.id === nextWindow).profiles[0].tabs.some(tab => tab.id === 'successful-tab'));
});

test('a stale pending snapshot cannot promote or reuse a window once close starts', async t => {
  const f = fixture(t); t.mock.timers.enable({ apis: ['setTimeout'] });
  const original = f.call('dia_window_create'); await f.started.promise;
  const resolved = await windows.resolvePendingWindows(f.inventory, f.snapshot, { targets: async () => f.targets, register: f.registry.registerWindow, unregisterPending: f.registry.unregisterPendingWindow, refreshRegistry: f.registry.readRegistry });
  assert.equal(f.registry.readRegistry().some(entry => entry.recoveredFromPending), false);
  assert.equal(windows.claimRecoveredWindow('Alpha', f.inventory, { read: f.registry.readRegistry, register: f.registry.registerWindow }), null);
  assert.equal(windows.sessionWindowFor('Alpha', f.inventory, f.registry.readRegistry()), null);
  assert.equal(windows.sessionWindowFor('Alpha', f.inventory, f.snapshot, process.pid, f.registry.readRegistry), null);
  assert.equal(resolved.registry.some(entry => entry.pending), true);
  t.mock.timers.tick(101); await original;
  f.released.resolve(); await f.settled.promise; await new Promise(resolve => setImmediate(resolve));
});

test('a shutdown sweep paused in targets cannot overwrite native closing markers', async t => {
  const f = fixture(t, 'success', true), reached = deferred(), released = deferred();
  t.after(() => released.resolve()); t.mock.timers.enable({ apis: ['setTimeout'] });
  const original = f.call('dia_window_create'); await f.tabStarted.promise;
  // Model a promotion interrupted before pending deletion, so the sweep has
  // current pending ownership to pause on rather than a discarded snapshot.
  const pending = f.snapshot.find(entry => entry.pending);
  f.registry.registerPendingWindow(pending.seed, pending);
  let seedCloses = 0;
  const sweep = windows.sweepAgentWindows({ windows: f.inventory, registry: f.snapshot, alive: () => false,
    targets: async () => { reached.resolve(); await released.promise; return f.targets; },
    close: () => assert.fail('shutdown must not duplicate the native close'),
    closeTarget: async () => { seedCloses++; return { success: true }; },
    register: f.registry.registerWindow, unregister: f.registry.unregisterWindow, unregisterPending: f.registry.unregisterPendingWindow,
    refreshRegistry: f.registry.readRegistry, readWindows: async () => f.inventory });
  await reached.promise; f.tabReleased.resolve(); await f.started.promise;
  t.mock.timers.tick(101); await original;
  released.resolve(); await sweep;
  assert.equal(f.registry.readRegistry().filter(entry => entry.closing).length, 2);
  assert.equal(seedCloses, 0);
  const retry = await f.call('dia_tab_create'); assert.equal(retry.isError, true); assert.match(retry.content[0].text, /closing/);
  assert.equal(f.tabCalls, 1);
  f.released.resolve(); await f.settled.promise; await new Promise(resolve => setImmediate(resolve));
});

for (const phase of ['target close', 'inventory confirmation']) test(`sweep preserves closing state written during ${phase}`, async t => {
  const f = fixture(t), reached = deferred(), released = deferred(), seed = 'about:blank#dia-agent-window-sweep';
  t.after(() => released.resolve());
  f.registry.registerPendingWindow(seed, { profileName: 'Alpha', seedTargetId: 'seed-target' });
  const snapshot = f.registry.readRegistry(), inventory = [page('agent', seed)];
  const pause = async () => { reached.resolve(); await released.promise; };
  const sweep = windows.sweepAgentWindows({ windows: inventory, registry: snapshot, alive: () => false,
    targets: async () => [{ targetId: 'seed-target', url: seed }], close: () => assert.fail('seed cleanup must not close a native window'),
    closeTarget: async () => { if (phase === 'target close') await pause(); return { success: true }; },
    readWindows: async () => { if (phase === 'inventory confirmation') await pause(); return []; },
    register: f.registry.registerWindow, unregister: f.registry.unregisterWindow, unregisterPending: f.registry.unregisterPendingWindow, refreshRegistry: f.registry.readRegistry });
  await reached.promise;
  f.registry.registerWindow('agent', { ...f.registry.readRegistry().find(entry => entry.windowId === 'agent'), closing: true });
  f.registry.registerPendingWindow(seed, { ...snapshot[0], closing: true });
  released.resolve(); await sweep;
  assert.equal(f.registry.readRegistry().filter(entry => entry.closing).length, 2);
});

test('ordinary windows without a seed are not marked closing by an unrelated window', t => {
  const f = fixture(t);
  f.registry.registerWindow('closing', { profileName: 'Alpha', closing: true });
  f.registry.registerWindow('sibling', { profileName: 'Alpha' });
  const result = windows.classifyWindows([page('closing', ''), page('sibling', 'https://work.test/')], f.registry.readRegistry());
  assert.equal(result.find(window => window.id === 'closing').closing, true);
  assert.equal(result.find(window => window.id === 'sibling').closing, undefined);
});

for (const marker of ['none', 'resolved', 'pending']) for (const live of marker === 'none' ? [true] : [true, false]) test(`window close refreshes cleanup ownership after navigation history: marker=${marker} live=${live}`, async t => {
  const started = deferred(), released = deferred(), handlers = new Map(), closed = [], unregistered = [];
  t.after(() => released.resolve());
  // A live owner's record is never older than the owner process (pidAlive checks start time).
  const owner = { windowId: 'agent', pid: process.pid, profileName: 'Alpha', createdAt: new Date().toISOString(), keepOpen: false };
  const url = 'https://work.test/current', seed = 'about:blank#dia-agent-window-history-race';
  const inventory = [page('agent', url)], target = { type: 'page', targetId: 'target', url };
  const binding = { tabId: 'agent-tab', profileName: 'Alpha', windowId: 'agent', targetId: 'target', nav: { entryId: 1, index: 0, entryIds: [1] } };
  let registry = [owner];
  createBridge({ sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(), logger: () => {}, server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    readInventory: async () => ({ inventory }), tabs: { tabBindings: new Map([['agent-tab', binding]]) },
    windows: { readRegistry: () => registry, resolvePendingWindows: async (_windows, registry) => ({ registry, targets: [] }),
      unregisterWindow: id => { unregistered.push(id); registry = registry.filter(entry => entry.pending || entry.windowId !== id); } },
    dia: { closeDiaWindow: async id => closed.push(id) },
    cdp: { getBrowserTargets: async () => [target], callTarget: async (_target, method) => {
      assert.equal(method, 'Page.getNavigationHistory'); started.resolve(); await released.promise;
      return { currentIndex: 0, entries: [{ id: 1, url, transitionType: 'typed', userTypedURL: url }] };
    } }
  });
  const closing = handlers.get('dia_window_close')({ windowId: 'agent' }); await started.promise;
  if (marker !== 'none') {
    const pid = live ? process.pid : 2147483647;
    registry = [{ ...owner, pid, ...(marker === 'resolved' ? { closing: true, seed, seedTargetId: 'seed-target' } : {}) },
      { ...owner, pid, pending: true, closing: true, seed, seedTargetId: 'seed-target', beforeWindowIds: ['user'] }];
  }
  const snapshot = structuredClone(registry); released.resolve(); const result = await closing;
  if (marker !== 'none' && live) {
    assert.equal(result.isError, true); assert.match(result.content[0].text, /closing/);
    assert.deepEqual(closed, []); assert.deepEqual(unregistered, []); assert.deepEqual(registry, snapshot);
  } else {
    assert.ok(!result.isError, JSON.stringify(result)); assert.deepEqual(closed, ['agent']); assert.deepEqual(unregistered, ['agent']);
  }
});
