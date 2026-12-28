import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireKernelGuard, acquireSweepLock, createWindowSweeper, devMaintenanceDisabled } from '../src/window-sweep.js';
import * as windows from '../src/windows.js';
import { publishSessions } from '../src/session-owner.js';
import { createBridge } from '../src/server.js';
import { keepOpenOrphanReport } from '../src/log-report.js';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { runOsascript, execFileAsync } from '../src/dia.js';
import { safeLine, logContext } from '../src/toollog.js';
import { createWindowPhases } from '../src/window-phases.js';
import { inventoryCall } from '../src/inventory-context.js';

const now = Date.parse('2026-11-16T12:00:00Z');
const createdAt = new Date(now - 3_600_000).toISOString();
const seed = 'about:blank#dia-agent-window-11111111';
const page = (id, url = 'https://private.test/path?secret=hidden') => ({ id, name: 'private title', profiles: [{ name: 'Alpha', tabs: [{ id: `${id}-tab`, url }] }] });
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-sweep-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = { dir, inventory: [page('user')], closed: [], logs: [], at: now, reads: 0,
    readRegistry: () => windows.readRegistry(dir),
    register: (id, args) => windows.registerWindow(id, { createdAt, ...args, dir }),
    unregister: id => windows.unregisterWindow(id, dir),
    unregisterPending: seed => windows.unregisterPendingWindow(seed, dir),
    retain: (id, entry) => windows.retainConflictedWindow(id, entry, dir),
    pending: args => windows.registerPendingWindow(seed, { createdAt, profileName: 'Alpha', pid: 99, ...args, dir }) };
  f.registerIfAbsent = (id, args) => windows.registerWindowIfAbsent(id, { ...args, dir });
  f.options = { dir, snapshotFile: join(dir, 'inventory-last-good.json'), now: () => f.at, alive: pid => pid === process.pid || pid === 1,
    readRegistry: f.readRegistry, register: f.register, registerIfAbsent: f.registerIfAbsent, retain: f.retain, unregister: f.unregister, unregisterPending: f.unregisterPending,
    readInventory: async () => { f.reads++; return { inventory: f.inventory }; }, targets: async () => [],
    close: async id => { f.closed.push(id); f.inventory = f.inventory.filter(window => window.id !== id); },
    closeTarget: async () => assert.fail('unexpected seed close'), sweepAgentWindows: windows.sweepAgentWindows,
    // These cases sweep a dead PID's window at once; the reconnect grace has its own tests.
    pidGraceMs: 0, logger: input => f.logs.push(safeLine(input)) };
  f.make = options => createWindowSweeper({ ...f.options, ...options });
  return f;
}

for (const scenario of ['unchanged', 'closed', 'registered', 'registration refused', 'unregistered', 'pending removed', 'registered then failed', 'caught failure', 'lock unavailable']) {
  test(`create sweep metadata records successful mutations: ${scenario}`, async t => {
    const f = fixture(t);
    const phases = createWindowPhases('dia_window_create');
    const sweep = f.make({ sweepAgentWindows: async ({ close, register, unregister, unregisterPending, onClosed, onFailure }) => {
      if (scenario === 'closed') { await close('orphan'); onClosed('orphan'); return ['orphan']; }
      if (scenario.startsWith('registered')) register('recovered', { profileName: 'Alpha' });
      if (scenario === 'unregistered') unregister('absent');
      if (scenario === 'pending removed') unregisterPending(seed);
      if (scenario === 'registration refused') assert.equal(register('recovered', {}), null);
      if (scenario === 'registered then failed') throw Error('later sweep step failed');
      if (scenario === 'caught failure') onFailure(Error('failed close response'));
      return [];
    }, ...(scenario === 'registration refused' ? { register: () => null } : {}), ...(scenario === 'lock unavailable' ? { acquire: async () => null } : {}) });
    const result = await logContext.run({ windowPhases: phases }, () => sweep.prepareCreate({ inventory: f.inventory }));
    const changed = ['closed', 'registered', 'registered then failed', 'unregistered', 'pending removed'].includes(scenario);
    assert.equal(result.changed, changed);
    assert.equal(result.complete, !['registered then failed', 'caught failure', 'lock unavailable'].includes(scenario));
    assert.equal(phases.snapshot().sweepChanged, changed);
    await sweep.stop();
  });
}

for (const shape of ['same reference', 'equal clone', 'omitted window', 'omitted tab', 'changed URL']) {
  test(`coalesced create validates its own inventory baseline: ${shape}`, async t => {
    const f = fixture(t);
    f.inventory.push(page('existing'));
    let entered, release;
    const reached = new Promise(resolve => entered = resolve), gate = new Promise(resolve => release = resolve);
    const sweeper = f.make({ resourceSample: async () => { entered(); await gate; return { emitted: false }; } });
    const timer = sweeper.run('timer');
    await reached;
    const inventory = shape === 'same reference' ? f.inventory : structuredClone(f.inventory);
    if (shape === 'omitted window') inventory.pop();
    if (shape === 'omitted tab') inventory[1].profiles[0].tabs = [];
    if (shape === 'changed URL') inventory[1].profiles[0].tabs[0].url = 'https://changed.test/';
    const create = sweeper.prepareCreate({ inventory });
    release();
    const result = await create;
    await timer;
    assert.equal(result.changed, false);
    assert.equal(result.complete, true);
    assert.equal(result.inventoryRefreshed, !['same reference', 'equal clone'].includes(shape));
    await sweeper.stop();
  });
}

test('confirmation inventory prevents reuse of the earlier create baseline without reporting a mutation', async t => {
  const f = fixture(t);
  const initial = [...f.inventory];
  f.inventory.push(page('omitted'));
  f.register('omitted', { pid: 1 });
  const sweeper = f.make();
  const result = await sweeper.prepareCreate({ inventory: initial });
  assert.equal(f.reads, 1);
  assert.equal(result.changed, false);
  assert.equal(result.complete, true);
  assert.equal(result.inventoryRefreshed, true);
  await sweeper.stop();
});

for (const phase of ['resource capture', 'guard release']) for (const cancel of ['stop', 'deadline']) {
  test(`coalesced create cannot reuse a sweep cancelled during ${phase}: ${cancel}`, async t => {
    const f = fixture(t);
    let entered, release;
    const reached = new Promise(resolve => entered = resolve), gate = new Promise(resolve => release = resolve);
    const held = async () => { entered(); await gate; return { emitted: false }; };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const sweeper = f.make({ acquire: async () => ({ assertLeader() {}, release: phase === 'guard release' ? held : async () => {} }),
      resourceSample: phase === 'resource capture' ? held : undefined });
    const timer = sweeper.run('timer', { inventory: f.inventory });
    await reached;
    const create = sweeper.prepareCreate({ inventory: f.inventory });
    if (cancel === 'stop') sweeper.stop();
    else t.mock.timers.tick(90_001);
    release();
    const result = await create;
    await timer;
    assert.equal(result.changed, false);
    assert.equal(result.complete, false);
    await sweeper.stop();
  });
}

for (const early of [true, false]) test(`coalesced create observes sweep registration, mutation before join=${early}`, async t => {
  const f = fixture(t), phases = createWindowPhases('dia_window_create');
  let entered, release;
  const reached = new Promise(resolve => entered = resolve);
  const gate = new Promise(resolve => release = resolve);
  const sweep = f.make({ sweepAgentWindows: async ({ register }) => {
    if (early) register('recovered', { profileName: 'Alpha' });
    entered(); await gate;
    if (!early) register('recovered', { profileName: 'Alpha' });
    return [];
  } });
  const startup = sweep.run('startup', { inventory: f.inventory });
  await reached;
  const create = logContext.run({ windowPhases: phases }, () => sweep.prepareCreate({ inventory: f.inventory }));
  release(); const [, result] = await Promise.all([startup, create]);
  assert.equal(result.changed, true); assert.equal(result.complete, true);
  assert.equal(phases.snapshot().sweepChanged, true);
  await sweep.stop();
});

for (const [otherTab, outcome] of [
  [true, 'ok'], [false, 'ok'], [true, 'undefined'], [true, 'refused'], [true, 'throws'], [true, 'inventory failure']
]) test(`create sweep seed-close metadata: otherTab=${otherTab}, outcome=${outcome}`, async t => {
  const f = fixture(t), phases = createWindowPhases('dia_window_create');
  const recovered = page('recovered', seed);
  if (otherTab) recovered.profiles[0].tabs.push({ id: 'kept-tab', url: 'https://kept.test/' });
  f.inventory.push(recovered);
  const owner = f.register('recovered', { pid: 99, recoveredFromPending: true, seed, seedTargetId: 'seed-target' });
  let closeAttempts = 0, closedTargets = 0;
  const sweep = f.make({
    targets: async () => recovered.profiles[0].tabs.map(tab => ({ targetId: tab.url === seed ? 'seed-target' : 'kept-target', url: tab.url })),
    closeTarget: async id => {
      assert.equal(id, 'seed-target'); closeAttempts++;
      if (outcome === 'throws') throw Error('seed close failed');
      if (outcome === 'refused') return { success: false };
      closedTargets++;
      recovered.profiles[0].tabs = recovered.profiles[0].tabs.filter(tab => tab.url !== seed);
      if (!otherTab) f.inventory = f.inventory.filter(window => window !== recovered);
      return outcome === 'undefined' ? undefined : { success: true };
    },
    readInventory: async () => {
      if (outcome === 'inventory failure') throw Error('confirmation failed');
      return { inventory: f.inventory };
    }
  });
  const closed = await logContext.run({ windowPhases: phases }, () => sweep.run('create', { inventory: f.inventory }));
  const changed = !['refused', 'throws'].includes(outcome);
  assert.equal(closeAttempts, 1);
  assert.equal(closedTargets, changed ? 1 : 0);
  assert.equal(recovered.profiles[0].tabs.length, (otherTab ? 1 : 0) + (changed ? 0 : 1));
  assert.equal(phases.snapshot().sweepChanged, changed);
  assert.deepEqual(f.closed, [], 'seed cleanup must not send a native window close');
  assert.deepEqual(closed, otherTab ? [] : ['recovered']);
  if (otherTab) assert.deepEqual(f.readRegistry(), [owner], 'keep the surviving page ownership without another registration');
  await sweep.stop();
});

test('sweep close details include only agent windows, ages, and a capped list', async t => {
  const f = fixture(t);
  f.register('live', { pid: 1 }); f.inventory.push(page('live'));
  f.register('keep', { pid: 99, keepOpen: true }); f.inventory.push(page('keep'));
  for (let i = 0; i < 23; i++) {
    f.inventory.push(page(`dead-${i}`));
    const entry = f.register(`dead-${i}`, { pid: 99, profileName: 'Alpha' });
    windows.updateWindowLifecycle(entry, { lastUsedAt: new Date(now - 5000).toISOString() }, f.dir);
  }
  // A legacy entry has no creation timestamp.
  writeFileSync(join(f.dir, 'dead-0.json'), JSON.stringify({ pid: 99, windowId: 'dead-0', profileName: 'Alpha' }));
  await f.make().run('startup');
  const props = f.logs.find(row => row.name === 'windows.sweep').props;
  assert.equal(props.closed, 23); assert.equal(props.closedWindows.length, 20); assert.equal(props.closedWindowsTruncated, 3);
  const legacy = props.closedWindows.find(row => row.windowId === 'dead-0');
  assert.equal(legacy.windowAgeMs, null); assert.equal(legacy.ownerIdleMs, null);
  const row = props.closedWindows.find(row => row.windowId !== 'dead-0');
  assert.deepEqual(row, { windowId: row.windowId, profile: 'Alpha', owner: 'orphaned_agent', keepOpen: false,
    ownerPid: 99, windowAgeMs: 3_600_000, ownerIdleMs: 5000 });
  assert.equal(props.closedWindows.some(row => ['user', 'live', 'keep'].includes(row.windowId)), false);
});

test('sweep details retain the live owner class for an explicit close request', async t => {
  const f = fixture(t); f.inventory.push(page('requested'));
  const entry = f.register('requested', { pid: 1, profileName: 'Kilo' });
  windows.requestWindowClose(entry, f.dir);
  await f.make().run('startup');
  assert.equal(f.logs.find(row => row.name === 'windows.sweep').props.closedWindows[0].owner, 'other_agent');
});

test('sweep details label a dead HTTP session window at the daemon pid as orphaned', async t => {
  const f = fixture(t);
  // The daemon's heartbeat no longer lists session "gone", although its pid is alive.
  publishSessions({ dir: windows.WINDOW_STATE_DIR, pid: process.pid, daemonStartedAt: 'd', sessions: ['live'] });
  t.after(() => rmSync(join(windows.WINDOW_STATE_DIR, 'sessions', `${process.pid}.json`), { force: true }));
  f.inventory.push(page('http-dead'), page('http-live'));
  f.register('http-dead', { pid: process.pid, sessionId: 'gone', daemonStartedAt: 'd', profileName: 'Alpha' });
  f.register('http-live', { pid: process.pid, sessionId: 'live', daemonStartedAt: 'd', profileName: 'Alpha' });
  await f.make().run('startup');
  const props = f.logs.find(row => row.name === 'windows.sweep').props;
  assert.deepEqual(f.closed, ['http-dead']);
  assert.deepEqual(props.closedWindows.map(row => row.owner), ['orphaned_agent']);
});

for (const [shape, value, expected] of [
  ['epoch milliseconds', now - 5000, 5000], ['ISO', new Date(now - 5000).toISOString(), 5000],
  ['epoch zero', 0, now], ['future', now + 5000, 0], ['missing', undefined, null],
  ['null', null, null], ['invalid string', 'invalid', null], ['negative', -1, null]
]) test(`close timestamps: ${shape}`, async t => {
  const f = fixture(t); f.inventory.push(page('dead'));
  writeFileSync(join(f.dir, 'dead.json'), JSON.stringify({ windowId: 'dead', pid: 99, createdAt: value, lastUsedAt: value }));
  await f.make().run('startup');
  const row = f.logs.find(row => row.name === 'windows.sweep').props.closedWindows[0];
  assert.equal(row.windowAgeMs, expected); assert.equal(row.ownerIdleMs, expected);
});

test('Dia-free measurement switch is opt-in for dev and suppresses every maintenance entry point', async t => {
  for (const [env, origin, expected] of [[{}, 'dev', false], [{ DIA_DEV_DISABLE_MAINTENANCE: '0' }, 'dev', false], [{ DIA_DEV_DISABLE_MAINTENANCE: '1' }, 'live', false], [{ DIA_DEV_DISABLE_MAINTENANCE: '1' }, 'unknown', false], [{ DIA_DEV_DISABLE_MAINTENANCE: '1' }, 'dev', true]]) {
    assert.equal(devMaintenanceDisabled(env, origin), expected);
  }
  const previous = process.env.DIA_DEV_DISABLE_MAINTENANCE;
  process.env.DIA_DEV_DISABLE_MAINTENANCE = '1';
  t.after(() => { if (previous === undefined) delete process.env.DIA_DEV_DISABLE_MAINTENANCE; else process.env.DIA_DEV_DISABLE_MAINTENANCE = previous; });
  const sweeper = createWindowSweeper({ origin: 'dev', readInventory: () => assert.fail('inventory called'),
    resourceSample: () => assert.fail('sample called'), acquire: () => assert.fail('leader acquired'),
    schedule: () => assert.fail('timer scheduled') });
  await sweeper.start(); await sweeper.run('startup'); await sweeper.run('timer');
  await sweeper.inventoryRead({ inventory: [], inventoryStale: false }); await sweeper.stop();
});

test('bridge startup sweeps after first successful inventory; protected owners stay and listing has ageMs', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const f = fixture(t), handlers = new Map();
  for (const [id, pid, keepOpen] of [['dead', 99, false], ['keep', 99, true], ['other', 1, false], ['own', process.pid, false]]) {
    f.inventory.push(page(id)); f.register(id, { pid, keepOpen, createdAt: new Date(Date.now() - 3_600_000).toISOString() });
  }
  const bridge = createBridge({ server: { tool: (name, _desc, _schema, fn) => handlers.set(name, fn) },
    readInventory: f.options.readInventory, logger: f.options.logger, sweepOptions: { dir: f.dir, now: f.options.now, alive: f.options.alive },
    resourceOptions: { ps: async () => ({ stdout: '' }), processInfo: undefined },
    windows: { readRegistry: f.readRegistry, registerWindow: f.register, unregisterWindow: f.unregister, unregisterPendingWindow: f.unregisterPending },
    dia: { closeDiaWindow: f.options.close }, cdp: { getBrowserTargets: async () => [] } });
  t.after(() => bridge.closeOwnWindows());
  await bridge.startSweeps();
  assert.deepEqual(f.closed, ['dead']);
  const log = f.logs.filter(line => line.name === 'windows.sweep');
  assert.equal(log.length, 1); assert.equal(log[0].props.trigger, 'startup'); assert.equal(log[0].props.closed, 1);
  assert.equal(log[0].props.keepOpenOrphans, 1); assert.equal(log[0].props.otherAgent, 1); assert.equal(log[0].props.user, 1);
  const ownCreated = Date.parse(f.readRegistry().find(entry => entry.windowId === 'own').createdAt);
  const beforeListing = Date.now();
  const listing = JSON.parse((await handlers.get('dia_windows')({ detail: 'full' })).content[0].text);
  assert.equal(listing.windows.find(window => window.id === 'own').ageMs, 3_600_000);
  assert.equal(listing.windows.find(window => window.id === 'user').ageMs, null);
  // Avoid exercising shutdown's intentionally different live-session cleanup.
  await bridge.closeOwnWindows();
});

test('timer sweeps with a fake clock, unrefs, cancels, and coalesces staggered bridge timers', async t => {
  const f = fixture(t); let tick, cancelled, unrefs = 0;
  const first = f.make({ schedule: (callback, ms) => { assert.equal(ms, 600_000); tick = callback; return { unref: () => unrefs++ }; }, cancel: value => { cancelled = value; } });
  await first.start();
  f.inventory.push(page('dead')); f.register('dead', { pid: 99 }); f.at += 600_000;
  await tick(); assert.deepEqual(f.closed, ['dead']); assert.equal(unrefs, 1);
  const reads = f.reads;
  await f.make().run('timer'); assert.equal(f.reads, reads, 'losing timer skips native inventory');
  first.stop(); assert.ok(cancelled);
});

test('startup and pre-create churn cannot postpone the machine-wide timer', async t => {
  const f = fixture(t), samples = [];
  const options = { resourceSample: async ({ trigger }) => samples.push(trigger) };
  await f.make(options).run('startup');
  for (let minute = 1; minute <= 30; minute++) {
    f.at = now + minute * 60_000;
    await f.make(options).run('startup');
    await f.make(options).run('create');
    for (let bridge = 0; bridge < 3; bridge++) await f.make(options).run('timer');
  }
  assert.equal(samples.filter(trigger => trigger === 'timer').length, 3);
});

test('two sweepers contend and only one closes while the winner awaits native close', async t => {
  const f = fixture(t); f.inventory.push(page('dead')); f.register('dead', { pid: 99 });
  let release, reached;
  const held = new Promise(done => { release = done; }), entered = new Promise(done => { reached = done; });
  const first = f.make({ close: async id => { reached(); await held; await f.options.close(id); } });
  const run = first.run('startup'); await entered;
  assert.deepEqual(await f.make().run('startup'), []); release(); await run;
  assert.deepEqual(f.closed, ['dead']);
});

for (const [name, pid, startedAt] of [['dead pid', 99, now], ['old live pid', 1, now - 120_001]]) test(`stale lock takeover: ${name}`, async t => {
  const f = fixture(t); writeFileSync(join(f.dir, 'sweep.lock'), JSON.stringify({ pid, startedAt }));
  const lock = await acquireSweepLock({ dir: f.dir, now: () => now, alive: f.options.alive });
  assert.ok(lock); lock.assertLeader(); await lock.release(); assert.equal(existsSync(join(f.dir, 'sweep.lock')), false);
});

test('expired active leader cannot be replaced while a dispatched operation may still be running', async t => {
  const f = fixture(t), first = await acquireSweepLock(f.options); f.at += 120_001;
  assert.equal(await acquireSweepLock(f.options), null);
  assert.throws(first.assertLeader);
  await first.release();
  const second = await acquireSweepLock(f.options); assert.ok(second);
  await first.release(); second.assertLeader(); await second.release();
});

for (const candidates of [0, 1, 2]) test(`expired dead pending with ${candidates} ambiguous candidates drops only the record`, async t => {
  const f = fixture(t); f.inventory = Array.from({ length: candidates }, (_, i) => page(`user${i}`));
  f.pending({ seedTargetId: 'gone' });
  assert.ok(windows.classifyWindows(f.inventory, f.readRegistry()).every(window => window.owner === 'unknown'));
  await f.make().run('startup');
  assert.deepEqual(f.closed, []); assert.deepEqual(f.readRegistry(), []);
  assert.ok(windows.classifyWindows(f.inventory, f.readRegistry()).every(window => window.owner === 'user'));
  const expired = f.logs.find(line => line.name === 'windows.pending.expired');
  assert.equal(expired.props.candidateCount, candidates); assert.equal(expired.props.ageMs, 3_600_000);
  assert.equal(expired.props.seedHash.length, 12); assert.equal(expired.props.profile, 'Alpha');
});

for (const keepOpen of [false, true]) test(`expired pending with one proven window becomes an orphan, keepOpen=${keepOpen}`, async t => {
  const f = fixture(t); f.inventory.push(page('known', seed)); f.pending({ keepOpen });
  await f.make().run('startup');
  assert.deepEqual(f.closed, keepOpen ? [] : ['known']);
  assert.equal(f.readRegistry().some(entry => entry.pending), false);
  if (keepOpen) assert.equal(windows.classifyWindows(f.inventory, f.readRegistry(), { alive: () => false }).find(w => w.id === 'known').owner, 'orphaned_agent');
});

for (const args of [{ pid: process.pid }, { createdAt: new Date(now - 1_800_000).toISOString() }, { createdAt: 'invalid' }]) test(`pending record stays protected: ${JSON.stringify(args)}`, async t => {
  const f = fixture(t); f.pending(args); await f.make().run('startup');
  assert.equal(f.readRegistry()[0].pending, true); assert.deepEqual(f.closed, []);
});

test('target resolution failure preserves pending ownership and logs a safe failure', async t => {
  const f = fixture(t); f.pending();
  await f.make({ targets: async () => { throw new Error('private https://secret.test/token'); } }).run('startup');
  assert.equal(f.readRegistry()[0].pending, true);
  const event = f.logs.find(line => line.name === 'windows.sweep'); assert.equal(event.ok, false); assert.ok(event.props.failures.length);
  assert.doesNotMatch(JSON.stringify(f.logs), /secret|private title|token|dia-agent-window-/);
});

test('native sweep failure is logged once with counts, close step and native error code', async t => {
  const f = fixture(t); f.inventory.push(page('dead')); f.register('dead', { pid: 99 });
  await f.make({ close: async () => { throw Object.assign(new Error('title and secret URL'), { errorClass: 'no_such_window' }); } }).run('create');
  const events = f.logs.filter(line => line.name === 'windows.sweep'); assert.equal(events.length, 1);
  assert.equal(events[0].ok, false); assert.deepEqual(events[0].props.failures, ['close_failed']);
  assert.equal(events[0].props.failedStep, 'close_window'); assert.equal(events[0].props.errorCode, 'NO_SUCH_WINDOW');
  assert.equal(events[0].props.closed, 0); assert.equal(f.readRegistry().length, 1);
  assert.doesNotMatch(JSON.stringify(f.logs), /title|secret/);
});

test('startup retries after failed inventory without sweeping stale snapshots', async t => {
  const f = fixture(t); let tick, fail = true;
  const s = f.make({ readInventory: async () => { if (fail) throw new Error('inventory unavailable'); return { inventory: f.inventory }; }, schedule: cb => { tick = cb; return { unref() {} }; }, cancel() {} });
  await s.start(); fail = false; f.at += 600_000; await tick(); s.stop();
  assert.equal(f.logs.filter(line => line.name === 'windows.sweep').length, 2);
  assert.equal(f.logs.at(-1).props.trigger, 'timer'); assert.equal(f.logs.at(-1).ok, true);
});

test('keep-open orphan report excludes live/pending entries and bounds labels', () => {
  const report = keepOpenOrphanReport([{ pid: 99, keepOpen: true, createdAt, label: 'x'.repeat(100) + '\nprivate' },
    { pid: 99, pending: true, keepOpen: true }, { pid: 1, keepOpen: true }], now, pid => pid === 1);
  assert.deepEqual(report, { count: 1, oldestAgeMs: 3_600_000, labels: ['x'.repeat(80)] });
});

for (const [name, patch] of [
  ['preserved recovery', { recoveredFromPending: true, seed, seedTargetId: 'target' }],
  ['keep-open recovery', { recoveredFromPending: true, seed, keepOpen: true }],
  ['another live session', { pid: 1 }],
  ['native close marker', { closing: true, seed }]
]) test(`expiry publication cannot overwrite a concurrent ${name}`, async t => {
  const f = fixture(t); f.inventory = [page('known', 'https://payment.test/challenge')];
  f.pending({ seedTargetId: 'target' });
  await f.make({ targets: async () => [{ targetId: 'target', url: 'https://payment.test/challenge' }],
    registerIfAbsent: (id, args) => {
      // Simulate another process publishing after expiry's final registry read.
      f.register(id, { ...args, ...patch });
      return f.registerIfAbsent(id, args);
    }
  }).run('startup');
  assert.deepEqual(f.closed, []);
  const entry = f.readRegistry().find(entry => !entry.pending);
  for (const [key, value] of Object.entries(patch)) assert.equal(entry[key], value);
});

test('stop aborts blocked startup and prevents mutations after inventory completes', async t => {
  const f = fixture(t); f.inventory.push(page('dead')); f.register('dead', { pid: 99 });
  let release, entered;
  const held = new Promise(done => { release = done; }), reached = new Promise(done => { entered = done; });
  const sweeper = f.make({ readInventory: async () => { entered(); await held; return { inventory: f.inventory }; } });
  const running = sweeper.start(); await reached;
  await sweeper.stop(); release(); await running;
  assert.deepEqual(f.closed, []); assert.equal(f.readRegistry().length, 1);
  assert.deepEqual(await sweeper.run('timer'), []);
});

test('stop during pending resolution cannot publish or expire after the target read returns', async t => {
  const f = fixture(t); f.pending(); let release, entered;
  const held = new Promise(done => { release = done; }), reached = new Promise(done => { entered = done; });
  const sweeper = f.make({ targets: async () => { entered(); await held; return []; } });
  const running = sweeper.start(); await reached;
  await sweeper.stop(); release(); await running;
  assert.equal(f.readRegistry()[0].pending, true); assert.deepEqual(f.closed, []);
});

for (const [firstKeep, secondKeep, samePid] of [
  [false, true, false], [true, false, false], [false, false, false], [true, true, false], [false, true, true]
]) test(`conflicting expired seeds never grant window cleanup: keepOpen=${firstKeep}/${secondKeep}, samePid=${samePid}`, async t => {
  const f = fixture(t), secondSeed = 'about:blank#dia-agent-window-22222222';
  const window = page('conflict', seed);
  window.profiles[0].tabs.push({ id: 'second-tab', url: secondSeed });
  f.inventory = [window]; f.pending({ keepOpen: firstKeep });
  windows.registerPendingWindow(secondSeed, { pid: samePid ? 99 : 98, keepOpen: secondKeep, profileName: 'Alpha', createdAt, dir: f.dir });
  await f.make().run('startup');
  assert.deepEqual(f.closed, []);
  assert.deepEqual(f.readRegistry(), [], 'both dead records expire without publishing either claim');
  assert.equal(windows.classifyWindows(f.inventory, f.readRegistry())[0].owner, 'user');
});

test('stop drains a dispatched native close before returning or releasing leadership', async t => {
  const f = fixture(t); f.inventory.push(page('dead')); f.register('dead', { pid: 99 });
  let release, entered, stopped = false;
  const held = new Promise(done => { release = done; }), reached = new Promise(done => { entered = done; });
  const sweeper = f.make({ close: async id => { entered(); await held; await f.options.close(id); } });
  const running = sweeper.start(); await reached;
  const stopping = sweeper.stop().then(() => { stopped = true; });
  const second = await acquireSweepLock(f.options);
  assert.equal(second, null); assert.equal(stopped, false);
  release(); await stopping; await running;
  assert.equal(stopped, true); assert.deepEqual(f.closed, ['dead']);
  assert.equal(f.logs.find(line => line.name === 'windows.sweep').props.closed, 1);
  const next = await acquireSweepLock(f.options); assert.ok(next); await next.release();
});

test('stop drains real closeTarget HTTP response before a successor can sweep', async t => {
  const f = fixture(t); let response, entered, stopped = false;
  const reached = new Promise(done => { entered = done; });
  const server = createServer((request, reply) => { assert.equal(request.url, '/json/close/test-seed'); response = reply; entered(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const previous = process.env.DIA_CDP_ENDPOINT;
  process.env.DIA_CDP_ENDPOINT = `http://127.0.0.1:${server.address().port}`;
  const { closeTarget } = await import(`../src/cdp.js?sweep-drain=${server.address().port}`);
  if (previous === undefined) delete process.env.DIA_CDP_ENDPOINT; else process.env.DIA_CDP_ENDPOINT = previous;
  f.inventory = [page('seed', seed)];
  f.register('seed', { pid: 99, recoveredFromPending: true, seed, seedTargetId: 'test-seed' });
  const sweeper = f.make({ targets: async () => [{ targetId: 'test-seed', url: seed }], closeTarget });
  const running = sweeper.start(); await reached;
  const phases = createWindowPhases('dia_window_create');
  const coalesced = logContext.run({ windowPhases: phases }, () => sweeper.run('create'));
  assert.equal(phases.snapshot().sweepChanged, false);
  const stopping = sweeper.stop().then(() => { stopped = true; });
  assert.equal(await acquireSweepLock(f.options), null); assert.equal(stopped, false);
  response.end('closed'); await stopping; await Promise.all([running, coalesced]);
  assert.equal(phases.snapshot().sweepChanged, true);
  const next = await acquireSweepLock(f.options); assert.ok(next); await next.release();
});

test('native outer deadline retains leadership until the underlying child promise settles', async t => {
  const f = fixture(t); let release, entered, stopped = false;
  const held = new Promise(done => { release = done; }), reached = new Promise(done => { entered = done; });
  f.inventory.push(page('dead')); f.register('dead', { pid: 99 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sweeper = f.make({ close: () => runOsascript(['test'], 1024, 1, 'close', async () => { entered(); await held; return { stdout: '', stderr: '' }; }) });
  const running = sweeper.start(); await reached;
  t.mock.timers.tick(1001);
  const stopping = sweeper.stop().then(() => { stopped = true; });
  assert.equal(await acquireSweepLock(f.options), null); assert.equal(stopped, false);
  release(); await stopping; await running;
  const next = await acquireSweepLock(f.options); assert.ok(next); await next.release();
});

for (const [pendingKeep, ownerKeep, ownerAlive, sameCreation = false] of [
  [true, false, false], [false, false, false], [false, true, false], [true, false, true], [true, false, false, true]
]) test(`conflicting resolved ownership stays retained after expiry: pendingKeep=${pendingKeep}, ownerKeep=${ownerKeep}, live=${ownerAlive}, sameCreation=${sameCreation}`, async t => {
  const f = fixture(t); f.inventory = [page('conflict', seed)];
  f.register('conflict', { pid: ownerAlive ? 1 : sameCreation ? 99 : 98, keepOpen: ownerKeep });
  f.pending({ keepOpen: pendingKeep });
  assert.equal(windows.classifyWindows(f.inventory, f.readRegistry(), { alive: f.options.alive })[0].owner, sameCreation ? 'orphaned_agent' : 'unknown');
  await f.make().run('startup');
  assert.deepEqual(f.closed, []);
  assert.equal(f.readRegistry().some(entry => entry.pending), false);
  assert.equal(f.readRegistry().find(entry => entry.windowId === 'conflict').keepOpen, true);
  // A later owner write and a fresh bridge must not erase conflict retention.
  f.register('conflict', { pid: 98, keepOpen: false });
  await f.make().run('startup'); assert.deepEqual(f.closed, []);
  f.unregister('conflict'); assert.deepEqual(f.readRegistry(), []);
});

for (const keepOpen of [false, true]) test(`expiry retains existing ownership under multiple matching windows, keepOpen=${keepOpen}`, async t => {
  const f = fixture(t); f.inventory = [page('first', seed), page('second', seed)];
  f.register('first', { pid: 98 }); f.register('second', { pid: 97 });
  f.pending({ keepOpen });
  assert.ok(windows.classifyWindows(f.inventory, f.readRegistry()).every(window => window.owner === 'unknown'));
  await f.make().run('startup');
  assert.deepEqual(f.closed, []);
  assert.ok(f.readRegistry().every(entry => !entry.pending && entry.keepOpen));
  await f.make().run('startup'); assert.deepEqual(f.closed, []);
});

test('native AbortError retains leadership until the actual child close event', async t => {
  const f = fixture(t); let child, entered, stopped = false;
  const reached = new Promise(done => { entered = done; });
  f.inventory.push(page('dead')); f.register('dead', { pid: 99 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const execute = (_file, _args, options) => {
    // Delay OS exit after abort to make execFile's promise/close-event gap
    // deterministic. This is our own captured child, never an app process.
    const pending = execFileAsync(process.execPath, ['-e', "process.stdout.write('ready'); process.stdin.resume();"],
      { ...options, timeout: 0, killSignal: 'SIGSTOP' });
    child = pending.child;
    child.stdout.once('data', entered);
    return pending;
  };
  t.after(() => { if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const sweeper = f.make({ close: () => runOsascript(['test'], 1024, 1, 'close', execute) });
  const running = sweeper.start(); await reached;
  const closed = new Promise(resolve => child.once('close', resolve));
  t.mock.timers.tick(1001);
  const stopping = sweeper.stop().then(() => { stopped = true; });
  assert.equal(await acquireSweepLock(f.options), null);
  assert.equal(child.kill(0), true); assert.equal(stopped, false);
  child.kill('SIGKILL'); await closed; await stopping; await running;
  const next = await acquireSweepLock(f.options); assert.ok(next); await next.release();
});

test('a native wrapper failure aborts the pass before dispatching another close', { timeout: 10_000 }, async t => {
  const f = fixture(t); let child, entered, finished, attempts = 0;
  const reached = new Promise(resolve => { entered = resolve; });
  const passEnded = new Promise(resolve => { finished = resolve; });
  for (const id of ['first', 'second']) { f.inventory.push(page(id)); f.register(id, { pid: 99 }); }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const execute = (_file, _args, options) => {
    if (++attempts > 1) throw new Error('Dispatched another close before the first child exited');
    const pending = execFileAsync(process.execPath, ['-e', "process.stdout.write('ready');process.stdin.resume();"],
      { ...options, timeout: 0, killSignal: 'SIGSTOP' });
    child = pending.child; child.stdout.once('data', entered); return pending;
  };
  t.after(() => { if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const sweeper = f.make({ close: () => runOsascript(['test'], 1024, 1, 'close', execute),
    sweepAgentWindows: async options => { try { return await windows.sweepAgentWindows(options); } finally { finished(); } } });
  const running = sweeper.start(); await reached;
  const exited = new Promise(resolve => child.once('close', resolve));
  t.mock.timers.tick(1001); await passEnded;
  assert.equal(attempts, 1); assert.equal(child.kill(0), true);
  assert.equal(await acquireSweepLock(f.options), null);
  child.kill('SIGKILL'); await exited; await running; await sweeper.stop();
  assert.equal(f.logs.filter(line => line.name === 'windows.sweep').length, 1);
  assert.equal(f.logs.find(line => line.name === 'windows.sweep').ok, false);
});

const protectedClaims = [
  ['keep-open same creation', { keepOpen: true }],
  ['another live session', { pid: 1 }],
  ['another dead session', { pid: 100 }],
  ['different creation', { createdAt }],
  ['different recovered seed', { recoveredFromPending: true, seed: 'about:blank#dia-agent-window-other' }]
];
for (const ageMs of [600_000, 1_800_000]) for (const navigated of [false, true]) for (const [claim, overrides] of protectedClaims) {
  test(`young pending preserves ${claim}: age=${ageMs}, navigated=${navigated}`, async t => {
    const f = fixture(t), pendingCreatedAt = new Date(now - ageMs).toISOString();
    const url = navigated ? 'https://private.test/recovered' : seed;
    f.inventory = [page('protected', url)];
    f.pending({ createdAt: pendingCreatedAt, seedTargetId: 'target' });
    const owner = f.register('protected', { pid: 99, createdAt: pendingCreatedAt, ...overrides });
    const targets = async () => [{ targetId: 'target', url }];
    const sweeper = f.make({ targets });
    await sweeper.run('startup'); await sweeper.run('create'); await sweeper.stop();
    assert.deepEqual(f.closed, []);
    assert.deepEqual(f.readRegistry().find(entry => !entry.pending), owner);
    assert.equal(f.readRegistry().filter(entry => entry.pending).length, 1);
    if (overrides.keepOpen) assert.equal(windows.classifyWindows(f.inventory, f.readRegistry(), { alive: f.options.alive })[0].keepOpen, true);
    assert.deepEqual(f.logs.flatMap(line => line.props?.failures || []), []);
  });
}

for (const navigated of [false, true]) for (const [claim, overrides] of protectedClaims.slice(0, 3)) {
  test(`young pending atomic publication preserves concurrent ${claim}, navigated=${navigated}`, async t => {
    const f = fixture(t), createdAt = new Date(now - 600_000).toISOString();
    const url = navigated ? 'https://private.test/recovered' : seed;
    f.inventory = [page('protected', url)]; f.pending({ createdAt, seedTargetId: 'target' });
    let winner, attempts = 0;
    await f.make({ targets: async () => [{ targetId: 'target', url }], registerIfAbsent: (id, entry) => {
      attempts++; winner = f.register(id, { ...entry, ...overrides }); return f.registerIfAbsent(id, entry);
    } }).run('startup');
    assert.equal(attempts, 1); assert.deepEqual(f.closed, []);
    assert.deepEqual(f.readRegistry().find(entry => !entry.pending), winner);
    assert.equal(f.readRegistry().filter(entry => entry.pending).length, 1);
  });
}

for (const navigated of [false, true]) test(`young competing pending claims grant no cleanup, navigated=${navigated}`, async t => {
  const f = fixture(t), createdAt = new Date(now - 600_000).toISOString();
  const otherSeed = 'about:blank#dia-agent-window-other';
  f.pending({ createdAt, seedTargetId: 'first' });
  windows.registerPendingWindow(otherSeed, { pid: 100, createdAt, profileName: 'Alpha', keepOpen: true, seedTargetId: 'second', dir: f.dir });
  const firstUrl = navigated ? 'https://private.test/first' : seed;
  const secondUrl = navigated ? 'https://private.test/second' : otherSeed;
  f.inventory = [page('shared', firstUrl)]; f.inventory[0].profiles[0].tabs.push({ id: 'second', url: secondUrl });
  await f.make({ targets: async () => [{ targetId: 'first', url: firstUrl }, { targetId: 'second', url: secondUrl }] }).run('startup');
  assert.deepEqual(f.closed, []); assert.equal(f.readRegistry().length, 2);
  assert.ok(f.readRegistry().every(entry => entry.pending));
});

for (const transfer of [false, true]) test(`duplicate recovery marker preserves concurrent ${transfer ? 'owner transfer' : 'keep-open change'}`, t => {
  const f = fixture(t), createdAt = new Date(now - 600_000).toISOString();
  f.register('protected', { pid: 99, createdAt });
  const winner = f.register('protected', { pid: transfer ? 1 : 99, createdAt, keepOpen: !transfer });
  f.register('protected', { pid: 99, createdAt, seed, recoveredFromPending: true, preserveOwner: true });
  const owner = f.readRegistry()[0];
  assert.equal(owner.pid, winner.pid); assert.equal(owner.keepOpen, winner.keepOpen);
  assert.equal(owner.recoveredFromPending, transfer ? undefined : true);
  f.unregister('protected'); assert.deepEqual(f.readRegistry(), []);
});

for (const [claim, overrides] of protectedClaims) test(`pending resolver preserves ${claim} before expiry`, async t => {
  const f = fixture(t), createdAt = new Date(now - 600_000).toISOString();
  f.inventory = [page('protected', seed)]; f.pending({ createdAt, seedTargetId: 'target' });
  const owner = f.register('protected', { pid: 99, createdAt, ...overrides });
  await windows.resolvePendingWindows(f.inventory, f.readRegistry(), { register: f.register,
    refreshRegistry: f.readRegistry, unregisterPending: f.unregisterPending, ownerAlive: f.options.alive });
  assert.deepEqual(f.readRegistry().find(entry => !entry.pending), owner);
  assert.equal(f.readRegistry().filter(entry => entry.pending).length, 1);
});

test('pending resolver atomic publication preserves a concurrent live owner', async t => {
  const f = fixture(t), createdAt = new Date(now - 600_000).toISOString();
  f.inventory = [page('protected', seed)]; f.pending({ createdAt, seedTargetId: 'target' });
  let winner;
  await windows.resolvePendingWindows(f.inventory, f.readRegistry(), { register: f.register,
    registerIfAbsent: (id, entry) => { winner = f.register(id, { ...entry, pid: 1 }); return f.registerIfAbsent(id, entry); },
    refreshRegistry: f.readRegistry, unregisterPending: f.unregisterPending, ownerAlive: f.options.alive });
  assert.deepEqual(f.readRegistry().find(entry => !entry.pending), winner);
  assert.equal(f.readRegistry().filter(entry => entry.pending).length, 1);
});

for (const ageMs of [600_000, 1_800_000]) for (const navigated of [false, true]) test(`pending keep-open claim survives conflicting ordinary owner: age=${ageMs}, navigated=${navigated}`, async t => {
  const f = fixture(t), createdAt = new Date(now - ageMs).toISOString();
  const url = navigated ? 'https://private.test/recovered' : seed;
  f.inventory = [page('protected', url)]; f.pending({ createdAt, keepOpen: true, seedTargetId: 'target' });
  const owner = f.register('protected', { pid: 99, createdAt });
  const sweeper = f.make({ targets: async () => [{ targetId: 'target', url }] });
  await sweeper.run('startup'); await sweeper.run('create'); await sweeper.stop();
  assert.deepEqual(f.closed, []);
  assert.deepEqual(f.readRegistry().find(entry => !entry.pending), owner);
  assert.equal(f.readRegistry().filter(entry => entry.pending && entry.keepOpen).length, 1);
});

test('pending resolver recovery marker retains keep-open when owner changes before publication', async t => {
  const f = fixture(t), createdAt = new Date(now - 600_000).toISOString();
  f.inventory = [page('protected', seed)]; f.pending({ createdAt, keepOpen: true, seedTargetId: 'target' });
  f.register('protected', { pid: 99, createdAt, keepOpen: true });
  await windows.resolvePendingWindows(f.inventory, f.readRegistry(), { register: (id, entry) => {
    f.register(id, { pid: 99, createdAt, keepOpen: false });
    return f.register(id, entry);
  }, refreshRegistry: f.readRegistry, unregisterPending: f.unregisterPending, ownerAlive: f.options.alive });
  assert.equal(f.readRegistry().filter(entry => entry.pending).length, 0);
  assert.equal(f.readRegistry()[0].keepOpen, true);
  await f.make({ targets: async () => [{ targetId: 'target', url: seed }] }).run('startup');
  assert.deepEqual(f.closed, []); assert.equal(f.readRegistry()[0].keepOpen, true);
});

const unmatchedInventories = [
  ['omitted window', () => []],
  ['unrelated window', () => [page('unrelated')]],
  ['blank native URL', () => [page('protected', 'about:blank')]],
  ['duplicate seed', () => [page('protected', seed), page('duplicate', seed)]]
];
for (const ageMs of [600_000, 1_800_000]) for (const [shape, inventory] of unmatchedInventories) for (const [claim, overrides] of protectedClaims) {
  test(`nonunique native identity preserves ${claim}: ${shape}, age=${ageMs}`, async t => {
    const f = fixture(t), createdAt = new Date(now - ageMs).toISOString();
    f.inventory = inventory(); f.pending({ createdAt, seedTargetId: 'target' });
    const owner = f.register('protected', { pid: 99, createdAt, ...overrides });
    let seedCloses = 0;
    const sweeper = f.make({ targets: async () => [{ targetId: 'target', url: seed }],
      closeTarget: async () => { seedCloses++; return { success: true }; } });
    await sweeper.run('startup'); await sweeper.run('create'); await sweeper.stop();
    assert.equal(seedCloses, 0); assert.deepEqual(f.closed, []);
    assert.deepEqual(f.readRegistry().find(entry => !entry.pending), owner);
    assert.equal(f.readRegistry().filter(entry => entry.pending).length, 1);
    assert.deepEqual(f.logs.flatMap(line => line.props?.failures || []), []);
  });
}

test('a seed without a resolved owner still waits for unique native identity', async t => {
  const f = fixture(t); f.inventory = []; f.pending({ createdAt: new Date(now - 600_000).toISOString(), seedTargetId: 'target' });
  let closes = 0;
  await f.make({ targets: async () => [{ targetId: 'target', url: seed }], closeTarget: async () => { closes++; return { success: true }; } }).run('startup');
  assert.equal(closes, 0); assert.equal(f.readRegistry().length, 1); assert.equal(f.readRegistry()[0].pending, true);
});

for (const stale of [false, true]) test(`cooldown recovery keeps deferred close and pending expiry fresh, stale=${stale}`, async t => {
  const f = fixture(t);
  f.inventory.push(page('requested')); f.register('requested', { pid: process.pid });
  windows.requestWindowClose(f.readRegistry().find(entry => entry.windowId === 'requested'), f.dir);
  f.pending({ seedTargetId: 'gone' });
  await f.make({ readInventory: async () => { throw new Error('inventory failed'); } }).run('startup');
  f.at++;
  // Timestamp is evidence only: this cached list must not close the request or expire the pending record.
  writeFileSync(f.options.snapshotFile, JSON.stringify({ readAt: f.at, inventory: [] }));
  await f.make({ readInventory: async () => ({ inventory: f.inventory, inventoryStale: true }) }).run('timer');
  assert.deepEqual(f.closed, []); assert.ok(f.readRegistry().some(entry => entry.pending));
  f.at++;
  writeFileSync(f.options.snapshotFile, JSON.stringify({ readAt: f.at, inventory: [] }));
  const options = stale ? { readInventory: async () => ({ inventory: f.inventory, inventoryStale: true }) } : {};
  await f.make(options).run('timer');
  assert.deepEqual(f.closed, stale ? [] : ['requested']);
  assert.equal(f.readRegistry().some(entry => entry.pending), stale);
  if (!stale) {
    const stamp = JSON.parse(readFileSync(join(f.dir, 'sweep-schedule'), 'utf8'));
    assert.equal(stamp.failedAt, undefined); assert.equal(stamp.failStreak, undefined);
  }
});

test('create ignores failure cooldown and a successful create clears it without shifting timer anchor', async t => {
  const f = fixture(t);
  await f.make().run('startup');
  const before = JSON.parse(readFileSync(join(f.dir, 'sweep-schedule'), 'utf8'));
  f.at += 600_000;
  await f.make({ readInventory: async () => { throw new Error('inventory failed'); } }).run('timer');
  f.inventory.push(page('dead')); f.register('dead', { pid: 99 });
  f.at++; await f.make().run('create');
  assert.deepEqual(f.closed, ['dead']);
  const stamp = JSON.parse(readFileSync(join(f.dir, 'sweep-schedule'), 'utf8'));
  assert.equal(stamp.failedAt, undefined); assert.equal(stamp.failStreak, undefined);
  assert.equal(stamp.timerAt, before.timerAt);
  await f.make().run('timer'); assert.equal(f.logs.at(-1).props.trigger, 'timer');
});

for (const [step, cause, cools] of [
  ['read_inventory', { code: 'ECONNREFUSED' }, true], ['confirm_inventory', {}, true],
  ['close_window', { errorNumber: -1712 }, true], ['close_window', {}, false],
  ['read_targets', { code: 'ECONNREFUSED' }, false], ['resource_sample', {}, false]
]) test(`cooldown selects #42 inventory/AppleScript failures: ${step}/${JSON.stringify(cause)}`, async t => {
  const f = fixture(t);
  const error = Object.assign(new Error('failure'), cause);
  let reads = 0;
  await f.make({
    readInventory: async () => { if (step === 'read_inventory' || (step === 'confirm_inventory' && reads++)) throw error; return { inventory: [] }; },
    sweepAgentWindows: async ({ readWindows, close, targets, onFailure }) => {
      try {
        if (step === 'confirm_inventory') await readWindows();
        if (step === 'close_window') await close('dead');
        if (step === 'read_targets') await targets();
      } catch (error) { onFailure(error); }
      return [];
    }, close: async () => { throw error; }, targets: async () => { throw error; },
    resourceSample: step === 'resource_sample' ? async () => { throw error; } : undefined
  }).run('timer');
  const stamp = JSON.parse(readFileSync(join(f.dir, 'sweep-schedule'), 'utf8'));
  assert.equal(stamp.failedAt, cools ? f.at : undefined);
});

for (const value of ['secret', -1, 1.5, Infinity, NaN, {}, null]) test(`cooldown log fields reject non-count value ${String(value)}`, () => {
  const line = safeLine({ component: 'windows', kind: 'event', name: 'windows.sweep', props: { failStreak: value, cooldownMs: value, cooldownSkips: value } });
  for (const key of ['failStreak', 'cooldownMs', 'cooldownSkips']) assert.equal(line.props?.[key], undefined);
});

test('explicit tool inventory reads remain available during the background cooldown', async t => {
  const f = fixture(t), handlers = new Map();
  let fail = true, reads = 0;
  const bridge = createBridge({ server: { tool: (name, _desc, _schema, fn) => handlers.set(name, fn) },
    readInventory: async () => { reads++; if (fail) throw new Error('inventory failed'); return { inventory: f.inventory }; },
    logger: f.options.logger, sweepOptions: { dir: f.dir, snapshotFile: f.options.snapshotFile, now: f.options.now, alive: f.options.alive },
    resourceOptions: { ps: async () => ({ stdout: '' }), processInfo: undefined },
    windows: { readRegistry: f.readRegistry }, cdp: { getBrowserTargets: async () => [] } });
  t.after(() => bridge.stopSweeps());
  await bridge.startSweeps(); assert.equal(reads, 1);
  fail = false;
  for (let i = 0; i < 2; i++) {
    const reply = await handlers.get('dia_windows')({});
    assert.equal(reply.isError, undefined);
    assert.equal(JSON.parse(reply.content[0].text).windows[0].id, 'user');
  }
  assert.equal(reads, 4, 'the first tool read retains its existing post-startup refresh');
  assert.equal(f.logs.filter(line => line.name === 'windows.sweep').length, 1);
});

for (const [name, flags, shared] of [['shared', { inventoryShared: true }, true], ['evaluate reused', { inventoryReused: true }, true], ['fresh', {}, false]]) test(`sweep initial ${name} inventory admits only fresh native data`, async t => {
  const f = fixture(t); f.inventory.push(page('new'));
  let seen;
  const sweeper = f.make({ sweepAgentWindows: async ({ windows }) => { seen = windows; return []; } });
  await sweeper.run('create', { inventory: [page('user')], inventoryStale: false, ...flags });
  assert.equal(f.reads, shared ? 1 : 0);
  assert.deepEqual(seen.map(window => window.id), shared ? ['user', 'new'] : ['user']);
});

for (const closes of [false, true]) test(`a tool-triggered startup sweep that ${closes ? 'closed a window is followed by a fresh retry read' : 'changed nothing keeps the read it validated'}`, async t => {
  const f = fixture(t), handlers = new Map(), options = [];
  if (closes) { f.inventory.push(page('dead')); f.register('dead', { pid: 99 }); }
  let first = true;
  const bridge = createBridge({ server: { tool: (name, _desc, _schema, fn) => handlers.set(name, fn) }, logger: () => {},
    readInventory: async input => { options.push(input); if (first) { first = false; throw Error('inventory unavailable'); } return { inventory: f.inventory, inventoryStale: false }; },
    windows: { readRegistry: f.readRegistry, unregisterWindow: f.unregister }, dia: { closeDiaWindow: f.options.close }, cdp: { getBrowserTargets: async () => [] },
    sweepOptions: { dir: f.dir, now: () => f.at, alive: f.options.alive, pidGraceMs: 0 }, lifecycleOptions: { inventory: async () => {} },
    resourceOptions: { ps: async () => ({ stdout: '' }), processInfo: undefined } });
  t.after(() => bridge.stopSweeps());
  await bridge.startSweeps(); f.at += 600000;
  const result = await handlers.get('dia_windows')({}); assert.ok(!result.isError);
  assert.deepEqual(f.closed, closes ? ['dead'] : []);
  assert.deepEqual(options, [{ retry: true }, { allowStale: true }, ...(closes ? [{ allowStale: false, retry: true }] : [])]);
});

test('kernel guard: shared holders admit each other, never an exclusive one, and the default stays exclusive', async t => {
  const f = fixture(t), file = join(f.dir, 'test.guard'), first = await acquireKernelGuard(file, { shared: true }), second = await acquireKernelGuard(file, { shared: true });
  assert.ok(Number.isInteger(first) && Number.isInteger(second));
  closeSync(first); assert.equal(await acquireKernelGuard(file), null, 'one reader is enough');
  const waiting = acquireKernelGuard(file, { wait: true }); closeSync(second);
  const exclusive = await waiting; assert.ok(Number.isInteger(exclusive));
  assert.equal(await acquireKernelGuard(file, { shared: true }), null); assert.equal(await acquireKernelGuard(file), null);
  closeSync(exclusive);
});

for (const confirmedAbsent of [true, null, undefined, false]) test(`a swept window with confirmedAbsent=${confirmedAbsent} ${confirmedAbsent === false ? 'stays registered with a close request' : 'leaves a closed-window record'}`, async t => {
  const f = fixture(t); f.inventory.push(page('dead')); f.register('dead', { pid: 99, label: 'task' }); const forgotten = [];
  const listed = confirmedAbsent === false, close = async id => { f.closed.push(id); if (!listed) f.inventory = f.inventory.filter(window => window.id !== id); return { closed: true, confirmedAbsent }; };
  const run = () => f.make({ close, forgetWindow: id => { forgotten.push(id); } }).run('create');
  assert.deepEqual(await run(), listed ? [] : ['dead']);
  assert.equal(f.logs.at(-1).props.closed, listed ? 0 : 1);
  const records = windows.closedWindowRecords({ dir: f.dir, now: f.at });
  const classify = () => windows.classifyWindows([page('dead')], f.readRegistry(), { dir: f.dir, now: f.at, alive: () => false })[0];
  assert.equal(classify().owner, 'orphaned_agent');
  if (!listed) { assert.equal(f.readRegistry().length, 0); assert.equal(records.get('dead').closedAt, f.at); assert.deepEqual(forgotten, ['dead']); return; }
  assert.ok(f.readRegistry()[0].closeRequested); assert.equal(records.size, 0); assert.deepEqual(forgotten, []);
  await run(); assert.deepEqual(f.closed, ['dead', 'dead'], 'the next sweep tries again');
  f.inventory = [page('user')];
  await run(); assert.equal(f.readRegistry().length, 0); assert.equal(windows.closedWindowRecords({ dir: f.dir, now: f.at }).size, 1, 'gone at last, and on record');
  assert.equal(JSON.parse(readFileSync(join(f.dir, 'gone-dead.state'))).cause, 'closed_by_bridge');
});

test('a waiting kernel guard never answers busy: it gets the lock, or fails by its own deadline or its helper', async t => {
  const f = fixture(t), file = join(f.dir, 'test.guard'), helper = join(f.dir, 'helper.sh');
  writeFileSync(helper, '#!/bin/sh\nexit 75\n', { mode: 0o755 });
  assert.equal(await acquireKernelGuard(file, { perl: helper }), null);
  for (const shared of [false, true]) await assert.rejects(acquireKernelGuard(file, { wait: true, shared, perl: helper }), /lock helper failed/);
  const held = await acquireKernelGuard(file), began = Date.now();
  await assert.rejects(acquireKernelGuard(file, { wait: true, timeoutMs: 100 }), /timed out/); assert.ok(Date.now() - began < 5000);
  closeSync(held);
  const next = await acquireKernelGuard(file); assert.ok(Number.isInteger(next), 'the expired waiter left nothing behind'); closeSync(next);
});

for (const trigger of ['create', 'timer']) test(`a ${trigger} sweep ${trigger === 'create' ? "shares its tool's" : 'has its own'} wait for other bridges' reads`, async t => {
  const f = fixture(t), contexts = [], tool = { deadlineAt: Date.now() + 50_000, readGuardWait: { leftMs: 7 } };
  f.register('gone', { pid: 99 }); // absent natively, so the sweep reads once more
  const sweeper = f.make({ readInventory: async () => { contexts.push(inventoryCall.getStore()); return { inventory: f.inventory }; } });
  await inventoryCall.run(tool, () => trigger === 'create' ? sweeper.prepareCreate({ inventory: f.inventory }) : sweeper.run('timer'));
  assert.ok(contexts.length >= 1);
  for (const context of contexts) {
    assert.equal(context.readGuardWait === tool.readGuardWait, trigger === 'create');
    assert.equal(context.deadlineAt === tool.deadlineAt, trigger === 'create'); assert.equal(context.readGuardWait, contexts[0].readGuardWait);
  }
});
