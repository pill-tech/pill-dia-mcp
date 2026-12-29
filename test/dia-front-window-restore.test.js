// When Dia is already the frontmost app, a new agent window opens on top of the
// user's Dia window. The create puts the user's window back in front as soon as its
// own exists: the first window, in Dia's live order, behind every agent window whose
// create has not done that yet. A user who has moved on is left alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { FOCUS_RAISE_ATTEMPTS, FOCUS_RAISE_SETTLE_S, RESTORE_FRONT_WINDOW_TIMEOUT_MS, isUnrestoredWindow, restoreDiaFrontWindow } from '../src/dia.js';
import { createFocusRestore, isFailedRestore, sharedFocusRestore, FAILED_RESTORE_MARK_TTL_MS, FOCUS_RESTORE_MAX_AGE_MS } from '../src/focus-intent.js';
import { inventoryEpoch } from '../src/inventory-context.js';
import { SCRIPT_STEPS } from '../src/osascript-metadata.js';
import { createBridge } from '../src/server.js';
import { createMappedTab } from '../src/tabs.js';
import { safeLine } from '../src/toollog.js';
import * as windows from '../src/windows.js';
import { isolatedLifecycle, isolatedSweep } from './sweep-fixture.js';

const DIA = { name: 'Dia', bundleId: 'company.thebrowser.dia', pid: 2, source: 'lsappinfo' };
const EDITOR = { name: 'Editor', bundleId: 'com.example.editor', pid: 7, source: 'lsappinfo' };

// A stateful Dia: its windows front to back, which a focus() reorders, and the
// frontmost app. Scripts run against it through the real restore source.
// settle: how many delay() calls a focus() takes to show in the order. on: hooks run
// as a script reads ids, minimized or the front app, for a user acting mid-script.
function fakeDia({ order = ['agent', 'user', 'other'], front = DIA.bundleId, objc = true, minimized = [], closing = [],
  tabFocus = 'raises', profileFocus = 'raises', settle = 0, on = {} } = {}) {
  const dia = { order, front, calls: [], runs: [], delays: [] };
  let pending = null;
  dia.raise = id => { dia.order = [id, ...dia.order.filter(other => other !== id)]; };
  const focus = (kind, id, behaviour) => () => {
    dia.calls.push([kind, id]);
    if (behaviour === 'throws') throw new Error("Can't focus.");
    if (behaviour === 'ignored') return;
    if (settle) pending = { id, left: settle }; else dia.raise(id);
  };
  const spec = id => ({ id: () => id,
    minimized: () => { if (closing.includes(id)) throw new Error('Invalid index.'); const value = minimized.includes(id); on.minimized?.(dia); return value; },
    activeTab: () => ({ focus: focus('tabFocus', id, tabFocus) }), activeProfile: () => ({ focus: focus('profileFocus', id, profileFocus) }) });
  const collection = Object.assign(() => dia.order.map(spec), { id: () => { const ids = [...dia.order]; on.ids?.(dia); return ids; },
    byId: id => { if (!dia.order.includes(id)) throw new Error('Invalid index.'); return spec(id); } });
  const context = {
    Application: id => { assert.equal(id, DIA.bundleId, 'only Dia is scripted, never System Events'); return { windows: collection }; },
    delay: seconds => { dia.delays.push(seconds); on.delay?.(dia); if (pending && --pending.left === 0) { dia.raise(pending.id); pending = null; } },
    ...(objc ? { ObjC: { import: name => assert.equal(name, 'AppKit'), unwrap: value => value },
      $: { NSWorkspace: { get sharedWorkspace() { if (dia.front === null) throw new Error('NSWorkspace unavailable'); return { frontmostApplication: { bundleIdentifier: dia.front } }; } } } } : {})
  };
  dia.run = async (source, ...rest) => { dia.runs.push([source, ...rest]); return JSON.parse(runInNewContext(source, { ...context })); };
  dia.restore = (id, options) => restoreDiaFrontWindow(id, { ...options, run: dia.run });
  return dia;
}
const restoredTo = id => ({ restored: true, reason: null, frontWindowId: id, restoredWindowId: id });
const SKIPS = ['app_not_frontmost', 'agent_not_frontmost', 'focus_intent', 'previous_minimized', 'previous_missing'];
const FAILURES = ['error', 'focus_failed', 'not_raised'];
const skipped = (reason, frontWindowId) => ({ restored: false, reason, frontWindowId, restoredWindowId: null });

test('restore focuses the active tab of the window behind the agent window and puts it back in front', async () => {
  const dia = fakeDia(), epoch = inventoryEpoch();
  assert.deepEqual(await dia.restore('agent'), restoredTo('user'));
  assert.deepEqual(dia.calls, [['tabFocus', 'user']], 'nothing else is focused, so its profile and tab stay');
  assert.deepEqual(dia.order, ['user', 'agent', 'other']);
  assert.deepEqual(dia.delays, [], 'an order that already shows needs no settle');
  assert.equal(inventoryEpoch(), epoch + 1, 'cached inventories hold the old window order');
  const [[source, label, step]] = dia.runs;
  assert.equal(label, 'restore Dia front window'); assert.equal(step, 'refocus'); assert.ok(SCRIPT_STEPS.has(step));
  assert.doesNotMatch(source, /System Events|AXUIElement|\.activate\(|activateWithOptions/);
});

test('restore bounds its script to a few seconds, as the number runJxa takes', async () => {
  const dia = fakeDia({ order: ['agent', 'user'] });
  await dia.restore('agent');
  await dia.restore('agent', { timeoutMs: 1234 });
  assert.equal(RESTORE_FRONT_WINDOW_TIMEOUT_MS, 5_000);
  assert.deepEqual(dia.runs.map(run => run[3]), [5_000, 1234]);
});

test('restore falls back to the active profile only when the tab cannot be focused', async () => {
  const dia = fakeDia({ tabFocus: 'throws' });
  assert.deepEqual(await dia.restore('agent'), restoredTo('user'));
  assert.deepEqual(dia.calls, [['tabFocus', 'user'], ['profileFocus', 'user']]);
});

for (const [name, order, options, expected] of [
  ['the user switched windows before the open: the live order decides', ['agent', 'user2', 'user1'], {}, 'user2'],
  ['an older agent window the user was looking at', ['agent', 'old-agent', 'user'], {}, 'old-agent'],
  ['another create\'s marked window is behind this one', ['agent', 'x', 'user'], { skipWindowIds: ['x'] }, 'user'],
  ['another create\'s marked window is in front of this one', ['x', 'agent', 'user'], { skipWindowIds: ['x'] }, 'user'],
  ['another create\'s window is known only by what was there before it', ['agent', 'x', 'user'], { pendingBeforeSets: [['user', 'other']] }, 'user'],
  ['numeric ids', ['12', '11', '10'], { skipWindowIds: [11] }, '10', 12]
]) test(`restore picks its target from the live order: ${name}`, async () => {
  const dia = fakeDia({ order });
  assert.deepEqual(await dia.restore(name === 'numeric ids' ? 12 : 'agent', options), restoredTo(expected));
  assert.equal(dia.order[0], expected);
});

test('restore skips minimized and closing windows for the next one', async () => {
  const dia = fakeDia({ order: ['agent', 'small', 'gone', 'user'], minimized: ['small'], closing: ['gone'] });
  assert.deepEqual(await dia.restore('agent'), restoredTo('user'));
});

for (const [name, setup, options, expected] of [
  ['another app is frontmost', { front: EDITOR.bundleId }, {}, skipped('app_not_frontmost', null)],
  ['the frontmost app is unreadable', { front: null }, {}, skipped('app_not_frontmost', null)],
  ['AppKit is unavailable', { objc: false }, {}, skipped('app_not_frontmost', null)],
  ['the user leaves Dia after the window order was read', { on: { ids: dia => { dia.front = EDITOR.bundleId; } } }, {}, skipped('app_not_frontmost', null)],
  ['the user leaves Dia after the minimized check', { on: { minimized: dia => { dia.front = EDITOR.bundleId; } } }, {}, skipped('app_not_frontmost', null)],
  ['the user already picked another window', { order: ['other', 'agent', 'user'] }, {}, skipped('agent_not_frontmost', 'other')],
  ['Dia has no windows', { order: [] }, {}, skipped('agent_not_frontmost', null)],
  ['no other window is open', { order: ['agent'] }, {}, skipped('previous_missing', 'agent')],
  ['only unrestored windows are open', { order: ['agent', 'x'] }, { skipWindowIds: ['x'] }, skipped('previous_missing', 'agent')],
  ['the only other window closes mid-script', { order: ['agent', 'user'], closing: ['user'] }, {}, skipped('previous_missing', 'agent')],
  ['every other window is minimized', { minimized: ['user', 'other'] }, {}, skipped('previous_minimized', 'agent')]
]) test(`restore focuses nothing when ${name}`, async () => {
  const dia = fakeDia(setup), before = dia.order;
  assert.deepEqual(await dia.restore('agent', options), expected);
  assert.deepEqual(dia.calls, []); assert.deepEqual(dia.order, before);
});

test('restore reports a window that would not take focus', async () => {
  assert.deepEqual(await fakeDia({ tabFocus: 'throws', profileFocus: 'throws' }).restore('agent'), skipped('focus_failed', 'agent'));
});

test('restore waits a bounded time for the new order, without focusing again', async () => {
  const late = fakeDia({ settle: 2 });
  assert.deepEqual(await late.restore('agent'), restoredTo('user'));
  assert.deepEqual(late.delays, [FOCUS_RAISE_SETTLE_S, FOCUS_RAISE_SETTLE_S]);
  const never = fakeDia({ tabFocus: 'ignored' });
  assert.deepEqual(await never.restore('agent'), skipped('not_raised', 'agent'));
  assert.equal(never.delays.length, FOCUS_RAISE_ATTEMPTS);
  const switched = fakeDia({ tabFocus: 'ignored', on: { delay: dia => dia.raise('other') } });
  assert.deepEqual(await switched.restore('agent'), skipped('not_raised', 'other'));
  for (const dia of [late, never, switched]) assert.deepEqual(dia.calls, [['tabFocus', 'user']], 'a user who switches meanwhile is not fought');
});

test('a failed restore script still invalidates cached inventories', async () => {
  const epoch = inventoryEpoch();
  await assert.rejects(restoreDiaFrontWindow('agent', { run: async () => { throw new Error('osascript failed'); } }), /osascript failed/);
  assert.equal(inventoryEpoch(), epoch + 1);
});

test('restore marks are seen across processes until released', () => {
  const { dir } = isolatedSweep();
  let time = 1_000_000;
  const a = createFocusRestore({ dir, pid: 111, now: () => time }), b = createFocusRestore({ dir, pid: 222, now: () => time, alive: pid => pid === 111 });
  const file = join(dir, 'focus-restore-111.state');
  const release = a.mark('x'), releaseTwin = a.mark('x'), releaseNumber = a.mark(7);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { pid: 111, windows: [{ id: 'x', at: time }, { id: 'x', at: time }, { id: '7', at: time }] });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(a.snapshot(), ['x', '7']); assert.deepEqual(b.snapshot(), ['x', '7']);
  release(); release();
  assert.deepEqual(b.snapshot(), ['x', '7'], 'releasing twice never drops another create\'s mark');
  releaseTwin(); assert.deepEqual(b.snapshot(), ['7']);
  time += FOCUS_RESTORE_MAX_AGE_MS; assert.deepEqual(b.snapshot(), ['7']);
  time += 1; assert.deepEqual([a.snapshot(), b.snapshot()], [[], []], 'a mark from a hung create expires');
  releaseNumber();
  assert.equal(existsSync(file), false);
  assert.deepEqual(readdirSync(dir).filter(name => name.includes('.tmp')), []);
});

test('a mark kept after a failed restore expires early, across processes, and never outlives its maximum age', () => {
  const { dir } = isolatedSweep(), start = 1_000_000;
  let time = start;
  const a = createFocusRestore({ dir, pid: 111, now: () => time }), b = createFocusRestore({ dir, pid: 222, now: () => time });
  const row = () => JSON.parse(readFileSync(join(dir, 'focus-restore-111.state'), 'utf8')).windows;
  const seen = () => { const ids = b.snapshot(); assert.deepEqual(a.snapshot(), ids); return ids; };
  assert.equal(FAILED_RESTORE_MARK_TTL_MS, 10_000);
  const release = a.mark('x');
  time += 5; release({ retainMs: FAILED_RESTORE_MARK_TTL_MS });
  assert.deepEqual(row(), [{ id: 'x', at: start, expiresAt: time + FAILED_RESTORE_MARK_TTL_MS }]);
  time += FAILED_RESTORE_MARK_TTL_MS; assert.deepEqual(seen(), ['x']);
  time += 1; assert.deepEqual(seen(), []);
  release({ retainMs: FAILED_RESTORE_MARK_TTL_MS }); assert.deepEqual(seen(), [], 'an expired mark is not revived');
  const markedAt = time, late = a.mark('y');
  time += FOCUS_RESTORE_MAX_AGE_MS - 1; late({ retainMs: FAILED_RESTORE_MARK_TTL_MS });
  assert.deepEqual(row(), [{ id: 'y', at: markedAt, expiresAt: markedAt + FOCUS_RESTORE_MAX_AGE_MS }]);
  late(); assert.deepEqual(seen(), [], 'a kept mark can still be released');
  assert.equal(existsSync(join(dir, 'focus-restore-111.state')), false);
});

test('clearing a window drops every mark this process holds for it, and no other', () => {
  const { dir } = isolatedSweep();
  const a = createFocusRestore({ dir, pid: 111 }), b = createFocusRestore({ dir, pid: 222 });
  a.mark(7)({ retainMs: 1_000 }); a.mark('7'); a.mark('x');
  a.clear(7); a.clear('unknown'); a.clear(undefined);
  assert.deepEqual(a.snapshot(), ['x']); assert.deepEqual(b.snapshot(), ['x']);
});

test('only a skip with nothing to restore is no failure', () => {
  assert.equal(isFailedRestore({ restored: true, reason: null }), false);
  for (const reason of SKIPS) assert.equal(isFailedRestore({ restored: false, reason }), false, reason);
  for (const reason of [...FAILURES, 'something_new', null, undefined]) assert.equal(isFailedRestore({ restored: false, reason }), true, String(reason));
});

test('marks of a dead process, stale marks and junk are ignored, and dead rows pruned', () => {
  const { dir } = isolatedSweep(), time = 1_000_000;
  const write = (pid, windows, row = {}) => writeFileSync(join(dir, `focus-restore-${pid}.state`), JSON.stringify({ pid, windows, ...row }));
  write(301, [{ id: 'dead', at: time }]);
  write(302, [{ id: 'stale', at: time - FOCUS_RESTORE_MAX_AGE_MS - 1 }]);
  write(303, [{ id: 'old', at: time - FOCUS_RESTORE_MAX_AGE_MS - 1 }, { id: 'live', at: time - 5 }, { id: 9, at: time }, null, { id: 'undated' },
    { id: 'expired', at: time - 5, expiresAt: time - 1 }, { id: 'bogus', at: time - 5, expiresAt: null }]);
  write(304, [{ id: 'future', at: time + FOCUS_RESTORE_MAX_AGE_MS + 1 }]);
  write(305, [{ id: 'mismatch', at: time }], { pid: 999 });
  writeFileSync(join(dir, 'focus-restore-306.state'), '{not json');
  writeFileSync(join(dir, 'focus-intent-307.state'), JSON.stringify({ pid: 307, windows: [{ id: 'intent', at: time }] }));
  const tracker = createFocusRestore({ dir, pid: 1, now: () => time, alive: pid => pid !== 301 });
  assert.deepEqual(tracker.snapshot(), ['live']);
  assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('focus-')).sort(),
    ['focus-intent-307.state', 'focus-restore-303.state', 'focus-restore-305.state', 'focus-restore-306.state']);
});

test('restore marks work without a state dir and survive disk errors; bridges share one tracker per dir', () => {
  const memory = createFocusRestore(), release = memory.mark('x');
  assert.deepEqual(memory.snapshot(), ['x']); release(); assert.deepEqual(memory.snapshot(), []);
  const { dir } = isolatedSweep(), blocked = join(dir, 'not-a-dir');
  writeFileSync(blocked, '');
  const broken = createFocusRestore({ dir: blocked }); broken.mark('x');
  assert.deepEqual(broken.snapshot(), ['x']);
  assert.equal(sharedFocusRestore({ dir }), sharedFocusRestore({ dir }));
  assert.notEqual(sharedFocusRestore({ dir }), sharedFocusRestore({ dir: isolatedSweep().dir }));
});

test('a window is unrestored when marked or unknown to a create still being identified', () => {
  assert.equal(isUnrestoredWindow('x', ['x'], []), true);
  assert.equal(isUnrestoredWindow('user', ['x'], [['user']]), false);
  assert.equal(isUnrestoredWindow('x', [], [['user', 'x'], ['user']]), true);
});

// One Dia, its CDP targets and one state dir, shared by every bridge of a test.
function world({ order = ['user'], front = DIA, ...options } = {}) {
  const sweepOptions = isolatedSweep(), { dir } = sweepOptions;
  const dia = fakeDia({ ...options, order: [], front: front.bundleId });
  const tabs = new Map();
  const w = { dia, dir, sweepOptions, tabs, targets: [], app: front, closed: [],
    open: (id, url) => { tabs.set(id, [{ id: `${id}-tab`, url }]); w.targets.push({ type: 'page', targetId: `${id}-target`, url, browserContextId: 'context', window: id }); dia.order = [id, ...dia.order]; },
    close: id => { w.closed.push(id); tabs.delete(id); w.targets = w.targets.filter(target => target.window !== id); dia.order = dia.order.filter(other => other !== id); },
    leave: app => { w.app = app; dia.front = app.bundleId; },
    inventory: () => dia.order.map((id, at) => ({ id, activeProfile: 'Alpha', frontmost: w.app === DIA && at === 0, profiles: [{ name: 'Alpha', tabs: structuredClone(tabs.get(id)) }, { name: 'Beta', tabs: [] }] })),
    registry: {
      readRegistry: () => windows.readRegistry(dir),
      registerWindow: (id, value) => windows.registerWindow(id, { ...value, dir }),
      registerPendingWindow: (seed, value) => windows.registerPendingWindow(seed, { ...value, dir }),
      unregisterWindow: id => windows.unregisterWindow(id, dir),
      unregisterPendingWindow: seed => windows.unregisterPendingWindow(seed, dir)
    },
    marks: () => createFocusRestore({ dir, pid: 1 }).snapshot(),
    own: id => { w.open(id, `https://${id}.test/`); dia.order = [...dia.order.slice(1), id];
      windows.updateWindowLifecycle(w.registry.registerWindow(id, { profileName: 'Alpha' }), { lastUsedAt: Date.now(), lifecycleTargets: [{ tabId: `${id}-tab`, targetId: `${id}-target` }] }, dir); }
  };
  for (const id of [...order].reverse()) w.open(id, `https://${id}.test/`);
  return w;
}

// One bridge on that Dia. id: the window its creates open. at: what else happens at a
// named step: 'opening' (before the window exists), 'opened' (it does, unidentified),
// 'frontRead' (before the after-read), 'focus' (a tab focus took effect and has not
// returned), 'restore', 'tab', 'navigate'.
function bridge(t, w, { id = 'agent', at = {}, restore, injectRestore = true, navigate = async () => ({}), failTab = false, failClose = false, failSeedClose = false, toolTimeoutMs, hidden = () => false } = {}) {
  const handlers = new Map(), rows = [], events = [], restores = [];
  let reads = 0;
  const step = async name => { events.push(name); await at[name]?.(handlers); };
  const visible = () => w.inventory().filter(window => !hidden(window.id));
  const chromiumId = name => [...name].reduce((sum, char) => sum * 31 + char.charCodeAt(0), 7) % 1_000_003;
  const instance = createBridge({ server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, logger: row => rows.push(safeLine(row)),
    sweepOptions: w.sweepOptions, lifecycleOptions: isolatedLifecycle(), windows: { ...w.registry, sweepAgentWindows: async () => [] }, ...(toolTimeoutMs ? { toolTimeoutMs } : {}),
    readInventory: async () => ({ inventory: visible() }),
    tabs: { tabBindings: new Map(), createMappedTab },
    dia: {
      frontmostApp: async () => { if (reads++) await step('frontRead'); return w.app; },
      activateApp: async pid => { events.push(`activate ${pid}`); },
      focusDiaTab: async tabId => { events.push(`focus ${tabId}`); const [windowId] = [...w.tabs].find(([, open]) => open.some(tab => tab.id === tabId)); w.dia.raise(windowId); await at.focus?.(); return { tabId, windowId, focused: w.focused ?? true }; },
      ...(injectRestore ? { restoreDiaFrontWindow: restore === null ? null : async (...args) => { await step('restore'); restores.push(args); return restore ? restore() : w.dia.restore(...args); } } : {}),
      closeDiaTab: async () => {},
      closeDiaWindow: async window => { if (failClose) throw new Error('native close failed'); w.close(window); return { confirmedAbsent: true }; },
      createDiaTab: async (_profile, seed, windowId) => {
        await step('tab');
        if (failTab) throw new Error('native tab creation failed');
        w.tabs.get(windowId).push({ id: `new-${windowId}`, url: seed });
        w.targets.push({ type: 'page', targetId: `new-${windowId}-target`, url: seed, browserContextId: 'context', window: windowId });
        // createDiaTab's own answer, which describes the seed route rather than this window.
        return { tabId: `new-${windowId}`, mayChangeActiveProfile: true };
      }
    },
    cdp: { getVersion: async () => ({}), getBrowserContexts: async () => [], getBrowserTargets: async () => structuredClone(w.targets), getTargets: async () => w.targets,
      getWindowForTarget: async targetId => ({ windowId: chromiumId(w.targets.find(target => target.targetId === targetId).window), bounds: { windowState: 'normal' } }),
      createWindowTarget: async seed => { events.push('open'); await at.opening?.(handlers); w.open(id, seed); await at.opened?.(handlers); return { targetId: `${id}-target` }; },
      closeTarget: async targetId => { events.push('closeSeed'); if (failSeedClose) throw new Error('seed close failed'); w.targets = w.targets.filter(target => target.targetId !== targetId); return { success: true }; },
      navigateTarget: async (target, url) => { await step('navigate'); w.targets.find(row => row.targetId === target.targetId).url = url; return navigate(); },
      callBrowser: async (_method, { targetId }) => ({ targetInfo: { type: 'page', attached: true, url: w.targets.find(target => target.targetId === targetId).url } }),
      callTarget: async (target, method, params) => method === 'Page.getNavigationHistory' ? { currentIndex: 0, entries: [{ id: 1, url: target.url, transitionType: 'typed' }] }
        : { result: { value: params?.expression === '1' ? 1 : params?.expression === 'document.visibilityState' ? 'visible' : true } } }
  });
  t.after(() => instance.stopSweeps());
  const call = async (name, args = {}, extra) => {
    const result = await handlers.get(name)({ profileName: 'Alpha', url: 'https://example.test/', target: 'agent', ...args }, extra);
    const text = result.content[0].text;
    return { error: result.isError ? text : null, body: result.isError ? null : JSON.parse(text), props: rows.findLast(row => row.name === 'tool.call' && row.props.tool === name)?.props };
  };
  return { call, events, restores, reasons: () => rows.filter(row => row.name === 'window.focus_restore').map(row => { assert.equal(row.kind, 'event', 'a skip is no error');
    assert.equal(row.ok, row.props.restored || SKIPS.includes(row.props.reason), 'only a failed restore counts as one'); return row.props; }) };
}
const gate = () => { let open; const promise = new Promise(resolve => { open = resolve; }); return { promise, open }; };

test('dia_window_create puts the user\'s Dia window back in front before it creates its tab', async t => {
  const w = world({ order: ['user', 'other'] }), marked = [];
  const f = bridge(t, w, { at: { restore: () => marked.push(w.marks()), tab: () => { assert.deepEqual(w.dia.order, ['user', 'agent', 'other']); marked.push(w.marks()); } } });
  const { error, body, props } = await f.call('dia_window_create');
  assert.equal(error, null);
  assert.deepEqual(f.events, ['open', 'frontRead', 'restore', 'tab', 'navigate', 'closeSeed'], 'one restore, before the tab and the navigation');
  assert.deepEqual(marked, [['agent'], []], 'marked for other creates until the restore is done');
  assert.deepEqual(w.dia.order, ['user', 'agent', 'other']);
  assert.equal(body.windowId, 'agent'); assert.equal(body.agentWindow, true);
  assert.equal(body.focusRestored, true); assert.equal(body.frontAppBefore, 'Dia');
  assert.equal(body.mayChangeActiveProfile, false, 'the native tab route\'s true does not describe the user\'s window');
  assert.equal(props.guardSkipped, null); assert.deepEqual(Object.keys(props.guardMs).sort(), ['after', 'before']);
  assert.deepEqual(f.reasons(), [{ restored: true, reason: null }]);
});

test('a user who switches Dia windows before the open gets the one they switched to', async t => {
  const w = world({ order: ['user1', 'user2'] });
  const open = w.open;
  w.open = (...args) => { w.dia.raise('user2'); open(...args); };
  const f = bridge(t, w);
  assert.equal((await f.call('dia_window_create')).body.focusRestored, true);
  assert.deepEqual(w.dia.order, ['user2', 'agent', 'user1']);
});

test('an older agent window the user was looking at comes back in front', async t => {
  const w = world(); w.own('old-agent'); w.dia.raise('old-agent');
  await bridge(t, w).call('dia_window_create');
  assert.deepEqual(w.dia.order, ['old-agent', 'agent', 'user']);
});

// Two bridges, one Dia. Both windows are over the user's before either is put behind it.
for (const first of ['x', 'y']) test(`overlapping creates leave the user's window in front when ${first} restores first`, async t => {
  const w = world(), opened = gate(), done = { x: gate(), y: gate() }, second = first === 'x' ? 'y' : 'x';
  const wait = { x: gate(), y: gate() };
  const at = id => ({ frontRead: async () => { wait[id].open(); await opened.promise; if (id === second) await done[first].promise; }, tab: () => done[id].open() });
  const x = bridge(t, w, { id: 'x', at: at('x') }), y = bridge(t, w, { id: 'y', at: at('y') });
  const runX = x.call('dia_window_create'); await wait.x.promise;
  const runY = y.call('dia_window_create'); await wait.y.promise;
  assert.deepEqual(w.dia.order, ['y', 'x', 'user']); assert.deepEqual(w.marks(), ['x', 'y']);
  opened.open();
  const results = { x: await runX, y: await runY };
  assert.equal(w.dia.order[0], 'user');
  assert.equal(results[first].body.focusRestored, true); assert.equal(results[second].body.focusRestored, false);
  assert.deepEqual({ x, y }[second].reasons(), [{ restored: false, reason: 'agent_not_frontmost' }], 'the user\'s window is in front already');
  assert.deepEqual(w.marks(), []);
});

// X's window exists but X has not found it: only its record can say it is not the user's.
// X uses another profile, as one process never has two unidentified creates in one.
// recovers: Y reads the window itself, and so turns that record into a recovered one.
for (const recovers of [false, true]) test(`a create restores past a window another create is still identifying (${recovers ? 'record recovered by it' : 'record pending'})`, async t => {
  const w = world(), opened = gate(), release = gate();
  const x = bridge(t, w, { id: 'x', at: { opened: async () => { opened.open(); await release.promise; } } });
  const y = bridge(t, w, { id: 'y', hidden: id => !recovers && id === 'x', at: { restore: () => {
    const record = w.registry.readRegistry().find(entry => entry.windowId === 'x' || (entry.pending && entry.beforeWindowIds.length === 1));
    assert.equal(Boolean(record.recoveredFromPending), recovers); assert.deepEqual(w.marks(), ['y']);
  } } });
  const runX = x.call('dia_window_create', { profileName: 'Beta' }); await opened.promise;
  assert.equal((await y.call('dia_window_create')).body.focusRestored, true);
  assert.deepEqual(w.dia.order, ['user', 'y', 'x']);
  release.open();
  const { error, body } = await runX;
  assert.equal(error, null); assert.equal(body.focusRestored, false);
  assert.equal(w.dia.order[0], 'user'); assert.deepEqual(x.reasons(), [{ restored: false, reason: 'agent_not_frontmost' }]);
});

test('a create whose window opens just before another\'s restore script is skipped too, after one more look', async t => {
  const w = world(), opened = gate(), release = gate();
  const x = bridge(t, w, { id: 'x', at: { opened: async () => { opened.open(); await release.promise; } } });
  let runX;
  // Y has read who is unrestored; X opens before the script reads the order.
  const y = bridge(t, w, { id: 'y', at: { restore: async () => { if (!runX) { runX = x.call('dia_window_create', { profileName: 'Beta' }); await opened.promise; } } } });
  assert.equal((await y.call('dia_window_create')).body.focusRestored, true);
  assert.equal(y.restores.length, 2); assert.equal(w.dia.order[0], 'user');
  assert.deepEqual(y.reasons(), [{ restored: true, reason: null }]);
  release.open(); await runX;
  assert.equal(w.dia.order[0], 'user', 'X never takes Y\'s window for the user\'s');
});

for (const [name, patch] of [['abandoned', { state: 'abandoned' }], ['given up, with a reason', { reason: 'target_without_native_window' }], ['closing', { closing: true }],
  ['closed', { state: 'closed' }], ['more than 30 s ahead of this clock', { createdAt: new Date(Date.now() + 60_000).toISOString() }], ['older than 30 s', { createdAt: new Date(Date.now() - 31_000).toISOString() }], ['without a baseline', { beforeWindowIds: [] }],
  ['from a dead process', { pid: 999_999_999 }]]) test(`a pending record that is ${name} does not make the user's window an agent's`, async t => {
  const w = world();
  // Otherwise a record older than this process already counts as another's.
  if (name.startsWith('older')) w.sweepOptions.alive = () => true;
  // Registered as the restore begins, so no earlier step of the create settles it.
  const f = bridge(t, w, { at: { frontRead: () => { w.registry.registerPendingWindow('about:blank#dia-agent-window-00000000-0000-4000-8000-000000000000', { profileName: 'Other', beforeWindowIds: ['elsewhere'], ...patch }); } } });
  const { body } = await f.call('dia_window_create');
  assert.deepEqual(f.restores[0][1].pendingBeforeSets, []); assert.equal(body.focusRestored, true);
});

// X failed with its window still open over the user's: marked for a while, so Y's restore
// goes past it.
const staysBehind = async (t, w) => {
  assert.deepEqual(w.dia.order, ['x', 'user']); assert.deepEqual(w.marks(), ['x']);
  const [{ expiresAt }] = JSON.parse(readFileSync(join(w.dir, `focus-restore-${process.pid}.state`), 'utf8')).windows;
  assert.ok(expiresAt <= Date.now() + FAILED_RESTORE_MARK_TTL_MS);
  assert.equal((await bridge(t, w, { id: 'y' }).call('dia_window_create', { profileName: 'Beta' })).body.focusRestored, true);
  assert.deepEqual(w.dia.order, ['user', 'y', 'x']);
};

test('a create that gave up on its window leaves the user\'s next window alone', async t => {
  const w = world(), x = bridge(t, w, { id: 'x', at: { opened: () => { w.close('x'); throw new Error('CDP response lost'); } } });
  assert.match((await x.call('dia_window_create', { profileName: 'Beta' })).error, /CDP response lost.*recorded as an agent window \(pending\)/);
  assert.equal(w.registry.readRegistry().find(entry => entry.pending).reason, 'creation_result_unknown');
  w.open('user2', 'https://user2.test/');
  const y = bridge(t, w, { id: 'y' });
  assert.equal((await y.call('dia_window_create')).body.focusRestored, true);
  assert.deepEqual(w.dia.order, ['user2', 'y', 'user']);
});

test('a create that timed out gives its record a reason once Chromium rejects it', async t => {
  const w = world(), rejected = gate();
  const x = bridge(t, w, { id: 'x', toolTimeoutMs: 100, at: { opened: async () => { await rejected.promise; w.close('x'); throw new Error('CDP response lost'); } } });
  const reason = () => w.registry.readRegistry().find(entry => entry.pending).reason;
  assert.match((await x.call('dia_window_create', { profileName: 'Beta' })).error, /timed out after 100ms/);
  assert.equal(reason(), null, 'a late answer could still name the window');
  rejected.open();
  for (let i = 0; i < 100 && !reason(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(reason(), 'creation_result_unknown');
  w.open('user2', 'https://user2.test/');
  assert.equal((await bridge(t, w, { id: 'y' }).call('dia_window_create')).body.focusRestored, true);
  assert.deepEqual(w.dia.order, ['user2', 'y', 'user']);
});

test('a create that fails on another record of its window leaves a pending record with a reason, and a mark', async t => {
  const w = world(), pending = () => w.registry.readRegistry().find(entry => entry.pending);
  const x = bridge(t, w, { id: 'x', at: { opened: () => { assert.equal(pending().reason, null); w.registry.registerWindow('x', { profileName: 'Alpha', createdAt: '2026-01-01T00:00:00.000Z' }); } } });
  assert.match((await x.call('dia_window_create')).error, /conflicting agent ownership/);
  assert.equal(pending().reason, 'ownership_conflict'); await staysBehind(t, w);
});

test('a create that fails to claim a window its peer recovered leaves a pending record with a reason', async t => {
  const w = world(), peer = bridge(t, w, { id: 'unused' });
  const registerWindow = (id, value) => { if (value.adopted) throw new Error('registry write failed'); return w.registry.registerWindow(id, value); };
  const x = bridge(t, { ...w, registry: { ...w.registry, registerWindow } }, { id: 'x', at: { opened: () => peer.call('dia_windows') } });
  assert.match((await x.call('dia_window_create')).error, /registry write failed; recovered agent window preserved/);
  assert.equal(w.registry.readRegistry().find(entry => entry.pending).reason, 'window_already_recovered');
  assert.deepEqual(w.marks(), ['x']);
});

test('a window this call opened is restored when a peer recovers it first', async t => {
  const w = world(), peer = bridge(t, w, { id: 'unused' });
  const f = bridge(t, w, { at: { opened: async () => { assert.equal((await peer.call('dia_windows')).error, null); assert.equal(w.registry.readRegistry()[0].recoveredFromPending, true); } } });
  const { error, body, props } = await f.call('dia_window_create');
  assert.equal(error, null); assert.equal(body.windowId, 'agent'); assert.equal(body.focusRestored, true);
  assert.equal(w.registry.readRegistry().find(entry => entry.windowId === 'agent').adopted, true);
  assert.deepEqual(w.dia.order, ['user', 'agent']); assert.equal(props.guardSkipped, null); assert.deepEqual(w.marks(), []);
});

const recoveredWindow = w => {
  const seed = 'about:blank#dia-agent-window-11111111-1111-4111-8111-111111111111';
  w.open('recovered', seed); w.dia.raise('user');
  w.registry.registerWindow('recovered', { profileName: 'Alpha', recoveredFromPending: true, seed, seedTargetId: 'recovered-target' });
};

test('adopting a window recovered earlier opened nothing over the user\'s, so nothing is restored', async t => {
  const w = world(); recoveredWindow(w);
  const f = bridge(t, w);
  const { body, props } = await f.call('dia_window_create');
  assert.equal(body.windowId, 'recovered'); assert.ok(!f.events.includes('open'));
  assert.deepEqual(f.restores, []); assert.equal(body.focusRestored, false); assert.deepEqual(f.reasons(), []);
  assert.equal(body.mayChangeActiveProfile, false); assert.equal(props.guardSkipped, 'dia_frontmost');
});

test('a user who left Dia during the create is left alone, without a restore script', async t => {
  const w = world(), f = bridge(t, w, { at: { frontRead: () => w.leave(EDITOR) } });
  const { body, props } = await f.call('dia_window_create');
  assert.deepEqual(f.restores, []); assert.equal(body.focusRestored, false);
  assert.equal(body.frontAppBefore, 'Dia'); assert.equal(props.guardSkipped, null);
  assert.ok(!f.events.some(event => event.startsWith('activate')));
  assert.deepEqual(f.reasons(), [{ restored: false, reason: 'app_not_frontmost' }]);
});

const focusOther = async handlers => { assert.equal((await handlers.get('dia_tab_focus')({ tabId: 'other-tab' })).isError, undefined); };

test('a dia_tab_focus still running keeps the front window for itself', async t => {
  const w = world({ order: ['user', 'other'] }), focused = gate(), release = gate();
  let running;
  const f = bridge(t, w, { at: { focus: () => { focused.open(); return release.promise; }, opened: async handlers => { running = focusOther(handlers); await focused.promise; } } });
  const { body } = await f.call('dia_window_create');
  assert.deepEqual(f.restores, []); assert.equal(body.focusRestored, false); assert.equal(w.dia.order[0], 'other');
  assert.deepEqual(f.reasons(), [{ restored: false, reason: 'focus_intent' }]);
  release.open(); await running;
});

test('a window that opens over a tab dia_tab_focus just focused goes behind it', async t => {
  const w = world({ order: ['user', 'other'] }), covered = [];
  const f = bridge(t, w, { at: { opening: focusOther, opened: () => { covered.push(...w.dia.order); } } });
  const { body } = await f.call('dia_window_create');
  assert.deepEqual(covered, ['agent', 'other', 'user']); assert.deepEqual(w.dia.order, ['other', 'agent', 'user']);
  assert.equal(body.focusRestored, true); assert.deepEqual(f.reasons(), [{ restored: true, reason: null }]);
});

test('a dia_tab_focus that returned after the open keeps the window it chose in front', async t => {
  const w = world({ order: ['user', 'other'] }), f = bridge(t, w, { at: { opened: focusOther } });
  const { body } = await f.call('dia_window_create');
  assert.deepEqual(w.dia.calls, []); assert.deepEqual(w.dia.order, ['other', 'agent', 'user']);
  assert.equal(body.focusRestored, false); assert.deepEqual(f.reasons(), [{ restored: false, reason: 'agent_not_frontmost' }]);
});

test('another app in front still keeps a dia_tab_focus that returned during the create', async t => {
  const w = world({ order: ['user', 'other'], front: EDITOR });
  const f = bridge(t, w, { at: { opened: async handlers => { await focusOther(handlers); w.leave(DIA); } } });
  const { body } = await f.call('dia_window_create');
  assert.equal(body.focusRestored, false); assert.ok(!f.events.some(event => event.startsWith('activate')));
});

// X's restore fails, so X stays over the user's window, and Y opens over both.
const failedCreate = async (t, w, reason, options = {}) => {
  const x = bridge(t, w, { id: 'x', restore: async () => { if (reason === 'error') throw new Error('osascript failed'); return skipped(reason, 'x'); }, ...options });
  return { x, result: await x.call('dia_window_create') };
};
for (const reason of FAILURES) test(`a create after one whose restore failed (${reason}) restores the user's window, not that one`, async t => {
  const w = world(), before = Date.now(), { x, result } = await failedCreate(t, w, reason);
  assert.equal(result.error, null); assert.equal(result.body.focusRestored, false);
  assert.deepEqual(x.reasons(), [{ restored: false, reason }]); assert.deepEqual(w.dia.order, ['x', 'user']); assert.deepEqual(w.marks(), ['x']);
  const [{ expiresAt }] = JSON.parse(readFileSync(join(w.dir, `focus-restore-${process.pid}.state`), 'utf8')).windows;
  assert.ok(expiresAt >= before + FAILED_RESTORE_MARK_TTL_MS && expiresAt <= Date.now() + FAILED_RESTORE_MARK_TTL_MS);
  const y = bridge(t, w, { id: 'y' });
  assert.equal((await y.call('dia_window_create')).body.focusRestored, true);
  assert.deepEqual(w.dia.order, ['user', 'y', 'x']); assert.deepEqual(w.marks(), ['x']);
});

test('closing a window whose restore failed drops its mark', async t => {
  const w = world(), { x } = await failedCreate(t, w, 'not_raised');
  assert.deepEqual(w.marks(), ['x']);
  assert.equal((await x.call('dia_window_close', { windowId: 'x' })).body.closed, true);
  assert.deepEqual(w.marks(), []);
});

for (const focused of [true, false]) test(`a window whose restore failed ${focused ? 'counts as the front window once dia_tab_focus puts it there' : 'stays marked when dia_tab_focus could not confirm it'}`, async t => {
  const w = world(), { x } = await failedCreate(t, w, 'not_raised');
  w.focused = focused;
  await x.call('dia_tab_focus', { tabId: 'new-x' });
  assert.deepEqual(w.marks(), focused ? [] : ['x']);
  await bridge(t, w, { id: 'y' }).call('dia_window_create');
  assert.deepEqual(w.dia.order, focused ? ['x', 'y', 'user'] : ['user', 'y', 'x']);
});

for (const failClose of [false, true]) test(`a failed restore and a failed tab leave a mark only when the window stays (close ${failClose ? 'fails' : 'works'})`, async t => {
  const w = world(), { result } = await failedCreate(t, w, 'focus_failed', { failTab: true, failClose });
  assert.match(result.error, failClose ? /agent window cleanup failed/ : /native tab creation failed; agent window closed/);
  assert.deepEqual(w.dia.order, failClose ? ['x', 'user'] : ['user']); assert.deepEqual(w.marks(), failClose ? ['x'] : []);
});

test('dia_tab_focus clears the mark of the window it raised, not of the one an earlier read put the tab in', async t => {
  const w = world(), { x } = await failedCreate(t, w, 'not_raised'), live = w.inventory;
  await bridge(t, w, { id: 'z', restore: async () => skipped('not_raised', 'z') }).call('dia_window_create');
  assert.deepEqual(w.marks(), ['x', 'z']);
  const before = live();
  w.inventory = () => before;
  w.tabs.get('z').push(w.tabs.get('x').pop());
  assert.equal((await x.call('dia_tab_focus', { tabId: 'new-x' })).body.windowId, 'z');
  assert.deepEqual(w.marks(), ['x']);
});

test('dia_tab_focus clears the mark of a window the read before it missed', async t => {
  let missed = false;
  const w = world(), { x } = await failedCreate(t, w, 'not_raised', { hidden: id => missed && id === 'x' });
  missed = true;
  assert.equal((await x.call('dia_tab_focus', { tabId: 'new-x' })).error, null);
  assert.deepEqual(w.marks(), []);
  await bridge(t, w, { id: 'y' }).call('dia_window_create');
  assert.deepEqual(w.dia.order, ['x', 'y', 'user']);
});

test('another app in front keeps the old guard: no Dia window is restored', async t => {
  const w = world({ front: EDITOR }), f = bridge(t, w, { at: { tab: () => w.leave(DIA) } });
  const { body, props } = await f.call('dia_window_create');
  assert.deepEqual(f.restores, []); assert.deepEqual(f.reasons(), []); assert.ok(f.events.includes('activate 7'));
  assert.equal(body.focusRestored, true); assert.equal(props.guardSkipped, null); assert.deepEqual(w.marks(), []);
});

for (const fails of [false, true]) test(`a failed navigation keeps the agent window open behind the user's and reports the navigation (restore ${fails ? 'fails' : 'works'})`, async t => {
  const w = world(), f = bridge(t, w, { navigate: async () => ({ errorText: 'net::ERR_NAME_NOT_RESOLVED' }), ...(fails ? { restore: async () => { throw new Error('osascript failed'); } } : {}) });
  const { error, props } = await f.call('dia_window_create');
  assert.match(error, /navigation failed: net::ERR_NAME_NOT_RESOLVED.*agent window agent kept open with tab new-agent$/);
  assert.equal(f.restores.length, 1); assert.deepEqual(w.dia.order, fails ? ['agent', 'user'] : ['user', 'agent']); assert.deepEqual(w.closed, []); assert.deepEqual(w.marks(), fails ? ['agent'] : []);
  assert.equal(props.guardSkipped, null, 'the after-read ran'); assert.deepEqual(f.reasons(), [{ restored: !fails, reason: fails ? 'error' : null }]);
});

test('a failed navigation in an existing agent window stays a create_failed skip', async t => {
  const w = world(); w.own('mine');
  const f = bridge(t, w, { navigate: async () => ({ errorText: 'net::ERR_NAME_NOT_RESOLVED' }) });
  const { error, props } = await f.call('dia_tab_create');
  assert.match(error, /agent window mine kept open/); assert.deepEqual(f.restores, []); assert.ok(!f.events.includes('frontRead'));
  assert.ok([undefined, 'create_failed'].includes(props.guardSkipped));
});

test('a failed tab closes the agent window, with the user\'s already in front', async t => {
  const w = world(), f = bridge(t, w, { failTab: true });
  assert.match((await f.call('dia_window_create')).error, /native tab creation failed; agent window closed/);
  assert.deepEqual(w.closed, ['agent']); assert.deepEqual(w.dia.order, ['user']); assert.deepEqual(w.marks(), []);
});

test('a failed identification releases its mark', async t => {
  const w = world(), registerWindow = w.registry.registerWindow;
  w.registry.registerWindow = () => { assert.deepEqual(w.marks(), ['agent']); w.registry.registerWindow = registerWindow; throw new Error('registry write failed'); };
  const f = bridge(t, { ...w, registry: { ...w.registry, registerWindow: (...args) => w.registry.registerWindow(...args) } });
  assert.match((await f.call('dia_window_create')).error, /registry write failed/);
  assert.deepEqual(w.marks(), []); assert.deepEqual(f.restores, []);
});

test('a failed identification keeps its mark when the window could not be closed', async t => {
  const w = world(), registerWindow = (id, value) => { if (!value.closing) throw new Error('registry write failed'); return w.registry.registerWindow(id, value); };
  const x = bridge(t, { ...w, registry: { ...w.registry, registerWindow } }, { id: 'x', failClose: true, failSeedClose: true });
  assert.match((await x.call('dia_window_create')).error, /registry write failed; agent window cleanup failed/);
  await staysBehind(t, w);
});

test('dia_tab_create in a new agent window restores the user\'s Dia window', async t => {
  const w = world(), f = bridge(t, w);
  const { body } = await f.call('dia_tab_create');
  assert.equal(body.newWindow, true); assert.equal(body.windowId, 'agent'); assert.deepEqual(w.dia.order, ['user', 'agent']);
  assert.equal(body.focusRestored, true); assert.equal(body.mayChangeActiveProfile, false);
});

for (const [name, prepare, args] of [
  ['this session\'s own window', w => w.own('mine'), {}],
  ['an explicit windowId', w => w.own('mine'), { windowId: 'mine' }],
  ['a recovered window', recoveredWindow, {}]
]) test(`dia_tab_create in ${name} opens no window and restores none`, async t => {
  const w = world(); prepare(w);
  const f = bridge(t, w), { error, body } = await f.call('dia_tab_create', args);
  assert.equal(error, null); assert.equal(body.newWindow, false);
  assert.deepEqual(f.restores, []); assert.equal(body.focusRestored, false); assert.equal(body.mayChangeActiveProfile, false);
});

test('dia_tab_recreate in a new agent window restores the user\'s Dia window', async t => {
  const w = world(); w.own('mine');
  const { error, body } = await bridge(t, w).call('dia_tab_recreate', { targetId: 'mine-target', url: undefined, target: undefined, closeOld: false });
  assert.equal(error, null); assert.equal(body.newWindowId, 'agent'); assert.deepEqual(w.dia.order, ['user', 'agent', 'mine']);
});

for (const [name, restore, reason] of [['throws', async () => { throw new Error('osascript failed'); }, 'error'], ['answers nothing', async () => undefined, 'error'],
  ['is refused', async () => skipped('previous_minimized', 'agent'), 'previous_minimized']])
  test(`a restore that ${name} never fails the create`, async t => {
    const w = world(), f = bridge(t, w, { restore });
    const { error, body } = await f.call('dia_window_create');
    assert.equal(error, null); assert.equal(body.windowId, 'agent'); assert.equal(body.focusRestored, false);
    assert.equal(f.restores.length, 1); assert.deepEqual(w.closed, []); assert.deepEqual(w.marks(), reason === 'error' ? ['agent'] : []);
    assert.deepEqual(f.reasons(), [{ restored: false, reason }]);
  });

test('the tool deadline during a restore closes the new window, releases its mark and creates no tab', async t => {
  const w = world(), f = bridge(t, w, { restore: () => new Promise(() => {}), toolTimeoutMs: 400 });
  assert.match((await f.call('dia_window_create')).error, /timed out after 400ms/);
  for (let i = 0; i < 100 && !w.closed.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.restores.length, 1); assert.deepEqual(w.closed, ['agent']); assert.deepEqual(w.marks(), []); assert.ok(!f.events.includes('tab'));
});

test('the tool deadline during a restore keeps the mark of a window that could not be closed', async t => {
  const w = world(), x = bridge(t, w, { id: 'x', restore: () => new Promise(() => {}), toolTimeoutMs: 400, failClose: true, failSeedClose: true });
  assert.match((await x.call('dia_window_create')).error, /timed out after 400ms/);
  const reason = () => w.registry.readRegistry().find(entry => entry.pending)?.reason;
  for (let i = 0; i < 100 && reason() !== 'cleanup_failed'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(reason(), 'cleanup_failed');
  await staysBehind(t, w);
});

for (const failClose of [false, true]) test(`a create cancelled just before its restore leaves a mark only when the window stays (close ${failClose ? 'fails' : 'works'})`, async t => {
  const w = world(), cancel = new AbortController();
  // The last step of the identification, after which the create hands its window over.
  const unregisterPendingWindow = seed => { w.registry.unregisterPendingWindow(seed); cancel.abort(new Error('cancelled by the client')); };
  const x = bridge(t, { ...w, registry: { ...w.registry, unregisterPendingWindow } }, { id: 'x', failClose, failSeedClose: failClose });
  assert.ok((await x.call('dia_window_create', {}, { signal: cancel.signal })).error);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(x.restores, []); assert.ok(!x.events.includes('tab'));
  if (failClose) return staysBehind(t, w);
  assert.deepEqual(w.dia.order, ['user']); assert.deepEqual(w.marks(), []);
});

for (const [name, options] of [['left out', { injectRestore: false }], ['turned off', { restore: null }]]) test(`a bridge on a fake Dia never falls back to the real restore script: ${name}`, async t => {
  const w = world(), f = bridge(t, w, options);
  const { body, props } = await f.call('dia_window_create');
  assert.equal(body.focusRestored, false); assert.equal(props.guardSkipped, 'dia_frontmost');
  assert.ok(!f.events.includes('frontRead')); assert.deepEqual(w.marks(), []);
});

test('window.focus_restore logs only whether it restored and a known reason', () => {
  const line = props => safeLine({ component: 'windows', kind: 'event', name: 'window.focus_restore', ok: false, ids: { windowId: 'w1' }, props }).props;
  for (const reason of [null, 'app_not_frontmost', 'agent_not_frontmost', 'previous_missing', 'previous_minimized', 'focus_failed', 'not_raised', 'focus_intent', 'error'])
    assert.deepEqual(line({ restored: reason === null, reason }), { restored: reason === null, reason });
  assert.deepEqual(line({ restored: false, reason: 'SECRET https://bank.test/', title: 'SECRET', url: 'https://bank.test/', frontWindowId: 'w2' }), { restored: false });
  assert.equal(line({ restored: 'yes', reason: 7 }), undefined);
});
