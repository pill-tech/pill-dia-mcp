// When Dia is already the frontmost app, a new agent window opens on top of the
// user's Dia window. keepFocus puts the user's window back in front, but only while
// the agent window is still Dia's front window and Dia is still the frontmost app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { FOCUS_RAISE_ATTEMPTS, FOCUS_RAISE_SETTLE_S, restoreDiaFrontWindow } from '../src/dia.js';
import { inventoryEpoch } from '../src/inventory-context.js';
import { SCRIPT_STEPS } from '../src/osascript-metadata.js';
import { createBridge } from '../src/server.js';
import { createMappedTab } from '../src/tabs.js';
import { safeLine } from '../src/toollog.js';
import * as windows from '../src/windows.js';
import { isolatedLifecycle, isolatedSweep } from './sweep-fixture.js';

const DIA = { name: 'Dia', bundleId: 'company.thebrowser.dia', pid: 2, source: 'lsappinfo' };
const EDITOR = { name: 'Editor', bundleId: 'com.example.editor', pid: 7, source: 'lsappinfo' };

// Dia's windows front to back, as its dictionary lists them. settle: how many delay()
// calls a focus() takes to show in that order. frontBundle null: the read throws.
function jxa({ order = ['agent', 'user', 'other'], frontBundle = DIA.bundleId, objc = true, minimized = [], minimizedThrows = false,
  tabFocus = 'raises', profileFocus = 'raises', settle = 0, userSwitchesTo = null } = {}) {
  const calls = [], runs = [], delays = [];
  let pending = null;
  const raise = id => { order = [id, ...order.filter(other => other !== id)]; };
  const focus = (kind, id, behaviour) => () => {
    calls.push([kind, id]);
    if (behaviour === 'throws') throw new Error("Can't focus.");
    if (behaviour === 'ignored') return;
    if (settle) pending = { id: userSwitchesTo ?? id, left: settle }; else raise(id);
  };
  const spec = id => ({ id: () => id, minimized: () => { if (minimizedThrows) throw new Error('Invalid index.'); return minimized.includes(id); },
    activeTab: () => ({ focus: focus('tabFocus', id, tabFocus) }), activeProfile: () => ({ focus: focus('profileFocus', id, profileFocus) }) });
  const collection = Object.assign(() => order.map(spec), { id: () => [...order], byId: id => { if (!order.includes(id)) throw new Error('Invalid index.'); return spec(id); } });
  const context = {
    Application: id => { assert.equal(id, DIA.bundleId, 'only Dia is scripted, never System Events'); return { windows: collection }; },
    delay: seconds => { delays.push(seconds); if (pending && --pending.left === 0) { raise(pending.id); pending = null; } },
    ...(objc ? { ObjC: { import: name => assert.equal(name, 'AppKit'), unwrap: value => value },
      $: { NSWorkspace: { get sharedWorkspace() { if (frontBundle === null) throw new Error('NSWorkspace unavailable'); return { frontmostApplication: { bundleIdentifier: frontBundle } }; } } } } : {})
  };
  return { calls, runs, delays, order: () => order, run: async (source, ...rest) => { runs.push([source, ...rest]); return JSON.parse(runInNewContext(source, context)); } };
}

test('restore focuses the previous window\'s own active tab and puts it back in front', async () => {
  const j = jxa(), epoch = inventoryEpoch();
  assert.deepEqual(await restoreDiaFrontWindow('user', 'agent', { run: j.run }), { restored: true, reason: null, frontWindowId: 'user' });
  assert.deepEqual(j.calls, [['tabFocus', 'user']], 'nothing else is focused, so its profile and tab stay');
  assert.deepEqual(j.order(), ['user', 'agent', 'other']);
  assert.deepEqual(j.delays, [], 'an order that already shows needs no settle');
  assert.equal(inventoryEpoch(), epoch + 1, 'cached inventories hold the old window order');
  const [[source, label, step]] = j.runs;
  assert.equal(label, 'restore Dia front window'); assert.equal(step, 'refocus'); assert.ok(SCRIPT_STEPS.has(step));
  assert.doesNotMatch(source, /System Events|AXUIElement|\.activate\(|activateWithOptions/);
});

test('restore falls back to the active profile only when the tab cannot be focused', async () => {
  const j = jxa({ tabFocus: 'throws' });
  assert.deepEqual(await restoreDiaFrontWindow('user', 'agent', { run: j.run }), { restored: true, reason: null, frontWindowId: 'user' });
  assert.deepEqual(j.calls, [['tabFocus', 'user'], ['profileFocus', 'user']]);
});

for (const [name, options, ids, expected] of [
  ['another app is frontmost', { frontBundle: EDITOR.bundleId }, ['user', 'agent'], { reason: 'app_not_frontmost', frontWindowId: null }],
  ['the frontmost app is unreadable', { frontBundle: null }, ['user', 'agent'], { reason: 'app_not_frontmost', frontWindowId: null }],
  ['AppKit is unavailable', { objc: false }, ['user', 'agent'], { reason: 'app_not_frontmost', frontWindowId: null }],
  ['the user already picked another window', { order: ['other', 'agent', 'user'] }, ['user', 'agent'], { reason: 'agent_not_frontmost', frontWindowId: 'other' }],
  ['the previous window is already in front', { order: ['user', 'agent'] }, ['user', 'agent'], { reason: 'agent_not_frontmost', frontWindowId: 'user' }],
  ['Dia has no windows', { order: [] }, ['user', 'agent'], { reason: 'agent_not_frontmost', frontWindowId: null }],
  ['the previous window closed', { order: ['agent', 'other'] }, ['user', 'agent'], { reason: 'previous_missing', frontWindowId: 'agent' }],
  ['the previous window closes mid-script', { minimizedThrows: true }, ['user', 'agent'], { reason: 'previous_missing', frontWindowId: 'agent' }],
  ['the previous window is the agent window', {}, ['agent', 'agent'], { reason: 'previous_missing', frontWindowId: 'agent' }],
  ['the previous id is empty', {}, ['', 'agent'], { reason: 'previous_missing', frontWindowId: 'agent' }],
  ['the previous id is null', {}, [null, 'agent'], { reason: 'previous_missing', frontWindowId: 'agent' }],
  ['the previous window was minimized', { minimized: ['user'] }, ['user', 'agent'], { reason: 'previous_minimized', frontWindowId: 'agent' }]
]) test(`restore focuses nothing when ${name}`, async () => {
  const j = jxa(options), before = j.order();
  assert.deepEqual(await restoreDiaFrontWindow(...ids, { run: j.run }), { restored: false, ...expected });
  assert.deepEqual(j.calls, []); assert.deepEqual(j.order(), before);
});

test('restore reports a window that would not take focus', async () => {
  const j = jxa({ tabFocus: 'throws', profileFocus: 'throws' });
  assert.deepEqual(await restoreDiaFrontWindow('user', 'agent', { run: j.run }), { restored: false, reason: 'focus_failed', frontWindowId: 'agent' });
});

test('restore waits a bounded time for the new order, without focusing again', async () => {
  const late = jxa({ settle: 2 });
  assert.deepEqual(await restoreDiaFrontWindow('user', 'agent', { run: late.run }), { restored: true, reason: null, frontWindowId: 'user' });
  assert.deepEqual(late.delays, [FOCUS_RAISE_SETTLE_S, FOCUS_RAISE_SETTLE_S]);
  const never = jxa({ tabFocus: 'ignored' });
  assert.deepEqual(await restoreDiaFrontWindow('user', 'agent', { run: never.run }), { restored: false, reason: 'not_raised', frontWindowId: 'agent' });
  assert.equal(never.delays.length, FOCUS_RAISE_ATTEMPTS);
  const switched = jxa({ settle: 1, userSwitchesTo: 'other' });
  assert.deepEqual(await restoreDiaFrontWindow('user', 'agent', { run: switched.run }), { restored: false, reason: 'not_raised', frontWindowId: 'other' });
  for (const j of [late, never, switched]) assert.deepEqual(j.calls, [['tabFocus', 'user']], 'a user who switches meanwhile is not fought');
});

test('a failed restore script still invalidates cached inventories', async () => {
  const epoch = inventoryEpoch();
  await assert.rejects(restoreDiaFrontWindow('user', 'agent', { run: async () => { throw new Error('osascript failed'); } }), /osascript failed/);
  assert.equal(inventoryEpoch(), epoch + 1);
});

// A bridge on a fake Dia: windows front to back, the user's window frontmost, and a
// created agent window opening on top of it. owned: this session's existing windows.
const nativeWindow = (id, url) => ({ id, activeProfile: 'Alpha', profiles: [{ name: 'Alpha', tabs: [{ id: `${id}-tab`, url }] }] });
function bridge(t, { before = DIA, after = DIA, owned = [], recovered = false, userWindows = ['user'], frontIndex = 0, navigate = async () => ({}), failTab = false,
  duringCreate = () => {}, restore = async () => ({ restored: true, reason: null, frontWindowId: 'user' }), injectRestore = true, toolTimeoutMs } = {}) {
  const sweepOptions = isolatedSweep(), { dir } = sweepOptions;
  const handlers = new Map(), rows = [], events = [], restores = [], closed = [];
  let inventory = [], targets = [], reads = 0, created = false;
  const add = (id, url, method = 'push') => {
    inventory[method](nativeWindow(id, url));
    targets.push({ type: 'page', targetId: `${id}-target`, url, browserContextId: 'context', window: id });
  };
  const registry = {
    readRegistry: () => windows.readRegistry(dir),
    registerWindow: (id, value) => windows.registerWindow(id, { ...value, dir }),
    registerPendingWindow: (seed, value) => windows.registerPendingWindow(seed, { ...value, dir }),
    unregisterWindow: id => windows.unregisterWindow(id, dir),
    unregisterPendingWindow: seed => windows.unregisterPendingWindow(seed, dir),
    sweepAgentWindows: async () => []
  };
  for (const id of userWindows) add(id, `https://${id}.test/`);
  for (const id of owned) {
    add(id, `https://${id}.test/`);
    windows.updateWindowLifecycle(registry.registerWindow(id, { profileName: 'Alpha' }), { lastUsedAt: Date.now(), lifecycleTargets: [{ tabId: `${id}-tab`, targetId: `${id}-target` }] }, dir);
  }
  if (recovered) {
    const seed = 'about:blank#dia-agent-window-recovered';
    add('recovered', seed);
    registry.registerWindow('recovered', { profileName: 'Alpha', recoveredFromPending: true, seed, seedTargetId: 'recovered-target' });
  }
  const chromiumIds = new Map();
  const chromiumId = id => { if (!chromiumIds.has(id)) chromiumIds.set(id, chromiumIds.size + 1); return chromiumIds.get(id); };
  const instance = createBridge({ server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, logger: row => rows.push(safeLine(row)),
    sweepOptions, lifecycleOptions: isolatedLifecycle(), windows: registry, ...(toolTimeoutMs ? { toolTimeoutMs } : {}),
    readInventory: async () => ({ inventory: structuredClone(inventory).map((window, at) => ({ ...window, frontmost: before === DIA && at === (created ? 0 : frontIndex) })) }),
    tabs: { tabBindings: new Map(), createMappedTab },
    dia: {
      frontmostApp: async () => { const read = reads++ === 0 ? before : after; events.push(`front ${read.name}`); return read; },
      activateApp: async pid => { events.push(`activate ${pid}`); },
      focusDiaTab: async tabId => { events.push(`focus ${tabId}`); return { tabId, focused: true }; },
      ...(!injectRestore ? {} : { restoreDiaFrontWindow: restore && (async (...args) => { events.push('restore'); restores.push(args); return restore(); }) }),
      closeDiaTab: async () => {},
      closeDiaWindow: async id => { closed.push(id); inventory = inventory.filter(window => window.id !== id); targets = targets.filter(target => target.window !== id); return { confirmedAbsent: true }; },
      createDiaTab: async (_profile, seed, windowId) => {
        events.push('tab');
        await duringCreate(handlers);
        if (failTab) throw new Error('native tab creation failed');
        inventory.find(window => window.id === windowId).profiles[0].tabs.push({ id: 'new-tab', url: seed });
        targets.push({ type: 'page', targetId: 'new-target', url: seed, browserContextId: 'context', window: windowId });
        // createDiaTab's own answer, which describes the seed route rather than this window.
        return { tabId: 'new-tab', mayChangeActiveProfile: true };
      }
    },
    cdp: { getVersion: async () => ({}), getBrowserContexts: async () => [], getBrowserTargets: async () => structuredClone(targets), getTargets: async () => targets,
      getWindowForTarget: async id => ({ windowId: chromiumId(targets.find(target => target.targetId === id).window), bounds: { windowState: 'normal' } }),
      createWindowTarget: async seed => { events.push('seed'); created = true; add('agent', seed, 'unshift'); return { targetId: 'agent-target' }; },
      closeTarget: async id => { events.push(`close ${id}`); targets = targets.filter(target => target.targetId !== id); return { success: true }; },
      navigateTarget: async (target, url) => { events.push('navigate'); targets.find(row => row.targetId === target.targetId).url = url; return navigate(); },
      callBrowser: async (_method, { targetId }) => ({ targetInfo: { type: 'page', attached: true, url: targets.find(target => target.targetId === targetId).url } }),
      callTarget: async (target, method, params) => method === 'Page.getNavigationHistory' ? { currentIndex: 0, entries: [{ id: 1, url: target.url, transitionType: 'typed' }] }
        : { result: { value: params?.expression === '1' ? 1 : params?.expression === 'document.visibilityState' ? 'visible' : true } } }
  });
  t.after(() => instance.stopSweeps());
  const call = async (name, args = {}) => {
    const result = await handlers.get(name)({ profileName: 'Alpha', url: 'https://example.test/', target: 'agent', ...args });
    const text = result.content[0].text;
    return { error: result.isError ? text : null, body: result.isError ? null : JSON.parse(text), props: rows.findLast(row => row.name === 'tool.call' && row.props.tool === name)?.props };
  };
  return { call, events, restores, closed, registry, windowIds: () => inventory.map(window => window.id) };
}

test('dia_window_create puts the user\'s Dia window back in front after all of its own work', async t => {
  const f = bridge(t);
  const { error, body, props } = await f.call('dia_window_create');
  assert.equal(error, null);
  assert.deepEqual(f.restores, [['user', 'agent']]);
  assert.deepEqual(f.events, ['front Dia', 'seed', 'tab', 'navigate', 'close agent-target', 'front Dia', 'restore']);
  assert.equal(body.windowId, 'agent'); assert.equal(body.agentWindow, true);
  assert.equal(body.focusRestored, true); assert.equal(body.frontAppBefore, 'Dia');
  assert.equal(body.mayChangeActiveProfile, false, 'the native tab route\'s true does not describe the user\'s window');
  assert.equal(props.guardSkipped, null);
  assert.deepEqual(Object.keys(props.guardMs).sort(), ['after', 'before']);
});

test('the window marked frontmost before the create is the one restored', async t => {
  const f = bridge(t, { userWindows: ['minimized', 'user'], frontIndex: 1 });
  assert.equal((await f.call('dia_window_create')).body.focusRestored, true);
  assert.deepEqual(f.restores, [['user', 'agent']]);
});

test('without a frontmost mark the first listed window is restored', async t => {
  const f = bridge(t, { userWindows: [], owned: ['mine'], frontIndex: -1 });
  await f.call('dia_window_create');
  assert.deepEqual(f.restores, [['mine', 'agent']]);
});

test('a user who left Dia during the create is left alone, without a restore script', async t => {
  const f = bridge(t, { after: EDITOR });
  const { body, props } = await f.call('dia_window_create');
  assert.deepEqual(f.restores, []); assert.equal(body.focusRestored, false);
  assert.equal(body.frontAppBefore, 'Dia'); assert.equal(props.guardSkipped, null);
  assert.ok(!f.events.some(event => event.startsWith('activate')));
});

test('a dia_tab_focus during the create keeps the window it chose in front', async t => {
  const f = bridge(t, { duringCreate: async handlers => { assert.equal((await handlers.get('dia_tab_focus')({ tabId: 'user-tab' })).isError, undefined); } });
  const { body } = await f.call('dia_window_create');
  assert.ok(f.events.includes('focus user-tab'));
  assert.deepEqual(f.restores, []); assert.equal(body.focusRestored, false);
});

test('another app in front keeps the old guard: that app is activated, no Dia window is restored', async t => {
  const f = bridge(t, { before: EDITOR });
  const { body, props } = await f.call('dia_window_create');
  assert.deepEqual(f.restores, []); assert.ok(f.events.includes('activate 7'));
  assert.equal(body.focusRestored, true); assert.equal(props.guardSkipped, null);
});

for (const [name, restore] of [['works', undefined], ['fails', async () => { throw new Error('osascript failed'); }]])
  test(`a failed navigation keeps the agent window open, puts the user's back and reports the navigation when the restore ${name}`, async t => {
    const f = bridge(t, { navigate: async () => ({ errorText: 'net::ERR_NAME_NOT_RESOLVED' }), ...(restore ? { restore } : {}) });
    const { error, props } = await f.call('dia_window_create');
    assert.match(error, /navigation failed: net::ERR_NAME_NOT_RESOLVED.*agent window agent kept open with tab new-tab$/);
    assert.deepEqual(f.restores, [['user', 'agent']]); assert.equal(f.events.at(-1), 'restore');
    assert.deepEqual(f.closed, []); assert.ok(f.windowIds().includes('agent'));
    assert.equal(props.guardSkipped, null, 'the after-read ran');
  });

test('a failed navigation in an existing agent window stays a create_failed skip', async t => {
  const f = bridge(t, { owned: ['mine'], navigate: async () => ({ errorText: 'net::ERR_NAME_NOT_RESOLVED' }) });
  assert.match((await f.call('dia_tab_create')).error, /agent window mine kept open/);
  assert.deepEqual(f.restores, []); assert.equal(f.events.filter(event => event.startsWith('front')).length, 1);
});

test('any other failure closes the agent window, restores nothing and stays create_failed', async t => {
  const f = bridge(t, { failTab: true });
  const { error, props } = await f.call('dia_window_create');
  assert.match(error, /native tab creation failed; agent window closed/);
  assert.deepEqual(f.closed, ['agent']); assert.deepEqual(f.restores, []);
  assert.equal(props.guardSkipped, 'create_failed');
});

test('an adopted recovered window opened nothing over the user\'s, so nothing is restored', async t => {
  const f = bridge(t, { recovered: true });
  const { body, props } = await f.call('dia_window_create');
  assert.equal(body.windowId, 'recovered'); assert.ok(!f.events.includes('seed'));
  assert.deepEqual(f.restores, []); assert.equal(body.focusRestored, false);
  assert.equal(body.mayChangeActiveProfile, false); assert.equal(props.guardSkipped, 'dia_frontmost');
});

test('dia_tab_create in a new agent window restores the user\'s Dia window', async t => {
  const f = bridge(t);
  const { body } = await f.call('dia_tab_create');
  assert.equal(body.newWindow, true); assert.equal(body.windowId, 'agent');
  assert.deepEqual(f.restores, [['user', 'agent']]);
  assert.equal(body.focusRestored, true); assert.equal(body.mayChangeActiveProfile, false);
});

for (const [name, options, args] of [
  ['this session\'s own window', { owned: ['mine'] }, {}],
  ['an explicit windowId', { owned: ['mine'] }, { windowId: 'mine' }],
  ['a recovered window', { recovered: true }, {}]
]) test(`dia_tab_create in ${name} opens no window and restores none`, async t => {
  const f = bridge(t, options);
  const { error, body } = await f.call('dia_tab_create', args);
  assert.equal(error, null); assert.equal(body.newWindow, false);
  assert.deepEqual(f.restores, []); assert.equal(body.focusRestored, false); assert.equal(body.mayChangeActiveProfile, false);
});

test('dia_tab_recreate in a new agent window restores the user\'s Dia window', async t => {
  const f = bridge(t, { owned: ['mine'] });
  const { error, body } = await f.call('dia_tab_recreate', { targetId: 'mine-target', url: undefined, target: undefined, closeOld: false });
  assert.equal(error, null); assert.equal(body.newWindowId, 'agent');
  assert.deepEqual(f.restores, [['user', 'agent']]);
});

for (const [name, restore] of [['throws', async () => { throw new Error('osascript failed'); }],
  ['is refused', async () => ({ restored: false, reason: 'agent_not_frontmost', frontWindowId: 'other' })], ['answers nothing', async () => undefined]])
  test(`a restore that ${name} never fails the create`, async t => {
    const f = bridge(t, { restore });
    const { error, body } = await f.call('dia_window_create');
    assert.equal(error, null); assert.equal(body.windowId, 'agent'); assert.equal(body.focusRestored, false);
    assert.equal(f.restores.length, 1); assert.deepEqual(f.closed, []);
  });

for (const navigation of ['ok', 'failed']) test(`the tool deadline ends a create whose restore hangs, navigation ${navigation}`, async t => {
  const f = bridge(t, { restore: () => new Promise(() => {}), toolTimeoutMs: 400, ...(navigation === 'failed' ? { navigate: async () => ({ errorText: 'net::ERR_FAILED' }) } : {}) });
  const { error } = await f.call('dia_window_create');
  assert.equal(f.restores.length, 1);
  assert.match(error, /timed out after 400ms/); assert.doesNotMatch(error, /navigation failed/);
});

for (const [name, options] of [['left out', { injectRestore: false }], ['turned off', { restore: null }]]) test(`a bridge on a fake Dia never falls back to the real restore script: ${name}`, async t => {
  const f = bridge(t, options);
  const { body, props } = await f.call('dia_window_create');
  assert.equal(body.focusRestored, false); assert.equal(props.guardSkipped, 'dia_frontmost');
  assert.equal(f.events.filter(event => event.startsWith('front')).length, 1);
});
