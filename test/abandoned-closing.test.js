import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import * as windows from '../src/windows.js';
import { createBridge } from '../src/server.js';
import { createWindowSweeper } from '../src/window-sweep.js';
import { isolatedLifecycle, isolatedSweep } from './sweep-fixture.js';

const deadPid = 2147483647;
const seed = 'about:blank#dia-agent-window-abandoned';
const page = (id, url) => ({ id, profiles: [{ name: 'Alpha', tabs: [{ id: `${id}-tab`, url }] }] });
function fixture(t, { live = false, pid, legacy = false, pendingOnly = false, resolvedOnly = false, keepOpen = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-abandoned-test-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const registry = {
    readRegistry: () => windows.readRegistry(dir),
    registerWindow: (id, value) => windows.registerWindow(id, { ...value, dir }),
    registerPendingWindow: (url, value) => windows.registerPendingWindow(url, { ...value, dir }),
    unregisterWindow: id => windows.unregisterWindow(id, dir),
    unregisterPendingWindow: url => windows.unregisterPendingWindow(url, dir)
  };
  // A live owner's record is never older than the owner process (pidAlive checks start time).
  const common = { pid: pid ?? (live ? process.pid : deadPid), profileName: 'Alpha', createdAt: live ? new Date().toISOString() : '2026-11-01T00:00:00Z', closing: true, keepOpen };
  if (!pendingOnly) registry.registerWindow('agent', { ...common, ...(legacy ? {} : { seed, seedTargetId: 'seed-target' }) });
  if (!resolvedOnly) registry.registerPendingWindow(seed, { ...common, seedTargetId: 'seed-target', beforeWindowIds: ['owner'], ...(legacy ? {} : { windowId: 'agent' }) });
  const f = { registry, inventory: [page('owner', 'https://owner.test/')], targets: [{ type: 'page', targetId: 'owner-target', url: 'https://owner.test/' }], nativeReads: 0, targetReads: 0, closed: [], closedTargets: [], failNative: false, failTargets: false };
  f.readWindows = async () => { f.nativeReads++; if (f.failNative) throw Error('native inventory unavailable'); return f.inventory; };
  f.readTargets = async () => { f.targetReads++; if (f.failTargets) throw Error('CDP unavailable'); return f.targets; };
  f.sweep = async () => {
    const result = await windows.sweepAgentWindows({ windows: f.inventory, registry: registry.readRegistry(), alive: () => false, refreshRegistry: registry.readRegistry,
    readWindows: f.readWindows, targets: f.readTargets, register: registry.registerWindow, unregister: registry.unregisterWindow, unregisterPending: registry.unregisterPendingWindow,
    close: id => { f.closed.push(id); assert.fail('abandoned closing windows need an explicit close'); },
    closeTarget: id => { f.closedTargets.push(id); assert.fail('must not sweep surviving closing targets'); } });
    assert.deepEqual(f.closedTargets, []);
    return result;
  };
  const handlers = new Map();
  createBridge({ logger: () => {}, server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, windows: registry,
    readInventory: async () => ({ inventory: await f.readWindows() }),
    cdp: { getBrowserTargets: f.readTargets },
    dia: { closeDiaWindow: async id => { f.closed.push(id); f.inventory = f.inventory.filter(window => window.id !== id); f.targets = f.targets.filter(target => target.targetId !== 'seed-target'); } }
  });
  f.call = (tool, args = {}) => handlers.get(tool)({ windowId: 'agent', force: true, ...args });
  return f;
}

for (const legacy of [false, true]) test(`dead-owner closing records disappear only after fresh native/CDP absence, legacy=${legacy}`, async t => {
  const f = fixture(t, { legacy });
  await f.sweep();
  assert.deepEqual(f.registry.readRegistry(), []);
  assert.ok(f.nativeReads > 0 && f.targetReads > 0);
  assert.equal(windows.mainWindowId(f.inventory, f.registry.readRegistry()), 'owner');
});

for (const url of [seed, 'https://bank.test/challenge']) for (const legacy of [false, true]) test(`explicit close recovers a dead owner's ${legacy ? 'legacy' : 'identified'} surviving ${url === seed ? 'seed' : 'navigated window'}`, async t => {
  const f = fixture(t, { legacy, keepOpen: true }); f.inventory.unshift(page('agent', url)); f.targets.push({ type: 'page', targetId: 'seed-target', url });
  await f.sweep(); assert.equal(f.registry.readRegistry().length, 2); assert.deepEqual(f.closed, []);
  const result = await f.call('dia_window_close');
  assert.ok(!result.isError, JSON.stringify(result)); assert.deepEqual(f.closed, ['agent']);
  assert.deepEqual(f.registry.readRegistry(), []);
  assert.equal(windows.mainWindowId(f.inventory, f.registry.readRegistry()), 'owner');
});

for (const resource of ['window', 'target', 'both']) test(`a live owner remains protected even when ${resource} disappears`, async t => {
  const f = fixture(t, { live: true });
  if (resource === 'target') f.inventory.unshift(page('agent', seed));
  if (resource === 'window') f.targets.push({ type: 'page', targetId: 'seed-target', url: seed });
  await f.sweep(); assert.equal(f.registry.readRegistry().filter(entry => entry.closing).length, 2);
  const result = await f.call('dia_window_close'); assert.equal(result.isError, true); assert.match(result.content[0].text, /closing/);
  assert.deepEqual(f.closed, []);
});

for (const read of ['native', 'targets']) test(`read failure is not absence evidence: ${read}`, async t => {
  const f = fixture(t); f[read === 'native' ? 'failNative' : 'failTargets'] = true;
  await f.sweep(); assert.equal(f.registry.readRegistry().length, 2);
});

// 3 Dec: a dead owner's PID went to an unrelated new process. kill(pid, 0)
// alone kept the closing record "live" and refused the explicit close forever.
test('explicit close recovers a closing window whose dead owner PID was recycled', async t => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  t.after(() => child.kill('SIGKILL'));
  const f = fixture(t, { pid: child.pid, keepOpen: true }); f.inventory.unshift(page('agent', seed)); f.targets.push({ type: 'page', targetId: 'seed-target', url: seed });
  const result = await f.call('dia_window_close');
  assert.ok(!result.isError, JSON.stringify(result)); assert.deepEqual(f.closed, ['agent']);
  assert.deepEqual(f.registry.readRegistry(), []);
});

for (const resource of ['window', 'target']) test(`a dead owner's surviving ${resource} keeps closing identity`, async t => {
  const f = fixture(t);
  if (resource === 'window') f.inventory.unshift(page('agent', 'https://bank.test/challenge'));
  else f.targets.push({ type: 'page', targetId: 'seed-target', url: 'https://bank.test/challenge' });
  await f.sweep(); assert.equal(f.registry.readRegistry().length, 2); assert.deepEqual(f.closed, []);
});

for (const pendingOnly of [true, false]) test(`partial closing write remains recoverable, pendingOnly=${pendingOnly}`, async t => {
  const f = fixture(t, { pendingOnly, resolvedOnly: !pendingOnly }); f.inventory.unshift(page('agent', seed)); f.targets.push({ type: 'page', targetId: 'seed-target', url: seed });
  const result = await f.call('dia_window_close'); assert.ok(!result.isError, JSON.stringify(result));
  assert.deepEqual(f.registry.readRegistry(), []); assert.deepEqual(f.closed, ['agent']);
});

test('ambiguous dead pending windows are never promoted or force-closed', async t => {
  const f = fixture(t, { pendingOnly: true, legacy: true }); f.inventory.unshift(page('agent', seed), page('second', seed));
  f.targets.push({ type: 'page', targetId: 'seed-target', url: seed });
  const result = await f.call('dia_window_close'); assert.equal(result.isError, true); assert.match(result.content[0].text, /unresolved/);
  assert.deepEqual(f.closed, []); assert.equal(f.registry.readRegistry()[0].pending, true);
});

test('ambiguous legacy closing pairs are retained instead of inferring a target identity', async t => {
  const f = fixture(t, { legacy: true });
  const owner = f.registry.readRegistry().find(entry => !entry.pending);
  f.registry.registerWindow('second', { ...owner, closing: true });
  await f.sweep();
  assert.equal(f.registry.readRegistry().filter(entry => !entry.pending).length, 2);
  assert.equal(windows.mainWindowId(f.inventory, f.registry.readRegistry()), 'owner');
});

test('an unidentified legacy closing record is retained when CDP still reports unassigned targets', async t => {
  const f = fixture(t, { legacy: true, resolvedOnly: true }); f.targets = [{ targetId: 'unassigned' }];
  await f.sweep(); assert.equal(f.registry.readRegistry().length, 1);
});

test('a fresh ownership change while absence checks await cannot delete the new owner records', async t => {
  const f = fixture(t); let release, reached;
  const gate = new Promise(resolve => release = resolve), started = new Promise(resolve => reached = resolve);
  t.after(() => release());
  const reconciling = windows.reconcileAbandonedClosingWindows({ registry: f.registry.readRegistry(), refreshRegistry: f.registry.readRegistry,
    readWindows: f.readWindows, targets: async () => { reached(); await gate; return []; }, unregister: f.registry.unregisterWindow, unregisterPending: f.registry.unregisterPendingWindow });
  await started;
  for (const entry of f.registry.readRegistry()) {
    if (entry.pending) f.registry.registerPendingWindow(entry.seed, { ...entry, pid: process.pid });
    else f.registry.registerWindow(entry.windowId, { ...entry, pid: process.pid });
  }
  release(); await reconciling;
  assert.equal(f.registry.readRegistry().length, 2); assert.equal(f.registry.readRegistry().every(entry => entry.pid === process.pid), true);
});

for (const legacy of [false, true]) for (const pendingOnly of [false, true]) test(`force close cannot bypass a live partial closing record, legacy=${legacy} pendingOnly=${pendingOnly}`, async t => {
  const f = fixture(t, { live: true, legacy, pendingOnly, resolvedOnly: !pendingOnly });
  f.inventory.unshift(page('agent', seed)); f.targets.push({ type: 'page', targetId: 'seed-target', url: seed });
  const result = await f.call('dia_window_close');
  assert.equal(result.isError, true); assert.match(result.content[0].text, /closing/); assert.deepEqual(f.closed, []);
  assert.equal(f.registry.readRegistry()[0].closing, true);
});

for (const url of ['about:blank', 'https://bank.test/challenge']) test(`stored native ID recovers a pending-only orphan after seed identity is lost: ${url}`, async t => {
  const f = fixture(t, { pendingOnly: true }); f.inventory.unshift(page('agent', url));
  const result = await f.call('dia_window_close');
  assert.ok(!result.isError, JSON.stringify(result)); assert.deepEqual(f.closed, ['agent']); assert.deepEqual(f.registry.readRegistry(), []);
});

test('a proven native window ID closes only that orphan when another window shares its seed URL', async t => {
  const f = fixture(t, { pendingOnly: true }); f.inventory.unshift(page('agent', seed), page('second', seed));
  f.targets.push({ type: 'page', targetId: 'seed-target', url: seed }, { type: 'page', targetId: 'second-target', url: seed });
  const result = await f.call('dia_window_close');
  assert.ok(!result.isError, JSON.stringify(result)); assert.deepEqual(f.closed, ['agent']);
  assert.ok(f.inventory.some(window => window.id === 'second'));
});

test('duplicate native inventory IDs remain ambiguous even with stored closing identity', async t => {
  const f = fixture(t, { pendingOnly: true }); f.inventory.unshift(page('agent', seed), page('agent', seed));
  const result = await f.call('dia_window_close'); assert.equal(result.isError, true); assert.match(result.content[0].text, /unresolved/);
  assert.deepEqual(f.closed, []);
});

// Mixed partial writes: either the resolved or the pending sibling can carry
// the only closing marker; seed, navigated, and lost-target forms all survive.
for (const live of [true, false]) for (const resolvedClosing of [true, false]) for (const shape of ['seed', 'navigated', 'lost target']) test(`mixed closing state stays protected: live=${live} resolvedClosing=${resolvedClosing} shape=${shape}`, async t => {
  const f = fixture(t, { live, legacy: true });
  const resolved = f.registry.readRegistry().find(entry => !entry.pending), pending = f.registry.readRegistry().find(entry => entry.pending);
  f.registry.registerWindow(resolved.windowId, { ...resolved, closing: resolvedClosing });
  f.registry.registerPendingWindow(pending.seed, { ...pending, closing: !resolvedClosing });
  const url = shape === 'seed' ? seed : 'https://bank.test/challenge';
  f.inventory.unshift(page('agent', url));
  if (shape !== 'lost target') f.targets.push({ type: 'page', targetId: 'seed-target', url });
  await f.sweep(); assert.deepEqual(f.closed, []);
  const listing = JSON.parse((await f.call('dia_windows', { detail: 'full' })).content[0].text);
  assert.equal(listing.windows.find(window => window.id === 'agent').closing, true);
  const result = await f.call('dia_window_close');
  if (live) {
    assert.equal(result.isError, true); assert.match(result.content[0].text, /closing/); assert.deepEqual(f.closed, []);
  } else {
    assert.ok(!result.isError, JSON.stringify(result)); assert.deepEqual(f.closed, ['agent']); assert.deepEqual(f.registry.readRegistry(), []);
  }
});

for (const identity of ['pending record', 'both closing', 'resolved closing', 'pending closing']) for (const shape of ['empty', 'missing', 'blank', 'navigated', 'vanished', 'duplicate']) test(`native closing identity wins over a copied seed: ${identity}, ${shape}`, async t => {
  const f = fixture(t, { pendingOnly: identity === 'pending record', legacy: identity !== 'pending record' });
  if (identity === 'pending closing') {
    const resolved = f.registry.readRegistry().find(entry => !entry.pending);
    f.registry.registerWindow(resolved.windowId, { ...resolved, closing: false });
  } else if (identity === 'resolved closing') {
    const pending = f.registry.readRegistry().find(entry => entry.pending);
    f.registry.registerPendingWindow(seed, { ...pending, closing: false });
  }
  const urls = { empty: '', missing: undefined, blank: 'about:blank', navigated: 'https://bank.test/challenge', duplicate: 'https://bank.test/challenge' };
  if (shape !== 'vanished') f.inventory.unshift(page('agent', urls[shape]));
  if (shape === 'duplicate') f.inventory.unshift(page('agent', urls[shape]));
  f.inventory.unshift(page('foreign', seed));
  f.targets.push({ type: 'page', targetId: 'seed-target', url: 'https://bank.test/challenge' }, { type: 'page', targetId: 'foreign-target', url: seed });
  const listing = JSON.parse((await f.call('dia_windows', { detail: 'full' })).content[0].text);
  assert.ok(['user', 'unknown'].includes(listing.windows.find(window => window.id === 'foreign').owner));
  assert.ok(!f.registry.readRegistry().some(entry => entry.windowId === 'foreign'));
  const foreignClose = await f.call('dia_window_close', { windowId: 'foreign' });
  assert.equal(foreignClose.isError, true); assert.deepEqual(f.closed, []);
  if (!['vanished', 'duplicate'].includes(shape)) {
    const ownClose = await f.call('dia_window_close');
    assert.ok(!ownClose.isError, JSON.stringify(ownClose)); assert.deepEqual(f.closed, ['agent']);
  }
});

test('a native closing identity written during promotion prevents a stale URL match', async t => {
  const f = fixture(t, { legacy: true, pendingOnly: true });
  const pending = f.registry.readRegistry()[0];
  f.registry.registerPendingWindow(seed, { ...pending, closing: false });
  f.inventory.unshift(page('agent', 'https://bank.test/challenge'), page('foreign', seed));
  await windows.resolvePendingWindows(f.inventory, f.registry.readRegistry(), { targets: f.readTargets,
    register: f.registry.registerWindow, unregisterPending: f.registry.unregisterPendingWindow,
    refreshRegistry: () => { f.registry.registerPendingWindow(seed, { ...pending, windowId: 'agent', closing: true }); return f.registry.readRegistry(); } });
  assert.ok(!f.registry.readRegistry().some(entry => entry.windowId === 'foreign'));
  assert.equal(f.registry.readRegistry().find(entry => entry.pending).windowId, 'agent');
});

for (const legacy of [true, false]) for (const resolvedClosing of [true, false]) test(`absence reconciles both partial-write orders despite unrelated CDP targets: legacy=${legacy} resolvedClosing=${resolvedClosing}`, async t => {
  const f = fixture(t, { legacy });
  const resolved = f.registry.readRegistry().find(entry => !entry.pending), pending = f.registry.readRegistry().find(entry => entry.pending);
  f.registry.registerWindow(resolved.windowId, { ...resolved, closing: resolvedClosing });
  f.registry.registerPendingWindow(pending.seed, { ...pending, closing: !resolvedClosing });
  await f.sweep(); assert.deepEqual(f.registry.readRegistry(), []); assert.deepEqual(f.closed, []);
  await f.sweep(); assert.deepEqual(f.registry.readRegistry(), []);
});

for (const legacy of [true, false]) for (const resolvedClosing of [true, false]) for (const url of [seed, 'https://bank.test/challenge']) test(`an absent-window close preserves inherited closing identity while its target survives: legacy=${legacy} resolvedClosing=${resolvedClosing} navigated=${url !== seed}`, async t => {
  const f = fixture(t, { legacy });
  const resolved = f.registry.readRegistry().find(entry => !entry.pending), pending = f.registry.readRegistry().find(entry => entry.pending);
  f.registry.registerWindow(resolved.windowId, { ...resolved, closing: resolvedClosing });
  f.registry.registerPendingWindow(pending.seed, { ...pending, closing: !resolvedClosing });
  f.targets.push({ type: 'page', targetId: 'seed-target', url });
  const missingClose = await f.call('dia_window_close');
  assert.equal(missingClose.isError, true); assert.deepEqual(f.closed, []);
  assert.ok(f.registry.readRegistry().some(entry => !entry.pending && entry.windowId === 'agent'));
  f.inventory.unshift(page('foreign', seed)); f.targets.push({ type: 'page', targetId: 'foreign-target', url: seed });
  const listing = JSON.parse((await f.call('dia_windows', { detail: 'full' })).content[0].text);
  assert.ok(['user', 'unknown'].includes(listing.windows.find(window => window.id === 'foreign').owner));
  const foreignClose = await f.call('dia_window_close', { windowId: 'foreign' });
  assert.equal(foreignClose.isError, true); assert.deepEqual(f.closed, []);
  f.inventory.unshift(page('agent', url));
  const ownClose = await f.call('dia_window_close');
  assert.ok(!ownClose.isError, JSON.stringify(ownClose)); assert.deepEqual(f.closed, ['agent']);
  const after = JSON.parse((await f.call('dia_windows', { detail: 'full' })).content[0].text);
  assert.equal(after.windows.find(window => window.id === 'foreign').owner, 'user');
});

for (const legacy of [true, false]) for (const resolvedClosing of [true, false]) for (const extra of ['new window', 'two new windows', 'old window new tab']) test(`unrelated native additions cannot strand a pending sibling without its identity: legacy=${legacy} resolvedClosing=${resolvedClosing} extra=${extra}`, async t => {
  const f = fixture(t, { legacy });
  const resolved = f.registry.readRegistry().find(entry => !entry.pending), pending = f.registry.readRegistry().find(entry => entry.pending);
  f.registry.registerWindow(resolved.windowId, { ...resolved, closing: resolvedClosing });
  f.registry.registerPendingWindow(pending.seed, { ...pending, closing: !resolvedClosing });
  const foreignId = extra === 'old window new tab' ? 'owner' : 'foreign';
  if (extra === 'old window new tab') f.inventory[0].profiles[0].tabs.push({ id: 'foreign-tab', url: 'https://unrelated.test/' });
  else f.inventory.unshift(page('foreign', 'https://unrelated.test/'));
  if (extra === 'two new windows') { const other = page('second', 'https://unrelated.test/'); other.profiles[0].name = 'Kilo'; f.inventory.unshift(other); }
  f.targets.push({ type: 'page', targetId: 'foreign-target', url: 'https://unrelated.test/' });
  await f.sweep(); assert.deepEqual(f.registry.readRegistry(), []); assert.deepEqual(f.closed, []);
  f.inventory.find(window => window.id === foreignId).profiles[0].tabs.at(-1).url = seed;
  f.targets.find(target => target.targetId === 'foreign-target').url = seed;
  await f.sweep(); assert.deepEqual(f.registry.readRegistry(), []); assert.deepEqual(f.closed, []);
  const result = await f.call('dia_window_close', { windowId: foreignId });
  assert.equal(result.isError, true); assert.match(result.content[0].text, /user's own/); assert.deepEqual(f.closed, []);
});

for (const legacy of [true, false]) for (const resolvedClosing of [true, false]) test(`sweep discards reconciled snapshots before a foreign seed can appear: legacy=${legacy} resolvedClosing=${resolvedClosing}`, async t => {
  const f = fixture(t, { legacy });
  const resolved = f.registry.readRegistry().find(entry => !entry.pending), pending = f.registry.readRegistry().find(entry => entry.pending);
  f.registry.registerWindow(resolved.windowId, { ...resolved, closing: resolvedClosing });
  f.registry.registerPendingWindow(pending.seed, { ...pending, closing: !resolvedClosing });
  f.inventory.unshift(page('foreign', 'https://unrelated.test/'));
  f.targets.push({ type: 'page', targetId: 'foreign-target', url: 'https://unrelated.test/' });
  f.readTargets = async () => {
    if (++f.targetReads > 1) { f.targets.at(-1).url = seed; f.inventory[0].profiles[0].tabs[0].url = seed; }
    return f.targets;
  };
  await f.sweep();
  assert.deepEqual(f.registry.readRegistry(), []); assert.deepEqual(f.closed, []); assert.equal(f.targetReads, 1);
});

for (const transition of ['removed', 'promoted', 'owner changed', 'keepOpen']) test(`sweep revalidates pending ownership after target reads: ${transition}`, async t => {
  const f = fixture(t, { legacy: true, pendingOnly: true });
  const pending = f.registry.readRegistry()[0]; f.registry.registerPendingWindow(seed, { ...pending, closing: false });
  f.inventory.unshift(page('agent', seed)); f.targets.push({ type: 'page', targetId: 'seed-target', url: seed });
  let release, reached;
  const gate = new Promise(resolve => release = resolve), started = new Promise(resolve => reached = resolve);
  t.after(() => release());
  f.readTargets = async () => { reached(); await gate; return f.targets; };
  const sweeping = f.sweep(); await started;
  if (transition === 'promoted') { f.registry.registerWindow('agent', { ...pending, closing: false, recoveredFromPending: true, adopted: true }); f.registry.unregisterPendingWindow(seed); }
  else if (transition === 'removed') f.registry.unregisterPendingWindow(seed);
  else f.registry.registerPendingWindow(seed, { ...pending, closing: false, ...(transition === 'owner changed' ? { pid: process.pid } : { keepOpen: true }) });
  release(); await sweeping;
  assert.deepEqual(f.closedTargets, []); assert.deepEqual(f.closed, []);
});

// What a list read before the dead bridge's close would still show.
const olderList = [page('agent', seed), page('owner', 'https://owner.test/')];
const absenceCases = [
  ['identified pair', {}, true], ['legacy pair', { legacy: true }, true],
  ['resolved record alone', { resolvedOnly: true }, true], ['pending record with its window ID', { pendingOnly: true }, true],
  ['pending record without a window ID', { pendingOnly: true, legacy: true }, false]
];
for (const [name, options, recorded] of absenceCases) test(`a reconciled close ${recorded ? 'is recorded before its claim goes' : 'without a known window records nothing'}: ${name}`, async t => {
  const f = fixture(t, options), dir = mkdtempSync(join(tmpdir(), 'dia-abandoned-closed-')), claims = [];
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const show = () => { const registry = f.registry.readRegistry(); return [windows.classifyWindows(olderList, registry, { dir })[0].owner, windows.mainWindowId(olderList, registry, { dir })]; };
  const drop = operation => id => { claims.push(windows.closedWindowRecords({ dir }).has('agent')); operation(id); };
  if (recorded) assert.deepEqual(show(), ['orphaned_agent', 'owner']);
  await windows.reconcileAbandonedClosingWindows({ registry: f.registry.readRegistry(), refreshRegistry: f.registry.readRegistry, readWindows: f.readWindows, targets: f.readTargets,
    unregister: drop(f.registry.unregisterWindow), unregisterPending: drop(f.registry.unregisterPendingWindow), recordClosed: entry => windows.recordClosedWindow(entry, { dir }) });
  assert.deepEqual(f.registry.readRegistry(), []); assert.ok(claims.length); assert.ok(claims.every(value => value === recorded));
  assert.deepEqual([...windows.closedWindowRecords({ dir }).keys()], recorded ? ['agent'] : []);
  if (recorded) assert.deepEqual(show(), ['orphaned_agent', 'owner']);
});

test('a pending close that could be either of two windows names neither', async t => {
  const f = fixture(t, { legacy: true }), recorded = [];
  const resolved = f.registry.readRegistry().find(entry => !entry.pending);
  // Both windows carry the pending record's seed; it holds no window ID of its own.
  for (const id of ['agent', 'second']) f.registry.registerWindow(id, { ...resolved, seed, seedTargetId: 'seed-target' });
  await windows.reconcileAbandonedClosingWindows({ registry: f.registry.readRegistry(), refreshRegistry: f.registry.readRegistry, readWindows: f.readWindows, targets: f.readTargets,
    unregister: f.registry.unregisterWindow, unregisterPending: f.registry.unregisterPendingWindow, recordClosed: entry => recorded.push([entry.windowId, Boolean(entry.pending)]) });
  assert.deepEqual(f.registry.readRegistry(), []); assert.deepEqual(recorded.sort(), [['agent', false], ['second', false]]);
});

for (const survivor of ['window', 'target', 'native read', 'target read']) test(`no closed-window record without proof of absence: ${survivor}`, async t => {
  const f = fixture(t);
  if (survivor === 'window') f.inventory.unshift(page('agent', seed));
  if (survivor === 'target') f.targets.push({ type: 'page', targetId: 'seed-target', url: seed });
  f.failNative = survivor === 'native read'; f.failTargets = survivor === 'target read';
  await windows.reconcileAbandonedClosingWindows({ registry: f.registry.readRegistry(), refreshRegistry: f.registry.readRegistry, readWindows: f.readWindows, targets: f.readTargets,
    unregister: f.registry.unregisterWindow, unregisterPending: f.registry.unregisterPendingWindow, recordClosed: () => assert.fail('nothing was proven closed') });
  assert.equal(f.registry.readRegistry().length, 2);
});

// A bridge on its way out counts its own closing records as abandoned, so shutdown reconciles them too.
for (const [caller, options, owner] of [
  ['dia_window_close', {}, 'orphaned_agent'], ['sweep', {}, 'orphaned_agent'],
  ['shutdown', { live: true }, 'this_session'], ['shutdown', { live: true, pendingOnly: true }, 'this_session']
]) test(`${caller} never leaves a reconciled window looking like the user's${options.pendingOnly ? ', pending record alone' : ''}`, async t => {
  const f = fixture(t, options), handlers = new Map(), sweepOptions = isolatedSweep();
  if (caller === 'sweep') {
    const sweeper = createWindowSweeper({ ...sweepOptions, readInventory: async () => ({ inventory: await f.readWindows() }), readRegistry: f.registry.readRegistry,
      sweepAgentWindows: windows.sweepAgentWindows, targets: f.readTargets, close: () => assert.fail('already gone'), closeTarget: () => assert.fail('already gone'),
      register: f.registry.registerWindow, registerIfAbsent: f.registry.registerWindow, retain: () => assert.fail('nothing conflicts'),
      unregister: f.registry.unregisterWindow, unregisterPending: f.registry.unregisterPendingWindow, logger: () => {} });
    const result = await sweeper.prepareCreate({ inventory: f.inventory });
    assert.deepEqual(result.closed, []); assert.equal(result.changed, true);
  }
  const bridge = createBridge({ sweepOptions, lifecycleOptions: isolatedLifecycle(), logger: () => {}, windows: f.registry,
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, readInventory: async () => ({ inventory: await f.readWindows() }),
    cdp: { getBrowserTargets: f.readTargets }, dia: { closeDiaWindow: () => assert.fail('already gone') } });
  t.after(() => bridge.stopSweeps());
  if (caller === 'dia_window_close') {
    const result = await handlers.get('dia_window_close')({ windowId: 'agent', force: true });
    assert.match(result.content[0].text, /Unknown Dia window/);
  }
  if (caller === 'shutdown') {
    assert.equal(f.registry.readRegistry().length, options.pendingOnly ? 1 : 2);
    await bridge.closeOwnWindows();
  }
  assert.deepEqual(f.registry.readRegistry(), []); assert.ok(windows.closedWindowRecords({ dir: sweepOptions.dir }).has('agent'));
  f.inventory = olderList;
  const listed = JSON.parse((await handlers.get('dia_windows')({ detail: 'full' })).content[0].text);
  assert.equal(listed.windows.find(row => row.id === 'agent').owner, owner); assert.equal(listed.mainWindowId, 'owner');
});
