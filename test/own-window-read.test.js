// dia_tab_create and dia_window_close on this session's own settled window read that one
// window instead of every window and tab. Everything unsettled still reads the full list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createBridge } from '../src/server.js';
import { closeDiaWindow, getDiaWindowInventory, jxaWindowInventory } from '../src/dia.js';
import * as windows from '../src/windows.js';
import { safeLine } from '../src/toollog.js';
import { isolatedSweep, isolatedLifecycle } from './sweep-fixture.js';

const seed = id => `about:blank#dia-agent-window-${id}`;
const native = (id, name = 'Alpha') => ({ id, name: '', activeProfile: name, activeTabId: `${id}-tab`, profiles: [{ name, index: 1, tabs: [{ id: `${id}-tab`, title: '', url: `https://${id}.test/`, loading: false }] }] });

function fixture(t, { reader = true } = {}) {
  const sweepOptions = isolatedSweep(), { dir } = sweepOptions, handlers = new Map();
  const f = { dir, events: [], logs: [], inventory: [native('user'), native('agent')], confirmedAbsent: true };
  f.registry = { readRegistry: () => windows.readRegistry(dir), registerWindow: (id, entry) => windows.registerWindow(id, { ...entry, dir }),
    registerPendingWindow: (id, entry) => windows.registerPendingWindow(id, { ...entry, dir }), unregisterPendingWindow: id => windows.unregisterPendingWindow(id, dir),
    unregisterWindow: id => windows.unregisterWindow(id, dir), requestWindowClose: entry => windows.requestWindowClose(entry, dir) };
  f.entry = f.registry.registerWindow('agent', { profileName: 'Alpha' });
  f.update = patch => windows.updateWindowLifecycle(f.entry, patch, dir);
  const readInventory = async () => { f.events.push('full'); if (f.fullError) throw f.fullError; return { inventory: structuredClone(f.inventory) }; };
  readInventory.forgetWindow = async id => { f.events.push(`forget ${id}`); };
  const bridge = createBridge({ logger: line => f.logs.push(safeLine(line)), sweepOptions, lifecycleOptions: isolatedLifecycle(), readInventory,
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, windows: f.registry,
    tabs: { tabBindings: new Map(), createMappedTab: async (_profile, _url, options) => { f.events.push(`tab in ${options.windowId}`); return { tabId: 'new-tab', targetId: 'new-target' }; } },
    dia: { frontmostApp: async () => null, findDiaSeedWindows: async () => ({ stable: false, windows: [] }),
      closeDiaWindow: async id => { f.events.push(`close ${id}`); f.onClose?.(); if (f.closeError) throw f.closeError; if (f.confirmedAbsent !== false) f.inventory = f.inventory.filter(window => window.id !== id); return { windowId: id, closed: true, confirmedAbsent: f.confirmedAbsent }; },
      ...(reader ? { getDiaWindowInventory: async id => { f.events.push(`one ${id}`); await f.onRead?.(); if (f.oneError) throw f.oneError; return structuredClone(f.inventory.filter(window => window.id === id)); } } : {}) },
    cdp: { getBrowserTargets: async () => [], getWindowForTarget: async () => ({ windowId: 1 }), createWindowTarget: async () => { throw new Error('a new window was wanted'); } } });
  t.after(() => bridge.stopSweeps());
  f.call = async (tool, args = {}) => {
    const response = await handlers.get(tool)({ ...(tool === 'dia_tab_create' ? { profileName: 'Alpha', url: 'about:blank', target: 'agent' } : { windowId: 'agent' }), ...args });
    const text = response.content[0].text; try { return { isError: response.isError, ...JSON.parse(text) }; } catch { return { isError: true, error: text }; }
  };
  return f;
}

for (const args of [{}, { windowId: 'agent' }]) test(`dia_tab_create ${args.windowId ? 'by windowId' : 'by profile'} reads only its own window`, async t => {
  const f = fixture(t), result = await f.call('dia_tab_create', args);
  assert.deepEqual([result.windowId, result.tabId, result.newWindow, result.agentWindow], ['agent', 'new-tab', false, true]);
  assert.deepEqual(f.events, ['one agent', 'tab in agent']);
  assert.deepEqual(f.registry.readRegistry()[0].lifecycleTargets.map(ref => ref.targetId), ['new-target']);
});

const unsettled = {
  frozen: f => f.update({ frozen: { at: 1, windowId: 1, targetIds: ['gone'] } }),
  'close requested': f => f.registry.requestWindowClose(f.entry),
  closing: f => f.registry.registerWindow('agent', { ...f.entry, closing: true }),
  'recovered from a pending creation': f => f.registry.registerWindow('agent', { ...f.entry, recoveredFromPending: true, seed: seed('11111111') }),
  'beside a pending creation': f => f.registry.registerPendingWindow(seed('22222222'), { profileName: 'Alpha', state: 'abandoned' }),
  "another agent's": f => f.registry.registerWindow('agent', { ...f.entry, pid: 1 })
};
for (const [state, prepare] of Object.entries(unsettled)) test(`dia_tab_create never takes the short read for a window that is ${state}`, async t => {
  const f = fixture(t); prepare(f);
  await f.call('dia_tab_create', { windowId: 'agent' });
  assert.equal(f.events.includes('one agent'), false); assert.equal(f.events[0], 'full');
});

for (const [state, prepare] of Object.entries({
  'is gone': f => { f.inventory = [native('user')]; }, 'holds another profile only': f => { f.inventory[1] = native('agent', 'Bravo'); },
  'cannot be read': f => { f.oneError = new Error('osascript timed out after 10000ms'); },
  'froze meanwhile': f => { f.onRead = () => f.update({ frozen: { at: 1, windowId: 1, targetIds: ['gone'] } }); },
  'was asked to close meanwhile': f => { f.onRead = () => f.registry.requestWindowClose(f.entry); },
  'changed hands meanwhile': f => { f.onRead = () => f.registry.registerWindow('agent', { ...f.entry, pid: 1 }); }
})) test(`dia_tab_create falls back to the full read when the window ${state}`, async t => {
  const f = fixture(t); prepare(f);
  await f.call('dia_tab_create', { windowId: 'agent' });
  assert.deepEqual(f.events.slice(0, 2), ['one agent', 'full']);
});

test('a bridge with its own inventory reader and no window reader reads as before', async t => {
  const f = fixture(t, { reader: false });
  assert.equal((await f.call('dia_tab_create')).windowId, 'agent'); assert.deepEqual(f.events, ['full', 'tab in agent']);
  f.events.length = 0; assert.equal((await f.call('dia_window_close')).closed, true); assert.deepEqual(f.events, ['full', 'close agent', 'forget agent']);
});

test('dia_window_close reads only the window it closes, then forgets it everywhere', async t => {
  const f = fixture(t), result = await f.call('dia_window_close');
  assert.deepEqual(result, { isError: undefined, windowId: 'agent', closed: true, owner: 'this_session' });
  assert.deepEqual(f.events, ['one agent', 'close agent', 'forget agent']); assert.deepEqual(f.registry.readRegistry(), []);
  assert.equal(windows.closedWindowRecords({ dir: f.dir }).get('agent').profileName, 'Alpha');
});

test('dia_window_close confirms a window its own read lacks with a full read', async t => {
  const f = fixture(t); f.inventory = [native('user')];
  const result = await f.call('dia_window_close');
  assert.match(result.error, /Unknown Dia window/); assert.deepEqual(f.events.slice(0, 2), ['one agent', 'full']); assert.equal(f.events.includes('close agent'), false);
});

for (const failure of ['read', 'close']) test(`a scripting timeout of the short path's ${failure} goes straight to the deferred close, without a full read`, async t => {
  const f = fixture(t), error = Object.assign(new Error('osascript timed out after 25000ms'), { errorClass: 'apple_event_timeout', step: 'close' });
  if (failure === 'read') f.oneError = error; else { f.closeError = error; f.fullError = error; }
  const result = await f.call('dia_window_close');
  assert.equal(result.deferred, true); assert.equal(result.closeRequested, true); assert.ok(f.registry.readRegistry()[0].closeRequested);
  // After a failed close one full read still asks whether a peer closed the window.
  assert.deepEqual(f.events, failure === 'read' ? ['one agent'] : ['one agent', 'close agent', 'full']);
});

for (const state of ['frozen', 'beside a pending creation']) test(`dia_window_close reads everything for a window that is ${state}`, async t => {
  const f = fixture(t); unsettled[state](f); await f.call('dia_window_close');
  assert.equal(f.events.includes('one agent'), false); assert.equal(f.events[0], 'full');
});

test("dia_window_close on the user's window reads everything and refuses", async t => {
  const f = fixture(t); assert.match((await f.call('dia_window_close', { windowId: 'user' })).error, /user's own/); assert.deepEqual(f.events, ['full']);
});

test('a window Dia still lists after the close stays an agent window with a close request, never the user\'s', async t => {
  const f = fixture(t); f.confirmedAbsent = false; f.inventory.reverse(); // the agent window is in front
  const result = await f.call('dia_window_close');
  assert.deepEqual([result.closed, result.deferred, result.closeRequested, result.reason], [false, true, true, 'window_still_listed']);
  const listing = await f.call('dia_windows', { detail: 'full' }), row = listing.windows.find(window => window.id === 'agent');
  assert.equal(row.owner, 'this_session'); assert.ok(row.closeRequested); assert.equal(listing.mainWindowId, 'user');
  f.confirmedAbsent = true; assert.equal((await f.call('dia_window_close')).closed, true, 'and can be closed again');
});

for (const [state, prepare, expected] of [
  ['a peer closed it for good', f => { f.registry.unregisterWindow('agent'); f.inventory = [native('user')]; }, { closed: true, closedBy: 'peer_sweep' }],
  ['Dia still lists it', f => f.registry.unregisterWindow('agent'), null],
  ['another agent took it over', f => f.registry.registerWindow('agent', { ...f.entry, pid: 1 }), null]
]) test(`a window listed after the close, whose record went meanwhile, claims no close request: ${state}`, async t => {
  const f = fixture(t); f.confirmedAbsent = false; f.onClose = () => prepare(f);
  const result = await f.call('dia_window_close');
  assert.equal(result.closeRequested, undefined);
  if (expected) assert.deepEqual({ closed: result.closed, closedBy: result.closedBy }, expected);
  else { assert.equal(result.isError, true); assert.match(result.error, /still listed it, and no later close could be recorded/); }
  assert.equal(f.registry.readRegistry().some(entry => entry.closeRequested), false);
});

test('a snapshot from before the close never shows the closed window as the user\'s or the main one', async t => {
  const f = fixture(t); f.inventory.reverse(); const before = structuredClone(f.inventory);
  assert.equal((await f.call('dia_window_close')).closed, true); f.inventory = before;
  const listing = await f.call('dia_windows', { detail: 'full' }), row = listing.windows.find(window => window.id === 'agent');
  assert.deepEqual([row.owner, row.closing, listing.mainWindowId], ['this_session', true, 'user']);
  assert.match((await f.call('dia_window_close')).error, /already closed/); assert.match((await f.call('dia_tab_create', { windowId: 'agent' })).error, /already closed/);
  assert.equal(f.events.filter(event => event === 'close agent').length, 1); assert.equal(f.events.some(event => event.startsWith('tab in')), false);
});

// The real script against a stand-in Dia that counts what it is asked.
function runScript(source, rows, { change } = {}) {
  let events = 0, reads = 0;
  const get = value => () => { events++; return value(); };
  const window = id => {
    const row = () => rows.find(row => row.id === id) || (() => { throw new Error('no such window'); })();
    return { id: get(() => { if (change && ++reads === 2) change(); return row().id; }), name: get(() => row().name),
      activeProfile: get(() => ({ name: get(() => row().activeProfile) })), activeTab: get(() => ({ id: get(() => row().activeTabId) })),
      profiles: { name: get(() => row().profiles.map(p => p.name)), index: get(() => row().profiles.map(p => p.index)),
        tabs: Object.fromEntries(['id', 'title', 'url', 'loading'].map(key => [key, get(() => row().profiles.map(p => p.tabs.map(tab => tab[key])))])) } };
  };
  const list = get(() => assert.fail('never walks every window'));
  list.id = get(() => rows.map(row => row.id)); list.byId = window;
  const value = JSON.parse(vm.runInNewContext(source, { Application: () => ({ windows: list }), console: { log() {} },
    ObjC: { import() {}, unwrap: value => value }, $: { NSWorkspace: { sharedWorkspace: { frontmostApplication: { bundleIdentifier: 'company.thebrowser.dia' } } } } }));
  return { value, events };
}

test('the window script returns the row the full inventory has, for the same few events however much is open', () => {
  const many = Array.from({ length: 40 }, (_, index) => native(`w${index}`));
  const { value, events } = runScript(jxaWindowInventory('w7'), many);
  assert.deepEqual(value, [{ ...native('w7'), frontmost: false }]);
  assert.equal(events, runScript(jxaWindowInventory('w7'), many.slice(7, 8)).events);
  assert.equal(runScript(jxaWindowInventory('w0'), many).value[0].frontmost, true);
  assert.deepEqual(runScript(jxaWindowInventory('absent'), many), { value: [], events: 1 });
});

test('the window script refuses a window whose tabs moved while it read', () => {
  const rows = [native('w')];
  assert.throws(() => runScript(jxaWindowInventory('w'), rows, { change: () => { rows[0].profiles[0].tabs = [{ ...rows[0].profiles[0].tabs[0], id: 'other' }]; } }), /changed during its inventory/);
});

test('getDiaWindowInventory passes its own deadline on and quotes the id', async () => {
  let call; const rows = await getDiaWindowInventory('a"b', { timeoutMs: 1234, run: async (...args) => { call = args; return []; } });
  assert.deepEqual(rows, []); assert.equal(call[2], 'find_window'); assert.equal(call[3], 1234); assert.ok(call[0].includes('const wanted = "a\\"b";'));
});

for (const [output, confirmedAbsent] of [['gone', true], ['listed', false], ['unknown', null], ['', null]]) test(`closeDiaWindow reports Dia's "${output}" as confirmedAbsent=${confirmedAbsent}`, async () => {
  const scripts = [], result = await closeDiaWindow('42', { run: async source => { scripts.push(source); return output; } });
  assert.deepEqual(result, { windowId: '42', closed: true, confirmedAbsent }); assert.equal(scripts.length, 1, 'one script, no second osascript');
  assert.ok(scripts[0].indexOf('close window id') < scripts[0].indexOf('exists window id'));
});
