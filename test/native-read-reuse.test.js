// Each native inventory read is a full AppleScript bulk_read (up to three with the
// timeout retry). These tests count them per tool call: dia_tab_execute and
// dia_tab_close read once, bound-tab CDP tools reuse a fresh snapshot, and the
// create tools reuse the one they decided with.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fstatSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentWindowFactory } from '../src/agent-window.js';
import { createBridge } from '../src/server.js';
import { createInventoryReader } from '../src/inventory.js';
import { inventorySnapshot, inventoryTimeoutFile, saveInventoryTimeout } from '../src/inventory-snapshot.js';
import { createMappedTab } from '../src/tabs.js';
import { logContext, safeLine } from '../src/toollog.js';
import * as windows from '../src/windows.js';
import { isolatedSweep, isolatedLifecycle } from './sweep-fixture.js';

const URL_A = 'https://example.test/a';
const history = (...outsideUrls) => ({ entries: [URL_A, ...outsideUrls].map((url, index) => ({ id: index + 1, url, transitionType: 'typed' })), currentIndex: outsideUrls.length });

function fixture({ registry = true, bound = true, outside = false, closeTargetError, closeTabError, navigatedWhileClosing } = {}) {
  const handlers = new Map(), actions = [], options = [];
  const visited = outside ? ['https://outside.test/'] : [];
  // navigatedWhileClosing: a page typed into the tab before the failing close gives up.
  const failClose = error => { if (navigatedWhileClosing) visited.push(navigatedWhileClosing); throw error; };
  let reads = 0;
  const inventory = [{ id: 'c', activeProfile: 'Alpha', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: 'a', url: URL_A }] }] }];
  const target = { targetId: 'b', type: 'page', browserContextId: 'context', url: URL_A };
  const bindings = new Map(bound ? [['a', { tabId: 'a', profileName: 'Alpha', targetId: 'b', browserContextId: 'context', windowId: 'c', nav: { entryId: 1, index: 0, entryIds: [1] } }]] : []);
  const entries = registry ? [{ windowId: 'c', pid: process.pid, profileName: 'Alpha', label: 'task', createdAt: '2026-12-19T12:00:00Z', keepOpen: false }] : [];
  const native = createInventoryReader({ hotMs: 0, file: null, log() {}, read: async () => { reads++; return structuredClone(inventory); } });
  const read = async opts => { options.push(opts); return native(opts); };
  read.freshSnapshot = () => native.freshSnapshot();
  const act = name => async () => { actions.push(name); return { done: name }; };
  const bridge = createBridge({ server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, logger() {},
    sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(), readInventory: read, tabs: { tabBindings: bindings },
    windows: { readRegistry: () => entries },
    dia: { executeDiaJavascript: act('execute'), closeDiaTab: async () => { if (closeTabError) failClose(closeTabError); return act('native-close')(); } },
    cdp: { getBrowserTargets: async () => [target], closeDownloadSubscriptions() {},
      callTarget: async (_target, method) => method === 'Page.getNavigationHistory' ? history(...visited) : (actions.push('cdp'), { result: { value: 1 } }),
      closeTarget: async () => { if (closeTargetError) failClose(closeTargetError); return act('cdp-close')(); },
      closeTargetViaBrowser: act('browser-close'), breakTargetHang: async () => { actions.push('break-hang'); return { recovered: true }; }, navigateTarget: act('navigate'), uploadFilesTarget: act('upload'),
      evaluateTarget: async () => { actions.push('evaluate'); return { result: { value: { title: 'page' } } }; },
      screenshotTarget: async () => { actions.push('screenshot'); return ''; } } });
  const run = async (name, args = {}) => {
    const result = await handlers.get(name)({ profileName: 'Alpha', tabId: 'a', ...args });
    let value; try { value = JSON.parse(result.content[0].text); } catch { value = { error: result.content[0].text }; }
    return { ...value, isError: result.isError };
  };
  return { bridge, run, actions, options, reads: () => reads, prefill: () => native() };
}

for (const registry of [true, false]) test(`dia_tab_execute on a bound tab reads native inventory at most once (registry ${registry ? 'set' : 'empty'})`, async t => {
  const f = fixture({ registry }); t.after(() => f.bridge.stopSweeps());
  const result = await f.run('dia_tab_execute', { tabId: 'a', javascript: '1' });
  assert.equal(result.isError, undefined, result.error);
  assert.deepEqual(f.actions, ['execute']);
  assert.equal(f.reads(), 1);
});

test('dia_tab_execute with an empty registry reuses a fresh snapshot for its navigation guard', async t => {
  const f = fixture({ registry: false }); t.after(() => f.bridge.stopSweeps());
  await f.prefill();
  assert.equal((await f.run('dia_tab_execute', { javascript: '1' })).isError, undefined);
  assert.equal(f.reads(), 1, 'no read beyond the earlier snapshot');
});

test('dia_tab_execute still blocks an outside navigation after one read', async t => {
  const f = fixture({ outside: true }); t.after(() => f.bridge.stopSweeps());
  const blocked = await f.run('dia_tab_execute', { javascript: '1' });
  assert.equal(blocked.actionPerformed, false); assert.equal(blocked.navigatedOutsideSession.entryId, 2);
  assert.deepEqual(f.actions, []); assert.equal(f.reads(), 1);
  assert.equal((await f.run('dia_tab_execute', { javascript: '1', acknowledgeNavigation: 2 })).isError, undefined);
  assert.deepEqual(f.actions, ['execute']); assert.equal(f.reads(), 2);
});

for (const [label, args, action] of [['tabId only', {}, 'native-close'], ['tabId and targetId', { targetId: 'b' }, 'cdp-close']]) {
  for (const registry of [true, false]) test(`dia_tab_close by ${label} reads native inventory once (registry ${registry ? 'set' : 'empty'})`, async t => {
    const f = fixture({ registry }); t.after(() => f.bridge.stopSweeps());
    const result = await f.run('dia_tab_close', args);
    assert.equal(result.isError, undefined, result.error);
    assert.deepEqual(f.actions, [action]);
    assert.equal(f.reads(), 1);
    assert.ok(f.options.every(options => options?.retry === true), 'every read is a fresh retrying read');
  });
}

test('dia_tab_close by tabId still verifies the profile from its single read', async t => {
  const f = fixture(); t.after(() => f.bridge.stopSweeps());
  const result = await f.run('dia_tab_close', { profileName: 'Bravo' });
  assert.equal(result.isError, true); assert.match(result.error, /Unknown Dia profile: Bravo/);
  assert.deepEqual(f.actions, []); assert.equal(f.reads(), 1);
});

test('dia_tab_close still blocks an outside navigation after one read', async t => {
  const f = fixture({ outside: true }); t.after(() => f.bridge.stopSweeps());
  const blocked = await f.run('dia_tab_close');
  assert.equal(blocked.actionPerformed, false); assert.deepEqual(f.actions, []); assert.equal(f.reads(), 1);
});

const HUNG_CLOSES = [
  ['tabId and targetId', { targetId: 'b' }, { closeTargetError: Object.assign(Error('renderer did not answer'), { tag: 'renderer_unresponsive' }) }],
  ['tabId only', {}, { closeTabError: Error('osascript timed out after 25000ms') }]
];
for (const [label, args, options] of HUNG_CLOSES) test(`hung dia_tab_close by ${label} reads fresh inventory again before the browser-level close`, async t => {
  const f = fixture(options); t.after(() => f.bridge.stopSweeps());
  const result = await f.run('dia_tab_close', args);
  assert.equal(result.isError, undefined, result.error);
  assert.equal(result.route, 'target_close');
  assert.deepEqual(f.actions, ['browser-close']);
  assert.equal(f.reads(), 2, 'one read for the close, one fresh read for the recovery');
});

for (const [label, args, options] of HUNG_CLOSES) {
  test(`hung dia_tab_close by ${label} keeps its acknowledgement for the browser-level close`, async t => {
    const f = fixture({ ...options, outside: true }); t.after(() => f.bridge.stopSweeps());
    const result = await f.run('dia_tab_close', { ...args, acknowledgeNavigation: 2 });
    assert.equal(result.isError, undefined, result.error);
    assert.equal(result.route, 'target_close');
    assert.deepEqual(f.actions, ['browser-close']);
    assert.equal(f.reads(), 2);
  });

  test(`hung dia_tab_close by ${label} never closes a page opened after the acknowledged one`, async t => {
    const f = fixture({ ...options, outside: true, navigatedWhileClosing: 'https://later.test/' }); t.after(() => f.bridge.stopSweeps());
    const result = await f.run('dia_tab_close', { ...args, acknowledgeNavigation: 2 });
    assert.equal(result.isError, true); assert.match(result.error, /acknowledgeNavigation 2 doesn't match the current entry 3/);
    assert.deepEqual(f.actions, []);
    assert.equal(f.reads(), 2, 'refused by the recovery, after the close was tried');
  });
}

const BOUND_TOOLS = [
  ['dia_navigate', { url: 'https://example.test/next' }, 'navigate'],
  ['dia_page_state', {}, 'evaluate'],
  ['dia_cdp', { method: 'Runtime.evaluate', params: { expression: '1' } }, 'cdp'],
  ['dia_screenshot', { format: 'png' }, 'screenshot'],
  ['dia_upload', { selector: 'input', paths: ['/tmp/unused'] }, 'upload']
];

for (const [tool, args, action] of BOUND_TOOLS) test(`${tool} on a bound tab reuses a fresh snapshot without another native read`, async t => {
  const f = fixture(); t.after(() => f.bridge.stopSweeps());
  await f.prefill();
  const result = await f.run(tool, args);
  if (tool === 'dia_screenshot') t.after(() => rmSync(result.path, { force: true }));
  assert.equal(result.isError, undefined, result.error);
  assert.deepEqual(f.actions, [action]);
  assert.equal(f.reads(), 1, 'only the earlier snapshot read');
});

for (const [tool, args, action] of BOUND_TOOLS) test(`${tool} still reads once without a fresh snapshot`, async t => {
  const f = fixture(); t.after(() => f.bridge.stopSweeps());
  const result = await f.run(tool, args);
  if (tool === 'dia_screenshot') t.after(() => rmSync(result.path, { force: true }));
  assert.equal(result.isError, undefined, result.error);
  assert.deepEqual(f.actions, [action]);
  assert.equal(f.reads(), 1);
});

test('dia_page_state with breakHang keeps a fresh native read even with a fresh snapshot', async t => {
  const f = fixture(); t.after(() => f.bridge.stopSweeps());
  await f.prefill();
  await f.run('dia_page_state', { breakHang: true });
  assert.equal(f.reads(), 2);
  assert.ok(f.options.at(-1)?.retry === true && f.options.at(-1)?.allowStale === false, 'a mutation read');
});

// The create tools against a small stand-in Dia: native windows, CDP targets and a
// real on-disk registry. events keeps the order of reads, leases, wakes and creates.
const nativeWindow = (id, url) => ({ id, activeProfile: 'Alpha', activeTabId: `${id}-tab`, profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: `${id}-tab`, url }] }] });
const CHROMIUM_IDS = { user: 1, agent: 2, sibling: 3, orphan: 4, created: 5 };

const settle = async (turns = 50) => { for (let turn = 0; turn < turns; turn++) await new Promise(resolve => setImmediate(resolve)); };
// slow: how long a step takes on the clock that dates snapshots and created tabs.
function createFixture(t, { agents = [], sweep = async () => [], snapshots = false, slow = {}, file = null, listPageBytes } = {}) {
  let readError, readGate, targetTurns = 0;
  const clock = { now: 1_000_000 }, take = step => { clock.now += slow[step] || 0; };
  const sweepOptions = isolatedSweep(), { dir } = sweepOptions;
  const handlers = new Map(), rows = [], events = [], baselines = [], bindings = new Map();
  let inventory = [nativeWindow('user', 'https://user.test/')], leaseFd, leaseHeld = false;
  let targets = [{ type: 'page', targetId: 'user-target', url: 'https://user.test/', browserContextId: 'context', window: 'user' }];
  const addWindow = (id, url) => {
    inventory.push(nativeWindow(id, url));
    targets.push({ type: 'page', targetId: `${id}-target`, url, browserContextId: 'context', window: id });
  };
  const registry = {
    readRegistry: () => windows.readRegistry(dir),
    registerWindow: (id, value) => windows.registerWindow(id, { ...value, dir }),
    registerPendingWindow: (seed, value) => { baselines.push(value.beforeWindowIds); return windows.registerPendingWindow(seed, { ...value, dir }); },
    unregisterWindow: id => windows.unregisterWindow(id, dir),
    unregisterPendingWindow: seed => windows.unregisterPendingWindow(seed, dir)
  };
  for (const id of agents) {
    addWindow(id, `https://${id}.test/`);
    windows.updateWindowLifecycle(registry.registerWindow(id, { profileName: 'Alpha' }), { lastUsedAt: Date.now(), lifecycleTargets: [{ tabId: `${id}-tab`, targetId: `${id}-target` }] }, dir);
  }
  const closeWindow = async id => { inventory = inventory.filter(window => window.id !== id); targets = targets.filter(target => target.window !== id); };
  // snapshots: the real reader, whose fresh snapshot the bound-tab lookups may reuse.
  const readInventory = snapshots ? createInventoryReader({ hotMs: 0, file, now: () => clock.now, log() {}, read: async () => { events.push('read'); await readGate; if (readError) throw readError; return structuredClone(inventory); } })
    : async () => { events.push('read'); return { inventory: structuredClone(inventory) }; };
  const call = async (name, args) => {
    const result = await handlers.get(name)(args);
    return { result, props: rows.findLast(row => row.name === 'tool.call' && row.props.tool === name).props };
  };
  const bridge = createBridge({ server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, logger: row => rows.push(safeLine(row)),
    listPageBytes, sweepOptions, tabs: { tabBindings: bindings, createMappedTab: (profile, url, options) => createMappedTab(profile, url, { ...options, now: () => clock.now }) }, windows: { ...registry, sweepAgentWindows: sweep },
    lifecycleOptions: { acquire: async () => { events.push('lease'); return leaseFd = openSync('/dev/null', 'r'); } },
    readInventory,
    dia: { frontmostApp: async () => null, closeDiaWindow: closeWindow,
      findDiaSeedWindows: async () => ({ stable: true, windows: structuredClone(inventory) }),
      createDiaTab: async (_profile, seed, windowId) => {
        events.push('tab'); take('tab');
        try { leaseHeld = leaseFd !== undefined && fstatSync(leaseFd).isCharacterDevice(); } catch { leaseHeld = false; }
        inventory.find(window => window.id === windowId).profiles[0].tabs.push({ id: 'new-tab', url: seed });
        targets.push({ type: 'page', targetId: 'new-target', url: seed, browserContextId: 'context', window: windowId });
        return { tabId: 'new-tab' };
      } },
    cdp: { getVersion: async () => ({}), getBrowserContexts: async () => [], getBrowserTargets: async () => { const turns = targetTurns; targetTurns = 0; await settle(turns); return structuredClone(targets); }, getTargets: async () => targets,
      getWindowForTarget: async id => ({ windowId: CHROMIUM_IDS[targets.find(target => target.targetId === id).window], bounds: { windowState: 'normal' } }),
      createWindowTarget: async seed => { events.push('seed'); take('seed'); addWindow('created', seed); return { targetId: 'created-target' }; },
      closeTarget: async id => {
        targets = targets.filter(target => target.targetId !== id);
        for (const window of inventory) for (const profile of window.profiles) profile.tabs = profile.tabs.filter(tab => `${tab.id.replace(/-tab$/, '')}-target` !== id);
        return { success: true };
      },
      evaluateTarget: async target => { events.push(`evaluate ${target.targetId}`); return { result: { value: 2 } }; },
      navigateTarget: async (target, url) => { take('navigate'); targets.find(row => row.targetId === target.targetId).url = url; return {}; },
      callBrowser: async (_method, { targetId }) => ({ targetInfo: { type: 'page', attached: true, url: targets.find(target => target.targetId === targetId).url } }),
      callTarget: async (target, method, params) => {
        if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ id: 1, url: target.url, transitionType: 'typed' }] };
        if (method === 'Page.setWebLifecycleState') { events.push(`wake ${target.targetId}`); return {}; }
        assert.equal(method, 'Runtime.evaluate');
        return { result: { value: params.expression === '1' ? 1 : params.expression === 'document.visibilityState' ? 'visible' : true } };
      } } });
  t.after(() => bridge.stopSweeps());
  return { events, baselines, reads: () => events.filter(event => event === 'read').length, leaseHeld: () => leaseHeld,
    age: ms => { clock.now += ms; }, failRead: error => { readError = error; },
    holdReads: () => { let release; readGate = new Promise(resolve => { release = resolve; }); return () => { readGate = undefined; release(); }; },
    slowNextTargets: turns => { targetTurns = turns; },
    // Another bridge: what it last read, and when its next read timed out.
    sibling: ({ read, timedOut }) => {
      const rows = inventory.map(window => ({ ...window, profiles: window.profiles.map(profile => ({ ...profile, tabs: profile.tabs.map(tab => ({ title: '', loading: false, ...tab })) })) }));
      if (read !== undefined) writeFileSync(file, JSON.stringify(inventorySnapshot(rows, clock.now - read)), { mode: 0o600 });
      if (timedOut !== undefined) saveInventoryTimeout({ timeoutAt: clock.now - timedOut, pid: 1 }, inventoryTimeoutFile(file), () => clock.now);
    },
    idle: id => windows.updateWindowLifecycle(registry.readRegistry().find(entry => entry.windowId === id), { lastUsedAt: 1 }, dir),
    freeze: (id, targetId = `${id}-target`) => windows.updateWindowLifecycle(registry.readRegistry().find(entry => entry.windowId === id),
      { frozen: { at: Date.now(), windowId: CHROMIUM_IDS[id], targetIds: [targetId] } }, dir),
    register: (id, value) => registry.registerWindow(id, value), unregister: id => registry.unregisterWindow(id),
    requestClose: id => windows.requestWindowClose(registry.readRegistry().find(entry => entry.windowId === id), dir),
    addWindow, bindings, dir, call, readNative: () => readInventory(),
    closeNativeTab: tabId => { for (const window of inventory) for (const profile of window.profiles) profile.tabs = profile.tabs.filter(tab => tab.id !== tabId); },
    moveNativeTab: (tabId, id) => { const tabs = inventory.flatMap(window => window.profiles.flatMap(profile => profile.tabs)); const tab = tabs.find(tab => tab.id === tabId);
      for (const window of inventory) window.profiles[0].tabs = [...window.profiles[0].tabs.filter(tab => tab.id !== tabId), ...(window.id === id ? [tab] : [])]; },
    setNativeUrl: (tabId, url) => { for (const window of inventory) for (const profile of window.profiles) for (const tab of profile.tabs) if (tab.id === tabId) tab.url = url; },
    addTarget: (targetId, url) => { targets.push({ type: 'page', targetId, url, browserContextId: 'context', window: 'user' }); },
    closeTarget: targetId => { targets = targets.filter(target => target.targetId !== targetId); },
    forget: (id, tabId) => { const entry = registry.readRegistry().find(entry => entry.windowId === id); windows.updateWindowLifecycle(entry, { lifecycleTargets: entry.lifecycleTargets.filter(ref => ref.tabId !== tabId) }, dir); },
    entry: id => registry.readRegistry().find(entry => !entry.pending && entry.windowId === id),
    run: async (name, args) => {
      const { result, props } = await call(name, args);
      assert.equal(result.isError, undefined, result.content[0].text);
      return { ...JSON.parse(result.content[0].text), props };
    } };
}
const NEW_TAB = { tabId: 'new-tab', targetId: 'new-target' };
const recorded = (f, id) => f.entry(id).lifecycleTargets.filter(ref => ref.tabId === 'new-tab');

for (const explicit of [false, true]) test(`dia_tab_create in an existing agent window reads native inventory once (windowId ${explicit ? 'given' : 'left out'})`, async t => {
  const f = createFixture(t, { agents: ['agent'] });
  const result = await f.run('dia_tab_create', { profileName: 'Alpha', url: URL_A, target: 'agent', ...(explicit ? { windowId: 'agent' } : {}) });
  assert.equal(result.windowId, 'agent'); assert.equal(result.newWindow, false);
  assert.deepEqual(f.events, ['read', 'lease', 'tab']);
  assert.equal(f.leaseHeld(), true);
  assert.deepEqual(recorded(f, 'agent'), [NEW_TAB]);
  assert.ok(f.entry('agent').lifecycleTargets.some(ref => ref.targetId === 'agent-target'), 'the older tab stays recorded');
  assert.equal(result.props.phaseMs.inventoryRefresh, 0);
  assert.ok(result.props.phaseMs.registryWrite >= 0);
});

test('dia_tab_create wakes a frozen agent window from its single read before adding the tab', async t => {
  const f = createFixture(t, { agents: ['agent'] });
  f.freeze('agent');
  await f.run('dia_tab_create', { profileName: 'Alpha', url: URL_A, target: 'agent' });
  // Alone in the window for the wake, then sharing it for the tab.
  assert.deepEqual(f.events, ['read', 'lease', 'wake agent-target', 'lease', 'tab']);
  assert.equal(f.entry('agent').frozen, null);
  assert.deepEqual(recorded(f, 'agent'), [NEW_TAB]);
});

test('dia_tab_create in a new agent window makes the seed from its single read', async t => {
  const f = createFixture(t);
  const result = await f.run('dia_tab_create', { profileName: 'Alpha', url: URL_A, target: 'agent' });
  assert.equal(result.windowId, 'created'); assert.equal(result.newWindow, true);
  assert.deepEqual(f.events, ['read', 'seed', 'tab', 'lease']);
  assert.deepEqual(f.baselines[0], ['user']);
  assert.deepEqual(recorded(f, 'created'), [NEW_TAB]);
});

for (const outcome of ['closes a window', 'fails']) test(`dia_tab_create still reads again before the seed when the sweep ${outcome}`, async t => {
  const f = createFixture(t, { sweep: async ({ close }) => {
    if (outcome === 'fails') throw Error('sweep failed');
    await close('orphan'); return ['orphan'];
  } });
  f.addWindow('orphan', 'https://orphan.test/');
  await f.run('dia_tab_create', { profileName: 'Alpha', url: URL_A, target: 'agent' });
  assert.deepEqual(f.events, ['read', 'read', 'seed', 'tab', 'lease']);
  assert.deepEqual(f.baselines[0], outcome === 'fails' ? ['user', 'orphan'] : ['user'], 'the baseline is the read after the sweep');
});

test('dia_window_create still makes and counts its own read', async t => {
  const f = createFixture(t);
  const result = await f.run('dia_window_create', { profileName: 'Alpha', url: URL_A });
  assert.equal(result.windowId, 'created');
  assert.deepEqual(f.events, ['read', 'seed', 'tab', 'lease']);
  assert.equal(result.props.inventoryReads, 1);
  assert.equal(result.props.sweepChanged, false);
});

test('dia_tab_recreate wakes and leases a frozen sibling window from the read that resolved the old tab', async t => {
  const f = createFixture(t, { agents: ['agent', 'sibling'] });
  f.freeze('sibling');
  const result = await f.run('dia_tab_recreate', { targetId: 'agent-target', closeOld: false });
  assert.equal(result.newWindowId, 'sibling');
  assert.deepEqual(f.events, ['read', 'lease', 'wake sibling-target', 'lease', 'tab']);
  assert.equal(f.leaseHeld(), true, 'the freezer cannot take the window while the tab is created');
  assert.equal(f.entry('sibling').frozen, null);
  assert.deepEqual(recorded(f, 'sibling'), [NEW_TAB]);
});

// This tool skips the sweep, so nothing changed since the read that resolved the old tab.
test('dia_tab_recreate in a new agent window makes the seed from the read that resolved the old tab', async t => {
  const f = createFixture(t, { agents: ['agent'] });
  const result = await f.run('dia_tab_recreate', { targetId: 'agent-target', closeOld: false });
  assert.equal(result.newWindowId, 'created');
  assert.deepEqual(f.events, ['read', 'seed', 'tab', 'lease']);
  assert.deepEqual(recorded(f, 'created'), [NEW_TAB]);
});

// The snapshot the create tools decided with is older than the tab they made. It still
// serves the first bound-tab call: the binding proves the tab, the snapshot its window.
const EVALUATE = { profileName: 'Alpha', expression: '1+1' };
const createTab = f => f.run('dia_tab_create', { profileName: 'Alpha', url: URL_A, target: 'agent' });
for (const [tool, window, make] of [['dia_tab_create', 'agent', createTab],
  ['dia_tab_recreate', 'sibling', f => f.run('dia_tab_recreate', { targetId: 'agent-target', closeOld: false })]])
  for (const [label, ids] of [['tabId', { tabId: 'new-tab' }], ['targetId', { targetId: 'new-target' }]])
    test(`dia_evaluate by ${label} right after ${tool} in an existing window needs no native read`, async t => {
      const f = createFixture(t, { agents: window === 'sibling' ? ['agent', 'sibling'] : ['agent'], snapshots: true });
      await make(f);
      f.forget(window, 'new-tab'); assert.deepEqual(recorded(f, window), []);
      const { props } = await f.run('dia_evaluate', { ...EVALUATE, ...ids });
      assert.equal(props.inventoryReuse, 'reused');
      assert.equal(f.events.at(-1), 'evaluate new-target');
      assert.equal(f.reads(), 1, 'only the read of the create');
      assert.deepEqual(recorded(f, window), [NEW_TAB], 'the call records the tab it used');
    });

test('a native read made after dia_tab_create that lacks the tab forces a fresh read and prunes the binding', async t => {
  const f = createFixture(t, { agents: ['agent'], snapshots: true });
  await createTab(f);
  assert.equal(f.bindings.has('new-tab'), true);
  f.closeNativeTab('new-tab'); await f.readNative();
  const { result, props } = await f.call('dia_evaluate', { ...EVALUATE, tabId: 'new-tab' });
  assert.equal(result.isError, true); assert.match(result.content[0].text, /Unknown tab new-tab/);
  assert.equal(props.inventoryReuse, 'not_in_snapshot');
  assert.equal(f.reads(), 3); assert.equal(f.bindings.has('new-tab'), false);
  assert.equal(f.events.includes('evaluate new-target'), false);
});

test('a snapshot that lists the tab in another window never records it in the window it was made in', async t => {
  const f = createFixture(t, { agents: ['agent', 'sibling'], snapshots: true });
  await f.run('dia_tab_create', { profileName: 'Alpha', url: URL_A, target: 'agent', windowId: 'agent' });
  f.moveNativeTab('new-tab', 'sibling'); await f.readNative(); f.forget('agent', 'new-tab');
  assert.equal((await f.run('dia_evaluate', { ...EVALUATE, targetId: 'new-target' })).props.inventoryReuse, 'reused');
  assert.deepEqual(recorded(f, 'agent'), []);
});

// A window made for the tab is in no snapshot older than the tab: the binding and
// this session's registry record prove it instead.
const createWindow = f => f.run('dia_window_create', { profileName: 'Alpha', url: URL_A });
const NEW_IDS = [['tabId', { tabId: 'new-tab' }], ['targetId', { targetId: 'new-target' }]];
for (const [tool, make] of [['dia_window_create', createWindow], ['dia_tab_create', createTab]])
  for (const [label, ids] of NEW_IDS) test(`the first dia_evaluate by ${label} in the new window of ${tool} needs no native read`, async t => {
    const f = createFixture(t, { snapshots: true });
    assert.equal((await make(f)).windowId, 'created');
    assert.equal(f.reads(), 1);
    f.forget('created', 'new-tab'); assert.deepEqual(recorded(f, 'created'), []);
    for (let call = 0; call < 2; call++) {
      const result = await f.run('dia_evaluate', { ...EVALUATE, ...ids });
      assert.equal(result.props.inventoryReuse, 'reused'); assert.equal(result.inventory, undefined);
      assert.equal(f.events.at(-1), 'evaluate new-target');
    }
    assert.equal(f.reads(), 1, 'only the read of the create');
    assert.deepEqual(recorded(f, 'created'), [NEW_TAB], 'the call records the tab it used');
  });

for (const step of ['seed', 'tab']) test(`a dia_window_create with a slow ${step} step does not use up the reuse window`, async t => {
  const f = createFixture(t, { snapshots: true, slow: { [step]: 70_000, navigate: 2000 } });
  await createWindow(f); f.age(1300);
  const result = await f.run('dia_evaluate', { ...EVALUATE, tabId: 'new-tab' });
  assert.equal(result.props.inventoryReuse, 'reused'); assert.equal(result.props.inventoryAgeMs, 3300, 'counted from the native create');
  assert.equal(result.inventory, undefined, 'no stale note'); assert.equal(f.reads(), 1);
  f.age(56_700); assert.equal((await f.run('dia_evaluate', { ...EVALUATE, tabId: 'new-tab' })).props.inventoryReuse, 'reused');
  f.age(1); assert.equal((await f.run('dia_evaluate', { ...EVALUATE, tabId: 'new-tab' })).props.inventoryReuse, 'too_old', 'reuse never extended it');
  assert.equal(f.reads(), 2);
});

test('a native read made after dia_window_create that lacks the tab forces a fresh read and prunes the binding', async t => {
  const f = createFixture(t, { snapshots: true });
  await createWindow(f); assert.equal(f.bindings.get('new-tab').newWindow, true);
  f.closeNativeTab('new-tab'); await f.readNative();
  const { result, props } = await f.call('dia_evaluate', { ...EVALUATE, tabId: 'new-tab' });
  assert.equal(result.isError, true); assert.match(result.content[0].text, /Unknown tab new-tab/);
  assert.equal(props.inventoryReuse, 'not_in_snapshot');
  assert.equal(f.reads(), 3); assert.equal(f.bindings.has('new-tab'), false);
  assert.equal(f.events.includes('evaluate new-target'), false);
});

for (const [name, change] of [
  ['is no longer registered', f => f.unregister('created')],
  ['is closing', f => f.register('created', { ...f.entry('created'), closing: true })],
  ['has a close marker on a sibling record', f => { const { createdAt, pid } = f.entry('created');
    f.register('created', { profileName: 'Alpha', createdAt, pid, seed: 'about:blank#seed' });
    f.register('marker', { profileName: 'Alpha', createdAt, pid, seed: 'about:blank#seed', closing: true }); }],
  ['has a close requested', f => f.requestClose('created')],
  ['is frozen', f => f.freeze('created', 'new-target')],
  ['belongs to another session', f => f.register('created', { ...f.entry('created'), pid: 1, sessionId: undefined, ownerStartTime: undefined })],
  ['is registered for another profile', f => f.register('created', { ...f.entry('created'), profileName: 'Bravo' })]
]) for (const [label, ids] of NEW_IDS) test(`dia_evaluate by ${label} reads natively when the new window ${name}`, async t => {
  const f = createFixture(t, { snapshots: true });
  await createWindow(f); change(f);
  await f.run('dia_evaluate', { ...EVALUATE, ...ids });
  assert.equal(f.reads(), 2, 'the registry no longer proves the window');
  if (name === 'is frozen') assert.ok(f.events.includes('wake new-target'), 'the fresh read wakes it first');
});

test('a tab made in an adopted window is not dated as a new window', async t => {
  const f = createFixture(t, { agents: ['agent'], snapshots: true });
  f.register('agent', { profileName: 'Alpha', recoveredFromPending: true, seed: 'about:blank#recovered', seedTargetId: 'gone' });
  assert.equal((await createWindow(f)).windowId, 'agent');
  assert.equal(f.bindings.get('new-tab').newWindow, undefined); assert.ok(Number.isFinite(f.bindings.get('new-tab').createdAt));
});

for (const agents of [['agent'], []]) for (const [, ids] of NEW_IDS) test(`a just-created tab in ${agents.length ? 'an existing' : 'a new'} window whose target closed fails at once: ${JSON.stringify(ids)}`, async t => {
  const f = createFixture(t, { agents, snapshots: true });
  await createTab(f);
  f.closeTarget('new-target'); f.addWindow('other', URL_A); // the same page elsewhere is no substitute
  const { result, props } = await f.call('dia_evaluate', { ...EVALUATE, ...ids });
  assert.equal(result.isError, true); assert.match(result.content[0].text, /Bound CDP target .*is gone/);
  assert.equal(props.errorClass, 'target_closed'); assert.equal(props.inventoryReuse, 'reused');
  assert.equal(f.reads(), 1); assert.equal(f.events.some(event => event.startsWith('evaluate')), false);
});

test('a lost seed retries from a fresh read, never from the inventory the caller passed', async t => {
  const { dir } = isolatedSweep();
  const user = nativeWindow('user', 'https://user.test/'), events = [], baselines = [];
  let inventory = [user], targets = [{ type: 'page', targetId: 'user-target', url: 'https://user.test/', browserContextId: 'context' }], creates = 0;
  const create = createAgentWindowFactory({ attempts: 1,
    readInventory: async () => { events.push('read'); return { inventory: structuredClone(inventory) }; },
    readRegistry: () => windows.readRegistry(dir), sweepAgentWindows: async () => ({ closed: [], changed: false, complete: true }),
    registerWindow: (id, value) => windows.registerWindow(id, { ...value, dir }), unregisterWindow: id => windows.unregisterWindow(id, dir),
    registerPendingWindow: (seed, value) => {
      if (!baselines.some(row => row.seed === seed)) baselines.push({ seed, ids: value.beforeWindowIds });
      return windows.registerPendingWindow(seed, { ...value, dir });
    },
    unregisterPendingWindow: seed => windows.unregisterPendingWindow(seed, dir),
    getBrowserTargets: async () => targets, getWindowForTarget: async () => ({ windowId: 1 }), closeTarget: async () => ({ success: true }),
    createWindowTarget: async seed => {
      events.push('seed');
      if (++creates === 1) inventory = [...inventory, { id: 'lost', profiles: [{ name: 'Alpha', tabs: [] }] }];
      else { inventory = [...inventory, nativeWindow('created', seed)]; targets = [...targets, { type: 'page', targetId: 'seed-2', url: seed, browserContextId: 'context' }]; }
      return { targetId: `seed-${creates}` };
    },
    // The user opens another window while the lost one is cleaned up.
    closeDiaWindow: async id => { inventory = [...inventory.filter(window => window.id !== id), nativeWindow('opened-later', 'https://later.test/')]; } });
  const result = await logContext.run({ write() {} }, () => create({ profileName: 'Alpha', initialInventory: [user] }));
  assert.equal(result.windowId, 'created'); assert.equal(creates, 2);
  assert.equal(events[0], 'seed', 'the first attempt used the inventory it was given');
  assert.deepEqual(baselines.map(row => row.ids), [['user'], ['user', 'opened-later']]);
});

// Another bridge's timeout holds this one's reads back for a while. It must not fail or
// degrade a call that the stale snapshot cannot serve, or that needed no read at all.
function sharedFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-sibling-cooldown-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'inventory-last-good.json');
}
const scriptTimeout = () => Error('osascript timed out after 25000ms');
for (const ids of [{ tabId: 'user-tab' }, { targetId: 'user-target' }, { tabId: 'user-tab', targetId: 'user-target' }]) {
  test(`a bridge that has not mapped the profile asks Dia despite another one's timeout: ${JSON.stringify(ids)}`, async t => {
    const f = createFixture(t, { snapshots: true, file: sharedFile(t) });
    f.sibling({ read: 10_000, timedOut: 5000 });
    const result = await f.run('dia_evaluate', { ...EVALUATE, ...ids });
    assert.deepEqual(f.events, ['read', 'evaluate user-target']); assert.equal(result.inventory, undefined, 'not stale');
    assert.equal(result.props.inventoryReuse, 'no_binding');
    // Mapped now, so the next cooldown is served from the snapshot.
    f.age(61_000); f.sibling({ timedOut: 5000 });
    assert.match((await f.run('dia_evaluate', { ...EVALUATE, ...ids })).inventory, /stale .*timed out/); assert.equal(f.reads(), 1);
  });
  test(`that bridge asks Dia only once when it times out as well: ${JSON.stringify(ids)}`, async t => {
    const f = createFixture(t, { snapshots: true, file: sharedFile(t) });
    f.sibling({ read: 10_000, timedOut: 5000 }); f.failRead(scriptTimeout());
    for (let call = 0; call < 2; call++) {
      const { result } = await f.call('dia_evaluate', { ...EVALUATE, ...ids });
      assert.equal(result.isError, true); assert.match(result.content[0].text, /could not be mapped/);
      assert.equal(f.reads(), 1, 'then its own cooldown holds');
    }
  });
}

test("a tab the other bridge's snapshot lacks is looked up natively during its cooldown", async t => {
  const f = createFixture(t, { snapshots: true, file: sharedFile(t) });
  await f.readNative(); await f.run('dia_evaluate', { ...EVALUATE, tabId: 'user-tab' });
  const before = f.reads(); f.age(5000);
  f.addWindow('later', 'https://later.test/'); f.sibling({ timedOut: 1000 });
  assert.equal((await f.run('dia_evaluate', { ...EVALUATE, tabId: 'later-tab' })).inventory, undefined);
  assert.equal(f.reads(), before + 1); assert.equal(f.events.at(-1), 'evaluate later-target');
});

// A bridge with its own window, whose snapshot is past the reuse window.
async function ownWindow(t) {
  const f = createFixture(t, { snapshots: true, file: sharedFile(t) });
  await createWindow(f); await f.readNative();
  f.age(61_000); f.sibling({ timedOut: 5000 }); f.events.length = 0;
  return f;
}
for (const [label, ids] of NEW_IDS) {
  test(`dia_evaluate by ${label} wakes this session's frozen window during another bridge's cooldown`, async t => {
    const f = await ownWindow(t); f.freeze('created', 'new-target');
    const result = await f.run('dia_evaluate', { ...EVALUATE, ...ids });
    assert.deepEqual(f.events, ['read', 'lease', 'wake new-target', 'lease', 'evaluate new-target']);
    assert.equal(f.entry('created').frozen, null); assert.equal(result.inventory, undefined);
    assert.equal(result.props.inventoryReuse, 'too_old', 'the first lookup keeps its reason');
  });
  test(`dia_evaluate by ${label} on a frozen window asks Dia once when it times out as well`, async t => {
    const f = await ownWindow(t); f.freeze('created', 'new-target'); f.failRead(scriptTimeout());
    await f.call('dia_evaluate', { ...EVALUATE, ...ids });
    assert.equal(f.reads(), 1); assert.ok(f.entry('created').frozen, 'nothing proved the window, so nothing woke it');
  });
  test(`dia_evaluate by ${label} in an unfrozen window counts as a use of it during another bridge's cooldown`, async t => {
    const f = await ownWindow(t); f.idle('created');
    const targets = f.entry('created').lifecycleTargets;
    assert.match((await f.run('dia_evaluate', { ...EVALUATE, ...ids })).inventory, /stale .*timed out/);
    assert.deepEqual(f.events, ['lease', 'evaluate new-target'], 'leased, never given up for idle freezing');
    assert.ok(f.entry('created').lastUsedAt > 1); assert.deepEqual(f.entry('created').lifecycleTargets, targets);
  });
}

for (const tool of ['dia_profiles', 'dia_windows']) test(`a ${tool} cursor continues this server's own scan during another bridge's cooldown`, async t => {
  const f = createFixture(t, { snapshots: true, file: sharedFile(t), listPageBytes: 1000 });
  for (let n = 0; n < 12; n++) f.addWindow(`window-${n}`, `https://window-${n}.test/`);
  const first = await f.run(tool, { detail: 'full' }); assert.ok(first.next);
  f.age(10_000); f.addWindow('later', 'https://later.test/'); f.sibling({ read: 0, timedOut: 0 });
  f.age(10_000);
  const second = await f.run(tool, { cursor: first.next });
  assert.equal(second.inventory, undefined, 'not stale'); assert.equal(f.reads(), 1);
  assert.doesNotMatch(JSON.stringify(second), /later-tab/);
});

// Parallel calls: as many as start before the first one's native read ends.
async function parallel(f, calls) {
  const release = f.holdReads();
  const running = calls.map(ids => f.call('dia_evaluate', { ...EVALUATE, ...ids }));
  // The read starts once the bridge holds the machine-wide read guard.
  while (!f.reads()) await settle(1);
  await settle();
  assert.equal(f.reads(), 1, 'one native read for all of them'); release();
  return (await Promise.all(running)).map(({ result }) => ({ isError: result.isError, text: result.content[0].text }));
}
const USER_CALLS = [{ tabId: 'user-tab' }, { targetId: 'user-target' }, { tabId: 'user-tab', targetId: 'user-target' }, { tabId: 'user-tab' }, { targetId: 'user-target' }];
for (const order of ['in order', 'with the first call slowest']) {
  test(`parallel calls of a bridge that has not mapped the profile share one read during another's cooldown, ${order}`, async t => {
    const f = createFixture(t, { snapshots: true, file: sharedFile(t) });
    f.sibling({ read: 10_000, timedOut: 5000 });
    if (order !== 'in order') f.slowNextTargets(10);
    for (const { isError, text } of await parallel(f, USER_CALLS)) {
      assert.equal(isError, undefined, text); assert.equal(JSON.parse(text).inventory, undefined, 'a joined answer is not stale');
    }
    assert.equal(f.reads(), 1); assert.equal(f.events.filter(event => event === 'evaluate user-target').length, 5);
  });
  test(`parallel calls of that bridge wait for one timeout, ${order}`, async t => {
    const f = createFixture(t, { snapshots: true, file: sharedFile(t) });
    f.sibling({ read: 10_000, timedOut: 5000 }); f.failRead(scriptTimeout());
    if (order !== 'in order') f.slowNextTargets(10);
    for (const { isError, text } of await parallel(f, USER_CALLS)) { assert.equal(isError, true); assert.match(text, /could not be mapped/); }
    assert.equal(f.reads(), 1);
  });
}

const FROZEN_CALLS = [...NEW_IDS, ...NEW_IDS].map(([, ids]) => ids);
test("parallel calls on a frozen window share the read that asks Dia during another bridge's cooldown", async t => {
  const f = await ownWindow(t); f.freeze('created', 'new-target');
  for (const { isError, text } of await parallel(f, FROZEN_CALLS)) { assert.equal(isError, undefined, text); assert.equal(JSON.parse(text).inventory, undefined); }
  assert.equal(f.entry('created').frozen, null); assert.equal(f.events.filter(event => event === 'wake new-target').length, 1);
  // A joined read does not prove a frozen window: each may confirm it, as without a cooldown.
  assert.ok(f.reads() <= FROZEN_CALLS.length, String(f.reads()));
});
test('parallel calls on a frozen window wait for one timeout', async t => {
  const f = await ownWindow(t); f.freeze('created', 'new-target'); f.failRead(scriptTimeout());
  await parallel(f, FROZEN_CALLS);
  assert.equal(f.reads(), 1); assert.ok(f.entry('created').frozen);
});

for (const [label, ids] of NEW_IDS) test(`a bound target closed during another bridge's cooldown fails by ${label} at once, never on another page`, async t => {
  const f = await ownWindow(t);
  f.closeTarget('new-target'); f.addWindow('other', URL_A); // the same page elsewhere is no substitute
  for (let call = 0; call < 2; call++) {
    const { result, props } = await f.call('dia_evaluate', { ...EVALUATE, ...ids });
    assert.equal(result.isError, true); assert.match(result.content[0].text, /Bound CDP target .*is gone/); assert.equal(props.errorClass, 'target_closed');
  }
  assert.deepEqual(f.events, [], 'no native read, no evaluate'); assert.equal(f.bindings.has('new-tab'), true);
});

test("this bridge's own timeout, another's answer, then another's timeout: an unmapped profile still asks Dia", async t => {
  const f = createFixture(t, { snapshots: true, file: sharedFile(t) });
  f.sibling({ read: 10_000 }); f.failRead(scriptTimeout());
  assert.equal((await f.call('dia_evaluate', { ...EVALUATE, tabId: 'user-tab' })).result.isError, true); assert.equal(f.reads(), 1);
  f.age(2000); f.sibling({ read: 0 }); f.age(2000); f.sibling({ timedOut: 0 }); f.age(1000); f.failRead(undefined);
  assert.equal((await f.run('dia_evaluate', { ...EVALUATE, tabId: 'user-tab' })).inventory, undefined); assert.equal(f.reads(), 2);
});

// Outside a cooldown, with the snapshot past the reuse window: the native read prunes
// the binding, and the tab's URL still names the other page.
async function agedWindow(t) {
  const f = createFixture(t, { snapshots: true });
  await createWindow(f); f.setNativeUrl('new-tab', URL_A); f.age(61_000);
  return f;
}
for (const [label, ids] of NEW_IDS) for (const nativeTab of ['still listed', 'gone too']) {
  test(`a bound target closed past the reuse window never resolves by ${label} to another page with its URL, native tab ${nativeTab}`, async t => {
    const f = await agedWindow(t);
    f.closeTarget('new-target'); if (nativeTab !== 'still listed') f.closeNativeTab('new-tab');
    f.addTarget('other-target', URL_A);
    for (let call = 0; call < 3; call++) {
      const { result, props } = await f.call('dia_evaluate', { ...EVALUATE, ...ids });
      assert.equal(result.isError, true, result.content[0].text);
      const unlisted = ids.tabId && nativeTab !== 'still listed';
      assert.match(result.content[0].text, unlisted ? /Unknown tab new-tab/ : /Bound CDP target .*is gone/);
      assert.equal(props.errorClass, unlisted ? 'stale_tab_id' : 'target_closed');
    }
    assert.equal(f.bindings.has('new-tab'), false, 'pruned by the first call');
    assert.equal(f.events.some(event => event.startsWith('evaluate')), false);
    if (nativeTab !== 'still listed') return;
    f.failRead(scriptTimeout());
    assert.equal((await f.call('dia_evaluate', { ...EVALUATE, ...ids })).props.errorClass, 'target_closed', 'nor from the stale fallback');
    assert.equal(f.events.some(event => event.startsWith('evaluate')), false);
  });
}

test('naming the other page beside the closed tab fails too, but its own targetId works', async t => {
  const f = await agedWindow(t); f.closeTarget('new-target'); f.addTarget('other-target', URL_A);
  assert.equal((await f.call('dia_evaluate', { ...EVALUATE, tabId: 'new-tab', targetId: 'other-target' })).props.errorClass, 'target_closed');
  await f.run('dia_evaluate', { ...EVALUATE, targetId: 'other-target' }); assert.equal(f.events.at(-1), 'evaluate other-target');
});

test('dia_tab_recreate by the closed tab never replaces another page with its URL', async t => {
  const f = await agedWindow(t); f.closeTarget('new-target');
  assert.equal((await f.call('dia_evaluate', { ...EVALUATE, tabId: 'new-tab' })).props.errorClass, 'target_closed');
  // The window's record no longer lists the tab, but does list the other page.
  f.forget('created', 'new-tab'); f.addTarget('other-target', URL_A);
  windows.updateWindowLifecycle(f.entry('created'), { lifecycleTargets: [{ targetId: 'other-target' }] }, f.dir);
  const before = f.events.length, { result, props } = await f.call('dia_tab_recreate', { tabId: 'new-tab', closeOld: true });
  assert.equal(result.isError, true); assert.match(result.content[0].text, /Bound CDP target for tab new-tab is gone/); assert.equal(props.errorClass, 'target_closed');
  assert.deepEqual(f.events.slice(before), [], 'no read, no new tab');
});

test('a bound target missing from one listing only is not held closed', async t => {
  const f = await agedWindow(t); f.closeTarget('new-target');
  assert.equal((await f.call('dia_evaluate', { ...EVALUATE, tabId: 'new-tab' })).props.errorClass, 'target_closed');
  f.addTarget('new-target', URL_A);
  await f.run('dia_evaluate', { ...EVALUATE, tabId: 'new-tab' }); assert.equal(f.events.at(-1), 'evaluate new-target');
});
