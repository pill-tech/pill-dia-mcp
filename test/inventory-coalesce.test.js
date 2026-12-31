import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInventoryReader, createMappedStateReader, inventoryCall } from '../src/inventory.js';
import { logContext, safeLine } from '../src/toollog.js';
import { loadInventorySnapshot } from '../src/inventory-snapshot.js';
import { createBridge } from '../src/server.js';
import { isolatedSweep, isolatedLifecycle } from './sweep-fixture.js';
import { changesInventory, inventoryEpoch } from '../src/inventory-context.js';
import { closeDiaTab } from '../src/dia.js';
import { acquireKernelGuard } from '../src/window-sweep.js';

const inventory = [{ id: 'w', profiles: [{ name: 'Alpha', index: 1, tabs: [] }] }];
const deferred = () => Promise.withResolvers();
const readonly = { allowStale: true };
function fixture(options = {}) {
  let at = 10000;
  const reads = [], lines = [], recoveries = [];
  const read = createInventoryReader({ file: null, now: () => at, log: line => recoveries.push(line),
    read: () => { const pending = deferred(); reads.push(pending); return pending.promise; }, ...options });
  const run = (options = readonly, context = {}) => logContext.run({ write: line => lines.push(safeLine(line)) },
    () => inventoryCall.run(context, () => read(options)));
  return { read, run, reads, lines, recoveries, at: value => at = value };
}

test('eight simultaneous read-only callers share one native read, timestamp and per-caller age', async () => {
  const f = fixture();
  const calls = Array.from({ length: 8 }, () => f.run());
  assert.equal(f.reads.length, 1);
  f.at(11000); f.reads[0].resolve({ inventory, bulkFirstMs: 1000 });
  const results = await Promise.all(calls);
  assert.ok(results.every(result => result.inventory === inventory && result.readAt === 11000 && result.inventoryAgeMs === 0 && !result.inventoryStale));
  assert.equal(results.filter(result => result.inventoryShared).length, 7);
  const lines = f.lines.filter(line => line.name === 'inventory.read');
  assert.equal(lines.filter(line => line.props.shared === 'inflight').length, 7);
  assert.ok(lines.every(line => line.props.sharedAgeMs === (line.props.shared ? 0 : null)));
  assert.ok(lines.every(line => line.props.bulkFirstMs === 1000));
});

test('hot reuse retains the original readAt: 1.9s shares, 2.1s reads again', async () => {
  const f = fixture(); const first = f.run(); f.reads[0].resolve(inventory); await first;
  f.at(11900); const hot = await f.run();
  assert.equal(hot.readAt, 10000); assert.equal(hot.inventoryAgeMs, 1900); assert.equal(hot.inventoryShared, true);
  assert.equal(hot.inventoryStale, false); assert.equal(f.reads.length, 1);
  assert.equal(f.read.freshSnapshot().inventoryAgeMs, 1900, 'hot reuse must not extend the evaluate reuse window');
  assert.equal(f.lines.at(-1).props.shared, 'hot'); assert.equal(f.lines.at(-1).props.sharedAgeMs, 1900);
  f.at(12100); const next = f.run(); assert.equal(f.reads.length, 2);
  f.reads[1].resolve(inventory); assert.equal((await next).inventoryShared, false);
});

test('a window or tab change ends hot reuse and in-flight joins of reads that began before it', async () => {
  const f = fixture(); const first = f.run(); f.reads[0].resolve(inventory); await first;
  await changesInventory(async () => {});
  f.at(10500); const afterChange = f.run(); assert.equal(f.reads.length, 2, 'a snapshot from before the change is not hot');
  const during = f.run(); assert.equal(f.reads.length, 2, 'reads after the change still coalesce');
  await assert.rejects(changesInventory(async () => { throw new Error('close failed'); }), /close failed/);
  const late = f.run(); assert.equal(f.reads.length, 3, 'a read in flight across a change is not joined');
  f.reads[1].resolve(inventory); f.reads[2].resolve(inventory);
  assert.equal((await afterChange).inventoryShared, false); assert.equal((await during).inventoryShared, true);
  assert.equal((await late).inventoryShared, false);
  f.at(10600); assert.equal((await f.run()).inventoryShared, true, 'the read that began after the change is hot');
  assert.equal(f.reads.length, 3);
});

test('native tab close marks the inventory changed', async () => {
  const before = inventoryEpoch();
  await closeDiaTab('t', { run: async () => ({ closed: true }) });
  assert.equal(inventoryEpoch(), before + 1);
});

const freshCases = [
  ['mutation', {}, {}], ['retry', { allowStale: true, retry: true }, {}],
  ['sweep fd', readonly, { mutationGuardFd: 0 }],
  ['sweep tracker', readonly, { trackMutation: () => {} }]
];
for (const [name, options, context] of freshCases) test(`${name} starts its own read during a flight and bypasses hot reuse`, async () => {
  const f = fixture(); const first = f.run(); const own = f.run(options, context);
  assert.equal(f.reads.length, 2);
  f.reads[0].resolve(inventory); f.reads[1].resolve([]);
  assert.deepEqual((await own).inventory, []); await first;
  const next = f.run(options, context); assert.equal(f.reads.length, 3);
  f.reads[2].resolve(inventory); assert.equal((await next).inventoryShared, false);
});

test('read-only callers do not join mutation or sweep reads', async () => {
  for (const [options, context] of [[{}, {}], [readonly, { mutationGuardFd: 0 }]]) {
    const f = fixture(); const mutation = f.run(options, context), read = f.run();
    assert.equal(f.reads.length, 2);
    f.reads[0].resolve(inventory); f.reads[1].resolve([]);
    assert.equal((await mutation).inventoryShared, false); assert.equal((await read).inventoryShared, false);
  }
});

test('shared failure gives each read-only caller stale fallback; mutation and guarded reads fail', async () => {
  const f = fixture(); const seed = f.run({}); f.reads[0].resolve(inventory); await seed; f.at(13000);
  const calls = Array.from({ length: 8 }, () => f.run());
  const mutations = freshCases.map(([, options, context]) => f.run(options, context));
  const error = Error('Dia scripting: native failure');
  const failures = mutations.map(promise => assert.rejects(promise, value => value === error));
  for (const pending of f.reads.slice(1)) pending.reject(error);
  const results = await Promise.all(calls); await Promise.all(failures);
  assert.ok(results.every(result => result.inventoryStale && result.inventoryAgeMs === 3000));
  assert.equal(f.recoveries.filter(line => line.recovery === 'stale').length, 8);
  const again = f.run(); assert.equal(f.reads.length, 7); f.reads.at(-1).resolve(inventory); await again;
});

test('failure without a snapshot propagates the same error to every joiner and is not cached', async () => {
  const f = fixture(); const error = Error('osascript failed');
  const calls = Array.from({ length: 8 }, () => f.run());
  const failures = calls.map(promise => assert.rejects(promise, value => value === error));
  f.reads[0].reject(error); await Promise.all(failures);
  const next = f.run(); assert.equal(f.reads.length, 2); f.reads[1].resolve(inventory); await next;
});

test('aborting one joiner detaches without cancelling native work or other callers', async () => {
  const f = fixture(); const leader = f.run();
  const controller = new AbortController(), reason = Error('joiner cancelled');
  const joining = f.run(readonly, { signal: controller.signal }), survivor = f.run();
  const rejected = assert.rejects(joining, error => error === reason);
  controller.abort(reason); await rejected;
  assert.equal(f.reads.length, 1); f.reads[0].resolve(inventory);
  assert.equal((await leader).inventoryShared, false); assert.equal((await survivor).inventoryShared, true);
  assert.equal(f.lines.filter(line => line.name === 'inventory.read' && line.ok === false).length, 1);
});

for (const joiners of [1, 4]) test(`cancelling the starter leaves the shared read to its ${joiners} joiner(s)`, async () => {
  const f = fixture(); const controller = new AbortController(), reason = Error('cancelled by client');
  const leader = f.run(readonly, { signal: controller.signal }), joining = Array.from({ length: joiners }, () => f.run());
  const rejected = assert.rejects(leader, error => error === reason);
  controller.abort(reason); await rejected;
  const late = f.run(); assert.equal(f.reads.length, 1, 'the read goes on, and still takes joiners');
  f.reads[0].resolve(inventory);
  const results = await Promise.all([...joining, late]);
  assert.ok(results.every(result => result.inventory === inventory && !result.inventoryStale));
  assert.deepEqual(results.map(result => result.inventoryShared), [false, ...Array(joiners).fill(true)], 'the oldest joiner answers for the read now');
  assert.equal((await f.run()).inventoryShared, true); assert.equal(f.reads.length, 1, 'its result is published');
});

test('a shared read stops with its last caller and never publishes a late success', async () => {
  let signal;
  const reads = [], f = fixture({ read: () => { signal = inventoryCall.getStore().signal; const pending = deferred(); reads.push(pending); return pending.promise; } });
  const callers = ['starter', 'joiner'].map(name => ({ controller: new AbortController(), reason: Error(`${name} deadline`) }));
  const failures = callers.map(({ controller, reason }) => assert.rejects(f.run(readonly, { signal: controller.signal }), error => error === reason));
  const native = signal;
  callers[0].controller.abort(callers[0].reason); await failures[0];
  assert.equal(native.aborted, false);
  callers[1].controller.abort(callers[1].reason);
  assert.equal(native.aborted, true); assert.equal(native.reason, callers[1].reason);
  const next = f.run(); assert.equal(reads.length, 2, 'nobody joins a read that was given up');
  await failures[1]; reads[0].resolve(inventory); reads[1].resolve([]);
  assert.deepEqual((await next).inventory, []); assert.deepEqual((await f.run()).inventory, []);
});

test('a read that fails after its starter left gives each joiner its own stale fallback', async () => {
  const f = fixture(); const seed = f.run(); f.reads[0].resolve(inventory); await seed; f.at(13000);
  const controller = new AbortController(), reason = Error('cancelled by client');
  const rejected = assert.rejects(f.run(readonly, { signal: controller.signal }), error => error === reason);
  const joining = [f.run(), f.run()];
  controller.abort(reason); await rejected; f.reads[1].reject(Error('osascript timed out after 25000ms'));
  for (const result of await Promise.all(joining)) { assert.equal(result.inventoryStale, true); assert.equal(result.inventoryTimeout, true); }
  assert.equal(f.reads.length, 2);
});

test('an already cancelled caller cannot consume hot data or start work', async () => {
  const f = fixture(); const controller = new AbortController(); controller.abort(Error('cancelled'));
  await assert.rejects(f.run(readonly, { signal: controller.signal }), /cancelled/); assert.equal(f.reads.length, 0);
  const seed = f.run(); f.reads[0].resolve(inventory); await seed;
  await assert.rejects(f.run(readonly, { signal: controller.signal }), /cancelled/); assert.equal(f.reads.length, 1);
});

test('clock moving backwards never serves a future hot snapshot', async () => {
  const f = fixture(); const first = f.run(); f.reads[0].resolve(inventory); await first;
  f.at(9999); const next = f.run(); assert.equal(f.reads.length, 2); f.reads[1].resolve([]);
  assert.equal((await next).inventoryShared, false);
});

test('hot reuse never refreshes the last-good file or its 5s write throttle', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-coalesce-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'last-good.json'), f = fixture({ file, readGuardFile: null });
  const first = f.run(); f.reads[0].resolve(inventory); await first;
  const inode = fs.statSync(file).ino;
  for (const at of [11000, 11900]) { f.at(at); await f.run(); }
  assert.equal(loadInventorySnapshot(file).readAt, 10000); assert.equal(fs.statSync(file).ino, inode);
  f.at(13000); const second = f.run(); f.reads[1].resolve([]); await second;
  assert.equal(loadInventorySnapshot(file).readAt, 10000);
  f.at(15000); const third = f.run(); f.reads[2].resolve([]); await third;
  assert.equal(loadInventorySnapshot(file).readAt, 15000);
});

test('native array metadata is preserved for original, joined and hot inventory logs', async () => {
  const f = fixture(), native = [...inventory];
  Object.defineProperty(native, 'bulkFirstMs', { value: 1000 });
  Object.defineProperty(native, 'fallbackReason', { value: 'unsupported_shape' });
  const calls = [f.run(), f.run()]; f.reads[0].resolve(native); await Promise.all(calls); await f.run();
  const lines = f.lines.filter(line => line.name === 'inventory.read');
  assert.equal(lines.length, 3);
  assert.ok(lines.every(line => line.props.bulkFirstMs === 1000 && line.props.fallbackReason === 'unsupported_shape'));
});

for (const hotMs of [0, 500, 4000]) test(`explicit hot window ${hotMs}ms controls reuse`, async () => {
  const f = fixture({ hotMs }), seed = f.run(); f.reads[0].resolve(inventory); await seed;
  f.at(11000); const next = f.run();
  if (hotMs <= 1000) { assert.equal(f.reads.length, 2); f.reads[1].resolve(inventory); }
  else assert.equal(f.reads.length, 1);
  assert.equal((await next).inventoryShared, hotMs > 1000);
});

const profileInventory = () => [{ id: 'w', profiles: [
  { name: 'Alpha', index: 1, tabs: [{ id: 'p', url: 'https://example.test/p' }] },
  { name: 'Charlie', index: 2, tabs: [{ id: 'e', url: 'https://example.test/e' }] }
] }];
const profileTargets = () => [
  { type: 'page', targetId: 'alpha-target', browserContextId: 'alpha', url: 'https://example.test/p' },
  { type: 'page', targetId: 'charlie-target', browserContextId: 'charlie', url: 'https://example.test/e' }
];
const cachedState = mode => ({ inventoryStale: mode === 'stale', inventoryShared: mode !== 'stale' });
for (const mode of ['hot', 'inflight', 'stale']) {
  for (const input of [{ tabId: 'p' }, { targetId: 'alpha-target' }, { tabId: 'p', targetId: 'alpha-target' }]) {
    test(`${mode} URL swap preserves proved Alpha identity for ${JSON.stringify(input)}`, async () => {
      let pages = profileTargets(), reads = 0;
      const mapped = createMappedStateReader({ bindings: new Map(), targets: async () => pages,
        inventory: async () => ({ inventory: profileInventory(), ...(reads++ ? cachedState(mode) : {}) }) });
      await mapped.readMappedState();
      pages = [{ ...pages[0], url: pages[1].url }, { ...pages[1], url: pages[0].url }];
      assert.equal((await mapped.tabTarget({ profileName: 'Alpha', ...input })).target.targetId, 'alpha-target');
      await assert.rejects(mapped.tabTarget({ profileName: 'Alpha', tabId: 'p', targetId: 'charlie-target' }), /not in Dia profile|does not resolve/);
    });
  }
  test(`${mode} inventory predating creation preserves a new binding and resolves its live target`, async () => {
    const bindings = new Map(), pages = profileTargets(); let reads = 0;
    const mapped = createMappedStateReader({ bindings, targets: async () => pages,
      inventory: async () => ({ inventory: profileInventory(), ...(reads++ ? cachedState(mode) : {}) }) });
    await mapped.readMappedState();
    bindings.set('new-tab', { profileName: 'Alpha', targetId: 'created-target', browserContextId: 'alpha' });
    pages.push({ type: 'page', targetId: 'created-target', browserContextId: 'alpha', url: 'https://example.test/new' });
    const result = await mapped.tabTarget({ profileName: 'Alpha', tabId: 'new-tab' });
    assert.equal(result.target.targetId, 'created-target'); assert.ok(bindings.has('new-tab')); assert.equal(reads, 2);
  });
}

test('an unproved hot tab lookup refreshes inventory before deriving profile identity', async () => {
  let native = profileInventory(), pages = profileTargets(), reads = 0;
  const read = createInventoryReader({ file: null, read: async () => { reads++; return native; } });
  await read({ allowStale: true });
  native = structuredClone(native);
  native[0].profiles[0].tabs[0].url = 'https://example.test/e'; native[0].profiles[1].tabs[0].url = 'https://example.test/p';
  pages = [{ ...pages[0], url: pages[1].url }, { ...pages[1], url: pages[0].url }];
  const mapped = createMappedStateReader({ inventory: read, targets: async () => pages, bindings: new Map() });
  assert.equal((await mapped.tabTarget({ profileName: 'Alpha', tabId: 'p' })).target.targetId, 'alpha-target');
  assert.equal(reads, 2);
});

function coldBridge(t, { nativePending, targetsPending, remember = () => {}, wrap = read => read } = {}) {
  let native = profileInventory(), pages = profileTargets(), reads = 0, targetReads = 0;
  native[0].activeProfile = 'Alpha'; native[0].activeTabId = 'p';
  const mappingStarted = deferred(), handlers = new Map();
  const read = createInventoryReader({ file: null, now: () => 10000, read: async () => {
    reads++; await nativePending; return native;
  } });
  const bridge = createBridge({ logger() {}, readInventory: wrap(read),
    server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(),
    memoryStore: { load: () => ({}), remember }, tabs: { tabBindings: new Map() },
    windows: { readRegistry: () => [], resolvePendingWindows: async () => ({ registry: [], targets: pages }) },
    cdp: { getVersion: async () => ({}), getBrowserContexts: async () => [],
      getBrowserTargets: async () => { targetReads++; mappingStarted.resolve(); await targetsPending; return pages; }, activateTarget: async () => ({}) }
  });
  t.after(() => bridge.stopSweeps());
  return { read, mappingStarted: mappingStarted.promise, reads: () => reads, targetReads: () => targetReads,
    swapUrls() {
      native = structuredClone(native);
      [native[0].profiles[0].tabs[0].url, native[0].profiles[1].tabs[0].url] = [pages[1].url, pages[0].url];
      pages = [{ ...pages[0], url: pages[1].url }, { ...pages[1], url: pages[0].url }];
    },
    // Each native read builds its own rows, as Dia's does.
    replaceTargets() { native = structuredClone(native); pages = pages.map(page => ({ ...page, targetId: `new-${page.targetId}` })); },
    async run(tool = 'dia_profiles', args = { detail: 'full' }) {
      const result = await handlers.get(tool)(args);
      assert.equal(result.isError, undefined, result.content[0].text);
      return JSON.parse(result.content[0].text);
    }
  };
}

function assertProfileMappings(result) {
  for (const [profile, context, tabId, targetId] of [
    ['Alpha', 'alpha', 'p', 'alpha-target'], ['Charlie', 'charlie', 'e', 'charlie-target']
  ]) {
    const row = result.profiles.find(row => row.profile === profile);
    assert.equal(row.mappingStatus, 'mapped'); assert.equal(row.browserContextId, context);
    assert.deepEqual(row.tabs.find(tab => tab.id === tabId).targetMatches.map(target => target.targetId), [targetId]);
  }
}

for (const callers of [2, 8]) test(`${callers} cold dia_profiles handlers share one native read and validated mappings`, async t => {
  const native = deferred(), targets = deferred();
  const f = coldBridge(t, { nativePending: native.promise, targetsPending: targets.promise });
  const calls = Array.from({ length: callers }, () => f.run());
  native.resolve(); await f.mappingStarted;
  targets.resolve();
  for (const result of await Promise.all(calls)) assertProfileMappings(result);
  assert.equal(f.reads(), 1);
});

for (const callers of [1, 2]) for (const swap of [false, true]) {
  test(`dia_windows then ${callers} cold dia_profiles refreshes unproved hot identity (URL swap=${swap})`, async t => {
    const f = coldBridge(t); await f.run('dia_windows');
    assert.equal(f.reads(), 1); assert.equal(f.targetReads(), 0);
    if (swap) f.swapUrls();
    for (const result of await Promise.all(Array.from({ length: callers }, () => f.run()))) assertProfileMappings(result);
    assert.equal(f.reads(), 2, 'one fresh proof, shared by the concurrent mapping callers');
    assertProfileMappings(await f.run()); assert.equal(f.reads(), 2);
  });
}

test('cold shared dia_profiles keeps its proof when context persistence fails', async t => {
  const native = deferred(), f = coldBridge(t, { nativePending: native.promise, remember: async () => { throw Error('store unavailable'); } });
  const calls = [f.run(), f.run()]; native.resolve();
  for (const result of await Promise.all(calls)) assertProfileMappings(result);
  assert.equal(f.reads(), 1);
});

test('hot dia_profiles retains proved target identity after CDP URLs change', async t => {
  const f = coldBridge(t); assertProfileMappings(await f.run()); f.swapUrls();
  assertProfileMappings(await f.run()); assert.equal(f.reads(), 1);
});

test('a cancelled mapping joiner detaches while other callers keep the shared proof', async () => {
  const native = deferred(), pages = deferred(), entered = deferred(); let reads = 0;
  const read = createInventoryReader({ file: null, read: () => { reads++; return native.promise; } });
  const mapped = createMappedStateReader({ inventory: read, bindings: new Map(), targets: () => { entered.resolve(); return pages.promise; } });
  const leader = mapped.readMappedState();
  const controller = new AbortController(), reason = Error('mapping joiner cancelled');
  const joining = inventoryCall.run({ signal: controller.signal }, () => mapped.readMappedState());
  const survivor = mapped.readMappedState(), rejected = assert.rejects(joining, error => error === reason);
  native.resolve(profileInventory()); await entered.promise; controller.abort(reason); await rejected;
  pages.resolve(profileTargets());
  for (const state of await Promise.all([leader, survivor])) assertProfileMappings(state);
  assert.equal(reads, 1);
});

const cancellable = (controller, run) => inventoryCall.run({ signal: controller.signal }, run);
test('cancelling the starter of parallel mappings leaves one read and one proof for the rest', async () => {
  const native = deferred(); let reads = 0;
  const read = createInventoryReader({ file: null, read: () => { reads++; return native.promise; } });
  const mapped = createMappedStateReader({ inventory: read, bindings: new Map(), targets: async () => profileTargets() });
  const controller = new AbortController(), reason = Error('cancelled by client');
  const leader = assert.rejects(cancellable(controller, () => mapped.readMappedState()), error => error === reason);
  const joining = [...Array.from({ length: 3 }, () => mapped.readMappedState()),
    ...['p', 'e'].map((tabId, n) => mapped.tabTarget({ profileName: ['Alpha', 'Charlie'][n], tabId }))];
  controller.abort(reason); await leader; native.resolve(profileInventory());
  const states = await Promise.all(joining);
  for (const state of states.slice(0, 3)) assertProfileMappings(state);
  assert.deepEqual(states.slice(3).map(state => state.target.targetId), ['alpha-target', 'charlie-target']);
  assert.equal(reads, 1);
});

for (const cancelled of [0, 1, 2]) test(`a later joiner still waits for the running mapping after parallel retry ${cancelled + 1} of 3 is cancelled`, async () => {
  const native = deferred(), pages = deferred(), entered = deferred(); let reads = 0, targetReads = 0;
  const read = createInventoryReader({ file: null, hotMs: 60_000, read: () => { reads++; return native.promise; } });
  const mapped = createMappedStateReader({ inventory: read, bindings: new Map(), targets: async () => {
    // Only the mapping of the native read is slow.
    if (++targetReads === 1) { entered.resolve(); await pages.promise; }
    return profileTargets();
  } });
  const controllers = [0, 1, 2].map(() => new AbortController()), reason = Error('cancelled by client');
  const calls = controllers.map(controller => cancellable(controller, () => mapped.readMappedState({ askDespiteSibling: true })));
  const settled = Promise.allSettled(calls);
  if (cancelled === 0) controllers[0].abort(reason);
  native.resolve(profileInventory()); await entered.promise;
  if (cancelled) controllers[cancelled].abort(reason);
  await assert.rejects(calls[cancelled], error => error === reason);
  const later = mapped.readMappedState();
  await new Promise(resolve => setImmediate(resolve)); assert.equal(reads, 1, 'it waits for the proof');
  pages.resolve(); assertProfileMappings(await later);
  assert.equal((await settled).filter(call => call.status === 'fulfilled').length, 2); assert.equal(reads, 1);
});

test('a joiner takes the proof of its own read without waiting for an unrelated slow mutation', async () => {
  const slow = deferred(), native = deferred(); let reads = 0;
  const read = createInventoryReader({ file: null, read: () => ++reads === 1 ? native.promise : slow.promise });
  const mapped = createMappedStateReader({ inventory: read, bindings: new Map(), targets: async () => profileTargets() });
  const leader = mapped.readMappedState(), mutation = mapped.readMappedState({ mutation: true }), joining = mapped.readMappedState();
  native.resolve(profileInventory());
  for (const state of await Promise.all([leader, joining])) assertProfileMappings(state);
  assert.equal(reads, 2); slow.resolve(profileInventory()); await mutation;
});

test('a failed mapping starter does not fail a joiner that can obtain fresh proof', async () => {
  const native = deferred(), failure = Error('CDP unavailable'); let reads = 0, targetReads = 0;
  const read = createInventoryReader({ file: null, read: () => { reads++; return native.promise; } });
  const mapped = createMappedStateReader({ inventory: read, bindings: new Map(),
    targets: async () => { if (++targetReads === 1) throw failure; return profileTargets(); } });
  const leader = mapped.readMappedState(), joining = mapped.readMappedState();
  const rejected = assert.rejects(leader, error => error === failure);
  native.resolve(profileInventory()); await rejected;
  assertProfileMappings(await joining); assert.equal(reads, 2);
});

test('a mutation maps its own fresh read without waiting for a read-only mapping', async () => {
  const pages = deferred(), entered = deferred(); let reads = 0, targetReads = 0;
  const read = createInventoryReader({ file: null, read: async () => { reads++; return profileInventory(); } });
  const mapped = createMappedStateReader({ inventory: read, bindings: new Map(), targets: () => {
    if (++targetReads === 1) { entered.resolve(); return pages.promise; }
    return Promise.resolve(profileTargets());
  } });
  const leader = mapped.readMappedState(); await entered.promise;
  const mutation = await mapped.readMappedState({ mutation: true });
  assertProfileMappings(mutation); assert.equal(mutation.inventoryShared, false); assert.equal(reads, 2);
  pages.resolve(profileTargets()); assertProfileMappings(await leader);
});

// A clock-free reader: hot rows stay hot, and each native read waits until it is settled.
// wrap stands in for the server's own work between a native read and its mapping.
function mapper({ targets = async () => profileTargets(), wrap = read => read, ...options } = {}) {
  const reads = [], bindings = new Map();
  const read = createInventoryReader({ file: null, hotMs: 60_000, log() {}, read: () => { const pending = deferred(); reads.push(pending); return pending.promise; }, ...options });
  return { reads, read, bindings, ...createMappedStateReader({ inventory: wrap(read), bindings, targets }) };
}
const turns = async (count = 20) => { for (let turn = 0; turn < count; turn++) await new Promise(resolve => setImmediate(resolve)); };

for (const kind of ['tab lookup', 'dia_profiles']) test(`rows an earlier mapping covers do not wait for an unrelated slow mutation: ${kind}`, async () => {
  const f = mapper(), first = f.readMappedState(); f.reads[0].resolve(profileInventory()); await first;
  const raw = f.read({ allowStale: true, reuse: false }); f.reads[1].resolve(profileInventory()); await raw;
  const mutation = f.readMappedState({ mutation: true });
  if (kind === 'tab lookup') assert.equal((await f.tabTarget({ profileName: 'Alpha', tabId: 'p' })).target.targetId, 'alpha-target');
  else assertProfileMappings(await f.readMappedState());
  assert.equal(f.reads.length, 3); f.reads[2].resolve(profileInventory()); await mutation;
});

test('covered rows still wait for the mapping of their own read, not for an outdated one', async () => {
  let pages = profileTargets().map(target => ({ ...target, targetId: `old-${target.targetId}` })), gate;
  const entered = deferred(), f = mapper({ hotMs: 0, targets: async () => { const now = pages; entered.resolve(); await gate; return now; } });
  const first = f.readMappedState(); f.reads[0].resolve(profileInventory()); await first;
  // Dia replaced both pages' targets, which the first mapping cannot know.
  pages = profileTargets(); const hold = deferred(); gate = hold.promise;
  const leader = f.readMappedState(), joining = f.readMappedState(), lookup = f.tabTarget({ profileName: 'Alpha', tabId: 'p' });
  f.reads[1].resolve(profileInventory()); await turns(); hold.resolve();
  for (const state of await Promise.all([leader, joining])) assertProfileMappings(state);
  assert.equal((await lookup).target.targetId, 'alpha-target'); assert.equal(f.reads.length, 2);
});

// Dia replaced both pages' targets after the first mapping, and the server still works on
// a mutation's rows (say it wakes a frozen window) once its native read is done.
async function heldMutation({ rereads = false } = {}) {
  let pages = profileTargets().map(target => ({ ...target, targetId: `old-${target.targetId}` }));
  const hold = deferred(), f = mapper({ targets: async () => pages, wrap: read => async options => {
    const state = await read(options);
    if (options.allowStale) return state;
    await hold.promise; return rereads ? read({ ...options, retry: true }) : state;
  } });
  const first = f.readMappedState(); f.reads[0].resolve(profileInventory()); await first;
  pages = profileTargets();
  const mutation = f.readMappedState({ mutation: true }); f.reads[1].resolve(profileInventory()); await turns();
  return { ...f, hold, mutation };
}

for (const rereads of [false, true]) test(`hot rows of a mutation still on its way to its mapping wait for that mapping (reads again=${rereads})`, async () => {
  const f = await heldMutation({ rereads }); let settled = 0;
  const calls = [f.readMappedState(), f.readMappedState(), f.tabTarget({ profileName: 'Alpha', tabId: 'p' })];
  for (const call of calls) call.finally(() => settled++).catch(() => {});
  await turns(); assert.equal(settled, 0, 'the older mapping does not know the new targets');
  f.hold.resolve(); await turns();
  if (rereads) { assert.equal(f.reads.length, 3); f.reads[2].resolve(profileInventory()); }
  const [one, two, lookup] = await Promise.all(calls);
  for (const state of [one, two]) { assert.equal(state.inventoryShared, true); assertProfileMappings(state); }
  assert.equal(lookup.target.targetId, 'alpha-target'); assertProfileMappings(await f.mutation);
  assert.equal(f.reads.length, rereads ? 3 : 2, 'no read of their own');
});

test('hot rows of a mutation that fails before its mapping are released, not left waiting', async () => {
  const f = await heldMutation(), failure = Error('wake failed'), failed = assert.rejects(f.mutation, error => error === failure);
  const joining = f.readMappedState(); await turns(); assert.equal(f.reads.length, 2); f.hold.reject(failure); await failed;
  // Nothing maps those rows any more, and the older mapping only knows pages that are gone.
  await turns(); assert.equal(f.reads.length, 3); f.reads[2].resolve(profileInventory());
  assertProfileMappings(await joining);
});

// A raw read (dia_tab_focus, prepareNativeTab) maps nothing, and another session's
// mapping of a shared read is not known here. Either leaves hot rows of the same tabs.
for (const by of ['a raw mutation read', "another session's mutation"]) test(`hot rows of ${by} do not hide the pages that replaced the mapped ones`, async () => {
  let pages = profileTargets().map(target => ({ ...target, targetId: `old-${target.targetId}` }));
  const targets = async () => pages, f = mapper({ targets });
  const first = f.readMappedState(); f.reads[0].resolve(profileInventory()); await first;
  pages = profileTargets();
  const other = createMappedStateReader({ inventory: f.read, bindings: new Map(), targets });
  const mutation = by === 'a raw mutation read' ? f.read({ retry: true }) : other.readMappedState({ mutation: true });
  f.reads[1].resolve(profileInventory()); await mutation;
  const listings = [f.readMappedState(), f.readMappedState(), f.readMappedState()]; await turns();
  assert.equal(f.reads.length, 3, 'one fresh proof for all of them'); f.reads[2].resolve(profileInventory());
  for (const state of await Promise.all(listings)) assertProfileMappings(state);
  assertProfileMappings(await f.readMappedState()); assert.equal(f.reads.length, 3);
});

test('hot rows of a raw read cost no read while the mapped pages live, and one when a tab falls asleep', async () => {
  let pages = profileTargets(); const f = mapper({ targets: async () => pages });
  const raw = async () => { const read = f.read({ retry: true }); f.reads.at(-1).resolve(profileInventory()); await read; };
  const first = f.readMappedState(); f.reads[0].resolve(profileInventory()); await first;
  await raw(); assertProfileMappings(await f.readMappedState()); assert.equal(f.reads.length, 2);
  pages = pages.slice(0, 1);
  const asleep = f.readMappedState(); await turns(); assert.equal(f.reads.length, 3); f.reads[2].resolve(profileInventory());
  assert.deepEqual((await asleep).profiles.map(row => row.tabs[0].targetMatches.length), [1, 0]);
  await raw(); await f.readMappedState(); assert.equal(f.reads.length, 4, 'the new mapping knows that it has no page');
});

test('the server passes on whose rows a mutation read: dia_profiles waits for its mapping', async t => {
  const hold = deferred(), read = deferred(), f = coldBridge(t, { wrap: source => async options => {
    const state = await source(options);
    if (inventoryCall.getStore()?.tool === 'dia_tab_activate') { read.resolve(); await hold.promise; }
    return state;
  } });
  t.after(() => hold.resolve());
  assertProfileMappings(await f.run()); f.replaceTargets();
  const mutation = f.run('dia_tab_activate', { profileName: 'Alpha', tabId: 'p' }); await read.promise;
  let settled = false; const listing = f.run().finally(() => { settled = true; });
  await turns(); assert.equal(settled, false); hold.resolve();
  const ids = (await listing).profiles.map(row => row.tabs[0].targetMatches.map(match => match.targetId));
  assert.deepEqual(ids, [['new-alpha-target'], ['new-charlie-target']]); await mutation;
});

test('a cursor page keeps the snapshot its own listing mapped, also when a page has closed since', async () => {
  let pages = profileTargets(); const f = mapper({ hotMs: 0, targets: async () => pages });
  const first = f.readMappedState(); f.reads[0].resolve(profileInventory()); await first;
  pages = pages.slice(0, 1);
  const next = await f.readMappedState({ pageReuseMs: 60_000 });
  assert.equal(next.inventoryShared, true); assert.equal(f.reads.length, 1);
  assert.deepEqual(next.profiles.map(row => row.tabs[0].targetMatches.length), [1, 0]);
});

// Dia put both tabs to sleep: they are listed, but no CDP page has their URL.
for (const sameUrl of [false, true]) for (const shared of [false, true]) test(`lookups of sleeping tabs all report target_not_found (after a listing=${shared}, same URL=${sameUrl})`, async () => {
  const rows = () => { const [window] = profileInventory(); for (const id of ['s1', 's2']) window.profiles[0].tabs.push({ id, url: `https://example.test/${sameUrl ? 's' : id}` }); return [window]; };
  const f = mapper(), first = shared ? f.readMappedState() : f.read(readonly); f.reads[0].resolve(rows()); await first;
  const lookups = ['s1', 's2'].map(tabId => f.tabTarget({ profileName: 'Alpha', tabId }));
  const failed = Promise.all(lookups.map(lookup => assert.rejects(lookup, error => {
    assert.equal(error.errorClass, 'target_not_found'); assert.equal(error.step, 'tab_lookup');
    assert.doesNotMatch(error.message, /provide targetId/); return true;
  })));
  await turns(); assert.equal(f.reads.length, 2, 'one shared proof'); f.reads[1].resolve(rows()); await failed;
  assert.equal(f.reads.length, 2);
});

test('a stale snapshot does not claim that a tab has no page', async () => {
  const rows = profileInventory(); rows[0].profiles[0].tabs.push({ id: 's', url: 'https://example.test/s' });
  let stale = false; const f = createMappedStateReader({ bindings: new Map(), targets: async () => profileTargets(),
    inventory: async () => stale ? { inventory: rows, inventoryStale: true } : { inventory: rows } });
  await f.readMappedState(); stale = true;
  await assert.rejects(f.tabTarget({ profileName: 'Alpha', tabId: 's' }), error => error.errorClass === undefined && /exactly one live CDP page target/.test(error.message));
});

const withClosedTab = () => { const rows = profileInventory(); rows[0].profiles[0].tabs.push({ id: 'closed', url: 'https://example.test/closed' }); return rows; };
// Rows from a raw read that nothing mapped, listing a tab that has closed since: no later
// mapping covers them, so every joiner needs native evidence.
async function unprovedJoiners({ mappers = 5, lookups = ['p', 'e'], ...options } = {}) {
  const f = mapper(options), raw = f.read(readonly); f.reads[0].resolve(withClosedTab()); await raw;
  const controllers = Array.from({ length: mappers }, () => new AbortController());
  const maps = controllers.map(controller => cancellable(controller, () => f.readMappedState()));
  const tabs = lookups.map(tabId => f.tabTarget({ profileName: tabId === 'p' ? 'Alpha' : 'Charlie', tabId }));
  await turns(); return { ...f, controllers, maps, tabs };
}
const assertLookups = async tabs => assert.deepEqual((await Promise.all(tabs)).map(state => state.target.targetId), ['alpha-target', 'charlie-target']);

test('unproved joiners share one proof read instead of reading one after another', async () => {
  const f = await unprovedJoiners(); assert.equal(f.reads.length, 2, 'the raw read and one proof');
  f.reads[1].resolve(profileInventory());
  for (const state of await Promise.all(f.maps)) { assertProfileMappings(state); assert.equal(state.profiles[0].tabs.length, 1); }
  await assertLookups(f.tabs); assert.equal(f.reads.length, 2);
});

for (const cancelled of [0, 1, 2, 3, 4]) test(`cancelling mapper ${cancelled + 1} of 5 leaves the shared proof read to the others`, async () => {
  const f = await unprovedJoiners(), reason = Error('cancelled by client'), rejected = assert.rejects(f.maps[cancelled], error => error === reason);
  f.controllers[cancelled].abort(reason); await rejected; f.reads[1].resolve(profileInventory());
  for (const state of await Promise.all(f.maps.filter((_, index) => index !== cancelled))) assertProfileMappings(state);
  await assertLookups(f.tabs); assert.equal(f.reads.length, 2);
});

test('a proof whose own mapping fails sends each joiner to a read of its own, once', async () => {
  let calls = 0; const failure = Error('CDP unavailable');
  // Three mappers list targets for the unproved rows first; the next one maps the proof.
  const f = await unprovedJoiners({ mappers: 3, lookups: [], targets: async () => { if (++calls === 4) throw failure; return profileTargets(); } });
  const settled = Promise.allSettled(f.maps); assert.equal(f.reads.length, 2);
  f.reads[1].resolve(withClosedTab()); await turns();
  assert.equal(f.reads.length, 4, 'neither waits for the other'); for (const pending of f.reads.slice(2)) pending.resolve(profileInventory());
  const results = await settled; assert.deepEqual(results.filter(result => result.status === 'rejected').map(result => result.reason), [failure]);
  for (const { value } of results.filter(result => result.status === 'fulfilled')) assertProfileMappings(value);
  assert.equal(f.reads.length, 4);
});

test('a shared proof read that times out gives every mapper its stale fallback', async () => {
  const f = await unprovedJoiners({ lookups: [] }); f.reads[1].reject(Error('osascript timed out after 25000ms'));
  for (const state of await Promise.all(f.maps)) { assert.equal(state.inventoryStale, true); assert.equal(state.inventoryTimeout, true); }
  assert.equal(f.reads.length, 2);
});

for (const [name, message, own] of [['times out: once', 'osascript timed out after 25000ms', 1], ['fails otherwise: with its retries', 'Dia scripting: bulk_failed:identity_changed', 2]]) {
  test(`a lookup reads for itself when the shared proof read ${name}`, async () => {
    const f = await unprovedJoiners({ mappers: 1, lookups: ['p'], wait: async () => {} }), error = Error(message);
    f.reads[1].reject(error); await Promise.all(f.maps); await turns(); assert.equal(f.reads.length, 3);
    const failing = own === 1 ? assert.rejects(f.tabs[0], value => value === error) : null;
    f.reads[2].reject(error); await turns(); assert.equal(f.reads.length, 2 + own);
    if (failing) return failing;
    f.reads[3].resolve(profileInventory()); assert.equal((await f.tabs[0]).target.targetId, 'alpha-target');
  });
}

test('a lookup of a profile that stays unmapped shares the proof and reads no more', async () => {
  const f = await unprovedJoiners({ targets: async () => profileTargets().slice(1) });
  const failed = assert.rejects(f.tabs[0], /could not be mapped/);
  f.reads[1].resolve(profileInventory()); await failed; await Promise.all(f.maps);
  assert.equal((await f.tabs[1]).target.targetId, 'charlie-target'); assert.equal(f.reads.length, 2);
});

test('only a proof read in flight takes joiners that need a proof, and none after a window or tab change', async () => {
  const f = mapper(), proof = { ...readonly, reuse: false, joinProof: true };
  const plain = f.read(readonly), first = f.read(proof), second = f.read(proof), own = f.read({ ...readonly, reuse: false });
  assert.equal(f.reads.length, 3); await changesInventory(async () => {});
  const later = f.read(proof); assert.equal(f.reads.length, 4);
  for (const pending of f.reads) pending.resolve(profileInventory());
  assert.deepEqual((await Promise.all([plain, first, second, own, later])).map(result => result.inventoryShared), [false, false, true, false, false]);
});

// Bridges are processes; readers of their own that share one snapshot file stand in for
// them, with the real kernel guard between them.
function peers(t, { now = () => 10_000 } = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-peers-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'inventory-last-good.json'), state = { running: 0, most: 0 };
  const bridge = (options = {}) => {
    const reads = [], logs = [];
    const read = createInventoryReader({ file, hotMs: 0, now, wait: async () => {}, log: line => logs.push(line), read: async () => {
      const pending = deferred(); reads.push(pending);
      state.most = Math.max(state.most, ++state.running);
      try { return await pending.promise; } finally { state.running--; }
    }, ...options });
    return { read, reads, logs };
  };
  return { file, state, bridge };
}
const until = async check => { for (let turn = 0; turn < 2000; turn++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 2)); } assert.fail('condition not reached'); };
const waiting = file => until(() => fs.existsSync(`${file}.read.wanted`));

test('a bridge that waited for another one answers with its snapshot, despite the write throttle', async t => {
  let at = 10_000; const f = peers(t, { now: () => at }), a = f.bridge(), b = f.bridge(), c = f.bridge();
  const earlier = a.read(); await until(() => a.reads.length === 1); a.reads[0].resolve([]); await earlier;
  at = 11_000; const first = a.read({ retry: true }); await until(() => a.reads.length === 2);
  at = 12_000; const joined = [b.read(readonly), b.read(readonly), c.read(readonly)]; await waiting(f.file);
  await new Promise(resolve => setTimeout(resolve, 100));
  at = 13_000; a.reads[1].resolve(inventory);
  assert.equal((await first).inventoryShared, false);
  for (const result of await Promise.all(joined)) {
    assert.deepEqual(result.inventory, inventory); assert.equal(result.inventoryShared, true); assert.equal(result.inventoryStale, false);
    assert.equal(result.readAt, 13_000);
  }
  assert.deepEqual([b.reads.length, c.reads.length, f.state.most], [0, 0, 1]);
  assert.equal(b.read.freshSnapshot(), undefined, 'never a native read of its own');
  assert.deepEqual(loadInventorySnapshot(f.file).inventory, inventory);
});

for (const [name, options, context] of [...freshCases, ['reuse: false', { allowStale: true, reuse: false }, {}]]) {
  test(`${name} waits for another bridge's read but still reads itself`, async t => {
    const f = peers(t), a = f.bridge(), b = f.bridge();
    const first = a.read(); await until(() => a.reads.length === 1);
    const second = inventoryCall.run({ ...context }, () => b.read(options)); await waiting(f.file);
    assert.equal(b.reads.length, 0); a.reads[0].resolve([]); await first;
    await until(() => b.reads.length === 1); b.reads[0].resolve(inventory);
    const result = await second;
    assert.deepEqual(result.inventory, inventory); assert.equal(result.inventoryShared, false); assert.equal(f.state.most, 1);
  });
}

test("a bridge that changed a window does not take another one's read that began before the change", async t => {
  let at = 10_000; const f = peers(t, { now: () => at }), a = f.bridge(), b = f.bridge();
  const first = a.read(); await until(() => a.reads.length === 1);
  await changesInventory(async () => {});
  at = 11_000; const second = b.read(readonly); await waiting(f.file);
  at = 12_000; a.reads[0].resolve([]); await first;
  // It ended after b asked, yet began before: it cannot show the change.
  await until(() => b.reads.length === 1); b.reads[0].resolve(inventory);
  assert.equal((await second).inventoryShared, false);
});

test("a bridge that waited through another one's timeout serves its stale snapshot instead of a second deadline", async t => {
  let at = 10_000; const f = peers(t, { now: () => at }), a = f.bridge(), b = f.bridge();
  const good = b.read(); await until(() => b.reads.length === 1); b.reads[0].resolve(inventory); await good;
  at = 20_000; const failing = a.read(); await until(() => a.reads.length === 1);
  const context = {}, waited = inventoryCall.run(context, () => b.read(readonly)); await waiting(f.file);
  at = 45_000; a.reads[0].reject(new Error('osascript timed out after 25000ms')); await assert.rejects(failing);
  const result = await waited;
  assert.deepEqual([result.inventoryStale, result.inventoryTimeout, result.inventorySiblingCooldown, result.inventoryAgeMs], [true, true, true, 35_000]);
  assert.equal(b.reads.length, 1); assert.equal(context.stale, result, 'the reply says so');
  // A caller that asks despite the cooldown still gets Dia's own answer.
  const asked = b.read({ ...readonly, askDespiteSibling: true }); await until(() => b.reads.length === 2); b.reads[1].resolve([]);
  assert.equal((await asked).inventoryStale, false);
});

test('a caller cancelled while it waits for another bridge leaves the guard free and reads nothing', async t => {
  const f = peers(t), a = f.bridge(), b = f.bridge(), controller = new AbortController();
  const first = a.read(); await until(() => a.reads.length === 1);
  const cancelled = inventoryCall.run({ signal: controller.signal }, () => b.read(readonly)); await waiting(f.file);
  controller.abort(new Error('caller left')); await assert.rejects(cancelled, /caller left/);
  a.reads[0].resolve(inventory); await first;
  const next = b.read(); await until(() => b.reads.length === 1); b.reads[0].resolve(inventory); await next;
});

test("another bridge's snapshot never maps a tab by its cached URL", async t => {
  const f = peers(t), a = f.bridge(), b = f.bridge();
  const rows = url => [{ id: 'w', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: 'tab', title: '', url, loading: false }] }] }];
  const targets = async () => [{ type: 'page', targetId: 'other', browserContextId: 'wrong', url: 'https://moved.test/' }, { type: 'page', targetId: 'own', browserContextId: 'right', url: 'https://now.test/' }];
  const mapped = createMappedStateReader({ inventory: b.read, targets, bindings: new Map(), prune() {} });
  const first = a.read(); await until(() => a.reads.length === 1);
  const mapping = mapped.readMappedState(); await waiting(f.file);
  a.reads[0].resolve(rows('https://moved.test/')); await first;
  await until(() => b.reads.length === 1); b.reads[0].resolve(rows('https://now.test/'));
  const [profile] = (await mapping).profiles;
  assert.equal(profile.browserContextId, 'right'); assert.deepEqual(profile.tabs[0].targetMatches.map(match => match.targetId), ['own']);
});

test('a guard that cannot be had never stops a read', async t => {
  const f = peers(t), blocked = join(f.file, 'not-a-directory'); fs.writeFileSync(f.file, '{', { mode: 0o600 });
  const { read, reads } = f.bridge({ file: join(blocked, 'snapshot.json') });
  const result = read(); await until(() => reads.length === 1); reads[0].resolve(inventory);
  assert.deepEqual((await result).inventory, inventory);
});

// Real time at 1:50 of the real deadlines: 90 s per tool call, 25 s per osascript, a 2 s
// pause before the retry and a 20 s wait for other bridges.
const SCALE = 50, scaled = seconds => seconds * 1000 / SCALE;
const slowDia = { now: Date.now, guardWaitMs: scaled(20), nativeTimeoutMs: scaled(25), wait: () => new Promise(resolve => setTimeout(resolve, scaled(2))) };
const toolCall = (run, context = {}) => {
  const controller = new AbortController(), began = performance.now();
  const timer = setTimeout(() => controller.abort(new Error('tool deadline')), scaled(90));
  return inventoryCall.run({ signal: controller.signal, deadlineAt: Date.now() + scaled(90), readGuardWait: {}, ...context }, run)
    .then(value => ({ value }), error => ({ error })).then(result => ({ ...result, tookMs: performance.now() - began })).finally(() => clearTimeout(timer));
};
const heldGuard = async (t, file) => {
  fs.mkdirSync(join(file, '..'), { recursive: true });
  const fd = await acquireKernelGuard(`${file}.read.guard`); t.after(() => fs.closeSync(fd));
};

for (const options of [{ retry: true }, readonly]) test(`a holder that never lets go of the read guard only delays another bridge: ${JSON.stringify(options)}`, async t => {
  const f = peers(t); await heldGuard(t, f.file); let reads = 0;
  const { read } = f.bridge({ ...slowDia, read: async () => { reads++; return inventory; } });
  const { value, error, tookMs } = await toolCall(() => read(options));
  assert.equal(error, undefined); assert.deepEqual(value.inventory, inventory); assert.equal(value.inventoryShared, false); assert.equal(reads, 1);
  assert.ok(tookMs >= scaled(20) * 0.9, 'it waited its turn first'); assert.ok(tookMs < scaled(60), `${tookMs}`);
});

test('all reads of one call share one wait; a call without its own record shares it among its attempts', async t => {
  const f = peers(t); await heldGuard(t, f.file); const waits = [];
  const acquireGuard = (file, options) => { if (options.wait) waits.push(options.timeoutMs); return acquireKernelGuard(file, options); };
  let fail = 0; const { read } = f.bridge({ ...slowDia, acquireGuard, read: async () => { if (fail-- > 0) throw new Error('osascript timed out after 25000ms'); return inventory; } });
  await toolCall(async () => { await read({ retry: true }); await read({ retry: true }); await read(readonly); });
  assert.equal(waits.length, 1); assert.equal(waits[0], scaled(20));
  fail = 1; await inventoryCall.run({}, () => read({ retry: true })); assert.equal(waits.length, 2, 'the retry does not queue again');
});

test('the wait leaves room for the reads that a call still has before its deadline', async t => {
  const f = peers(t); await heldGuard(t, f.file); const waits = [];
  const { read } = f.bridge({ ...slowDia, acquireGuard: (file, options) => { if (options.wait) waits.push(options.timeoutMs); return acquireKernelGuard(file, options); }, read: async () => inventory });
  const from = seconds => ({ deadlineAt: Date.now() + scaled(seconds) });
  await toolCall(() => read({ retry: true }), from(62)); assert.ok(waits[0] > 0 && waits[0] <= scaled(62 - 57.5), `${waits[0]}`);
  await toolCall(() => read({ retry: true }), from(55)); await toolCall(() => read(readonly), from(28)); await toolCall(() => read(), from(-1));
  assert.equal(waits.length, 1, 'no time left: read at once');
});

test('five bridges on a hung Dia each report its timeout before their tool deadline', async t => {
  const f = peers(t); let reads = 0;
  const read = async () => { reads++; await new Promise(resolve => setTimeout(resolve, scaled(25))); throw new Error('osascript timed out after 25000ms'); };
  const results = await Promise.all(Array.from({ length: 5 }, () => { const bridge = f.bridge({ ...slowDia, read }); return toolCall(() => bridge.read({ retry: true })); }));
  for (const { error, tookMs } of results) { assert.match(error?.message || '', /osascript timed out/); assert.ok(tookMs < scaled(90), `${tookMs}`); }
  assert.equal(reads, 10, 'one read and one retry each');
});

// The clock is the test's own, so these run at the real durations.
for (const [name, { seconds, left, reads }] of Object.entries({
  'two slow failures leave no room for a third read': { seconds: [24, 24, 24], left: 70, reads: 2 },
  'two shorter ones do': { seconds: [15, 15, 15], left: 70, reads: 3 },
  'quick failures keep every try late in a call': { seconds: [1, 1, 1], left: 10, reads: 3 },
  'one slow failure late in a call is not tried again': { seconds: [24, 24, 24], left: 50, reads: 1 },
  'a call without a deadline keeps every try': { seconds: [24, 24, 24], left: null, reads: 3 }
})) test(`identity_changed retries stop when a read as slow would pass the deadline: ${name}`, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const logs = [], errors = []; let count = 0;
  const read = createInventoryReader({ file: null, hotMs: 0, log: row => logs.push(row), wait: async ms => t.mock.timers.tick(ms), read: async () => {
    t.mock.timers.tick(seconds[count++] * 1000);
    errors.push(new Error('Dia scripting: bulk_failed:identity_changed')); throw errors.at(-1);
  } });
  const deadlineAt = left === null ? undefined : Date.now() + left * 1000;
  await inventoryCall.run({ deadlineAt }, () => assert.rejects(read({ retry: true }), error => error === errors[0]));
  assert.equal(count, reads); if (deadlineAt) assert.ok(Date.now() < deadlineAt, 'it answers before the deadline');
  assert.deepEqual(logs.map(row => [row.event, row.recovered, row.recovery]), [...Array(reads - 1).fill(['script_error', false, 'retry']), ['script_error', false, undefined]], 'each failure is logged once');
});

for (const failure of ['exits 75', 'exits 1', 'returns null']) test(`a waiting read guard whose helper ${failure} neither stops nor crashes the reader`, async t => {
  const f = peers(t), helper = join(f.file, '..', 'helper.sh'); let calls = 0;
  fs.writeFileSync(helper, `#!/bin/sh\nexit ${failure === 'exits 1' ? 1 : 75}\n`, { mode: 0o755 });
  const acquireGuard = async (file, options) => {
    calls++;
    if (!options.wait || failure === 'returns null') return null;
    return acquireKernelGuard(file, { ...options, perl: helper });
  };
  const { read } = f.bridge({ acquireGuard, read: async () => inventory });
  for (const options of [{ retry: true }, readonly]) assert.deepEqual((await read(options)).inventory, inventory);
  assert.equal(calls, 4);
  // The guard is released a turn after the read: a bad release would throw here, uncaught.
  for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve));
});
