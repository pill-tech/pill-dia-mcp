import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, openSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWindowLifecycle } from '../src/window-lifecycle.js';
import { createWindowSweeper } from '../src/window-sweep.js';
import { FREEZE_REASONS } from '../src/freeze-metadata.js';
import { safeLine } from '../src/toollog.js';
import { summarizeDay, rollupDay, rollupPending } from '../src/log-rollup.js';
import { formatReport } from '../src/log-report.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-freeze-tick-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = { dir, at: 1_800_000, owner: 'this_session', logs: [], calls: [], groups: 0, lookups: 0, state: 'normal' };
  f.window = { id: 'abcd', profiles: [{ tabs: [{ id: 'tab', url: 'https://fixture.test/' }] }] };
  f.inventory = [f.window];
  f.entries = [{ windowId: 'abcd', pid: process.pid, createdAt: new Date(0).toISOString(), lifecycleVersion: 1,
    lastUsedAt: 0, lifecycleTargets: [{ tabId: 'tab', targetId: 'target' }] }];
  f.options = { dir, now: () => f.at, read: () => f.entries,
    classify: windows => windows.map(window => ({ ...window, owner: window.owner || f.owner, keepOpen: Boolean(f.entries.find(entry => entry.windowId === window.id)?.keepOpen) })),
    acquire: async () => { f.onAcquire?.(); return f.busy ? null : openSync('/dev/null', 'r'); },
    update: (entry, patch) => {
      if (f.updateFailed) return null;
      const next = { ...entry, ...patch }; f.entries = f.entries.map(row => row.windowId === entry.windowId ? next : row); return next;
    },
    targets: async () => { f.groups++; if (f.fail) throw Error('fixture failure'); return f.live ?? [{ type: 'page', targetId: 'target', url: 'https://fixture.test/' }]; },
    getWindowForTarget: async () => { f.lookups++; f.onLookup?.(); return { windowId: 11, bounds: { windowState: f.state } }; },
    callTarget: async (_page, method, params) => { f.calls.push({ method, params }); return { result: { value: 'visible' } }; },
    log: (name, fields) => f.logs.push(safeLine({ component: 'windows', kind: fields.ok === false ? 'error' : 'event', name, ...fields })) };
  f.manager = createWindowLifecycle(f.options);
  f.freeze = () => f.manager.freeze({ windows: f.inventory, assertLeader() {} });
  f.tick = () => f.logs.filter(row => row.name === 'window.freeze_tick').at(-1).props;
  return f;
}

const scenarios = {
  frontmost: f => { f.window.frontmost = true; },
  failed_before: f => { f.manager.unavailable('abcd'); },
  busy: f => { f.busy = true; },
  no_record: f => { f.onAcquire = () => { f.entries = []; }; },
  already_frozen: f => { f.entries[0].frozen = { at: 0 }; },
  closing: f => { f.onAcquire = () => { f.entries[0].closing = true; }; },
  owner_changed: f => { f.onAcquire = () => { f.owner = 'unknown'; }; },
  old_bridge: f => { delete f.entries[0].lifecycleVersion; },
  orphan_not_keepopen: f => { f.owner = 'orphaned_agent'; },
  idle_unknown: f => { delete f.entries[0].lastUsedAt; f.entries[0].createdAt = 'invalid'; },
  not_idle: f => { f.entries[0].lastUsedAt = f.at; },
  window_state: f => { f.state = 'minimized'; },
  identity_changed: f => { f.onLookup = () => { f.entries = [{ ...f.entries[0], createdAt: 'changed' }]; }; },
  update_failed: f => { f.updateFailed = true; },
  froze: () => {},
  failed: f => { f.fail = true; },
  no_proven_target: f => { delete f.entries[0].lifecycleTargets; f.window.profiles[0].tabs[0].url = 'https://moved.test/'; }
};
for (const reason of FREEZE_REASONS) test(`freeze tick reason: ${reason}`, async t => {
  const f = fixture(t); scenarios[reason](f); await f.freeze();
  assert.equal(f.logs.filter(row => row.name === 'window.freeze_tick').length, 1);
  assert.deepEqual(f.tick().reasons, { [reason]: 1 });
  assert.equal(f.tick().agentWindows, 1); assert.equal(f.tick().windows[0].reason, reason);
  const reachesGroup = ['window_state', 'identity_changed', 'update_failed', 'froze', 'failed', 'no_proven_target'].includes(reason);
  assert.equal(f.groups, reachesGroup ? 1 : 0, 'early skip must not discover targets');
  if (!reachesGroup) { assert.equal(f.calls.length, 0); assert.equal(f.lookups, 0); }
  assert.equal(f.tick().froze, reason === 'froze' ? 1 : 0); assert.equal(f.tick().failed, reason === 'failed' ? 1 : 0);
  if (reason === 'failed') {
    const event = f.logs.find(row => row.name === 'window.freeze');
    assert.equal(event.ok, false); assert.equal(event.props.reason, 'idle'); assert.equal(event.props.targetCount, 0);
    f.fail = false; await f.freeze(); assert.deepEqual(f.tick().reasons, { failed_before: 1 }); assert.equal(f.groups, 1);
  }
  if (reason === 'froze') { assert.equal(f.tick().frozenStock, 1); assert.equal(f.tick().windows[0].frozen, true); assert.equal(f.tick().idleNotFrozen, 0); }
});

test('zero-window tick still emits once; user/unknown windows contribute counts only', async t => {
  const f = fixture(t); f.inventory = []; await f.freeze();
  assert.equal(f.tick().agentWindows, 0); assert.deepEqual(f.tick().windows, []);
  f.inventory = [{ ...f.window, id: 'PRIVATE-user', owner: 'user' }, { ...f.window, id: 'PRIVATE-unknown', owner: 'unknown' }];
  await f.freeze(); assert.equal(f.tick().notAgent, 2); assert.equal(f.tick().agentWindows, 0);
  assert.doesNotMatch(JSON.stringify(f.tick()), /PRIVATE/); assert.equal(f.groups, 0);
});

test('window detail cap does not truncate aggregate idle skip counts', async t => {
  const f = fixture(t);
  f.inventory = Array.from({ length: 35 }, (_, i) => ({ ...f.window, id: String(100 + i), frontmost: true }));
  f.entries = f.inventory.map(window => ({ ...f.entries[0], windowId: window.id }));
  await f.freeze();
  const props = f.tick();
  assert.equal(props.windows.length, 30); assert.equal(props.windowsTruncated, 5); assert.equal(props.agentWindows, 35);
  assert.equal(props.idleNotFrozen, 35); assert.deepEqual(props.idleNotFrozenReasons, { frontmost: 35 });
  assert.equal(props.windows[0].idleSec, 1800); assert.equal(f.groups, 0);
  assert.ok(Buffer.byteLength(JSON.stringify(props)) < 6000);
});

test('idle display rounds seconds while aggregate eligibility keeps the exact threshold', async t => {
  const f = fixture(t); f.window.frontmost = true;
  for (const [at, idleSec, eligible] of [[599499, 599, 0], [599500, 600, 0], [599999, 600, 0], [600000, 600, 1]]) {
    f.at = at; await f.freeze();
    assert.equal(f.tick().windows[0].idleSec, idleSec); assert.equal(f.tick().idleNotFrozen, eligible);
  }
  assert.equal(f.groups, 0);
});

test('an unadmitted sweep cannot emit a freeze tick or read browser state', async t => {
  const f = fixture(t);
  const sweeper = createWindowSweeper({ dir: f.dir, acquire: async () => null, idleFreeze: f.manager.freeze,
    readInventory: async () => assert.fail('lock loser must not read inventory'), logger: () => assert.fail('lock loser must be silent') });
  await sweeper.run('timer'); assert.deepEqual(f.logs, []); assert.equal(f.groups, 0);
});

for (const origin of ['live', 'dev', 'unknown']) test(`freeze tick projection rejects private fields and user/unknown details (origin ${origin})`, () => {
  const secret = 'PRIVATE';
  const line = safeLine({ component: 'windows', kind: 'event', name: 'window.freeze_tick',
    ids: { origin, windowId: 'abcd', tabId: 'ef01', targetId: 'ef02' }, props: {
    reasons: { frontmost: 2, [secret]: 8 }, idleNotFrozenReasons: { busy: 1, [secret]: 8 }, title: secret,
    host: 'private.test', profile: 'Alpha', tool: 'dia_page_state',
    windows: ['user', 'unknown', 'other_agent'].map(owner => ({ windowId: 'abcd', owner, reason: 'busy', idleSec: null, label: secret })) } });
  assert.equal(line.props.windows.length, 1); assert.equal(line.props.windows[0].idleSec, null);
  assert.equal(line.ids.origin, origin);
  assert.deepEqual(Object.keys(line.ids).sort(), ['build', 'origin', 'pid']);
  assert.deepEqual(line.props.windows.map(row => row.owner), ['other_agent']);
  assert.deepEqual(line.props.reasons, { frontmost: 2 }); assert.doesNotMatch(JSON.stringify(line.props), /PRIVATE|private|Alpha|dia_page_state|user|unknown/);
});

test('report aggregates frozen stock and idle skips by origin, and rebuilds a v20 cache', async t => {
  const f = fixture(t), day = '2026-11-18', now = new Date('2026-11-19T01:00:00Z');
  const sample = (origin, frozenStock, idleNotFrozen, reasons) => ({ ts: `${day}T12:00:00Z`, component: 'windows', kind: 'event', name: 'window.freeze_tick',
    ids: { origin }, props: { frozenStock, idleNotFrozen, idleNotFrozenReasons: reasons } });
  writeFileSync(join(f.dir, `${day}.ndjson`), [sample('live', 2, 3, { busy: 2, frontmost: 1 }), sample('live', 4, 1, { busy: 1 }), sample('dev', 99, 99, { old_bridge: 99 })].map(JSON.stringify).join('\n'));
  const options = { now, origin: 'live' }, result = await summarizeDay(day, f.dir, options);
  assert.deepEqual(result.resources.freezeTicks, { count: 2, stockSamples: 2, stockSum: 6, stockMax: 4, stockMean: 3,
    idleNotFrozen: 4, staleCleared: 0, reasons: { busy: 3, frontmost: 1 } });
  assert.match(formatReport(result), /Freeze ticks 2; frozen stock mean\/max 3.0\/4; idle agent windows not frozen 4 \(top reasons: busy 3, frontmost 1/);
  const prior = await rollupDay(day, f.dir, options);
  writeFileSync(join(f.dir, `rollup-${day}.json`), JSON.stringify({ ...prior, version: 20, resources: {} }));
  assert.deepEqual((await rollupPending(day, f.dir, options))[0].resources.freezeTicks, result.resources.freezeTicks);
  assert.equal((await summarizeDay(day, f.dir, { now, origin: 'dev' })).resources.freezeTicks.stockMean, 99);
});

// #88: a dead-owner keepOpen:false orphan whose creator never touched it has no
// lifecycleVersion. It is the sweep's to close, not an old bridge's.
for (const [owner, keepOpen, reason] of [['orphaned_agent', false, 'orphan_not_keepopen'], ['orphaned_agent', true, 'not_idle'], ['other_agent', false, 'old_bridge']]) {
  test(`freeze tick without lifecycleVersion: owner=${owner} keepOpen=${keepOpen} -> ${reason}`, async t => {
    const f = fixture(t); f.owner = owner; delete f.entries[0].lifecycleVersion;
    f.entries[0].keepOpen = keepOpen; f.entries[0].lastUsedAt = f.at;
    await f.freeze();
    assert.deepEqual(f.tick().reasons, { [reason]: 1 });
    assert.equal(f.groups, 0); assert.equal(f.calls.length, 0);
  });
}

// #88 review: a recovered orphan the sweep keeps (it still holds a page) must
// idle-freeze like a keepOpen orphan; a blank one stays the sweep's to close.
const recovered = (f, url) => {
  f.owner = 'orphaned_agent'; delete f.entries[0].lifecycleVersion;
  Object.assign(f.entries[0], { recoveredFromPending: true, seed: 'about:blank#dia-agent-window-1', seedTargetId: 'gone' });
  f.window.profiles[0].tabs[0].url = url;
};
test('recovered dead-owner orphan holding a page idle-freezes like a keepOpen orphan', async t => {
  const f = fixture(t); recovered(f, 'https://fixture.test/');
  await f.freeze();
  assert.deepEqual(f.tick().reasons, { froze: 1 }); assert.equal(f.tick().frozenStock, 1);
  assert.ok(f.calls.some(call => call.method === 'Page.setWebLifecycleState' && call.params.state === 'frozen'));
});
for (const url of ['', 'about:blank']) test(`recovered blank orphan (${url || 'empty'}) is left to the sweep`, async t => {
  const f = fixture(t); recovered(f, url);
  await f.freeze();
  assert.deepEqual(f.tick().reasons, { orphan_not_keepopen: 1 }); assert.equal(f.groups, 0); assert.equal(f.calls.length, 0);
});
test('a never-touched recovered orphan with no proven target reports it and is retried, not disabled', async t => {
  const f = fixture(t); recovered(f, 'https://moved.test/'); delete f.entries[0].lifecycleTargets;
  await f.freeze();
  assert.deepEqual(f.tick().reasons, { no_proven_target: 1 }); assert.equal(f.tick().failed, 0);
  assert.equal(f.logs.filter(row => row.name === 'window.freeze').length, 0);
  f.window.profiles[0].tabs[0].url = 'https://fixture.test/';
  await f.freeze();
  assert.deepEqual(f.tick().reasons, { froze: 1 });
});

// #91: Dia relaunched after a reboot and restored the agent windows' native ids,
// but every CDP target id changed. A frozen mark naming only dead targets froze
// nothing; the window must be judged afresh instead of reported already_frozen.
const relaunched = (f, { url = 'https://fixture.test/', live, frozenIds = ['DEAD_PRE_REBOOT_TARGET'] } = {}) => {
  f.owner = 'orphaned_agent'; f.entries[0].keepOpen = true;
  f.entries[0].frozen = { at: 1, windowId: 11, targetIds: frozenIds, host: 'fixture.test', verification: { reason: 'baseline_missing' } };
  f.entries[0].lifecycleTargets = [{ tabId: 'tab', targetId: 'DEAD_LIFECYCLE_TARGET' }];
  f.entries[0].seedTargetId = 'DEAD_SEED_TARGET';
  f.window.profiles[0].tabs[0].url = url;
  f.live = live ?? [{ type: 'page', targetId: 'RESTORED', url }];
};
const frozenCalls = f => f.calls.filter(call => call.method === 'Page.setWebLifecycleState');

test('stale frozen mark with a provable restored target is cleared and only the proven target is refrozen', async t => {
  const f = fixture(t);
  relaunched(f, { live: [{ type: 'page', targetId: 'RESTORED', url: 'https://fixture.test/' },
    { type: 'page', targetId: 'FOREIGN', url: 'https://user.test/' }, { type: 'browser', targetId: 'BROWSER' }] });
  f.inventory = [f.window, { id: 'user-window', owner: 'user', profiles: [{ tabs: [{ id: 'user-tab', url: 'https://user.test/' }] }] }];
  await f.freeze();
  const tick = f.tick();
  assert.deepEqual(tick.reasons, { froze: 1 }); assert.equal(tick.staleCleared, 1);
  assert.deepEqual(tick.windows[0], { windowId: 'abcd', owner: 'orphaned_agent', keepOpen: true, idleSec: 1800, frozen: true, reason: 'froze', staleCleared: true });
  assert.equal(tick.idleNotFrozen, 0); assert.equal(tick.frozenStock, 1);
  assert.equal(f.logs.filter(row => row.name === 'window.freeze_verify').length, 0, 'dead targets are never verified');
  assert.deepEqual(f.entries[0].frozen.targetIds, ['RESTORED']); assert.equal(f.entries[0].frozen.at, f.at);
  assert.deepEqual(frozenCalls(f).map(call => call.params.state), ['frozen']);
  assert.equal(f.calls.length, 1, 'only the proven target is touched');
  const event = f.logs.find(row => row.name === 'window.freeze');
  assert.equal(event.ok, true); assert.equal(event.props.targetCount, 1);
  assert.deepEqual(event.props.skippedTargets.map(row => row.reason), ['target_unproven']);
  assert.ok(f.entries[0].lifecycleTargets.some(ref => ref.targetId === 'RESTORED'));
  assert.equal(f.groups, 2, 'one staleness read, then the normal freeze discovery');
  // The next tick sees a fresh, live mark.
  await f.freeze();
  assert.deepEqual(f.tick().reasons, { already_frozen: 1 }); assert.equal(f.tick().staleCleared, 0);
  assert.equal(f.tick().windows[0].staleCleared, undefined);
});

for (const [label, url, live] of [
  ['blank start page', 'about:blank', undefined],
  ['hidden-profile tab with no page target', 'https://fixture.test/', []],
  ['URL shared with a user window', 'https://fixture.test/', undefined]]) {
  test(`stale frozen mark with no provable restored target (${label}) reports no_proven_target honestly`, async t => {
    const f = fixture(t);
    relaunched(f, { url, live: live && [{ type: 'browser', targetId: 'BROWSER' }] });
    if (label.startsWith('URL shared')) f.inventory = [f.window, { id: 'user-window', owner: 'user', profiles: [{ tabs: [{ id: 'user-tab', url }] }] }];
    await f.freeze();
    const tick = f.tick();
    assert.deepEqual(tick.reasons, { no_proven_target: 1 }); assert.equal(tick.staleCleared, 1);
    assert.equal(tick.windows[0].frozen, false); assert.equal(tick.windows[0].staleCleared, true);
    assert.equal(tick.idleNotFrozen, 1); assert.deepEqual(tick.idleNotFrozenReasons, { no_proven_target: 1 });
    assert.equal(tick.frozenStock, 0); assert.equal(tick.failed, 0);
    assert.equal(f.entries[0].frozen, null);
    assert.deepEqual(f.entries[0].lifecycleTargets, [{ tabId: 'tab', targetId: 'DEAD_LIFECYCLE_TARGET' }], 'gone-window detection keeps its tab ids');
    assert.equal(f.calls.length, 0); assert.equal(f.lookups, 0);
    assert.equal(f.logs.filter(row => row.name === 'window.freeze' || row.name === 'window.freeze_verify' || row.name === 'window.unfreeze').length, 0);
    await f.freeze();
    assert.deepEqual(f.tick().reasons, { no_proven_target: 1 }, 'not disabled: retried next tick');
    assert.equal(f.tick().staleCleared, 0); assert.equal(f.tick().windows[0].staleCleared, undefined);
  });
}

test('stale frozen mark falls through to the normal guards (not idle, keepOpen:false orphan)', async t => {
  for (const [setup, reason] of [[f => { f.entries[0].lastUsedAt = f.at; }, 'not_idle'], [f => { f.entries[0].keepOpen = false; }, 'orphan_not_keepopen']]) {
    const f = fixture(t); relaunched(f); setup(f);
    await f.freeze();
    assert.deepEqual(f.tick().reasons, { [reason]: 1 }); assert.equal(f.tick().staleCleared, 1);
    assert.equal(f.tick().windows[0].frozen, false); assert.equal(f.entries[0].frozen, null);
    assert.equal(f.groups, 1); assert.equal(f.calls.length, 0);
  }
});

test('a frozen mark with at least one live target stays already_frozen and still verifies', async t => {
  const f = fixture(t);
  relaunched(f, { frozenIds: ['L1', 'L2', 'L3', 'L4', 'DEAD'],
    live: ['L1', 'L2', 'L3', 'L4'].map(targetId => ({ type: 'page', targetId, url: 'https://fixture.test/' })) });
  delete f.entries[0].frozen.verification;
  const before = f.entries[0].frozen;
  await f.freeze();
  assert.deepEqual(f.tick().reasons, { already_frozen: 1 }); assert.equal(f.tick().staleCleared, 0);
  assert.deepEqual(f.entries[0].frozen.targetIds, before.targetIds); assert.equal(f.entries[0].frozen.at, before.at);
  assert.equal(f.logs.filter(row => row.name === 'window.freeze_verify').length, 1);
  assert.equal(f.calls.length, 0);
});

test('a live non-page target (iframe/worker) also keeps the mark: ids are matched across target types', async t => {
  const f = fixture(t); relaunched(f, { frozenIds: ['IFRAME'], live: [{ type: 'iframe', targetId: 'IFRAME' }] });
  await f.freeze();
  assert.deepEqual(f.tick().reasons, { already_frozen: 1 }); assert.equal(f.tick().staleCleared, 0);
  assert.deepEqual(f.entries[0].frozen.targetIds, ['IFRAME']);
});

for (const [label, setup] of [
  ['targets() throws', f => { f.fail = true; }],
  ['targets() returns []', f => { f.live = []; }],
  ['targets() returns a non-array', f => { f.live = { targetInfos: [] }; }],
  ['targets() returns rows without ids', f => { f.live = [{ type: 'page' }]; }]]) {
  test(`stale check is conservative when ${label}`, async t => {
    const f = fixture(t); relaunched(f); setup(f);
    const before = f.entries[0].frozen;
    await f.freeze();
    assert.deepEqual(f.tick().reasons, { already_frozen: 1 }); assert.equal(f.tick().staleCleared, 0);
    assert.equal(f.tick().failed, 0);
    assert.deepEqual(f.entries[0].frozen.targetIds, before.targetIds); assert.equal(f.entries[0].frozen.at, before.at);
    assert.equal(f.calls.length, 0); assert.equal(f.logs.filter(row => row.name === 'window.unfreeze' || row.name === 'window.freeze').length, 0);
    await f.freeze();
    assert.deepEqual(f.tick().reasons, { already_frozen: 1 }, 'not disabled');
  });
}

test('legacy frozen marks without target ids never read targets', async t => {
  for (const frozen of [{ at: 0 }, { at: 0, targetIds: [] }, { at: 0, targetIds: 'DEAD' }]) {
    const f = fixture(t); f.entries[0].frozen = frozen;
    await f.freeze();
    assert.deepEqual(f.tick().reasons, { already_frozen: 1 }); assert.equal(f.groups, 0);
  }
});

test('many frozen windows share one staleness read per tick', async t => {
  const f = fixture(t); relaunched(f); f.entries[0].lastUsedAt = f.at;
  f.inventory = ['w1', 'w2', 'w3', 'w4'].map(id => ({ ...f.window, id }));
  f.entries = f.inventory.map((window, i) => ({ ...f.entries[0], windowId: window.id,
    frozen: { ...f.entries[0].frozen, targetIds: [i === 3 ? 'RESTORED' : `DEAD_${i}`] } }));
  await f.freeze();
  assert.equal(f.groups, 1);
  assert.deepEqual(f.tick().reasons, { not_idle: 3, already_frozen: 1 }); assert.equal(f.tick().staleCleared, 3);
  assert.deepEqual(f.entries.map(entry => Boolean(entry.frozen)), [false, false, false, true]);
  f.groups = 0; await f.freeze(); assert.equal(f.groups, 1, 'the next tick reads again');
});

test('a stale clear that cannot be written keeps the mark', async t => {
  const f = fixture(t); relaunched(f); f.updateFailed = true;
  await f.freeze();
  assert.deepEqual(f.tick().reasons, { update_failed: 1 }); assert.equal(f.tick().staleCleared, 0);
  assert.equal(f.entries[0].frozen.targetIds[0], 'DEAD_PRE_REBOOT_TARGET'); assert.equal(f.calls.length, 0);
});

for (const [label, change] of [
  ['refrozen', f => { f.entries = [{ ...f.entries[0], frozen: { ...f.entries[0].frozen, at: 99 } }]; }],
  ['replaced', f => { f.entries = [{ ...f.entries[0], createdAt: 'replaced' }]; }]]) {
  test(`a record ${label} during the staleness read is left alone`, async t => {
    const f = fixture(t); relaunched(f);
    const live = f.live; let first = true;
    Object.defineProperty(f, 'live', { configurable: true, get() { if (first) { first = false; change(f); } return live; } });
    await f.freeze();
    assert.deepEqual(f.tick().reasons, { identity_changed: 1 }); assert.equal(f.tick().staleCleared, 0);
    assert.ok(f.entries[0].frozen); assert.equal(f.calls.length, 0);
  });
}

test('losing leadership before a stale clear changes nothing and does not disable', async t => {
  const f = fixture(t); relaunched(f);
  let calls = 0;
  await f.manager.freeze({ windows: f.inventory, assertLeader: () => { if (++calls > 1) throw Error('not leader'); } });
  assert.deepEqual(f.tick().reasons, { already_frozen: 1 }); assert.equal(f.tick().staleCleared, 0);
  assert.equal(f.entries[0].frozen.targetIds[0], 'DEAD_PRE_REBOOT_TARGET'); assert.equal(f.calls.length, 0);
  await f.freeze(); assert.deepEqual(f.tick().reasons, { froze: 1 }); assert.equal(f.tick().staleCleared, 1);
});

test('staleCleared survives sanitizing, rolls up and is reported; legacy days read zero', async t => {
  const line = safeLine({ component: 'windows', kind: 'event', name: 'window.freeze_tick', props: { staleCleared: 2,
    windows: [{ windowId: 'abcd', owner: 'orphaned_agent', reason: 'no_proven_target', frozen: false, staleCleared: true },
      { windowId: 'abce', owner: 'orphaned_agent', reason: 'froze', frozen: true, staleCleared: 'PRIVATE' },
      { windowId: 'abcf', owner: 'orphaned_agent', reason: 'not_idle', frozen: false }] } });
  assert.equal(line.props.staleCleared, 2);
  assert.deepEqual(line.props.windows.map(row => row.staleCleared), [true, undefined, undefined]);
  assert.ok(!('staleCleared' in line.props.windows[1]) && !('staleCleared' in line.props.windows[2]));
  for (const bad of [-1, 1.5, 'x', null]) {
    assert.equal(safeLine({ component: 'windows', kind: 'event', name: 'window.freeze_tick', props: { staleCleared: bad, froze: 0 } }).props.staleCleared, undefined);
  }
  const f = fixture(t), day = '2026-12-02', now = new Date('2026-12-03T01:00:00Z');
  const sample = (frozenStock, staleCleared) => ({ ts: `${day}T12:00:00Z`, component: 'windows', kind: 'event', name: 'window.freeze_tick',
    ids: { origin: 'live' }, props: { frozenStock, idleNotFrozen: 1, idleNotFrozenReasons: { no_proven_target: 1 }, ...(staleCleared === undefined ? {} : { staleCleared }) } });
  writeFileSync(join(f.dir, `${day}.ndjson`), [sample(5, 4), sample(1, 0), sample(1)].map(JSON.stringify).join('\n'));
  const options = { now, origin: 'live' }, result = await summarizeDay(day, f.dir, options);
  assert.equal(result.resources.freezeTicks.staleCleared, 4);
  assert.match(formatReport(result), /window-tick observations\); stale cleared 4/);
  const prior = await rollupDay(day, f.dir, options);
  writeFileSync(join(f.dir, `rollup-${day}.json`), JSON.stringify({ ...prior, version: 51, resources: { freezeTicks: { ...prior.resources.freezeTicks, staleCleared: undefined } } }));
  assert.equal((await rollupPending(day, f.dir, options))[0].resources.freezeTicks.staleCleared, 4, 'a v51 cache is rebuilt');
  const legacyDay = '2026-11-30';
  writeFileSync(join(f.dir, `${legacyDay}.ndjson`), [sample(5), sample(5)].map(JSON.stringify).join('\n'));
  const legacy = await summarizeDay(legacyDay, f.dir, options);
  assert.equal(legacy.resources.freezeTicks.staleCleared, 0);
  assert.doesNotMatch(formatReport(legacy), /stale cleared/);
});
