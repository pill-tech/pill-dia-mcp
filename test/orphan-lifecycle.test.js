import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, utimesSync, closeSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as windows from '../src/windows.js';
import { ownerContext, publishSessions } from '../src/session-owner.js';
import { createWindowSweeper, acquireKernelGuard } from '../src/window-sweep.js';
import { pruneBridgeState } from '../src/state-prune.js';
import { safeLine } from '../src/toollog.js';

// entryAlive reads HTTP heartbeats from the process-wide registry dir, so these
// tests must run under test/setup-log-dir.js (npm test or --import it).
const DIR = windows.WINDOW_STATE_DIR;
assert.ok(!DIR.includes('/.local/state/pill-dia-mcp'), 'refusing to run against the live registry');
const seed = 'about:blank#dia-agent-window-88888888';
const createdAt = new Date(Date.now() - 3_600_000).toISOString();
const shared = { id: 'shared-tab', url: 'https://shared.test/' };
const win = (id, tabs, extra = []) => ({ id, profiles: [{ name: 'Alpha', tabs: [...tabs, ...extra] }] });
const userWindow = win('user-window', [{ id: 'user-tab', url: 'about:blank' }], [shared]);
let counter = 0;
const unique = name => `${name}-${process.pid}-${++counter}`;
const cleanup = (t, ids) => t.after(() => { for (const id of ids) windows.unregisterWindow(id, DIR); });

test('blankRecoveredWindow: only tabs unique to the window decide, and they must all be blank', () => {
  const entry = { windowId: 'w', seed };
  const rows = [
    ['empty placeholder', [{ id: 'a', url: '' }], true],
    ['about:blank', [{ id: 'a', url: 'about:blank' }], true],
    ['missing value', [{ id: 'a', url: 'missing value' }], true],
    ['url absent', [{ id: 'a' }], true],
    ['its own seed', [{ id: 'a', url: seed }], true],
    ['another seed', [{ id: 'a', url: 'about:blank#dia-agent-window-other' }], false],
    ['web page', [{ id: 'a', url: 'https://payment.test/challenge' }], false],
    ['loading empty', [{ id: 'a', url: '', loading: true }], false],
    ['chrome page', [{ id: 'a', url: 'chrome://newtab/' }], false],
    ['data url', [{ id: 'a', url: 'data:text/html,x' }], false],
    ['blank plus web', [{ id: 'a', url: '' }, { id: 'b', url: 'https://x.test/' }], false],
    ['shared web only', [], true]
  ];
  for (const [name, tabs, expected] of rows) {
    const inventory = [win('w', tabs, [shared]), userWindow];
    assert.equal(windows.blankRecoveredWindow(entry, inventory), expected, name);
  }
  assert.equal(windows.blankRecoveredWindow(entry, [userWindow]), false, 'absent window');
  assert.equal(windows.blankRecoveredWindow({ windowId: 'w' }, [win('w', [{ id: 'a', url: seed }]), userWindow]), false, 'seed without a recorded seed');
});

// Dead creator (pid 99), keepOpen:false, recovered from pending, seed target gone.
async function sweepRecovered(t, { tabs = [{ id: 'own', url: '' }], patch = {}, pages = [], reread, alive = pid => pid === process.pid, failTargets = false } = {}) {
  const id = unique('recovered');
  cleanup(t, [id]);
  windows.registerWindow(id, { dir: DIR, pid: 99, createdAt, profileName: 'Alpha', seed, seedTargetId: 'seed-target', recoveredFromPending: true, ...patch });
  let inventory = [win(id, tabs, [shared]), userWindow];
  const closed = [], failures = [];
  await windows.sweepAgentWindows({ windows: inventory, registry: windows.readRegistry(DIR), alive,
    close: async closing => { closed.push(closing); inventory = inventory.filter(window => window.id !== closing); },
    targets: async () => { if (failTargets) throw new Error('targets unavailable'); return pages; },
    closeTarget: async () => assert.fail('no seed target to close'),
    refreshRegistry: () => windows.readRegistry(DIR), readWindows: async () => reread ? reread(id) : inventory,
    unregister: closing => windows.unregisterWindow(closing, DIR), onFailure: error => failures.push(error), forgetMissing: false });
  return { id, closed, failures, record: windows.readRegistry(DIR).find(entry => entry.windowId === id) };
}

test('dead-owner recovered window left blank after its seed closed is swept (A10CF97E)', async t => {
  const r = await sweepRecovered(t);
  assert.deepEqual(r.closed, [r.id]); assert.equal(r.record, undefined);
});

for (const [name, options] of [
  ['a web page (possible payment challenge)', { tabs: [{ id: 'own', url: 'https://payment.test/3ds' }] }],
  ['a loading placeholder', { tabs: [{ id: 'own', url: '', loading: true }] }],
  ['keepOpen', { patch: { keepOpen: true } }],
  ['a live creator', { alive: () => true }],
  ['a navigated seed target', { pages: [{ targetId: 'seed-target', url: 'https://payment.test/3ds' }] }],
  ['a re-read that shows a page', { reread: id => [win(id, [{ id: 'own', url: 'https://payment.test/3ds' }]), userWindow] }],
  ['a re-read that lost the window', { reread: () => [userWindow] }],
  ['a failed target read', { failTargets: true }]
]) test(`recovered window with ${name} is preserved`, async t => {
  const r = await sweepRecovered(t, options);
  assert.deepEqual(r.closed, []); assert.ok(r.record, 'registry record kept');
  assert.equal(r.failures.length, options.failTargets ? 1 : 0);
});

test('recovered window whose seed target is still on the seed keeps the seed-close route', async t => {
  const id = unique('seeded');
  cleanup(t, [id]);
  windows.registerWindow(id, { dir: DIR, pid: 99, createdAt, profileName: 'Alpha', seed, seedTargetId: 'seed-target', recoveredFromPending: true });
  let inventory = [win(id, [{ id: 'own', url: seed }]), userWindow];
  const closedTargets = [], closed = [];
  await windows.sweepAgentWindows({ windows: inventory, registry: windows.readRegistry(DIR), alive: pid => pid === process.pid,
    close: async closing => closed.push(closing), targets: async () => [{ targetId: 'seed-target', url: seed }],
    closeTarget: async target => { closedTargets.push(target); inventory = [userWindow]; return { success: true }; },
    refreshRegistry: () => windows.readRegistry(DIR), readWindows: async () => inventory,
    unregister: closing => windows.unregisterWindow(closing, DIR), forgetMissing: false });
  assert.deepEqual(closedTargets, ['seed-target']); assert.deepEqual(closed, []);
});

test('recovered_blank sweep reason survives log sanitising', () => {
  const line = safeLine({ component: 'windows', kind: 'perf', name: 'window.close', ok: true, props: { route: 'native', sweepReason: 'recovered_blank' } });
  assert.equal(line.props.sweepReason, 'recovered_blank');
  assert.equal(safeLine({ component: 'windows', kind: 'perf', name: 'window.close', ok: true, props: { sweepReason: 'other' } }).props?.sweepReason, undefined);
});

// Shared HTTP daemon: one live pid, sessions come and go (#88 BUG 2).
function httpWindows(t, daemonStartedAt) {
  const owner = name => ({ pid: process.pid, sessionId: unique(name), daemonStartedAt });
  const active = owner('active'), ended = owner('ended');
  const reg = (who, name, extra = {}) => ownerContext.run(who, () => windows.registerWindow(unique(name), { dir: DIR, createdAt, profileName: 'Alpha', ...extra }));
  const rows = {
    activeOwn: reg(active, 'active-own'),
    endedOwn: reg(ended, 'ended-own'),
    endedKeep: reg(ended, 'ended-keep', { keepOpen: true }),
    endedBlank: reg(ended, 'ended-blank', { recoveredFromPending: true, seed, seedTargetId: 'gone' }),
    endedPage: reg(ended, 'ended-page', { recoveredFromPending: true, seed, seedTargetId: 'gone' })
  };
  cleanup(t, Object.values(rows).map(row => row.windowId));
  const inventory = [userWindow, ...Object.entries(rows).map(([name, row]) =>
    win(row.windowId, [{ id: `${row.windowId}-tab`, url: name === 'endedBlank' ? '' : 'https://work.test/' }], [shared]))];
  return { active, ended, rows, inventory };
}
async function maintenanceSweep(f, { alive = pid => pid === process.pid } = {}) {
  const closed = [];
  let inventory = f.inventory;
  await windows.sweepAgentWindows({ windows: inventory, registry: windows.readRegistry(DIR), alive,
    close: async id => { closed.push(id); inventory = inventory.filter(window => window.id !== id); },
    targets: async () => [], closeTarget: async () => assert.fail('no seed targets'),
    refreshRegistry: () => windows.readRegistry(DIR), readWindows: async () => inventory,
    unregister: id => windows.unregisterWindow(id, DIR), forgetMissing: false });
  return closed;
}
const name = (f, closed) => Object.entries(f.rows).filter(([, row]) => closed.includes(row.windowId)).map(([key]) => key).sort();

test('HTTP: an ended session (DELETE or idle reap) is swept while the daemon pid stays alive; active, keepOpen and pages stay', async t => {
  const f = httpWindows(t, 'daemon-1');
  publishSessions({ dir: DIR, daemonStartedAt: 'daemon-1', sessions: [f.active.sessionId, f.ended.sessionId] });
  assert.deepEqual(await maintenanceSweep(f), [], 'both sessions live');
  publishSessions({ dir: DIR, daemonStartedAt: 'daemon-1', sessions: [f.active.sessionId] });
  assert.deepEqual(name(f, await maintenanceSweep(f)), ['endedBlank', 'endedOwn']);
});

test('HTTP: a restarted daemon (same pid, new generation) frees every old-generation window except keepOpen and pages', async t => {
  const f = httpWindows(t, 'daemon-old');
  publishSessions({ dir: DIR, daemonStartedAt: 'daemon-new', sessions: [f.active.sessionId] });
  assert.deepEqual(name(f, await maintenanceSweep(f)), ['activeOwn', 'endedBlank', 'endedOwn']);
});

test('HTTP: a crashed daemon keeps its windows through the heartbeat grace, then they are swept', async t => {
  const f = httpWindows(t, 'daemon-crash');
  const file = join(DIR, 'sessions', `${process.pid}.json`);
  const write = heartbeatAt => writeFileSync(file, JSON.stringify({ pid: process.pid, daemonStartedAt: 'daemon-crash', heartbeatAt,
    sessions: [f.active.sessionId, f.ended.sessionId], details: {} }));
  write(Date.now());
  assert.deepEqual(await maintenanceSweep(f, { alive: () => false }), [], 'inside grace');
  write(Date.now() - 60_000);
  assert.deepEqual(name(f, await maintenanceSweep(f, { alive: () => false })), ['activeOwn', 'endedBlank', 'endedOwn']);
});

test('HTTP: session close (closeOwnWindows) closes its own blank recovered window, keeps keepOpen, pages and the live peer', async t => {
  const { createBridge } = await import('../src/server.js');
  const f = httpWindows(t, 'daemon-close');
  publishSessions({ dir: DIR, daemonStartedAt: 'daemon-close', sessions: [f.active.sessionId, f.ended.sessionId] });
  let inventory = f.inventory; const closed = [];
  const bridge = createBridge({ owner: f.ended, sharedResources: true, logger: () => {}, server: { tool() {} },
    readInventory: async () => ({ inventory }),
    cdp: { getBrowserTargets: async () => [], closeDownloadSubscriptions() {}, releaseDownloadSubscriptions() {} },
    dia: { closeDiaWindow: async id => { closed.push(id); inventory = inventory.filter(window => window.id !== id); } } });
  await bridge.closeOwnWindows();
  assert.deepEqual(name(f, closed), ['endedBlank', 'endedOwn']);
  assert.ok(inventory.some(window => window.id === userWindow.id));
});

// #88 BUG 3: bounded leader-tick pruning.
function pruneDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-prune-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'bridges')); mkdirSync(join(dir, 'sessions'));
  return dir;
}
const old = (file, ageMs = 3_600_000) => { const at = (Date.now() - ageMs) / 1000; utimesSync(file, at, at); };

test('prune removes only unheld, unknown, old lifecycle guards', async t => {
  const dir = pruneDir(t);
  const guard = id => { const file = join(dir, `lifecycle-${id}.guard`); writeFileSync(file, ''); old(file); return file; };
  for (const id of ['gone-1', 'gone-2', 'registered', 'in-inventory', 'held']) guard(id);
  old(guard('young'), 1000);
  writeFileSync(join(dir, 'sweep.guard'), '');
  const held = await acquireKernelGuard(join(dir, 'lifecycle-held.guard'));
  t.after(() => closeSync(held));
  const pruned = await pruneBridgeState({ dir, inventory: [{ id: 'in-inventory', profiles: [] }],
    registry: [{ windowId: 'registered', pid: 1 }, { pending: true, seed }], dead: () => false });
  assert.equal(pruned.guards, 2);
  assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.guard')).sort(),
    ['lifecycle-held.guard', 'lifecycle-in-inventory.guard', 'lifecycle-registered.guard', 'lifecycle-young.guard', 'sweep.guard']);
});

test('prune is bounded per tick and drains a backlog over ticks', async t => {
  const dir = pruneDir(t);
  for (let i = 0; i < 7; i++) { const file = join(dir, `lifecycle-gone-${i}.guard`); writeFileSync(file, ''); old(file); }
  const run = () => pruneBridgeState({ dir, inventory: [], registry: [], limit: 3, dead: () => false });
  assert.equal((await run()).guards, 3); assert.equal((await run()).guards, 3); assert.equal((await run()).guards, 1);
});

test('prune removes dead-pid bridge records and keeps live or mismatched ones', async t => {
  const dir = pruneDir(t);
  const bridge = (pid, body = { pid, startedAt: 1, used: false }) => writeFileSync(join(dir, 'bridges', `${pid}.json`), JSON.stringify(body));
  bridge(101); bridge(102); bridge(process.pid); bridge(103, { pid: 999, startedAt: 1, used: true });
  writeFileSync(join(dir, 'bridges', 'note.txt'), 'x');
  const pruned = await pruneBridgeState({ dir, inventory: [], registry: [], dead: pid => pid !== process.pid });
  assert.equal(pruned.bridges, 2);
  assert.deepEqual(readdirSync(join(dir, 'bridges')).sort(), [`${process.pid}.json`, '103.json', 'note.txt'].sort());
});

test('prune removes dead daemon heartbeats only after recovery or a day of silence', async t => {
  const dir = pruneDir(t), now = Date.now();
  const session = (pid, extra) => writeFileSync(join(dir, 'sessions', `${pid}.json`), JSON.stringify({ pid, daemonStartedAt: 'x', sessions: ['s'], details: {}, ...extra }));
  session(201, { heartbeatAt: now - 3_600_000, recoveredAt: now - 3_000_000 });
  session(202, { heartbeatAt: now - 90_000_000 });
  session(203, { heartbeatAt: now - 10_000, recoveredAt: now });
  session(204, { heartbeatAt: now - 3_600_000 });
  session(process.pid, { heartbeatAt: now - 90_000_000, recoveredAt: now });
  const pruned = await pruneBridgeState({ dir, now, inventory: [], registry: [], dead: pid => pid !== process.pid });
  assert.equal(pruned.sessions, 2);
  assert.deepEqual(readdirSync(join(dir, 'sessions')).sort(), [`${process.pid}.json`, '203.json', '204.json'].sort());
});

// A closed or adopted creation is history; a pending one still owns a window.
function creationDir(t) {
  const dir = pruneDir(t);
  const register = (id, state, ageMs) => {
    windows.registerPendingWindow(`about:blank#dia-agent-window-${id}`, { dir, profileName: 'Alpha', state, createdAt: new Date(Date.now() - ageMs).toISOString() });
    old(join(dir, state === 'pending' ? `pending-${id}.json` : `creation-${id}.state`), ageMs);
  };
  return { dir, register, history: () => readdirSync(dir).filter(name => name.startsWith('creation-')).sort(),
    run: (options = {}) => pruneBridgeState({ dir, inventory: [], registry: [], dead: () => false, ...options }) };
}

test('prune removes creation history a day after it settled, never a pending record', async t => {
  const f = creationDir(t), day = 86_400_000;
  f.register('closed-old', 'closed', day + 60_000); f.register('adopted-old', 'adopted', 3 * day);
  f.register('closed-new', 'closed', day - 60_000); f.register('live-old', 'pending', 3 * day);
  // Created long ago but settled just now: dated by when it settled.
  f.register('late', 'closed', 3 * day); old(join(f.dir, 'creation-late.state'), 1000);
  writeFileSync(join(f.dir, 'creation-note.txt'), 'x'); old(join(f.dir, 'creation-note.txt'), 3 * day);
  assert.equal((await f.run()).creations, 2);
  assert.deepEqual(f.history(), ['creation-closed-new.state', 'creation-late.state', 'creation-note.txt']);
  assert.ok(existsSync(join(f.dir, 'pending-live-old.json')));
  assert.equal((await f.run()).creations, 0);
});

test('prune keeps the newest 100 creation records and drains a backlog oldest first', async t => {
  const f = creationDir(t);
  for (let i = 0; i < 107; i++) f.register(`burst-${i}`, 'closed', 60_000 + i * 1000);
  assert.equal((await f.run({ limit: 5 })).creations, 5);
  assert.equal(f.history().includes('creation-burst-101.state'), true); assert.equal(f.history().includes('creation-burst-102.state'), false);
  assert.equal((await f.run({ limit: 5 })).creations, 2); assert.equal((await f.run({ limit: 5 })).creations, 0);
  assert.equal(f.history().length, 100); assert.equal(f.history().includes('creation-burst-99.state'), true);
});

test('prune stops before removing creation history once leadership is lost', async t => {
  const f = creationDir(t);
  f.register('closed-old', 'closed', 90_000_000);
  let checks = 0;
  await assert.rejects(f.run({ assertLeader: () => { if (++checks > 1) throw new Error('lost'); } }), /lost/);
  assert.deepEqual(f.history(), ['creation-closed-old.state']);
});

for (const [trigger, expectPrune] of [['timer', true], ['startup', false]]) test(`sweep runs state pruning on ${trigger}: ${expectPrune}`, async t => {
  const dir = pruneDir(t), logs = [], calls = [];
  const sweeper = createWindowSweeper({ dir, snapshotFile: join(dir, 'snapshot.json'), now: () => Date.parse('2026-12-03T00:00:00Z'), alive: () => true,
    readInventory: async () => ({ inventory: [userWindow] }), readRegistry: () => [], targets: async () => [],
    close: async () => assert.fail('nothing to close'), sweepAgentWindows: async () => [],
    pruneState: async options => { calls.push(options); return { guards: 4, bridges: 2, sessions: 1, creations: 3 }; },
    logger: line => logs.push(safeLine(line)) });
  await sweeper.run(trigger);
  const line = logs.find(row => row.name === 'windows.sweep');
  assert.equal(calls.length, expectPrune ? 1 : 0); assert.equal(line.ok, true);
  assert.deepEqual(line.props.statePruned, expectPrune ? { guards: 4, bridges: 2, sessions: 1, creations: 3 } : undefined);
  if (expectPrune) assert.deepEqual(calls[0].inventory, [userWindow]);
});

test('a failed state prune is reported without failing the sweep', async t => {
  const dir = pruneDir(t), logs = [];
  const sweeper = createWindowSweeper({ dir, snapshotFile: join(dir, 'snapshot.json'), now: () => Date.parse('2026-12-03T00:00:00Z'), alive: () => true,
    readInventory: async () => ({ inventory: [userWindow] }), readRegistry: () => [], targets: async () => [],
    close: async () => {}, sweepAgentWindows: async () => [], pruneState: async () => { throw new Error('disk'); },
    logger: line => logs.push(safeLine(line)) });
  await sweeper.run('timer');
  const line = logs.find(row => row.name === 'windows.sweep');
  assert.equal(line.ok, true); assert.equal(line.props.statePruneFailed, true); assert.deepEqual(line.props.failures, []);
  assert.ok(existsSync(join(dir, 'sweep-schedule')));
});
