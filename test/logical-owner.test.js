// Windows named for a logical owner (DIA_OWNER_ID, else PILL_THREAD_ID) belong to
// that conversation across its short-lived per-turn bridges, are kept for it on
// bridge exit, and are swept only once the orphan grace has run out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as windows from '../src/windows.js';
import { hasSweepWork } from '../src/window-sweep.js';
import { createWindowLifecycle } from '../src/window-lifecycle.js';
import { createBridge } from '../src/server.js';
import { safeLine } from '../src/toollog.js';
import { ownerContext, ownerMatches, ownerForPid, sameProcess, entryAlive, readLogicalOwner, orphanGraceMs, pidOrphanGraceMs, withinOrphanGrace,
  DEFAULT_ORPHAN_GRACE_MS, DEFAULT_PID_ORPHAN_GRACE_MS, MAX_ORPHAN_GRACE_MS, MAX_PID_ORPHAN_GRACE_MS, currentOwner } from '../src/session-owner.js';

const DEAD = 2147483646;
const GRACE = 1_800_000;
// Server paths that read the real clock (close ownership) must agree with the fixture's.
const now = Date.now();
const createdAt = new Date(now - 60_000).toISOString();
const page = id => ({ id, profiles: [{ name: 'Alpha', tabs: [{ id: `${id}-tab`, url: 'https://example.test/' }] }] });
const alive = pid => pid === process.pid;
const turn1 = { logicalOwner: 'thr_A' };

function withEnv(t, values) {
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-logical-owner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = { dir, inventory: [page('user')], closed: [], logs: [], at: now };
  f.read = () => windows.readRegistry(dir);
  f.entry = id => f.read().find(row => !row.pending && row.windowId === id);
  f.register = (id, args) => { f.inventory.push(page(id)); return windows.registerWindow(id, { createdAt, profileName: 'Alpha', ...args, dir }); };
  f.sweep = (options = {}) => windows.sweepAgentWindows({ windows: f.inventory, registry: f.read(), refreshRegistry: f.read, alive, now: f.at,
    close: async id => { f.closed.push(id); f.inventory = f.inventory.filter(window => window.id !== id); }, targets: async () => [],
    unregister: id => windows.unregisterWindow(id, dir), unregisterPending: seed => windows.unregisterPendingWindow(seed, dir),
    readWindows: async () => f.inventory, logicalGraceMs: GRACE, pidGraceMs: 0, ...options });
  f.classify = (options = {}) => Object.fromEntries(windows.classifyWindows(f.inventory, f.read(), { alive, now: f.at, logicalGraceMs: GRACE, ...options })
    .map(window => [window.id, window.owner]));
  f.bridge = (owner, options = {}) => {
    const handlers = new Map();
    const bridge = createBridge({ ...(owner ? { owner } : {}), lazySweeps: true, server: { tool: (name, _d, _s, fn) => handlers.set(name, fn) },
      readInventory: async () => ({ inventory: f.inventory }), logger: line => f.logs.push(safeLine(line)),
      sweepOptions: { dir, now: () => f.at, alive, logicalGraceMs: GRACE, pidGraceMs: 0, acquire: async () => ({ assertLeader() {}, release: async () => {} }),
        schedule: () => ({ unref() {} }), cancel() {}, scriptActivity: () => ({ appleScriptInFlightMachine: 0 }), ...options.sweepOptions },
      resourceOptions: { ps: async () => ({ stdout: '' }), processInfo: undefined },
      windows: { readRegistry: f.read, registerWindow: (id, args) => windows.registerWindow(id, { ...args, dir }), requestWindowClose: entry => windows.requestWindowClose(entry, dir),
        updateWindowLifecycle: (entry, patch) => windows.updateWindowLifecycle(entry, patch, dir),
        unregisterWindow: id => windows.unregisterWindow(id, dir), unregisterPendingWindow: seed => windows.unregisterPendingWindow(seed, dir) },
      dia: { closeDiaWindow: async id => { f.closed.push(id); f.inventory = f.inventory.filter(window => window.id !== id); } },
      cdp: { getBrowserTargets: async () => [], closeTargetViaBrowser: async () => ({ success: true }), ...options.cdp }, ...(options.tabs ? { tabs: options.tabs } : {}) });
    t.after(() => bridge.stopSweeps());
    return { bridge, call: (name, args = {}) => handlers.get(name)(args) };
  };
  return f;
}

test('the logical owner is DIA_OWNER_ID, else PILL_THREAD_ID, trimmed and bounded', () => {
  assert.equal(readLogicalOwner({}), undefined);
  assert.equal(readLogicalOwner({ PILL_THREAD_ID: ' thr_A ' }), 'thr_A');
  assert.equal(readLogicalOwner({ DIA_OWNER_ID: 'owner', PILL_THREAD_ID: 'thr_A' }), 'owner');
  assert.equal(readLogicalOwner({ DIA_OWNER_ID: '   ', PILL_THREAD_ID: 'thr_A' }), 'thr_A', 'a blank DIA_OWNER_ID does not count');
  assert.equal(readLogicalOwner({ PILL_THREAD_ID: '' }), undefined);
  assert.equal(readLogicalOwner({ PILL_THREAD_ID: 'x'.repeat(256) }), 'x'.repeat(256));
  assert.equal(readLogicalOwner({ PILL_THREAD_ID: 'x'.repeat(257) }), undefined, 'too long');
  assert.equal(readLogicalOwner({ DIA_OWNER_ID: 'x'.repeat(257), PILL_THREAD_ID: 'thr_A' }), 'thr_A', 'an unusable DIA_OWNER_ID falls through');
});

test('the stdio owner reads its logical owner from the environment, DIA_OWNER_ID first', t => {
  withEnv(t, { DIA_OWNER_ID: undefined, PILL_THREAD_ID: 'thr_A' });
  assert.equal(currentOwner().logicalOwner, 'thr_A');
  process.env.DIA_OWNER_ID = 'owner';
  assert.equal(currentOwner().logicalOwner, 'owner');
  delete process.env.DIA_OWNER_ID; delete process.env.PILL_THREAD_ID;
  assert.equal(currentOwner().logicalOwner, undefined);
});

test('orphan grace settings parse, clamp and turn off with 0', () => {
  assert.equal(orphanGraceMs({}), DEFAULT_ORPHAN_GRACE_MS); assert.equal(DEFAULT_ORPHAN_GRACE_MS, 1_800_000);
  assert.equal(pidOrphanGraceMs({}), DEFAULT_PID_ORPHAN_GRACE_MS); assert.equal(DEFAULT_PID_ORPHAN_GRACE_MS, 60_000);
  assert.equal(orphanGraceMs({ DIA_ORPHAN_GRACE_MS: '5000' }), 5000);
  assert.equal(orphanGraceMs({ DIA_ORPHAN_GRACE_MS: '0' }), 0);
  assert.equal(orphanGraceMs({ DIA_ORPHAN_GRACE_MS: String(1e15) }), MAX_ORPHAN_GRACE_MS); assert.equal(MAX_ORPHAN_GRACE_MS, 7 * 86_400_000);
  assert.equal(pidOrphanGraceMs({ DIA_PID_ORPHAN_GRACE_MS: String(1e15) }), MAX_PID_ORPHAN_GRACE_MS); assert.equal(MAX_PID_ORPHAN_GRACE_MS, 1_800_000);
  for (const value of ['-1', 'abc', 'Infinity', '', ' ']) {
    assert.equal(orphanGraceMs({ DIA_ORPHAN_GRACE_MS: value }), DEFAULT_ORPHAN_GRACE_MS, value);
    assert.equal(pidOrphanGraceMs({ DIA_PID_ORPHAN_GRACE_MS: value }), DEFAULT_PID_ORPHAN_GRACE_MS, value);
  }
});

test('withinOrphanGrace uses last use, else creation, and never holds a requested or running close', () => {
  const entry = { logicalOwner: 'thr_A', createdAt: new Date(now - 10_000).toISOString() };
  const options = { now, logicalGraceMs: GRACE, pidGraceMs: 60_000 };
  assert.equal(withinOrphanGrace(entry, options), true);
  assert.equal(withinOrphanGrace({ ...entry, lastUsedAt: now - GRACE }, options), false, 'exactly at the grace is expired');
  assert.equal(withinOrphanGrace({ ...entry, lastUsedAt: now - GRACE + 1 }, options), true);
  assert.equal(withinOrphanGrace({ ...entry, closeRequested: new Date(now).toISOString() }, options), false);
  assert.equal(withinOrphanGrace({ ...entry, closing: true }, options), false);
  assert.equal(withinOrphanGrace({ logicalOwner: 'thr_A', createdAt: 'invalid' }, options), false, 'no valid timestamp: no grace');
  assert.equal(withinOrphanGrace({ ...entry, lastUsedAt: now + 1_000 }, options), true, 'within clock skew');
  // A clock step back leaves a stamp in the future: it counts as used now, so the
  // hold stays bounded by the grace instead of ending at once.
  const ahead = { ...entry, lastUsedAt: now + 600_000 };
  assert.equal(withinOrphanGrace(ahead, options), true, 'a future stamp is clamped to now');
  assert.equal(withinOrphanGrace(ahead, { ...options, now: now + GRACE }), true, 'still held until one grace after the stamp');
  assert.equal(withinOrphanGrace(ahead, { ...options, now: now + 600_000 + GRACE - 1 }), true);
  assert.equal(withinOrphanGrace(ahead, { ...options, now: now + 600_000 + GRACE }), false, 'the hold stays under two graces');
  assert.equal(withinOrphanGrace({ ...entry, lastUsedAt: now + GRACE }, options), false, 'a stamp a whole grace ahead proves nothing');
  assert.equal(withinOrphanGrace(ahead, { ...options, logicalGraceMs: 0 }), false, 'no grace still holds nothing');
  assert.equal(withinOrphanGrace({ createdAt: entry.createdAt }, options), true, 'PID-only entries take the PID grace');
  assert.equal(withinOrphanGrace({ createdAt: entry.createdAt }, { ...options, pidGraceMs: 0 }), false);
  assert.equal(withinOrphanGrace({ createdAt: entry.createdAt, sessionId: 's' }, options), false, 'HTTP sessions have their own heartbeat grace');
});

test('ownerMatches is symmetric for logical owners and unchanged without them', () => {
  const a = { pid: 1, logicalOwner: 'thr_A' }, b = { pid: 2, logicalOwner: 'thr_A' }, c = { pid: 1, logicalOwner: 'thr_B' };
  assert.equal(ownerMatches(a, b), true, 'same logical owner across PIDs');
  assert.equal(ownerMatches(b, a), true);
  assert.equal(ownerMatches(a, c), false, 'same PID, other logical owner');
  assert.equal(ownerMatches(a, { pid: 1 }), false, 'a bare PID never matches a logical owner');
  assert.equal(ownerMatches({ pid: 1 }, a), false);
  assert.equal(ownerMatches({ pid: 1 }, { pid: 1 }), true);
  assert.equal(ownerMatches({ pid: 1, ownerStartTime: 0 }, { pid: 1, ownerStartTime: 60_000 }), false, 'a recycled PID is still told apart');
  assert.equal(ownerMatches({ ...a, sessionId: 's', daemonStartedAt: 'd' }, { ...b, sessionId: 's', daemonStartedAt: 'd' }), true);
  assert.equal(ownerMatches({ ...a, sessionId: 's', daemonStartedAt: 'd' }, { ...b, sessionId: 't', daemonStartedAt: 'd' }), false);
  assert.equal(ownerMatches({ ...a, sessionId: 's', daemonStartedAt: 'd' }, b), false);
  // The writing process, whatever the name: in-flight records belong to it alone.
  assert.equal(sameProcess(a, b), false, 'same name, other process');
  assert.equal(sameProcess(a, c), true, 'same process, other name');
  assert.equal(sameProcess({ pid: 1, ownerStartTime: 0 }, { pid: 1, ownerStartTime: 60_000 }), false);
  assert.equal(sameProcess({ pid: 1, sessionId: 's', daemonStartedAt: 'd' }, { pid: 1, sessionId: 's', daemonStartedAt: 'e' }), false);
});

test('a foreign PID never inherits this process logical owner or start time', t => {
  ownerContext.run({ pid: process.pid, logicalOwner: 'thr_A', ownerStartTime: 123 }, () => {
    assert.deepEqual(ownerForPid(DEAD), { pid: DEAD });
    assert.equal(ownerForPid(process.pid).logicalOwner, 'thr_A');
  });
  const f = fixture(t);
  f.register('other-process', { pid: DEAD });
  ownerContext.run({ pid: process.pid, logicalOwner: 'thr_A' }, () => {
    assert.equal(f.classify({ pid: DEAD })['other-process'], 'this_session', 'explicit PID lookups compare PIDs');
    assert.equal(windows.sessionWindowFor('Alpha', f.inventory, f.read(), DEAD)?.windowId, 'other-process');
    f.register('logical', { pid: DEAD, ...turn1 });
    assert.equal(f.classify({ pid: DEAD }).logical, 'other_agent', 'no logical owner was passed for the foreign PID');
    assert.equal(f.classify({ pid: DEAD, logicalOwner: 'thr_A' }).logical, 'this_session');
  });
});

test('logicalOwner is persisted on the record and its owner and lifecycle state; pid stays the creator', t => {
  const f = fixture(t);
  ownerContext.run({ pid: process.pid, logicalOwner: 'thr_A' }, () => f.register('w'));
  const entry = f.entry('w');
  assert.equal(entry.logicalOwner, 'thr_A'); assert.equal(entry.pid, process.pid);
  assert.equal(JSON.parse(readFileSync(join(f.dir, 'owner-w.state'), 'utf8')).logicalOwner, 'thr_A');
  assert.ok(windows.updateWindowLifecycle(entry, { lastUsedAt: now }, f.dir));
  assert.equal(JSON.parse(readFileSync(join(f.dir, 'lifecycle-w.state'), 'utf8')).logicalOwner, 'thr_A');
  assert.equal(f.entry('w').lastUsedAt, now);
  // A legacy writer rewrites the record without fields it does not know.
  const { logicalOwner: _dropped, ...legacy } = JSON.parse(readFileSync(join(f.dir, 'w.json'), 'utf8'));
  writeFileSync(join(f.dir, 'w.json'), JSON.stringify(legacy));
  assert.equal(f.entry('w').logicalOwner, 'thr_A', 'restored from the owner file');
  assert.equal(f.entry('w').lastUsedAt, now, 'its lifecycle state still applies');
  ownerContext.run({ pid: process.pid, logicalOwner: 'thr_A' }, () => windows.registerPendingWindow('about:blank#dia-agent-window-33333333', { createdAt, profileName: 'Alpha', dir: f.dir }));
  assert.equal(f.read().find(row => row.pending).logicalOwner, 'thr_A');
  assert.equal(windows.registerWindow('copied', { pid: DEAD, createdAt, dir: f.dir }).logicalOwner, undefined, 'an explicit PID copies no logical owner');
  windows.unregisterWindow('w', f.dir);
  assert.equal(existsSync(join(f.dir, 'owner-w.state')), false);
});

test('a later turn of the same thread owns its earlier turn window: this_session, reused, kept within the grace', async t => {
  const f = fixture(t);
  f.register('w', { pid: DEAD, ...turn1 });
  withEnv(t, { DIA_OWNER_ID: undefined, PILL_THREAD_ID: 'thr_A' });
  assert.equal(f.classify().w, 'this_session', 'turn 2 sees turn 1 window as its own');
  assert.equal(windows.sessionWindowFor('Alpha', f.inventory, f.read())?.windowId, 'w');
  assert.equal(hasSweepWork(f.read(), { alive, now: f.at, logicalGraceMs: GRACE, pidGraceMs: 0 }), false);
  assert.deepEqual(await f.sweep(), []); assert.equal(f.entry('w').windowId, 'w');
  // DIA_OWNER_ID wins over PILL_THREAD_ID.
  process.env.PILL_THREAD_ID = 'thr_other'; process.env.DIA_OWNER_ID = 'thr_A';
  assert.equal(f.classify().w, 'this_session');
  // Past the grace with its creator dead, the owner still classifies it as its
  // own (reusable), but its own sweeps close it: idle windows never pile up.
  f.at = now + 10 * GRACE;
  assert.equal(f.classify().w, 'this_session');
  // ...but no longer hands it out for new tabs while that sweep may be closing it.
  assert.equal(windows.sessionWindowFor('Alpha', f.inventory, f.read(), undefined, undefined, undefined, { alive, now: f.at, logicalGraceMs: GRACE }), null);
  assert.equal(hasSweepWork(f.read(), { alive, now: f.at, logicalGraceMs: GRACE, pidGraceMs: 0 }), true);
  assert.deepEqual(await f.sweep(), ['w']);
  assert.equal(f.entry('w'), undefined);
});

test('a later turn startup sweep keeps the earlier turn window within the grace and closes its own long idle one', async t => {
  const f = fixture(t);
  f.register('w', { pid: DEAD, ...turn1 });
  f.register('stale', { pid: DEAD, ...turn1, createdAt: new Date(now - 10 * GRACE).toISOString() });
  f.register('dead', { pid: DEAD, createdAt: new Date(now - 10 * GRACE).toISOString() });
  // Sweeps run outside any tool's owner context: the stdio owner names the thread.
  withEnv(t, { DIA_OWNER_ID: undefined, PILL_THREAD_ID: 'thr_A' });
  const { call } = f.bridge();
  assert.equal((await call('dia_windows')).isError, undefined);
  for (let i = 0; i < 100 && !f.logs.some(line => line.name === 'windows.sweep'); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(f.closed.sort(), ['dead', 'stale'], 'the plain orphan and the long idle named window were swept');
  assert.ok(f.entry('w'));
});

test('a tool on the earlier turn window refreshes its last use and keeps it wakeable', async t => {
  const f = fixture(t);
  f.register('w', { pid: DEAD, ...turn1 });
  const lifecycle = createWindowLifecycle({ dir: f.dir, now: () => f.at, pid: process.pid, read: f.read, update: (entry, patch) => windows.updateWindowLifecycle(entry, patch, f.dir),
    classify: (inventory, registry) => windows.classifyWindows(inventory, registry, { alive, now: f.at, logicalGraceMs: GRACE }),
    acquire: async () => openSync('/dev/null', 'r'), targets: async () => [], log: () => {} });
  f.at = now + 5_000;
  await ownerContext.run({ pid: process.pid, logicalOwner: 'thr_A' }, () => lifecycle.touch({ ...page('w'), owner: 'this_session' }));
  assert.equal(f.entry('w').lastUsedAt, now + 5_000);
  assert.equal(f.entry('w').lifecycleVersion, 1);
  assert.equal(f.entry('w').pid, DEAD, 'the record keeps its creator PID');
});

test('another thread sees a reserved window as another agent: no reuse, no close without force, no sweep', async t => {
  const f = fixture(t);
  f.register('w', { pid: DEAD, ...turn1 });
  for (const owner of [{ pid: process.pid, logicalOwner: 'thr_B' }, { pid: process.pid }]) {
    ownerContext.run(owner, () => {
      assert.equal(f.classify().w, 'other_agent', JSON.stringify(owner));
      assert.equal(windows.sessionWindowFor('Alpha', f.inventory, f.read()), null);
      assert.equal(windows.claimRecoveredWindow('Alpha', f.inventory, { read: f.read }), null);
    });
    assert.equal(hasSweepWork(f.read(), { alive, now: f.at, logicalGraceMs: GRACE, pidGraceMs: 0 }), false);
    assert.deepEqual(await ownerContext.run(owner, () => f.sweep()), []);
    const { call } = f.bridge(owner);
    const result = await call('dia_window_close', { windowId: 'w' });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /another agent session/);
    assert.deepEqual(f.closed, []);
  }
  assert.equal(f.entry('w').closeRequested, undefined);
});

test('once the grace runs out with no live owner the window is an orphan and the sweep closes it', async t => {
  const f = fixture(t);
  f.register('w', { pid: DEAD, ...turn1 });
  assert.ok(windows.updateWindowLifecycle(f.entry('w'), { lastUsedAt: now }, f.dir));
  f.at = now + GRACE - 1;
  assert.equal(f.classify().w, 'other_agent');
  assert.equal(hasSweepWork(f.read(), { alive, now: f.at, logicalGraceMs: GRACE, pidGraceMs: 0 }), false);
  f.at = now + GRACE;
  assert.equal(f.classify().w, 'orphaned_agent');
  assert.equal(hasSweepWork(f.read(), { alive, now: f.at, logicalGraceMs: GRACE, pidGraceMs: 0 }), true);
  assert.deepEqual(await f.sweep(), ['w']);
  assert.deepEqual(f.closed, ['w']); assert.equal(f.entry('w'), undefined);
});

test('a live creator keeps a logical window alive past the grace', () => {
  const entry = { windowId: 'w', pid: process.pid, logicalOwner: 'thr_A', createdAt: new Date(now - 10 * GRACE).toISOString() };
  ownerContext.run({ pid: DEAD, logicalOwner: 'thr_B' }, () => assert.equal(entryAlive(entry, { alive, now, logicalGraceMs: GRACE }), true));
});

test('bridge exit keeps a logical owner window but still closes a requested one and plain PID windows', async t => {
  const f = fixture(t);
  f.register('logical', { pid: process.pid, ...turn1 });
  f.register('requested', { pid: process.pid, ...turn1 });
  assert.ok(windows.requestWindowClose(f.entry('requested'), f.dir));
  const logical = f.bridge({ pid: process.pid, logicalOwner: 'thr_A' });
  await logical.bridge.closeOwnWindows();
  assert.deepEqual(f.closed, ['requested']);
  assert.ok(f.entry('logical')); assert.equal(f.entry('logical').closeRequested, undefined);
  // The same exit without a logical owner closes the bridge's own windows.
  f.register('plain', { pid: process.pid });
  const plain = f.bridge({ pid: process.pid });
  await plain.bridge.closeOwnWindows();
  assert.deepEqual(f.closed, ['requested', 'plain']);
  assert.ok(f.entry('logical'));
});

test('a deferred exit requests no close for a logical owner window, only for plain PID windows', async t => {
  const f = fixture(t);
  f.register('logical', { pid: process.pid, ...turn1 });
  f.register('plain', { pid: process.pid });
  f.bridge({ pid: process.pid, logicalOwner: 'thr_A' }).bridge.deferOwnWindows();
  f.bridge({ pid: process.pid }).bridge.deferOwnWindows();
  assert.equal(f.entry('logical').closeRequested, undefined);
  assert.ok(f.entry('plain').closeRequested);
});

test('dia_window_close closes the owner logical window at once, and a close request skips the grace', async t => {
  const f = fixture(t);
  f.register('w', { pid: DEAD, ...turn1 });
  const { call } = f.bridge({ pid: process.pid, logicalOwner: 'thr_A' });
  const result = await call('dia_window_close', { windowId: 'w' });
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  assert.deepEqual(f.closed, ['w']); assert.equal(f.entry('w'), undefined);
  // Another thread's reserved window with a close request is swept despite the grace.
  f.register('requested', { pid: DEAD, logicalOwner: 'thr_C' });
  assert.ok(windows.requestWindowClose(f.entry('requested'), f.dir));
  assert.equal(hasSweepWork(f.read(), { alive, now: f.at, logicalGraceMs: GRACE, pidGraceMs: 0 }), true);
  assert.deepEqual(await f.sweep(), ['requested']);
});

test('a crashed PID-only bridge window is kept for the PID grace, then swept', async t => {
  const f = fixture(t);
  f.register('crashed', { pid: DEAD });
  assert.ok(windows.updateWindowLifecycle(f.entry('crashed'), { lastUsedAt: now - 10_000 }, f.dir));
  const options = { alive, now: f.at, logicalGraceMs: GRACE, pidGraceMs: 60_000 };
  assert.equal(f.classify().crashed, 'orphaned_agent', 'classification stays strict');
  assert.equal(hasSweepWork(f.read(), options), false);
  assert.deepEqual(await f.sweep({ pidGraceMs: 60_000 }), []);
  // No valid timestamp: no grace.
  f.register('untimed', { pid: DEAD, createdAt: 'invalid' });
  assert.equal(hasSweepWork(f.read(), options), true);
  windows.unregisterWindow('untimed', f.dir); f.inventory = f.inventory.filter(window => window.id !== 'untimed');
  // A close request is never held back.
  f.register('asked', { pid: DEAD });
  assert.ok(windows.requestWindowClose(f.entry('asked'), f.dir));
  assert.deepEqual(await f.sweep({ pidGraceMs: 60_000 }), ['asked']);
  f.at = now + 50_000;
  assert.equal(hasSweepWork(f.read(), { ...options, now: f.at }), true);
  assert.deepEqual(await f.sweep({ pidGraceMs: 60_000 }), ['crashed']);
});

test('hasSweepWork leaves a dead owner keepOpen window to the periodic sweep unless a close is asked or running', () => {
  const dead = { windowId: 'w', pid: DEAD, createdAt: new Date(now - 10 * GRACE).toISOString(), keepOpen: true };
  const options = { alive, now, logicalGraceMs: GRACE, pidGraceMs: 0 };
  assert.equal(hasSweepWork([dead], options), false);
  assert.equal(hasSweepWork([{ ...dead, closeRequested: new Date(now).toISOString() }], options), true);
  assert.equal(hasSweepWork([{ ...dead, closing: true }], options), true);
  assert.equal(hasSweepWork([{ ...dead, keepOpen: false }], options), true);
});

// The user navigated a bound tab in a named window (a payment or sign-in step).
function navigatedBinding(f, windowId) {
  const targetId = `${windowId}-target`;
  const binding = { tabId: `${windowId}-tab`, windowId, targetId, nav: { entryId: 1, index: 0, entryIds: [1] } };
  const history = { currentIndex: 1, entries: [{ id: 1, url: 'https://example.test/', transitionType: 'typed' },
    { id: 2, url: 'https://bank.test/pay', userTypedURL: 'https://bank.test/pay', transitionType: 'typed' }] };
  return { tabs: { tabBindings: new Map([[binding.tabId, binding]]) }, binding,
    cdp: { getBrowserTargets: async () => [{ type: 'page', targetId, url: 'https://bank.test/pay' }],
      callTarget: async (target, method) => { assert.equal(method, 'Page.getNavigationHistory'); return history; } } };
}

test('bridge exit keeps a named window the user navigated in for good, past the grace', async t => {
  const f = fixture(t);
  f.register('w', { pid: process.pid, ...turn1 });
  const nav = navigatedBinding(f, 'w');
  const { bridge } = f.bridge({ pid: process.pid, logicalOwner: 'thr_A' }, nav);
  await bridge.closeOwnWindows();
  assert.deepEqual(f.closed, []);
  assert.equal(f.entry('w').keepOpen, true, 'kept for the user');
  assert.equal(nav.binding.pendingNavigation.change.kind, 'outside');
  assert.ok(f.logs.some(line => line.name === 'window.kept_after_outside_navigation'));
  // Its creator gone and the grace long over, no sweep closes it.
  f.at = now + 10 * GRACE;
  for (const owner of [{ pid: DEAD, logicalOwner: 'thr_B' }, { pid: DEAD, logicalOwner: 'thr_A' }]) {
    assert.deepEqual(await ownerContext.run(owner, () => f.sweep({ alive: () => false })), []);
  }
  assert.ok(f.entry('w'));
});

test('a deferred exit also keeps a named window with an outside navigation', async t => {
  const f = fixture(t);
  f.register('w', { pid: process.pid, ...turn1 });
  const nav = navigatedBinding(f, 'w');
  nav.binding.pendingNavigation = { state: { entryId: 2, index: 1, entryIds: [1, 2] }, change: { kind: 'outside', entryId: 2, to: 'https://bank.test/pay' } };
  f.bridge({ pid: process.pid, logicalOwner: 'thr_A' }, nav).bridge.deferOwnWindows();
  assert.equal(f.entry('w').keepOpen, true);
  assert.equal(f.entry('w').closeRequested, undefined);
});

test('in-flight records belong to their creating process: a dead turn pending or closing record is dead for its own thread too', () => {
  const pending = { pending: true, seed: 'about:blank#dia-agent-window-1', pid: DEAD, logicalOwner: 'thr_A', createdAt: new Date(now).toISOString() };
  const closing = { windowId: 'c', closing: true, pid: DEAD, logicalOwner: 'thr_A', createdAt: new Date(now).toISOString() };
  ownerContext.run({ pid: process.pid, logicalOwner: 'thr_A' }, () => {
    assert.equal(entryAlive(pending, { alive, now, logicalGraceMs: GRACE }), false);
    assert.equal(entryAlive(closing, { alive, now, logicalGraceMs: GRACE }), false);
    assert.doesNotThrow(() => windows.assertProfileNotClosing('Alpha', [{ ...closing, profileName: 'Alpha' }]), 'a dead turn close never blocks the next turn');
  });
  ownerContext.run({ pid: DEAD, logicalOwner: 'thr_A' }, () => {
    assert.throws(() => windows.assertProfileNotClosing('Alpha', [{ ...closing, profileName: 'Alpha' }]), /closing/, 'the process running the close is still blocked');
  });
  assert.equal(entryAlive({ ...pending, pid: process.pid }, { alive, now, logicalGraceMs: GRACE }), true, 'a live creator keeps it');
});

test('the pending listing never shows another conversation name', () => {
  const rows = windows.pendingAgentWindows([{ pending: true, seed: 'about:blank#dia-agent-window-1', pid: DEAD, logicalOwner: 'thr_secret', createdAt: new Date(now).toISOString() }], now);
  assert.equal(rows.length, 1); assert.equal(Object.hasOwn(rows[0], 'logicalOwner'), false);
});

test('the pending listing leaves out the matching baseline that the stored record keeps', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dia-pending-listing-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seed = 'about:blank#dia-agent-window-baseline';
  const baseline = { beforeWindowIds: ['w1'], beforeTabsByWindow: [{ id: 'w1', tabIds: ['t1', 't2'] }], beforeTabIds: ['t1', 't2'], beforeTargetIds: ['target-1'],
    seedProfiles: [{ profile: 'Alpha', browserContextId: 'ctx-Alpha' }] };
  windows.registerPendingWindow(seed, { dir, label: 'Invoice export', profileName: 'Alpha', keepOpen: true, logicalOwner: 'thr_secret', createdAt, seedTargetId: 'seed-target', cdpWindowId: 42, ...baseline });
  const stored = windows.readRegistry(dir);
  for (const rows of [windows.pendingAgentWindows(stored, now), windows.windowCreationRecords(dir)]) {
    assert.equal(rows.length, 1);
    for (const key of [...Object.keys(baseline), 'logicalOwner']) assert.equal(Object.hasOwn(rows[0], key), false, `${key} is not listed`);
    const { ageMs, ...row } = rows[0];
    assert.ok(ageMs >= 60_000);
    const { logicalOwner: _owner, ...operational } = Object.fromEntries(Object.entries(stored[0]).filter(([key]) => !Object.hasOwn(baseline, key)));
    assert.deepEqual(row, { ...operational, recordId: 'pending-baseline', state: 'pending', reason: 'identity_unresolved' }, 'every other field is listed');
    assert.equal(row.seedTargetId, 'seed-target'); assert.equal(row.cdpWindowId, 42); assert.equal(row.keepOpen, true); assert.equal(row.label, 'Invoice export');
  }
  const [kept] = windows.readRegistry(dir);
  assert.equal(kept.logicalOwner, 'thr_secret');
  for (const [key, value] of Object.entries(baseline)) assert.deepEqual(kept[key], value, `${key} stays on disk for matching`);
});

test('the pending listing shows only its listed fields, so a new stored field never bloats it', () => {
  const [row] = windows.pendingAgentWindows([{ pending: true, seed: 'about:blank#dia-agent-window-1', pid: DEAD, profileName: 'Alpha', createdAt, futureBaseline: ['x'.repeat(40_000)] }], now);
  assert.deepEqual(row, { pending: true, seed: 'about:blank#dia-agent-window-1', pid: DEAD, profileName: 'Alpha', createdAt, recordId: 'pending-1', state: 'pending', reason: 'identity_unresolved', ageMs: 60_000 });
});

test('the pending listing keeps the closing marker and window id of a record being cleaned up', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dia-pending-closing-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  windows.registerPendingWindow('about:blank#dia-agent-window-cleanup', { dir, profileName: 'Alpha', createdAt, seedTargetId: 'seed-target', sessionId: 'session-1', daemonStartedAt: createdAt,
    closing: true, windowId: 4242, reason: 'empty_seed_gone_cleanup', beforeWindowIds: ['w1'] });
  for (const rows of [windows.pendingAgentWindows(windows.readRegistry(dir), now), windows.windowCreationRecords(dir)]) {
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.equal(row.closing, true); assert.equal(row.windowId, '4242'); assert.equal(row.recordId, 'pending-cleanup');
    assert.equal(row.state, 'pending'); assert.equal(row.reason, 'empty_seed_gone_cleanup');
    assert.equal(row.sessionId, 'session-1'); assert.equal(row.daemonStartedAt, createdAt);
    assert.equal(Object.hasOwn(row, 'beforeWindowIds'), false);
  }
});

// A window kept for the user (keepOpen: they navigated in it, or it was handed
// off) is never closed by a sweep, but past the grace it is theirs: a later turn
// must not open its tabs there.
test('sessionWindowFor never reuses a past-grace keepOpen window from an earlier turn', t => {
  const f = fixture(t);
  f.register('kept', { pid: DEAD, keepOpen: true, ...turn1 });
  assert.equal(f.entry('kept').keepOpen, true);
  ownerContext.run({ pid: process.pid, logicalOwner: 'thr_A' }, () => {
    const lookup = at => windows.sessionWindowFor('Alpha', f.inventory, f.read(), undefined, undefined, undefined, { alive, now: at, logicalGraceMs: GRACE })?.windowId ?? null;
    assert.equal(lookup(now), 'kept', 'within the grace it is still the turn window');
    assert.equal(lookup(now - 60_000 + GRACE), null, 'past the grace keepOpen does not hold it for reuse');
    assert.equal(lookup(now + 10 * GRACE), null);
  });
  assert.equal(f.entry('kept').keepOpen, true, 'the lookup leaves the record untouched');
});

test('sessionWindowFor reuses an earlier turn window only while it is held, and this process windows always', t => {
  const f = fixture(t);
  f.register('w', { pid: DEAD, ...turn1 });
  ownerContext.run({ pid: process.pid, logicalOwner: 'thr_A' }, () => {
    const lookup = at => windows.sessionWindowFor('Alpha', f.inventory, f.read(), undefined, undefined, undefined, { alive, now: at, logicalGraceMs: GRACE })?.windowId ?? null;
    assert.equal(lookup(now), 'w', 'within the grace');
    assert.equal(lookup(now - 60_000 + GRACE - 1), 'w', 'just inside the grace');
    assert.equal(lookup(now - 60_000 + GRACE), null, 'past the grace: eligible for its own sweep');
    // A live creator (another bridge of the same conversation) keeps it held.
    assert.equal(windows.sessionWindowFor('Alpha', f.inventory, f.read(), undefined, undefined, undefined, { alive: () => true, now: now + 10 * GRACE, logicalGraceMs: GRACE })?.windowId, 'w');
    // A window this very process opened is never filtered, however old.
    f.register('mine', { createdAt: new Date(now - 10 * GRACE).toISOString() });
    assert.equal(lookup(now + 10 * GRACE), 'mine');
  });
});
