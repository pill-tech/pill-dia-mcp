import { isolatedSweep, isolatedLifecycle } from "./sweep-fixture.js";
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentWindowFactory } from '../src/agent-window.js';
import { createWindowSweeper } from '../src/window-sweep.js';
import { createBridge } from '../src/server.js';
import * as windows from '../src/windows.js';
import { logContext, safeLine } from '../src/toollog.js';
import { createWindowPhases } from '../src/window-phases.js';
import { createMappedTab } from '../src/tabs.js';
import { createInventoryReader } from '../src/inventory.js';
import { setImmediate as yieldEventLoop } from 'node:timers/promises';
import { ownerContext } from '../src/session-owner.js';
import { inventoryCall } from '../src/inventory-context.js';
import { closeWindowTargets } from '../src/window-close.js';
import { createFocusIntent } from '../src/focus-intent.js';

const page = (id, url, profile = 'Alpha') => ({ id, profiles: [{ name: profile, tabs: [{ id: `${id}-tab`, url }] }] });
function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-seed-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = { time: 0, seed: null, creates: 0, closed: [], logs: [], inventory: [page('owner', 'https://owner.test/')], ...options };
  const registry = {
    readRegistry: () => windows.readRegistry(dir),
    windowCreationRecords: () => windows.windowCreationRecords(dir),
    registerWindow: (id, value) => windows.registerWindow(id, { ...value, dir }),
    registerPendingWindow: (seed, value) => windows.registerPendingWindow(seed, { ...value, dir }),
    unregisterWindow: id => windows.unregisterWindow(id, dir),
    unregisterPendingWindow: seed => windows.unregisterPendingWindow(seed, dir),
    resolvePendingWindows: windows.resolvePendingWindows,
    sweepAgentWindows: async () => []
  };
  const targets = async () => [{ type: 'page', targetId: 'owner-target', url: 'https://owner.test/', browserContextId: 'context' }, ...(state.seed ? [{ type: 'page', targetId: 'seed-target', url: state.seed, browserContextId: 'context' }] : []), ...(state.extraTargets || [])];
  const readInventory = async () => {
    state.time += 10;
    if (state.seed && !state.hide && state.time >= (state.visibleAt || 0)) return { inventory: [page('agent', state.nativeUrl === 'seed' ? state.seed : state.nativeUrl), ...(state.extraWindows || []), ...state.inventory] };
    return { inventory: state.inventory };
  };
  const deps = { ...registry, readInventory, getBrowserTargets: targets,
    getWindowForTarget: async id => ({ windowId: id === 'owner-target' ? 1 : id === 'seed-target' ? 2 : 3 }),
    createWindowTarget: async seed => { state.creates++; state.seed = seed; return { targetId: 'seed-target' }; },
    closeDiaWindow: async id => { state.closed.push(id); state.hide = true; }, closeTarget: async id => { state.closed.push(id); state.seed = null; return { success: true }; },
    now: () => state.time, wait: async ms => { state.time += ms; }, pollTimeoutMs: 15_000 };
  const create = createAgentWindowFactory(deps);
  return Object.assign(state, { deps, registry, targets, readInventory, create: args => logContext.run({ windowPhases: state.phases, write: input => state.logs.push(safeLine(input)) }, () => create({ profileName: 'Alpha', ...args })) });
}

for (const [scenario, sweepResult, reads, changed] of [
  ['unchanged', { closed: [], changed: false, complete: true }, 1, false],
  ['closed orphan', { closed: ['orphan'], changed: true, complete: true }, 2, true],
  ['closed without flag', { closed: ['orphan'], changed: false, complete: true }, 2, true],
  ['registry only', { closed: [], changed: true, complete: true }, 2, true],
  ['incomplete', { closed: [], changed: false, complete: false }, 2, false],
  ['confirmed inventory', { closed: [], changed: false, complete: true, inventoryRefreshed: true }, 2, false],
  ['legacy empty array', [], 2, false],
  ['missing result', undefined, 2, false],
  ['throws', null, 2, false]
]) test(`pre-seed inventory is reused only after a proven unchanged sweep: ${scenario}`, async t => {
  const f = fixture(t, { nativeUrl: 'seed' });
  f.phases = createWindowPhases('dia_window_create', { now: () => f.time });
  let beforeSeed = 0;
  let baseline;
  const create = createAgentWindowFactory({ ...f.deps,
    registerPendingWindow: (seed, value) => { baseline ||= value; return f.registry.registerPendingWindow(seed, value); },
    readInventory: async options => { if (!f.seed) beforeSeed++; return f.readInventory(options); },
    sweepAgentWindows: async () => {
      if (scenario === 'throws') throw Error('sweep failed');
      if (reads === 2) f.inventory = [page('after-sweep', 'https://after.test/')];
      return sweepResult;
    }
  });
  const result = await logContext.run({ windowPhases: f.phases, write: row => f.logs.push(safeLine(row)) }, () => create({ profileName: 'Alpha' }));
  assert.equal(beforeSeed, reads);
  assert.equal(f.phases.snapshot().inventoryReads, reads);
  assert.equal(f.phases.snapshot().sweepChanged, changed);
  assert.equal(f.phases.snapshot().attempts, 1, 'nativePoll is retained');
  assert.deepEqual(baseline.beforeWindowIds, [reads === 1 || scenario === 'throws' ? 'owner' : 'after-sweep']);
  assert.equal(result.windowId, 'agent');
});

for (const late of ['closing', 'pending', 'other registry change']) test(`unchanged sweep rechecks the registry before reusing inventory: ${late}`, async t => {
  const f = fixture(t, { nativeUrl: 'seed' });
  let reads = 0;
  const create = createAgentWindowFactory({ ...f.deps,
    readInventory: async options => { if (!f.seed) reads++; return f.readInventory(options); },
    sweepAgentWindows: async () => {
      if (late === 'pending') f.registry.registerPendingWindow('about:blank#dia-agent-window-concurrent', { profileName: 'Alpha' });
      else f.registry.registerWindow('concurrent', { profileName: late === 'closing' ? 'Alpha' : 'Charlie', closing: late === 'closing' });
      return { closed: [], changed: false, complete: true };
    }
  });
  const running = logContext.run({ write: () => {} }, () => create({ profileName: 'Alpha' }));
  if (late === 'other registry change') { await running; assert.equal(reads, 2); }
  else { await assert.rejects(running, late === 'closing' ? /closing/ : /Unresolved agent window/); assert.equal(f.creates, 0); }
});

for (const changed of [false, true]) test(`create avoids duplicate refreshes across startup and create sweeps, startup changed=${changed}`, async t => {
  const f = fixture(t, { nativeUrl: 'seed' }), handlers = new Map(), rows = [];
  f.inventory.push(page('orphan', 'https://orphan.test/'));
  let acquisitions = 0, sweepCalls = 0, beforeSeed = 0;
  const bridge = createBridge({ logger: row => rows.push(safeLine(row)),
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    sweepOptions: { ...isolatedSweep(), acquire: async () => {
      if (++acquisitions === 1) throw Error('initial lock unavailable');
      return { assertLeader() {}, release: async () => {} };
    } }, lifecycleOptions: isolatedLifecycle(),
    resourceOptions: { ps: async () => ({ stdout: '' }), processInfo: undefined },
    readInventory: async options => { if (!f.seed) beforeSeed++; return f.readInventory(options); },
    windows: { ...f.registry, sweepAgentWindows: async ({ close }) => {
      if (++sweepCalls === 1 && changed) { await close('orphan'); return ['orphan']; }
      return [];
    } },
    dia: { frontmostApp: async () => ({ name: 'Editor', pid: 1 }), closeDiaWindow: async id => { f.inventory = f.inventory.filter(window => window.id !== id); } },
    cdp: { getBrowserTargets: f.targets, getWindowForTarget: f.deps.getWindowForTarget,
      createWindowTarget: f.deps.createWindowTarget, closeTarget: f.deps.closeTarget },
    tabs: { createMappedTab: async () => ({ tabId: 'new-tab', targetId: 'new-target', browserContextId: 'context' }) }
  });
  t.after(() => bridge.stopSweeps());
  await bridge.startSweeps();
  const result = await handlers.get('dia_window_create')({ profileName: 'Alpha', url: 'about:blank' });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.equal(beforeSeed, changed ? 2 : 1);
  assert.equal(sweepCalls, 2);
  const summary = rows.find(row => row.name === 'tool.call' && row.props.tool === 'dia_window_create');
  assert.equal(summary.props.inventoryReads, changed ? 2 : 1);
  assert.equal(summary.props.sweepChanged, changed);
});

for (const mode of ['hot', 'inflight']) test(`window create uses a fresh baseline while a read-only snapshot is ${mode}`, async t => {
  const f = fixture(t, { nativeUrl: 'seed' }), handlers = new Map(), rows = [];
  const entered = Promise.withResolvers(), held = Promise.withResolvers();
  t.after(() => held.resolve());
  let nativeReads = 0, baseline;
  const readInventory = createInventoryReader({ file: null, now: () => 10000, hotMs: 2000, read: async () => {
    const first = ++nativeReads === 1;
    const inventory = structuredClone((await f.readInventory()).inventory);
    if (first && mode === 'inflight') { entered.resolve(); await held.promise; }
    return inventory;
  } });
  const bridge = createBridge({ logger: row => rows.push(safeLine(row)),
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(), readInventory,
    windows: { ...f.registry, registerPendingWindow: (seed, value) => {
      baseline ||= value; return f.registry.registerPendingWindow(seed, value);
    } },
    dia: { frontmostApp: async () => null, closeDiaWindow: f.deps.closeDiaWindow },
    cdp: { getBrowserTargets: f.targets, getWindowForTarget: f.deps.getWindowForTarget,
      createWindowTarget: f.deps.createWindowTarget, closeTarget: f.deps.closeTarget },
    tabs: { createMappedTab: async () => ({ tabId: 'new-tab', targetId: 'new-target', browserContextId: 'context' }) }
  });
  t.after(() => bridge.stopSweeps());
  const listing = handlers.get('dia_windows')({ detail: 'full' });
  if (mode === 'hot') assert.ok(!(await listing).isError);
  else await entered.promise;
  assert.equal(nativeReads, 1);
  f.inventory.push(page('newly-visible', 'https://newly-visible.test/'));
  const result = await handlers.get('dia_window_create')({ profileName: 'Alpha', url: 'about:blank' });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.deepEqual(baseline.beforeWindowIds, ['owner', 'newly-visible'], 'the baseline must come from the create read, not the older listing');
  const summary = rows.find(row => row.name === 'tool.call' && row.props.tool === 'dia_window_create');
  assert.equal(summary.props.inventoryReads, 1);
  assert.equal(summary.props.sweepChanged, false);
  const reads = rows.filter(row => row.name === 'inventory.read' && row.ids.callId === summary.ids.callId);
  assert.equal(reads.length, 2, 'one preparation read plus the unchanged native polling read');
  assert.ok(reads.every(row => row.props.shared === null));
  assert.equal(nativeReads, 3);
  held.resolve(); assert.ok(!(await listing).isError);
});

for (const scenario of ['ok', 'slow', 'inventory failure', 'poll failure', 'seed failure', 'registry failure']) test(`create phase boundaries: ${scenario}`, async t => {
  const f = fixture(t, { nativeUrl: 'seed', ...(scenario === 'slow' ? { visibleAt: 6000 } : {}) });
  const phases = createWindowPhases('dia_window_create', { now: () => f.time });
  const deps = { ...f.deps,
    readInventory: async options => {
      if (scenario === 'inventory failure' || (scenario === 'poll failure' && f.seed)) { f.time += 100; throw Error('inventory failure'); }
      return f.deps.readInventory(options);
    },
    createWindowTarget: async seed => { f.time += 50; if (scenario === 'seed failure') throw Error('seed failure'); return f.deps.createWindowTarget(seed); },
    registerWindow: (...args) => { f.time += 5; if (scenario === 'registry failure') throw Error('registry failure'); return f.deps.registerWindow(...args); }
  };
  const create = createAgentWindowFactory(deps);
  const running = logContext.run({ windowPhases: phases, write: () => {} }, () => create({ profileName: 'Alpha' }));
  if (scenario.endsWith('failure')) await assert.rejects(running, /failure/);
  else await running;
  const { phaseMs, attempts, inventoryReads, sweepChanged } = phases.snapshot();
  assert.equal(inventoryReads, scenario === 'inventory failure' ? 1 : 2);
  assert.equal(sweepChanged, false);
  assert.equal(phaseMs.inventoryWait, scenario === 'inventory failure' ? 100 : 20);
  assert.equal(phaseMs.seedOpen, scenario === 'inventory failure' ? 0 : 50);
  if (scenario !== 'slow') assert.equal(attempts, ['inventory failure', 'seed failure'].includes(scenario) ? 0 : 1);
  if (scenario === 'poll failure') assert.equal(phaseMs.nativePoll, 100);
  if (scenario === 'slow') { assert.ok(phaseMs.nativePoll >= 5900); assert.ok(attempts > 5); }
  if (['ok', 'slow'].includes(scenario)) assert.equal(phaseMs.registryWrite, 5);
  assert.ok(Object.values(phaseMs).reduce((a, b) => a + b) <= f.time);
});

test('pending recovery registers a window, counts one preparation read and skips a new seed', async t => {
  const f = fixture(t);
  const seed = 'about:blank#dia-agent-window-recovery';
  f.inventory.unshift(page('agent', seed));
  f.registry.registerPendingWindow(seed, { profileName: 'Alpha', seedTargetId: 'recovered-target' });
  f.phases = createWindowPhases('dia_window_create');
  const created = await f.create();
  assert.equal(created.adopted, true); assert.equal(f.creates, 0);
  assert.equal(f.phases.snapshot().inventoryReads, 1);
  assert.equal(f.phases.snapshot().sweepChanged, true);
});

for (const failed of [false, true]) test(`window preparation times sweep, recovery and pre-seed target fetch, failed=${failed}`, async t => {
  const f = fixture(t, { nativeUrl: 'seed' });
  const phases = createWindowPhases('dia_window_create', { now: () => f.time });
  const create = createAgentWindowFactory({ ...f.deps,
    resolvePendingWindows: async (...args) => { f.time += 11; return f.deps.resolvePendingWindows(...args); },
    sweepAgentWindows: async () => { f.time += 23; return []; },
    getBrowserTargets: async () => {
      f.time += 17;
      if (failed) throw Error('target list failed');
      return f.targets();
    }
  });
  const running = logContext.run({ windowPhases: phases, write: () => {} }, () => create({ profileName: 'Alpha' }));
  if (failed) await assert.rejects(running, /target list failed/); else await running;
  const { phaseMs } = phases.snapshot();
  assert.equal(phaseMs.windowPrepare, 51);
  assert.equal(phaseMs.inventoryWait, 20);
  assert.equal(Object.values(phaseMs).reduce((a, b) => a + b), f.time);
});

for (const nativeUrl of ['about:blank', '', undefined, null, 'missing value']) test(`CDP and native singleton identity recovers native URL ${String(nativeUrl)}`, async t => {
  const f = fixture(t, { nativeUrl });
  const created = await f.create();
  assert.equal(created.windowId, 'agent');
  assert.equal(f.registry.readRegistry()[0].windowId, 'agent');
  assert.equal(f.logs.filter(log => log.name === 'window.create').length, 1);
  assert.equal(f.logs.find(log => log.name === 'window.create').props.matchMethod, 'cdp_window_id');
  await created.creation.close(); assert.deepEqual(f.closed, ['agent']);
});

test('slow native window appearing after six seconds is found within the poll deadline', async t => {
  const f = fixture(t, { visibleAt: 6000, nativeUrl: 'seed' });
  const created = await f.create();
  assert.equal(created.windowId, 'agent'); assert.ok(f.time >= 6000 && f.time < 15000);
  const event = f.logs.find(log => log.name === 'window.create');
  assert.equal(event.props.matchMethod, 'exact_seed'); assert.ok(event.props.attempts > 5);
  assert.equal(event.props.polls.length, event.props.attempts);
  assert.equal(event.props.inventoryReadMinMs, 10); assert.equal(event.props.inventoryReadMaxMs, 10);
});

test('target without native window stays pending, reports final target state and prevents blind creates', async t => {
  const f = fixture(t, { hide: true });
  await assert.rejects(f.create(), /polls=\d+.*inventoryTabs=1.*seedState=seed.*pending.*do not repeat window creation blindly/);
  assert.equal(f.registry.readRegistry()[0].pending, true); assert.deepEqual(f.closed, []);
  assert.equal(windows.mainWindowId(f.inventory, f.registry.readRegistry()), null);
  const event = f.logs.find(log => log.name === 'window.create');
  assert.equal(event.ok, false); assert.equal(event.props.cleanup, 'pending_preserved');
  assert.equal(event.props.seedUrl, 'about:blank#dia-agent-window');
  assert.match(event.props.seedBrowserContextId, /^sha256:/);
  assert.equal(event.props.matchMethod, 'none');
  assert.equal(event.props.beforeWindows, 1); assert.equal(event.props.afterWindows, 1);
  await assert.rejects(f.create(), /do not repeat window creation blindly/); assert.equal(f.creates, 1);
});

for (const mode of ['two-native', 'two-cdp', 'duplicate-seed', 'preexisting-window', 'unmapped-context', 'moved-old-tab']) test(`ambiguous seed identity is never promoted: ${mode}`, async t => {
  const f = fixture(t, { nativeUrl: 'about:blank' });
  if (mode === 'two-native') f.extraWindows = [page('second', 'about:blank')];
  if (mode === 'two-cdp') {
    const create = f.deps.createWindowTarget;
    f.deps.createWindowTarget = async seed => { f.extraTargets = [{ type: 'page', targetId: 'second-target', url: 'about:blank' }]; return create(seed); };
  }
  if (mode === 'duplicate-seed') {
    f.nativeUrl = 'seed';
    const create = f.deps.createWindowTarget;
    f.deps.createWindowTarget = async seed => { f.extraWindows = [page('second', seed)]; return create(seed); };
  }
  if (mode === 'preexisting-window') f.deps.getWindowForTarget = async () => ({ windowId: 1 });
  if (mode === 'moved-old-tab') {
    const create = f.deps.createWindowTarget;
    f.deps.createWindowTarget = async seed => { f.inventory = [page('owner', '')]; f.inventory[0].profiles[0].tabs = []; return create(seed); };
  }
  if (mode === 'unmapped-context') f.inventory = [page('owner', '')];
  const create = createAgentWindowFactory(f.deps);
  await assert.rejects(logContext.run({ write: () => {} }, () => create({ profileName: 'Alpha' })), /match=none.*pending/);
  assert.equal(f.registry.readRegistry().every(entry => entry.pending), true); assert.deepEqual(f.closed, []);
});

for (const tool of ['dia_tab_create', 'dia_window_create']) test(`late blank-URL seed is adopted by same-session next ${tool}`, async t => {
  const f = fixture(t, { hide: true });
  await assert.rejects(f.create(), /pending/); f.hide = false; f.nativeUrl = '';
  const handlers = new Map();
  createBridge({ sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(), logger: () => {}, server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    windows: f.registry, readInventory: f.readInventory,
    dia: { frontmostApp: async () => null, closeDiaWindow: f.deps.closeDiaWindow },
    cdp: { getBrowserTargets: f.targets, getWindowForTarget: f.deps.getWindowForTarget, createWindowTarget: () => assert.fail('must adopt, never create another window'), closeTarget: f.deps.closeTarget },
    tabs: { createMappedTab: async (_profile, _url, { windowId }) => { assert.equal(windowId, 'agent'); return { tabId: 'new-tab', targetId: 'new-target' }; } }
  });
  const result = await handlers.get(tool)({ profileName: 'Alpha', target: 'agent', url: 'about:blank' });
  assert.ok(!result.isError, JSON.stringify(result));
  assert.equal(JSON.parse(result.content[0].text).windowId, 'agent'); assert.equal(f.creates, 1);
  assert.equal(f.registry.readRegistry().some(entry => entry.pending), false);
});

test('seed diagnostic allowlist hashes navigated URLs and drops page fields', () => {
  const line = safeLine({ name: 'window.create', component: 'windows', kind: 'error', props: {
    seedUrl: 'https://bank.test/?token=SECRET', seedBrowserContextId: 'PRIVATE_CONTEXT', cleanup: 'pending_preserved',
    polls: [{ readMs: 4, windows: 2, tabs: 3, url: 'SECRET', title: 'SECRET' }]
  } });
  assert.doesNotMatch(JSON.stringify(line), /SECRET|bank.test|PRIVATE_CONTEXT/);
  assert.deepEqual(line.props.polls, [{ readMs: 4, windows: 2, tabs: 3 }]);
});

test('lima request can recover its default-context Alpha seed without using a main window', async t => {
  const f = fixture(t, { nativeUrl: '' });
  f.inventory[0].profiles.push({ name: 'lima', tabs: [] });
  const created = await f.create({ profileName: 'lima' });
  const inventory = (await f.readInventory()).inventory;
  assert.equal(windows.classifyWindows(inventory, f.registry.readRegistry())[0].owner, 'this_session');
  assert.equal(windows.mainWindowId(inventory, f.registry.readRegistry()), 'owner');
  assert.equal(f.registry.readRegistry()[0].profileName, 'lima');
  await created.creation.close(); assert.deepEqual(f.closed, ['agent']);
});

test('late resolution never gives another pid this session ownership', async t => {
  const f = fixture(t, { hide: true });
  await assert.rejects(f.create(), /pending/);
  const [pending] = f.registry.readRegistry();
  f.registry.registerPendingWindow(pending.seed, { ...pending, pid: process.pid + 1 });
  f.hide = false; f.nativeUrl = '';
  const inventory = (await f.readInventory()).inventory;
  const resolved = await windows.resolvePendingWindows(inventory, f.registry.readRegistry(), { targets: f.targets, getWindowForTarget: f.deps.getWindowForTarget, register: f.registry.registerWindow, unregisterPending: f.registry.unregisterPendingWindow });
  assert.equal(windows.sessionWindowFor('Alpha', inventory, resolved.registry), null);
  assert.equal(windows.classifyWindows(inventory, resolved.registry, { alive: () => true })[0].owner, 'other_agent');
  assert.deepEqual(f.closed, []);
});

function recoveredBridge(t, { shape = 'challenge', failTab = false, stallTab = false } = {}) {
  const f = fixture(t, { hide: true });
  const seed = 'about:blank#dia-agent-window-recovered';
  const url = shape === 'seed' ? seed : 'https://bank.test/challenge';
  f.inventory.unshift(page('agent', url));
  if (shape === 'multiple') f.inventory[0].profiles[0].tabs.push({ id: 'earlier-successful-tab', url: 'https://work.test/' });
  f.registry.registerWindow('agent', { profileName: 'Alpha', recoveredFromPending: true, seed, seedTargetId: 'seed-target' });
  const handlers = new Map(); let reached;
  f.reached = new Promise(resolve => reached = resolve);
  f.freshCreates = 0;
  const bridge = createBridge({ sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(), logger: () => {}, toolTimeoutMs: 100, server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    windows: f.registry, readInventory: f.readInventory,
    dia: { frontmostApp: async () => null, closeDiaWindow: f.deps.closeDiaWindow },
    cdp: { getBrowserTargets: async () => { if (f.lookupGate) { f.lookupStarted(); await f.lookupGate; } return [{ type: 'page', targetId: 'seed-target', url }]; }, getWindowForTarget: f.deps.getWindowForTarget,
      createWindowTarget: async () => { f.freshCreates++; const { CdpCommandNotSentError } = await import('../src/cdp.js'); throw new CdpCommandNotSentError('Target.createTarget', Error('fake pre-send refusal')); },
      closeTarget: async id => { f.closed.push(id); return { success: true }; } },
    tabs: { createMappedTab: async (_p, _u, { windowId }) => {
      assert.equal(windowId, 'agent'); reached();
      if (stallTab) return new Promise(() => {});
      if (failTab) throw Error('new tab failed');
      return { tabId: 'successful-tab', targetId: 'successful-target' };
    } }
  });
  f.call = (tool, args = {}) => handlers.get(tool)({ profileName: 'Alpha', target: 'agent', url: 'about:blank', ...args });
  f.bridge = bridge;
  return f;
}

for (const outcome of ['ok', 'profile failure', 'profile deadline', 'focus before deadline', 'focus after deadline', 'seed deadline']) {
  test(`window create summary covers profile, seed and focus guards: ${outcome}`, async t => {
    const f = fixture(t, { nativeUrl: 'seed' });
    const handlers = new Map(), rows = [];
    let entered, didNavigate, reads = 0, restored = 0;
    const navigated = new Promise(resolve => didNavigate = resolve);
    const reached = new Promise(resolve => entered = resolve);
    const stall = () => { entered(); return new Promise(() => {}); };
    createBridge({ logger: row => rows.push(safeLine(row)), toolTimeoutMs: 1000,
      server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
      sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(),
      windows: f.registry, readInventory: f.readInventory,
      dia: { frontmostApp: async () => {
        reads++;
        if (outcome === (reads === 1 ? 'focus before deadline' : 'focus after deadline')) return stall();
        return reads === 1 ? { name: 'Editor', pid: 1 } : { name: 'Dia', bundleId: 'company.thebrowser.dia', pid: 2 };
      }, activateApp: async () => { restored++; }, closeDiaWindow: f.deps.closeDiaWindow },
      cdp: { getBrowserTargets: f.targets, getWindowForTarget: f.deps.getWindowForTarget,
        createWindowTarget: f.deps.createWindowTarget,
        closeTarget: id => outcome === 'seed deadline' ? stall() : f.deps.closeTarget(id) },
      tabs: { createMappedTab: (profile, url, options) => {
        let seed;
        return createMappedTab(profile, url, { ...options,
          create: async (_profile, value) => {
            seed = value;
            if (outcome === 'profile deadline') return stall();
            if (outcome === 'profile failure') throw Error('profile failed');
            return { tabId: 'new-tab' };
          }, targets: async () => [{ targetId: 'new-target', url: seed, type: 'page' }],
          navigate: async () => { didNavigate(); return {}; }, checkNavigation: async () => ({ coverage: 'known' })
        });
      } }
    });
    if (outcome.endsWith('deadline')) t.mock.timers.enable({ apis: ['setTimeout'] });
    const running = handlers.get('dia_window_create')({ profileName: 'Alpha', url: 'about:blank' });
    if (outcome === 'focus after deadline') {
      await navigated;
      await yieldEventLoop();
      t.mock.timers.tick(251);
    }
    if (outcome.endsWith('deadline')) { await reached; t.mock.timers.tick(1001); }
    const result = await running;
    assert.equal(Boolean(result.isError), outcome !== 'ok');
    const calls = rows.filter(row => row.name === 'tool.call'); assert.equal(calls.length, 1);
    const { phaseMs, inventoryReads, sweepChanged } = calls[0].props;
    assert.ok(Object.values(phaseMs).reduce((a, b) => a + b) <= calls[0].durationMs + .001);
    assert.equal(inventoryReads, outcome === 'focus before deadline' ? 0 : 1);
    assert.equal(sweepChanged, false);
    const active = { 'profile failure': 'profileTab', 'profile deadline': 'profileTab', 'focus before deadline': 'focusGuardBefore', 'focus after deadline': 'focusGuardAfter', 'seed deadline': 'seedClose' }[outcome];
    if (active) assert.ok(phaseMs[active] > 0);
    if (outcome === 'ok') {
      assert.equal(restored, 1); assert.equal(reads, 2);
      for (const name of ['focusGuardBefore', 'profileTab', 'seedClose', 'focusGuardAfter']) assert.ok(phaseMs[name] > 0);
    }
  });
}

// #78 focus guard: the steal is still detected and restored with the cheaper
// read, the before-read finishes before any Dia creation, and every skip says why.
const DIA_APP = { name: 'Dia', bundleId: 'company.thebrowser.dia', pid: 2 };
const EDITOR = { name: 'Editor', bundleId: 'com.example.editor', pid: 7 };
// The guard's 250 ms settle, less timer rounding.
const SETTLE_FLOOR_MS = 240;
for (const [scenario, plan] of Object.entries({
  'steal restored': { before: { ...EDITOR, source: 'lsappinfo' }, after: { ...DIA_APP, source: 'lsappinfo' }, restored: true, skipped: null, sources: { before: 'lsappinfo', after: 'lsappinfo' } },
  'steal restored after jxa fallback': { before: { ...EDITOR, source: 'jxa' }, after: { ...DIA_APP, source: 'jxa' }, restored: true, skipped: null, sources: { before: 'jxa', after: 'jxa' } },
  'no steal': { before: { ...EDITOR, source: 'lsappinfo' }, after: { ...EDITOR, source: 'lsappinfo' }, restored: false, skipped: null, sources: { before: 'lsappinfo', after: 'lsappinfo' } },
  'after read fails': { before: { ...EDITOR, source: 'lsappinfo' }, after: 'throw', restored: false, skipped: null, sources: { before: 'lsappinfo', after: 'failed' } },
  'activate fails': { before: { ...EDITOR, source: 'lsappinfo' }, after: { ...DIA_APP, source: 'lsappinfo' }, activateFails: true, restored: false, skipped: null, sources: { before: 'lsappinfo', after: 'lsappinfo' } },
  'owner already in Dia': { before: { ...DIA_APP, source: 'lsappinfo' }, restored: false, skipped: 'dia_frontmost', sources: { before: 'lsappinfo' } },
  'before read fails': { before: 'throw', restored: false, skipped: 'before_unavailable', sources: { before: 'failed' } },
  'legacy read without source': { before: EDITOR, after: DIA_APP, restored: true, skipped: null, sources: {} },
  'create fails': { before: { ...EDITOR, source: 'lsappinfo' }, failCreate: true, restored: false, skipped: 'create_failed', sources: { before: 'lsappinfo' } }
})) test(`focus guard on window create: ${scenario}`, async t => {
  const f = fixture(t, { nativeUrl: 'seed' });
  const handlers = new Map(), rows = [], order = [], activated = [];
  let reads = 0, nativeTabAt, afterReadAt;
  createBridge({ logger: row => rows.push(safeLine(row)),
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(),
    windows: f.registry, readInventory: f.readInventory,
    dia: { frontmostApp: async () => {
      const read = reads++ === 0 ? 'before' : 'after';
      if (read === 'after') afterReadAt = performance.now();
      order.push(`read:${read}`);
      if (plan[read] === 'throw') throw Error('lsappinfo and jxa failed');
      return plan[read];
    }, activateApp: async pid => { order.push('activate'); if (plan.activateFails) throw Error('activate failed'); activated.push(pid); },
    closeDiaWindow: f.deps.closeDiaWindow },
    cdp: { getBrowserTargets: f.targets, getWindowForTarget: f.deps.getWindowForTarget,
      createWindowTarget: seed => { order.push('seedOpen'); return f.deps.createWindowTarget(seed); }, closeTarget: f.deps.closeTarget },
    tabs: { createMappedTab: (profile, url, options) => {
      let seed;
      return createMappedTab(profile, url, { ...options,
        create: async (_profile, value) => {
          order.push('nativeTab'); seed = value;
          if (plan.failCreate) throw Error('profile failed');
          nativeTabAt = performance.now();
          return { tabId: 'new-tab' };
        }, targets: async () => [{ targetId: 'new-target', url: seed, type: 'page' }],
        navigate: async () => ({}), checkNavigation: async () => ({ coverage: 'known' })
      });
    } }
  });
  const result = await handlers.get('dia_window_create')({ profileName: 'Alpha', url: 'about:blank' });
  const returnedAt = performance.now();
  assert.equal(Boolean(result.isError), Boolean(plan.failCreate));
  // The before-read settles before any Dia creation; the after-read comes after all of it.
  assert.equal(order[0], 'read:before');
  assert.ok(order.indexOf('seedOpen') > 0 && order.indexOf('nativeTab') > order.indexOf('seedOpen'));
  const afterRan = plan.skipped === null;
  assert.equal(reads, afterRan ? 2 : 1);
  if (afterRan) assert.equal(order.indexOf('read:after'), order.lastIndexOf('nativeTab') + 1);
  assert.deepEqual(activated, plan.restored ? [EDITOR.pid] : []);
  if (!plan.failCreate) {
    const body = JSON.parse(result.content[0].text);
    assert.equal(body.focusRestored, plan.restored);
    assert.equal(body.frontAppBefore, plan.before === 'throw' ? null : plan.before.name);
  }
  const call = rows.find(row => row.name === 'tool.call');
  assert.equal(call.props.guardSkipped, plan.skipped);
  assert.deepEqual(Object.keys(call.props.guardMs).sort(), afterRan ? ['after', 'before'] : ['before']);
  assert.ok(Object.values(call.props.guardMs).every(value => Number.isFinite(value) && value >= 0));
  assert.ok(call.props.guardMs.before <= call.props.phaseMs.focusGuardBefore + .001);
  // The settle runs from the native tab creation, so it overlaps the navigation and seed
  // close, and focusGuardAfter holds only what is left of it: no bound on that phase is
  // safe. Both bounds here run from the creation, so a slow machine only widens them.
  if (afterRan) {
    assert.ok(afterReadAt - nativeTabAt >= SETTLE_FLOOR_MS, `after-read came ${afterReadAt - nativeTabAt} ms after the native tab`);
    // guardMs is the read alone: the settle fits beside it, not inside it.
    assert.ok(returnedAt - nativeTabAt >= call.props.guardMs.after + SETTLE_FLOOR_MS, `guardMs.after ${call.props.guardMs.after} of ${returnedAt - nativeTabAt} ms since the native tab`);
  }
  assert.deepEqual(call.props.guardSource, plan.sources);
});

// Recovery input class: untouched seed, navigated challenge, and a recovered
// window with an earlier successful tab; every form must survive both failures.
for (const shape of ['seed', 'challenge', 'multiple']) for (const failure of ['error', 'deadline']) test(`failed adoption preserves existing ${shape} window on ${failure}`, async t => {
  const f = recoveredBridge(t, { shape, failTab: failure === 'error', stallTab: failure === 'deadline' });
  if (failure === 'deadline') t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = f.call('dia_window_create');
  if (failure === 'deadline') { await f.reached; t.mock.timers.tick(101); }
  const result = await running;
  assert.equal(result.isError, true);
  assert.ok(f.inventory.some(window => window.id === 'agent'));
  assert.equal(f.closed.includes('agent'), false);
  assert.equal(f.registry.readRegistry().find(entry => entry.windowId === 'agent').adopted, true);
  assert.deepEqual(f.closed, [], 'failed adoption must preserve every existing tab');
});

test('tab recovery consumes the claim and closes only its seed; later window-create starts a separate window', async t => {
  const f = recoveredBridge(t, { shape: 'seed' });
  assert.ok(!(await f.call('dia_tab_create')).isError);
  assert.deepEqual(f.closed, ['seed-target']);
  assert.equal(f.registry.readRegistry().find(entry => entry.windowId === 'agent').adopted, true);
  assert.equal((await f.call('dia_window_create')).isError, true, 'fake fresh create refuses before send');
  assert.equal(f.freshCreates, 1);
  assert.equal(f.closed.includes('agent'), false);
});

test('concurrent window creates claim a recovered window once against fresh registry state', async t => {
  const f = recoveredBridge(t);
  const results = await Promise.all([f.call('dia_window_create'), f.call('dia_window_create')]);
  assert.equal(results.filter(result => !result.isError).length, 1);
  assert.equal(f.freshCreates, 1, 'second call must not adopt the first call\'s window');
  assert.deepEqual(f.closed, []);
  assert.equal(f.registry.readRegistry().find(entry => entry.windowId === 'agent').adopted, true);
});

for (const args of [{ windowId: 'agent' }, { target: 'main', windowId: 'agent' }]) test(`explicit agent window consumes recovery: ${JSON.stringify(args)}`, async t => {
  const f = recoveredBridge(t, { shape: 'seed' });
  assert.ok(!(await f.call('dia_tab_create', args)).isError);
  assert.equal(f.registry.readRegistry().find(entry => entry.windowId === 'agent').adopted, true);
  assert.deepEqual(f.closed, ['seed-target']);
  assert.equal((await f.call('dia_window_create')).isError, true);
  assert.equal(f.freshCreates, 1);
  assert.equal(f.closed.includes('agent'), false);
});

test('CDP seed appearing as a tab in a preexisting window never grants window cleanup authority', async t => {
  const f = fixture(t, { hide: true });
  f.deps.createWindowTarget = async seed => {
    f.seed = seed;
    f.inventory = [page('owner', 'https://owner.test/')];
    f.inventory[0].profiles[0].tabs.push({ id: 'seed-tab-in-owner-window', url: seed });
    return { targetId: 'seed-target' };
  };
  const create = createAgentWindowFactory(f.deps);
  await assert.rejects(logContext.run({ write: () => {} }, () => create({ profileName: 'Alpha' })), /match=none diagnosis=seed_in_preexisting_window.*pending/);
  assert.equal(f.registry.readRegistry().every(entry => entry.pending), true);
  assert.deepEqual(f.closed, []);
  assert.equal(windows.mainWindowId(f.inventory, f.registry.readRegistry()), null);
  const result = await windows.resolvePendingWindows(f.inventory, f.registry.readRegistry(), { targets: f.targets, getWindowForTarget: f.deps.getWindowForTarget, register: f.registry.registerWindow, unregisterPending: f.registry.unregisterPendingWindow });
  assert.equal(result.registry.every(entry => entry.pending), true);
});

test('conflicting pending and resolved ownership stays unknown and cannot become main', () => {
  const seed = 'about:blank#dia-agent-window-conflict';
  const inventory = [page('agent', seed)];
  const registry = [{ windowId: 'agent', pid: 123, createdAt: 'first' }, { pending: true, seed, pid: process.pid, profileName: 'Alpha', createdAt: 'second' }];
  assert.equal(windows.classifyWindows(inventory, registry)[0].owner, 'unknown');
  assert.equal(windows.mainWindowId(inventory, registry), null);
});

for (const tool of ['dia_tab_create', 'dia_window_create']) test(`late recovered-seed lookup after ${tool} deadline cannot close existing tabs`, async t => {
  const f = recoveredBridge(t, { shape: 'seed' });
  let release, started;
  f.lookupGate = new Promise(resolve => release = resolve);
  const lookup = new Promise(resolve => started = resolve); f.lookupStarted = started;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = f.call(tool); await lookup; t.mock.timers.tick(101);
  assert.equal((await running).isError, true);
  release(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.closed, []);
});

test('late promotion preserves a fresh consumed claim from another concurrent call', async t => {
  const f = fixture(t, { hide: true }); await assert.rejects(f.create(), /pending/);
  const snapshot = f.registry.readRegistry(); f.hide = false; f.nativeUrl = '';
  const inventory = (await f.readInventory()).inventory;
  let release, started;
  const gate = new Promise(resolve => release = resolve), reached = new Promise(resolve => started = resolve);
  const options = { targets: f.targets, getWindowForTarget: f.deps.getWindowForTarget, register: f.registry.registerWindow, unregisterPending: f.registry.unregisterPendingWindow, refreshRegistry: f.registry.readRegistry };
  const delayed = windows.resolvePendingWindows(inventory, snapshot, { ...options, targets: async () => { started(); await gate; return f.targets(); } });
  await reached;
  await windows.resolvePendingWindows(inventory, snapshot, options);
  windows.claimRecoveredWindow('Alpha', inventory, { read: f.registry.readRegistry, register: f.registry.registerWindow });
  release(); const resolved = await delayed;
  assert.equal(f.registry.readRegistry().find(entry => entry.windowId === 'agent').adopted, true);
  assert.equal(resolved.registry.find(entry => entry.windowId === 'agent').adopted, true);
});

test('blank seed baseline is captured after an orphan window is swept', async t => {
  const f = fixture(t, { nativeUrl: '' }); f.inventory.push(page('orphan', 'https://old.test/'));
  f.deps.sweepAgentWindows = async () => { f.inventory = f.inventory.filter(window => window.id !== 'orphan'); return ['orphan']; };
  const create = createAgentWindowFactory(f.deps);
  const result = await logContext.run({ write: () => {} }, () => create({ profileName: 'Alpha' }));
  assert.equal(result.windowId, 'agent');
  assert.equal(f.registry.readRegistry().some(entry => entry.pending), false);
});

test('promotion retains fresh pending metadata changed while target matching awaited', async t => {
  const f = fixture(t, { hide: true }); await assert.rejects(f.create(), /pending/);
  const snapshot = f.registry.readRegistry(); f.hide = false; f.nativeUrl = '';
  const inventory = (await f.readInventory()).inventory;
  let release, started;
  const gate = new Promise(resolve => release = resolve), reached = new Promise(resolve => started = resolve);
  const resolving = windows.resolvePendingWindows(inventory, snapshot, { targets: async () => { started(); await gate; return f.targets(); }, getWindowForTarget: f.deps.getWindowForTarget, register: f.registry.registerWindow, unregisterPending: f.registry.unregisterPendingWindow, refreshRegistry: f.registry.readRegistry });
  await reached;
  f.registry.registerPendingWindow(snapshot[0].seed, { ...snapshot[0], keepOpen: true, label: 'fresh metadata' });
  release(); await resolving;
  assert.equal(f.registry.readRegistry()[0].keepOpen, true);
  assert.equal(f.registry.readRegistry()[0].label, 'fresh metadata');
});

test('restoring pending ownership preserves an ordinary same-pid window from a different creation', async t => {
  const f = fixture(t), seed = 'about:blank#dia-agent-window-restored';
  f.registry.registerWindow('bank', { profileName: 'Alpha', createdAt: '2026-11-01T00:00:00Z' });
  f.registry.registerPendingWindow(seed, { profileName: 'Alpha', seedTargetId: 'bank-target', createdAt: '2026-11-02T00:00:00Z' });
  const original = f.registry.readRegistry().find(entry => entry.windowId === 'bank');
  const inventory = [page('bank', 'https://bank.test/challenge')];
  const targets = async () => [{ targetId: 'bank-target', url: 'https://bank.test/challenge' }];
  await windows.resolvePendingWindows(inventory, f.registry.readRegistry(), { targets, register: f.registry.registerWindow, unregisterPending: f.registry.unregisterPendingWindow, refreshRegistry: f.registry.readRegistry });
  assert.deepEqual(f.registry.readRegistry().find(entry => entry.windowId === 'bank'), original);
  assert.equal(f.registry.readRegistry().filter(entry => entry.pending).length, 1);
  await windows.sweepAgentWindows({ windows: inventory, registry: f.registry.readRegistry(), targets, alive: () => false,
    close: () => assert.fail('recovered challenge must survive shutdown'), closeTarget: () => assert.fail('navigated seed must survive shutdown'),
    register: f.registry.registerWindow, unregister: f.registry.unregisterWindow, unregisterPending: f.registry.unregisterPendingWindow });
  assert.deepEqual(f.registry.readRegistry().find(entry => entry.windowId === 'bank'), original);
  assert.equal(f.registry.readRegistry().filter(entry => entry.pending).length, 1);
});

for (const ending of ['failure', 'deadline']) test(`original creator cannot reclaim a sibling-adopted recovery on ${ending}`, async t => {
  const f = fixture(t, { nativeUrl: 'seed' });
  let release, reached;
  const gate = new Promise(resolve => release = resolve), paused = new Promise(resolve => reached = resolve);
  let held = false, tabCalls = 0;
  const handlers = new Map();
  createBridge({ sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(), logger: () => {}, toolTimeoutMs: 100, server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    windows: f.registry,
    readInventory: async () => {
      const state = await f.readInventory();
      if (f.seed && !held) { held = true; reached(); await gate; }
      return state;
    },
    dia: { frontmostApp: async () => null, closeDiaWindow: f.deps.closeDiaWindow },
    cdp: { getBrowserTargets: f.targets, getWindowForTarget: f.deps.getWindowForTarget, createWindowTarget: f.deps.createWindowTarget, closeTarget: f.deps.closeTarget },
    tabs: { createMappedTab: async (_p, _u, { windowId }) => {
      assert.equal(windowId, 'agent');
      if (++tabCalls > 1) throw Error('original tab failed');
      f.inventory.unshift(page('agent', 'https://successful-sibling.test/'));
      return { tabId: 'successful-tab', targetId: 'successful-target' };
    } }
  });
  if (ending === 'deadline') t.mock.timers.enable({ apis: ['setTimeout'] });
  const original = handlers.get('dia_window_create')({ profileName: 'Alpha', url: 'about:blank' });
  await paused;
  const sibling = await handlers.get('dia_tab_create')({ profileName: 'Alpha', target: 'agent', url: 'about:blank' });
  assert.ok(!sibling.isError, JSON.stringify(sibling));
  assert.equal(f.registry.readRegistry().find(entry => entry.windowId === 'agent').adopted, true);
  if (ending === 'deadline') { t.mock.timers.tick(101); assert.equal((await original).isError, true); }
  release();
  if (ending === 'failure') assert.equal((await original).isError, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.closed.includes('agent'), false);
  assert.equal(f.registry.readRegistry().find(entry => entry.windowId === 'agent').adopted, true);
  assert.equal(tabCalls, 1, 'original call must not reuse the claimed recovery');
});

test('an unmatched legacy pending profile cannot hide a separately registered owned window from close', async t => {
  const f = recoveredBridge(t);
  f.registry.registerPendingWindow('about:blank#dia-agent-window-legacy', { profileName: 'Alpha', pid: process.pid + 1 });
  const result = await f.call('dia_window_close', { windowId: 'agent', force: false });
  assert.ok(!result.isError, JSON.stringify(result));
  assert.deepEqual(f.closed, ['agent']);
  assert.ok(f.inventory.some(window => window.id === 'owner'));
});

test('cleanup target lookup cannot restore pending after a sibling consumes recovery and closes the seed', async t => {
  const f = fixture(t, { nativeUrl: 'seed' });
  let release, reached, failedRead = false;
  const gate = new Promise(resolve => release = resolve), paused = new Promise(resolve => reached = resolve);
  const create = createAgentWindowFactory({ ...f.deps,
    readInventory: async () => {
      if (f.seed && !failedRead) { failedRead = true; throw Error('native read failed'); }
      return f.readInventory();
    },
    getBrowserTargets: async () => { if (f.seed) { reached(); await gate; } return f.targets(); }
  });
  const original = logContext.run({ write: () => {} }, () => create({ profileName: 'Alpha' })).catch(error => error);
  await paused;
  const inventory = (await f.readInventory()).inventory;
  await windows.resolvePendingWindows(inventory, f.registry.readRegistry(), { targets: f.targets, getWindowForTarget: f.deps.getWindowForTarget, register: f.registry.registerWindow, unregisterPending: f.registry.unregisterPendingWindow, refreshRegistry: f.registry.readRegistry });
  windows.claimRecoveredWindow('Alpha', inventory, { read: f.registry.readRegistry, register: f.registry.registerWindow });
  await f.deps.closeTarget('seed-target');
  f.inventory.unshift(page('agent', 'https://successful-sibling.test/'));
  release(); assert.ok(await original instanceof Error);
  assert.equal(f.registry.readRegistry().some(entry => entry.pending), false);
  assert.equal(f.registry.readRegistry().find(entry => entry.windowId === 'agent').adopted, true);
  assert.equal(windows.mainWindowId(f.inventory, f.registry.readRegistry()), 'owner');
  assert.equal(f.closed.includes('agent'), false);
  let freshCreates = 0;
  const next = createAgentWindowFactory({ ...f.deps, createWindowTarget: async () => { freshCreates++; const { CdpCommandNotSentError } = await import('../src/cdp.js'); throw new CdpCommandNotSentError('Target.createTarget', Error('fake pre-send refusal')); } });
  await assert.rejects(logContext.run({ write: () => {} }, () => next({ profileName: 'Alpha' })), /not sent/);
  assert.equal(freshCreates, 1, 'a stale pending entry must not block the next separate window');
});

function goneFixture(t, { twice = false, twoWindows = false, closeFails = false } = {}) {
  const f = fixture(t);
  const removed = new Set();
  const gone = () => f.creates === 1 || twice;
  const agent = () => `agent-${f.creates}`;
  f.deps.getBrowserTargets = async () => [{ type: 'page', targetId: 'owner-target', url: 'https://owner.test/', browserContextId: 'context' },
    ...(!f.seed || gone() || removed.has(agent()) ? [] : [{ type: 'page', targetId: `seed-${f.creates}`, url: f.seed, browserContextId: 'context' }])];
  f.deps.readInventory = async () => {
    f.time += 10;
    return { inventory: [...(!f.seed || removed.has(agent()) ? [] : [gone() ? { id: agent(), profiles: [{ name: 'Alpha', tabs: [] }] } : page(agent(), f.seed),
      ...(twoWindows && f.creates === 1 ? [{ id: 'second-new-window', profiles: [{ name: 'Alpha', tabs: [] }] }] : [])]), ...f.inventory] };
  };
  f.deps.createWindowTarget = async seed => { f.creates++; f.seed = seed; return { targetId: `seed-${f.creates}` }; };
  f.deps.closeDiaWindow = async id => { f.closed.push(id); if (closeFails) throw Error('native close failed'); removed.add(id); };
  f.deps.closeTarget = async () => ({ success: true });
  f.deps.attempts = 1;
  f.deps.observeTargets = async () => ({ events: [
    { event: 'created', targetId: `seed-${f.creates + 1}`, url: 'about:blank#dia-agent-window-test', browserContextId: 'context' },
    { event: 'destroyed', targetId: `seed-${f.creates + 1}`, url: 'about:blank#dia-agent-window-test', browserContextId: 'context' }
  ], stop() { f.tracesStopped = (f.tracesStopped || 0) + 1; } });
  const create = createAgentWindowFactory(f.deps);
  f.run = () => logContext.run({ windowPhases: f.phases, write: input => f.logs.push(safeLine(input)) }, () => create({ profileName: 'Alpha' }));
  return f;
}

test('gone seed in one empty new window closes before its only retry', async t => {
  const f = goneFixture(t);
  f.phases = createWindowPhases('dia_window_create', { now: () => f.time });
  const result = await f.run();
  assert.equal(result.windowId, 'agent-2');
  assert.deepEqual(f.closed, ['agent-1']);
  assert.equal(f.creates, 2);
  assert.equal(f.tracesStopped, 2);
  const snapshot = f.phases.snapshot();
  assert.equal(snapshot.inventoryReads, 4);
  assert.equal(snapshot.sweepChanged, true);
  assert.equal(Object.values(snapshot.phaseMs).reduce((sum, ms) => sum + ms, 0), f.time);
  await result.creation.close();
  assert.deepEqual(f.closed, ['agent-1', 'agent-2'], 'disposed first tracker cannot close again');
  const records = f.registry.windowCreationRecords();
  assert.equal(records.length, 1);
  assert.equal(records[0].state, 'closed');
  assert.equal(records[0].reason, 'empty_seed_gone_closed');
  assert.equal(f.logs.find(log => log.props?.seedState === 'gone').props.newNativeWindows[0].profiles[0].tabs.length, 0);
});

test('a sweep confirmation includes an omitted preexisting window in the seed-loss recovery baseline', async t => {
  const f = goneFixture(t);
  f.inventory.push(page('preexisting', 'https://existing.test/'));
  f.registry.registerWindow('preexisting', { profileName: 'Alpha' });
  const readRegistry = () => f.registry.readRegistry().map(({ lastSeenAt: _lastSeenAt, ...entry }) => entry);
  const read = f.deps.readInventory;
  let first = true;
  const readInventory = async options => {
    const state = await read(options);
    if (!first) return state;
    first = false;
    return { inventory: state.inventory.filter(window => window.id !== 'preexisting') };
  };
  const sweeper = createWindowSweeper({ ...isolatedSweep(), readInventory, readRegistry,
    sweepAgentWindows: windows.sweepAgentWindows, close: f.deps.closeDiaWindow, closeTarget: f.deps.closeTarget,
    targets: f.deps.getBrowserTargets, getWindowForTarget: f.deps.getWindowForTarget,
    register: f.registry.registerWindow, unregister: f.registry.unregisterWindow,
    unregisterPending: f.registry.unregisterPendingWindow, logger: () => {} });
  t.after(() => sweeper.stop());
  const create = createAgentWindowFactory({ ...f.deps, readInventory, readRegistry,
    sweepAgentWindows: options => sweeper.prepareCreate({ inventory: options.windows }) });
  const result = await logContext.run({ write: () => {} }, () => create({ profileName: 'Alpha' }));
  assert.equal(result.windowId, 'agent-2');
  assert.deepEqual(f.closed, ['agent-1']);
  assert.equal(f.creates, 2);
  assert.ok(f.inventory.some(window => window.id === 'preexisting'));
});

test('a create joining a timer sweep refreshes its own omitted-window baseline before seed-loss recovery', async t => {
  const f = goneFixture(t);
  f.inventory.push(page('preexisting', 'https://existing.test/'));
  f.registry.registerWindow('preexisting', { profileName: 'Alpha' });
  const read = f.deps.readInventory;
  let first = true, entered, release;
  const reached = new Promise(resolve => entered = resolve), gate = new Promise(resolve => release = resolve);
  const readInventory = async options => {
    const state = await read(options);
    if (!first) return state;
    first = false;
    return { inventory: state.inventory.filter(window => window.id !== 'preexisting') };
  };
  const sweeper = createWindowSweeper({ ...isolatedSweep(), readInventory: read, readRegistry: f.registry.readRegistry,
    sweepAgentWindows: windows.sweepAgentWindows, close: f.deps.closeDiaWindow, closeTarget: f.deps.closeTarget,
    targets: f.deps.getBrowserTargets, getWindowForTarget: f.deps.getWindowForTarget,
    register: f.registry.registerWindow, unregister: f.registry.unregisterWindow,
    unregisterPending: f.registry.unregisterPendingWindow, logger: () => {},
    resourceSample: async () => { entered(); await gate; return { emitted: false }; } });
  t.after(() => sweeper.stop());
  const timer = sweeper.run('timer');
  await reached;
  const create = createAgentWindowFactory({ ...f.deps, readInventory,
    sweepAgentWindows: options => {
      const result = sweeper.prepareCreate({ inventory: options.windows });
      release();
      return result;
    } });
  const result = await logContext.run({ write: () => {} }, () => create({ profileName: 'Alpha' }));
  await timer;
  assert.equal(result.windowId, 'agent-2');
  assert.deepEqual(f.closed, ['agent-1']);
  assert.equal(f.creates, 2);
});

test('a second gone seed is cleaned but never creates a third window', async t => {
  const f = goneFixture(t, { twice: true });
  await assert.rejects(f.run(), /Both empty agent windows were closed.*next create/i);
  assert.equal(f.creates, 2);
  assert.deepEqual(f.closed, ['agent-1', 'agent-2']);
  assert.equal(f.registry.readRegistry().length, 0);
  assert.equal(f.registry.windowCreationRecords().filter(row => row.state === 'closed').length, 2);
});

test('gone seed plus two new native windows preserves ambiguity and never retries', async t => {
  const f = goneFixture(t, { twoWindows: true });
  await assert.rejects(f.run(), /ambiguous_native_windows.*dia_window_close/);
  assert.equal(f.creates, 1);
  assert.deepEqual(f.closed, []);
  assert.equal(f.registry.readRegistry()[0].state, 'pending');
});

test('settled cleanup failure retains pending protection and permits recovery without a new create', async t => {
  const f = goneFixture(t, { closeFails: true });
  await assert.rejects(f.run(), /cleanup not confirmed.*dia_window_close/);
  assert.equal(f.creates, 1);
  assert.deepEqual(f.closed, ['agent-1']);
  assert.ok(f.registry.readRegistry().some(row => row.pending && row.reason === 'empty_cleanup_failed'));
  assert.equal(f.registry.readRegistry().some(row => !row.pending), false);
  const started = f.time;
  f.phases = createWindowPhases('dia_window_create', { now: () => f.time });
  await assert.rejects(f.run(), /cleanup not confirmed/);
  assert.equal(f.creates, 1);
  const snapshot = f.phases.snapshot();
  assert.equal(snapshot.inventoryReads, 1);
  assert.equal(snapshot.sweepChanged, true);
  assert.equal(snapshot.phaseMs.windowPrepare, 30);
  assert.equal(Object.values(snapshot.phaseMs).reduce((sum, ms) => sum + ms, 0), f.time - started);
});

for (const tool of ['dia_tab_create', 'dia_window_create']) test(`old pending gone seed is abandoned before next ${tool}; windows reports state`, async t => {
  const f = fixture(t, { nativeUrl: 'seed' });
  const seed = 'about:blank#dia-agent-window-old-gone';
  f.registry.registerPendingWindow(seed, { profileName: 'Alpha', seedTargetId: 'dead-target', beforeWindowIds: ['owner'], beforeTabsByWindow: [{ id: 'owner', tabIds: ['owner-tab'] }], beforeTargetIds: ['owner-target'], beforeTabIds: ['owner-tab'] });
  f.inventory.unshift(page('unidentified', 'https://bank.test/challenge'));
  const handlers = new Map();
  createBridge({ sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(), logger: () => {},
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, windows: f.registry, readInventory: f.readInventory,
    dia: { frontmostApp: async () => null, closeDiaWindow: f.deps.closeDiaWindow },
    cdp: { getBrowserTargets: f.targets, getWindowForTarget: f.deps.getWindowForTarget, createWindowTarget: f.deps.createWindowTarget, closeTarget: f.deps.closeTarget },
    tabs: { createMappedTab: async () => ({ tabId: 'new-tab', targetId: 'new-target' }) } });
  const result = await handlers.get(tool)({ profileName: 'Alpha', target: 'agent', url: 'about:blank' });
  assert.ok(!result.isError, JSON.stringify(result));
  assert.equal(f.creates, 1);
  assert.ok(!f.closed.includes('unidentified'));
  const listed = JSON.parse((await handlers.get('dia_windows')({ detail: 'full' })).content[0].text);
  assert.equal(listed.agentWindowCreations[0].state, 'abandoned');
  assert.equal(listed.agentWindowCreations[0].reason, 'seed_gone_identity_unproven');
  assert.equal(listed.windows.find(row => row.id === 'unidentified').owner, 'unknown');
  assert.equal(listed.mainWindowId, 'owner');
});

test('create failure diagnostics retain lifecycle identity and redact URL queries and page text', async t => {
  const f = goneFixture(t, { twoWindows: true });
  f.deps.observeTargets = async () => ({ events: [{ event: 'created', targetId: 'AABBCC', openerId: 'DDEEFF', browserContextId: 'private-context', url: 'https://bank.test/path?token=SECRET#SECRET', title: 'PRIVATE_TITLE' }, { event: 'destroyed', targetId: 'AABBCC' }], stop() {} });
  const create = createAgentWindowFactory(f.deps);
  await assert.rejects(logContext.run({ write: input => f.logs.push(safeLine(input)) }, () => create({ profileName: 'Alpha' })));
  const props = f.logs.find(log => log.name === 'window.create').props;
  assert.equal(props.targetEvents.length, 2);
  assert.equal(props.targetEvents[0].targetId, 'AABBCC');
  assert.equal(props.targetEvents[0].openerId, 'DDEEFF');
  assert.match(props.targetEvents[0].browserContextId, /^sha256:/);
  assert.equal(props.newNativeWindows.length, 2);
  assert.doesNotMatch(JSON.stringify(props), /SECRET|PRIVATE_TITLE|private-context|bank.test/);
});

for (const late of [false, true]) test(`pending record close ${late ? 'confirms late cleanup' : 'closes only the known seed'} and unblocks create`, async t => {
  const f = fixture(t, { nativeUrl: 'seed' });
  const seed = 'about:blank#dia-agent-window-recovery-call';
  f.seed = late ? null : seed;
  f.registry.registerPendingWindow(seed, { profileName: 'Alpha', seedTargetId: 'seed-target', beforeWindowIds: ['owner'], beforeTabIds: ['owner-tab'], beforeTabsByWindow: [{ id: 'owner', tabIds: ['owner-tab'] }], beforeTargetIds: ['owner-target'], ...(late ? { closing: true, windowId: 'already-closed' } : {}) });
  if (late) f.registry.registerWindow('already-closed', { profileName: 'Alpha', seed, seedTargetId: 'seed-target' });
  const handlers = new Map();
  createBridge({ sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(), logger: () => {},
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, windows: f.registry, readInventory: f.readInventory,
    dia: { frontmostApp: async () => null, closeDiaWindow: f.deps.closeDiaWindow },
    cdp: { getBrowserTargets: f.targets, getWindowForTarget: f.deps.getWindowForTarget, createWindowTarget: f.deps.createWindowTarget, closeTarget: f.deps.closeTarget, closeTargetViaBrowser: f.deps.closeTarget },
    tabs: { createMappedTab: async () => ({ tabId: 'new-tab', targetId: 'new-target' }) } });
  const result = await handlers.get('dia_window_close')({ windowId: 'pending-recovery-call', force: false });
  assert.ok(!result.isError, JSON.stringify(result));
  assert.equal(JSON.parse(result.content[0].text).nextCreateReady, true);
  assert.deepEqual(f.closed, late ? [] : ['seed-target']);
  const next = await handlers.get('dia_tab_create')({ profileName: 'Alpha', target: 'agent', url: 'about:blank' });
  assert.ok(!next.isError, JSON.stringify(next));
  assert.equal(f.creates, 1);
});

test('new tabs appearing during empty orphan cleanup are preserved', async t => {
  const f = goneFixture(t);
  const read = f.deps.readInventory;
  f.deps.readInventory = async options => {
    const state = await read(options);
    if (f.registry.readRegistry().some(row => !row.pending && row.windowId === 'agent-1')) state.inventory[0].profiles[0].tabs.push({ id: 'new-human-tab', url: 'https://bank.test/challenge' });
    return state;
  };
  const create = createAgentWindowFactory(f.deps);
  await assert.rejects(logContext.run({ write: () => {} }, () => create({ profileName: 'Alpha' })), /preserved.*next create/i);
  assert.deepEqual(f.closed, []);
  assert.equal(f.creates, 1);
  assert.equal(f.registry.readRegistry().some(row => !row.pending), false);
  assert.equal(f.registry.readRegistry()[0].reason, 'window_acquired_tabs_or_targets');
});

test('a CDP target appearing during empty orphan cleanup prevents native close and retry', async t => {
  const f = goneFixture(t);
  const targets = f.deps.getBrowserTargets;
  f.deps.getBrowserTargets = async () => [...await targets(), ...(f.registry.readRegistry().some(row => !row.pending) ? [{ type: 'page', targetId: 'new-target', url: 'https://bank.test/challenge' }] : [])];
  const create = createAgentWindowFactory(f.deps);
  await assert.rejects(logContext.run({ write: () => {} }, () => create({ profileName: 'Alpha' })), /preserved.*next create/i);
  assert.deepEqual(f.closed, []);
  assert.equal(f.creates, 1);
});

for (const location of ['owner', 'new-agent']) for (const seedState of ['untouched', 'navigated']) for (const force of [false, true]) test(`pending-id close checks ${seedState} seed in ${location}, force=${force}`, async t => {
  const f = fixture(t, { hide: true });
  const seed = 'about:blank#dia-agent-window-close-guard';
  const url = seedState === 'untouched' ? seed : 'https://bank.test/3ds-challenge';
  f.seed = seed;
  if (location === 'owner') f.inventory[0].profiles[0].tabs.push({ id: 'seed-native', url });
  else f.inventory.unshift(page('new-agent', url));
  f.registry.registerPendingWindow(seed, { profileName: 'Alpha', seedTargetId: 'seed-target', beforeWindowIds: ['owner'], beforeTabsByWindow: [{ id: 'owner', tabIds: ['owner-tab'] }], beforeTargetIds: ['owner-target'], beforeTabIds: ['owner-tab'] });
  const closedTargets = [], closedWindows = [], handlers = new Map();
  const targets = async () => [{ type: 'page', targetId: 'owner-target', url: 'https://owner.test/', browserContextId: 'context' },
    ...(f.seed ? [{ type: 'page', targetId: 'seed-target', url, browserContextId: 'context' }] : [])];
  createBridge({ sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(), logger: () => {},
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, windows: f.registry, readInventory: f.readInventory,
    dia: { closeDiaWindow: async id => { closedWindows.push(id); f.inventory = f.inventory.filter(row => row.id !== id); } },
    cdp: { getBrowserTargets: targets, getWindowForTarget: async id => ({ windowId: id === 'owner-target' || location === 'owner' ? 1 : 2 }),
      createWindowTarget: () => assert.fail('close must never create'),
      closeTargetViaBrowser: async id => { closedTargets.push(id); f.seed = null; for (const window of f.inventory) for (const profile of window.profiles) profile.tabs = profile.tabs.filter(tab => tab.url !== url); return { success: true }; } }
  });
  const result = await handlers.get('dia_window_close')({ windowId: 'pending-close-guard', force });
  const text = result.content[0].text;
  if (seedState === 'untouched' && location === 'new-agent') {
    assert.ok(!result.isError, text);
    assert.equal(JSON.parse(text).nextCreateReady, true);
    assert.deepEqual(closedTargets, ['seed-target']);
    assert.deepEqual(closedWindows, ['new-agent']);
  } else {
    assert.equal(result.isError, true, text);
    assert.match(text, seedState === 'navigated' ? /navigated.*preserved/i : /native.*ownership.*unresolved/i);
    assert.deepEqual(closedTargets, []);
    assert.deepEqual(closedWindows, []);
    assert.ok(f.inventory.flatMap(window => window.profiles.flatMap(profile => profile.tabs)).some(tab => tab.url === url));
    if (seedState === 'navigated' && location === 'new-agent') assert.ok(f.registry.readRegistry().some(row => row.windowId === 'new-agent' && row.recoveredFromPending));
  }
});

for (const change of ['tab', 'target', 'two-windows', 'baseline', 'profile']) test(`cleanup failure then ${change} cannot reuse a provisional window in tab_create`, async t => {
  const f = goneFixture(t, { closeFails: true });
  await assert.rejects(f.run(), /cleanup not confirmed/);
  assert.equal(f.creates, 1);
  const firstClose = [...f.closed];
  const oldWindow = { id: 'agent-1', profiles: [{ name: change === 'profile' ? 'lima' : 'Alpha', tabs: [] }] };
  if (change === 'tab') oldWindow.profiles[0].tabs.push({ id: 'challenge-tab', url: 'https://bank.test/3ds-challenge' });
  f.inventory.unshift(oldWindow);
  if (change === 'two-windows') f.inventory.unshift(page('unrelated', 'https://unrelated.test/'));
  if (change === 'baseline') f.inventory.find(row => row.id === 'owner').profiles[0].tabs.push({ id: 'new-owner-tab', url: 'https://owner.test/new' });
  const read = f.deps.readInventory, getTargets = f.deps.getBrowserTargets;
  const readInventory = async options => { const state = await read(options); return { ...state, inventory: [...new Map(state.inventory.map(window => [window.id, window])).values()] }; };
  const targets = async () => [...await getTargets(), ...(change === 'target' ? [{ type: 'page', targetId: 'challenge-target', url: 'https://bank.test/3ds-challenge' }] : [])];
  const handlers = new Map(), used = [];
  createBridge({ sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(), logger: () => {},
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, windows: f.registry, readInventory,
    dia: { frontmostApp: async () => null, closeDiaWindow: () => assert.fail('unidentified window must survive') },
    cdp: { getBrowserTargets: targets, getWindowForTarget: f.deps.getWindowForTarget, createWindowTarget: f.deps.createWindowTarget, closeTarget: f.deps.closeTarget },
    tabs: { createMappedTab: async (_p, _u, { windowId }) => { used.push(windowId); return { tabId: 'new-tab', targetId: 'new-target' }; } }
  });
  const result = await handlers.get('dia_tab_create')({ profileName: 'Alpha', target: 'agent', url: 'about:blank' });
  assert.ok(!result.isError, JSON.stringify(result));
  assert.deepEqual(used, ['agent-2']);
  assert.equal(f.creates, 2);
  assert.deepEqual(f.closed, firstClose);
  const inventory = (await readInventory()).inventory;
  assert.equal(windows.classifyWindows(inventory, f.registry.readRegistry()).find(row => row.id === 'agent-1').owner, 'unknown');
  assert.notEqual(windows.sessionWindowFor('Alpha', inventory, f.registry.readRegistry())?.windowId, 'agent-1');
  assert.equal(f.registry.readRegistry().some(row => row.pending && row.state === 'abandoned'), true);
});

for (const lateChange of ['navigation', 'ownership']) test(`pending-id close rechecks ${lateChange} immediately before CDP close`, async t => {
  const f = fixture(t, { nativeUrl: 'seed' });
  const seed = 'about:blank#dia-agent-window-late-guard';
  f.seed = seed;
  f.registry.registerPendingWindow(seed, { profileName: 'Alpha', seedTargetId: 'seed-target', beforeWindowIds: ['owner'], beforeTabsByWindow: [{ id: 'owner', tabIds: ['owner-tab'] }], beforeTargetIds: ['owner-target'], beforeTabIds: ['owner-tab'] });
  let reads = 0;
  const targets = async () => {
    if (++reads === 2) {
      if (lateChange === 'navigation') f.nativeUrl = f.seed = 'https://bank.test/3ds-challenge';
      else f.registry.registerWindow('agent', { pid: 123, profileName: 'Alpha' });
    }
    return f.targets();
  };
  const handlers = new Map();
  createBridge({ sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(), logger: () => {},
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, windows: f.registry, readInventory: f.readInventory,
    dia: { closeDiaWindow: () => assert.fail('window must survive late change') },
    cdp: { getBrowserTargets: targets, getWindowForTarget: f.deps.getWindowForTarget,
      closeTargetViaBrowser: () => assert.fail('target must survive late change') }
  });
  const result = await handlers.get('dia_window_close')({ windowId: 'pending-late-guard', force: false });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, lateChange === 'navigation' ? /navigated.*preserved/i : /ownership changed/i);
});

test('provisional cleanup claim is never reusable while native verification awaits', async t => {
  const f = goneFixture(t);
  const read = f.deps.readInventory;
  let checked = false;
  f.deps.readInventory = async options => {
    const state = await read(options);
    const registry = f.registry.readRegistry();
    if (registry.some(row => !row.pending && row.windowId === 'agent-1')) {
      checked = true;
      assert.equal(windows.sessionWindowFor('Alpha', state.inventory, registry), null);
      assert.equal(windows.claimRecoveredWindow('Alpha', state.inventory, { read: f.registry.readRegistry, register: f.registry.registerWindow }), null);
    }
    return state;
  };
  const create = createAgentWindowFactory(f.deps);
  await logContext.run({ write: () => {} }, () => create({ profileName: 'Alpha' }));
  assert.equal(checked, true);
  assert.equal(f.creates, 2);
});

test('a peer HTTP session pending window neither blocks nor is recovered by another session create', async t => {
  const f = fixture(t, { hide: true });
  const a = { pid: process.pid, sessionId: 'a', daemonStartedAt: 'now' }, b = { ...a, sessionId: 'b' };
  await assert.rejects(ownerContext.run(a, () => f.create()), /do not repeat window creation blindly/);
  assert.equal(f.creates, 1);
  await assert.rejects(ownerContext.run(b, () => f.create()), /polls=\d+.*pending.*do not repeat window creation blindly/);
  assert.equal(f.creates, 2, 'session b created its own window');
  assert.deepEqual(f.registry.readRegistry().filter(entry => entry.pending).map(entry => entry.sessionId).sort(), ['a', 'b']);
  await assert.rejects(ownerContext.run(a, () => f.create()), /do not repeat window creation blindly/);
  assert.equal(f.creates, 2, 'session a still refuses a blind second create');
});

// #94 narrow nativePoll: a mirror of the fixture's native state that does not
// advance fixture time, so narrow and full runs see identical clocks.
const narrowMirror = (f, read = () => (f.rawRead || f.deps.readInventory)()) => async () => {
  const time = f.time;
  try { return { stable: true, windows: (await read()).inventory }; } finally { f.time = time; }
};
const withFullReadCount = f => {
  const read = f.deps.readInventory;
  f.fullAfterSeed = 0;
  f.rawRead = read;
  f.deps.readInventory = async options => { if (f.seed) f.fullAfterSeed++; return read(options); };
  return read;
};
const createEvent = f => f.logs.find(log => log.name === 'window.create');

for (const [scenario, setup, expected] of [
  ['narrow hit', f => ({ findSeedWindows: narrowMirror(f) }), { lookup: 'narrow', fullReads: 0, method: 'exact_seed' }],
  ['narrow script error', () => ({ findSeedWindows: async () => { throw Object.assign(Error('Unable to find agent seed window through Dia scripting: boom'), { step: 'poll_window_list' }); } }), { lookup: 'full', fullReads: 1, method: 'exact_seed' }],
  ['narrow unstable identities', () => ({ findSeedWindows: async () => ({ stable: false, windows: [] }) }), { lookup: 'full', fullReads: 1, method: 'exact_seed' }],
  ['narrow malformed result', () => ({ findSeedWindows: async () => ({ stable: true }) }), { lookup: 'full', fullReads: 1, method: 'exact_seed' }],
  ['narrow returns unrelated windows only', f => ({ findSeedWindows: async () => ({ stable: true, windows: f.inventory }) }), { lookup: 'full', fullReads: 1, method: 'exact_seed' }],
  ['native window not visible yet', f => { f.visibleAt = 6000; return { findSeedWindows: narrowMirror(f) }; }, { lookup: 'full', method: 'exact_seed' }],
  ['seed URL stripped natively uses the CDP window fallback', f => { f.nativeUrl = 'about:blank'; return { findSeedWindows: narrowMirror(f) }; }, { lookup: 'full', fullReads: 1, method: 'cdp_window_id' }]
]) test(`window create native lookup: ${scenario}`, async t => {
  const f = fixture(t, { nativeUrl: 'seed' });
  f.phases = createWindowPhases('dia_window_create', { now: () => f.time });
  withFullReadCount(f);
  const create = createAgentWindowFactory({ ...f.deps, ...setup(f) });
  const result = await logContext.run({ windowPhases: f.phases, write: row => f.logs.push(safeLine(row)) }, () => create({ profileName: 'Alpha' }));
  assert.equal(result.windowId, 'agent');
  const event = createEvent(f);
  assert.equal(event.ok, true);
  assert.equal(event.props.nativeLookup, expected.lookup);
  assert.equal(event.props.matchMethod, expected.method);
  assert.ok(Number.isFinite(event.props.narrowReadMs));
  if (expected.fullReads !== undefined) assert.equal(f.fullAfterSeed, expected.fullReads);
  else assert.ok(f.fullAfterSeed > 1);
  assert.equal(event.props.polls.length, event.props.attempts);
  if (expected.lookup === 'narrow') {
    assert.equal(event.props.attempts, 1);
    assert.equal(event.props.afterWindows, 2);
    assert.equal(f.phases.snapshot().attempts, 1);
  }
  const entry = f.registry.readRegistry().find(row => row.windowId === 'agent');
  assert.equal(entry.pending, undefined);
  assert.equal(entry.seedTargetId, 'seed-target');
  assert.equal(f.registry.readRegistry().some(row => row.pending), false);
});

// Failure parity: with the narrow lookup on, every refusal and recovery ends exactly
// as it does with the full poll alone (same message, diagnosis, cleanup and windows).
const parityScenarios = {
  'target without native window': t => fixture(t, { hide: true }),
  'seed in a preexisting window': t => {
    const f = fixture(t, { hide: true });
    f.deps.createWindowTarget = async seed => {
      f.seed = seed;
      f.inventory = [page('owner', 'https://owner.test/')];
      f.inventory[0].profiles[0].tabs.push({ id: 'seed-tab-in-owner-window', url: seed });
      return { targetId: 'seed-target' };
    };
    return f;
  },
  'seed in two new windows': t => {
    const f = fixture(t, { nativeUrl: 'seed' });
    const create = f.deps.createWindowTarget;
    f.deps.createWindowTarget = async seed => { f.extraWindows = [page('second', seed)]; return create(seed); };
    return f;
  },
  'blank seed in two new windows': t => Object.assign(fixture(t, { nativeUrl: 'about:blank' }), { extraWindows: [page('second', 'about:blank')] }),
  'seed gone once then retried': t => goneFixture(t),
  'seed gone twice': t => goneFixture(t, { twice: true }),
  'seed gone with two new windows': t => goneFixture(t, { twoWindows: true })
};
const settle = async promise => { try { return { value: await promise }; } catch (error) { return { error: error.message }; } };
// Refused attempts must match field for field; a successful (retry) match may be
// the narrow read, so only its outcome fields are compared.
const normalizeEvent = event => {
  const { nativeLookup, narrowReadMs, ...props } = event?.props || {};
  if (props.matchMethod === 'none') return { ok: event?.ok, error: event?.error, props };
  return { ok: event?.ok, error: event?.error, props: { matchMethod: props.matchMethod, cleanup: props.cleanup, beforeWindows: props.beforeWindows, beforeTabs: props.beforeTabs, afterWindows: props.afterWindows } };
};
for (const [scenario, build] of Object.entries(parityScenarios)) test(`narrow lookup keeps failure handling unchanged: ${scenario}`, async t => {
  const runs = [];
  for (const narrow of [false, true]) {
    const f = build(t);
    const deps = narrow ? { ...f.deps, findSeedWindows: narrowMirror(f) } : f.deps;
    if (scenario.startsWith('seed gone')) deps.attempts = 1;
    const create = createAgentWindowFactory(deps);
    const outcome = await settle(logContext.run({ write: row => f.logs.push(safeLine(row)) }, () => create({ profileName: 'Alpha' })));
    const refused = f.logs.filter(log => log.name === 'window.create' && log.props?.matchMethod === 'none');
    assert.ok(refused.length > 0);
    if (narrow) for (const event of refused) assert.equal(event.props.nativeLookup, 'full', 'a refused narrow read always falls back to the full poll');
    runs.push({ outcome: outcome.error ?? outcome.value.windowId, events: f.logs.filter(log => log.name === 'window.create').map(normalizeEvent),
      closed: f.closed, creates: f.creates, registry: f.registry.readRegistry().map(({ createdAt, seed, pid, ...row }) => ({ ...row, seedTargetId: row.seedTargetId })).map(row => JSON.stringify(Object.keys(row).sort().map(key => [key, key.startsWith('before') || key === 'sessionId' ? typeof row[key] : row[key]]))) });
  }
  const [full, narrow] = runs;
  const strip = value => typeof value === 'string' ? value.replace(/about:blank#dia-agent-window-[a-f0-9-]+/g, 'SEED').replace(/pending-[a-f0-9-]+/g, 'pending-ID') : value;
  assert.equal(strip(narrow.outcome), strip(full.outcome));
  assert.deepEqual(narrow.events, full.events);
  assert.deepEqual(narrow.closed, full.closed);
  assert.equal(narrow.creates, full.creates);
  assert.deepEqual(narrow.registry.map(strip), full.registry.map(strip));
});

for (const failure of ['native profile tab create fails', 'profile tab target never becomes unique']) test(`narrow lookup keeps profile-tab failures unchanged: ${failure}`, async t => {
  const runs = [];
  for (const narrow of [false, true]) {
    const f = fixture(t, { nativeUrl: 'seed' });
    const handlers = new Map(), rows = [];
    createBridge({ logger: row => rows.push(safeLine(row)), toolTimeoutMs: 5000,
      server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
      sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(),
      windows: f.registry, readInventory: f.readInventory,
      dia: { frontmostApp: async () => null, closeDiaWindow: f.deps.closeDiaWindow, ...(narrow ? { findDiaSeedWindows: narrowMirror(f, f.readInventory) } : {}) },
      cdp: { getBrowserTargets: f.targets, getWindowForTarget: f.deps.getWindowForTarget, createWindowTarget: f.deps.createWindowTarget, closeTarget: f.deps.closeTarget },
      tabs: { createMappedTab: (profile, url, options) => createMappedTab(profile, url, { ...options, wait: async () => {}, attempts: 3,
        create: async () => { if (failure === 'native profile tab create fails') throw Error('Unable to create tab in profile Alpha through Dia scripting: profile failed'); return { tabId: 'new-tab' }; },
        close: async () => {}, targets: async () => [], navigate: async () => assert.fail('must not navigate') }) }
    });
    const result = await handlers.get('dia_window_create')({ profileName: 'Alpha', url: 'about:blank' });
    assert.equal(result.isError, true);
    const event = rows.find(row => row.name === 'window.create');
    assert.equal(event.props.nativeLookup, narrow ? 'narrow' : 'full');
    assert.equal(event.props.matchMethod, 'exact_seed');
    const call = rows.find(row => row.name === 'tool.call');
    runs.push({ text: result.content[0].text.replace(/about:blank#dia-(?:agent-window|bridge)-[a-f0-9-]+/g, 'SEED'), tag: call.error?.tag, closed: f.closed, registry: f.registry.readRegistry().length });
  }
  assert.deepEqual(runs[1], runs[0]);
  assert.match(runs[0].text, failure === 'native profile tab create fails' ? /profile failed; agent window closed/ : /did not become unique.*agent window closed/);
  assert.deepEqual(runs[0].closed, ['agent', 'seed-target']);
});

// The seed's CDP window ID is recorded while the seed is live, so a close after
// the seed is gone can still tell the window's own targets from foreign ones.
const agentEntry = f => f.registry.readRegistry().find(row => !row.pending && row.windowId === 'agent');
const quietly = (deps, args) => logContext.run({ write: () => {} }, () => createAgentWindowFactory(deps)({ profileName: 'Alpha', ...args }));
const resolvePending = async (f, options = {}) => windows.resolvePendingWindows((await f.readInventory()).inventory, f.registry.readRegistry(), { targets: f.targets,
  getWindowForTarget: f.deps.getWindowForTarget, register: f.registry.registerWindow, unregisterPending: f.registry.unregisterPendingWindow, refreshRegistry: f.registry.readRegistry, ...options });

for (const [path, nativeUrl, narrow, seedReads] of [['narrow exact_seed', 'seed', true, 1], ['full exact_seed', 'seed', false, 1], ['cdp_window_id', 'about:blank', false, 1]]) test(`create records the seed's CDP window: ${path}`, async t => {
  const f = fixture(t, { nativeUrl });
  let reads = 0;
  const locate = f.deps.getWindowForTarget;
  const created = await quietly({ ...f.deps, ...(narrow ? { findSeedWindows: narrowMirror(f) } : {}),
    getWindowForTarget: async id => { if (id === 'seed-target') { reads++; assert.ok(f.seed, 'read while the seed is live'); } return locate(id); } });
  assert.equal(reads, seedReads, 'a match that already resolved the ID is not read again');
  assert.equal(agentEntry(f).cdpWindowId, 2);
  await created.closeSeed();
  f.registry.registerWindow('agent', { ...agentEntry(f), keepOpen: true });
  assert.equal(agentEntry(f).keepOpen, true); assert.equal(agentEntry(f).cdpWindowId, 2);
});

for (const [failure, getWindowForTarget] of [['throws', async () => { throw Error('CDP unavailable'); }], ['is absent', undefined],
  ['returns no window', async () => ({})], ['returns an invalid window', async () => ({ windowId: -1 })]]) test(`create succeeds without an anchor when the window lookup ${failure}`, async t => {
  const f = fixture(t, { nativeUrl: 'seed' });
  assert.equal((await quietly({ ...f.deps, getWindowForTarget })).windowId, 'agent');
  assert.equal(Object.hasOwn(agentEntry(f), 'cdpWindowId'), false);
});

test('a stalled window lookup is abandoned without healing Dia or failing the create', async t => {
  const f = fixture(t, { nativeUrl: 'seed' });
  let call;
  // Keeps the process alive: the abort timer itself does not.
  const alive = setInterval(() => {}, 1000); t.after(() => clearInterval(alive));
  const created = await quietly({ ...f.deps, seedLookupMs: 20, getWindowForTarget: () => { call = inventoryCall.getStore(); return new Promise(() => {}); } });
  assert.equal(created.windowId, 'agent');
  assert.equal(call.noAutoHeal, true); assert.equal(call.signal.aborted, true);
  assert.equal(Object.hasOwn(agentEntry(f), 'cdpWindowId'), false);
});

test('cancelling the call during the window lookup still cancels the create', async t => {
  const f = fixture(t, { nativeUrl: 'seed' }), controller = new AbortController();
  const running = inventoryCall.run({ signal: controller.signal }, () => quietly({ ...f.deps,
    getWindowForTarget: () => { controller.abort(Error('tool deadline')); return new Promise(() => {}); } }));
  await assert.rejects(running, /tool deadline/);
  assert.equal(agentEntry(f), undefined);
});

test('registry records keep only a valid cdpWindowId', t => {
  const f = fixture(t), seed = 'about:blank#dia-agent-window-valid';
  for (const cdpWindowId of [-1, 1.5, NaN, Infinity, '2', null, undefined]) {
    assert.equal(Object.hasOwn(f.registry.registerWindow('agent', { cdpWindowId }), 'cdpWindowId'), false);
    assert.equal(Object.hasOwn(f.registry.registerPendingWindow(seed, { cdpWindowId }), 'cdpWindowId'), false);
  }
  assert.equal(f.registry.registerWindow('agent', { cdpWindowId: 0 }).cdpWindowId, 0);
  for (const state of ['pending', 'closed', 'adopted']) assert.equal(f.registry.registerPendingWindow(seed, { cdpWindowId: 2, state }).cdpWindowId, 2);
});

for (const source of ['recorded while unresolved', 'proved by the recovery match']) test(`pending recovery keeps the anchor: ${source}`, async t => {
  const f = fixture(t, { hide: true });
  const recorded = source === 'recorded while unresolved';
  await assert.rejects(quietly({ ...f.deps, ...(recorded ? {} : { getWindowForTarget: undefined }) }), /pending/);
  assert.equal(f.registry.readRegistry()[0].cdpWindowId, recorded ? 2 : undefined);
  f.hide = false; f.nativeUrl = recorded ? 'seed' : '';
  await resolvePending(f);
  assert.equal(agentEntry(f).recoveredFromPending, true); assert.equal(agentEntry(f).cdpWindowId, 2);
  windows.claimRecoveredWindow('Alpha', (await f.readInventory()).inventory, { read: f.registry.readRegistry, register: f.registry.registerWindow });
  assert.equal(agentEntry(f).adopted, true); assert.equal(agentEntry(f).cdpWindowId, 2);
});

test('a recovery marker supplies the anchor its owner record lacks', async t => {
  const f = fixture(t, { hide: true });
  await assert.rejects(quietly(f.deps), /pending/);
  const [pending] = f.registry.readRegistry();
  f.registry.registerWindow('agent', { ...pending, cdpWindowId: undefined });
  f.hide = false; f.nativeUrl = 'seed';
  await resolvePending(f);
  assert.equal(agentEntry(f).cdpWindowId, 2, 'merged on read');
  f.registry.registerWindow('agent', { ...agentEntry(f), cdpWindowId: undefined });
  assert.equal(agentEntry(f).cdpWindowId, 2, 'merged on rewrite');
});

for (const nativeUrl of ['seed', 'about:blank']) test(`a seed that may sit in a preexisting window records no anchor: native URL ${nativeUrl}`, async t => {
  const f = fixture(t, { hide: true });
  f.deps.createWindowTarget = async seed => {
    f.seed = seed;
    f.inventory = [page('owner', 'https://owner.test/')];
    f.inventory[0].profiles[0].tabs.push({ id: 'seed-tab-in-owner-window', url: nativeUrl === 'seed' ? seed : nativeUrl });
    return { targetId: 'seed-target' };
  };
  await assert.rejects(quietly({ ...f.deps, getWindowForTarget: async () => ({ windowId: 1 }) }), /pending/);
  const [entry] = f.registry.readRegistry();
  assert.equal(entry.pending, true); assert.equal(Object.hasOwn(entry, 'cdpWindowId'), false);
});

// The native list shows neither a new window nor a new tab, so only CDP can
// tell whether the seed landed in a window the user already had.
for (const [scenario, windowIds, recorded] of [
  ['shares a baseline page\'s window', { 'owner-target': 1, 'seed-target': 1 }],
  ['baseline lookup throws', { 'seed-target': 2 }],
  ['baseline lookup is invalid', { 'owner-target': -1, 'seed-target': 2 }],
  ['baseline lookup stalls', { 'owner-target': 'stall', 'seed-target': 2 }],
  ['seed lookup is invalid', { 'owner-target': 1, 'seed-target': -1 }],
  ['shares the window of a page opened since', { 'owner-target': 1, 'seed-target': 3, later: 3 }],
  ['alone, beside a worker that has no window', { 'owner-target': 1, 'seed-target': 2 }, 2]
]) test(`an unresolved create records an anchor only for a seed proven alone: ${scenario}`, async t => {
  const f = fixture(t, { hide: true });
  const alive = setInterval(() => {}, 1000); t.after(() => clearInterval(alive));
  if (recorded) f.extraTargets = [{ type: 'service_worker', targetId: 'worker', url: 'https://owner.test/sw.js' }];
  const looked = [];
  await assert.rejects(quietly({ ...f.deps, seedLookupMs: scenario.endsWith('stalls') ? 20 : 2000,
    createWindowTarget: async seed => {
      if (windowIds.later) f.extraTargets = [{ type: 'page', targetId: 'later', url: 'https://later.test/' }];
      return f.deps.createWindowTarget(seed);
    },
    getWindowForTarget: async id => {
      looked.push(id);
      if (windowIds[id] === 'stall') return new Promise(() => {});
      if (windowIds[id] === undefined) throw Error('No window for target');
      return { windowId: windowIds[id] };
    } }), /diagnosis=target_without_native_window.*pending/);
  assert.ok(looked.includes('seed-target') && looked.includes('owner-target')); assert.ok(!looked.includes('worker'));
  const [entry] = f.registry.readRegistry();
  assert.equal(entry.pending, true); assert.equal(entry.cdpWindowId, recorded);
  assert.equal(Object.hasOwn(entry, 'cdpWindowId'), recorded !== undefined);
});

for (const recorded of [undefined, 5]) test(`expiry of a dead pending record keeps its anchor: recorded=${recorded}`, async t => {
  const f = fixture(t, { hide: true });
  await assert.rejects(quietly({ ...f.deps, getWindowForTarget: undefined }), /pending/);
  const [pending] = f.registry.readRegistry();
  f.registry.registerPendingWindow(pending.seed, { ...pending, pid: 99999999, cdpWindowId: recorded });
  f.hide = false; f.nativeUrl = '';
  const pruned = await windows.expireDeadPendingWindows({ windows: (await f.readInventory()).inventory, registry: f.registry.readRegistry(), targets: f.targets,
    getWindowForTarget: f.deps.getWindowForTarget, alive: () => false, now: Date.now() + 3_600_000, refreshRegistry: f.registry.readRegistry,
    registerIfAbsent: (id, entry) => f.registry.registerWindow(id, { ...entry, exclusive: true }), unregisterPending: f.registry.unregisterPendingWindow,
    retain: () => assert.fail('nothing conflicts'), onFailure: error => { throw error; } });
  assert.equal(pruned, 1); assert.equal(agentEntry(f).cdpWindowId, recorded ?? 2);
});

test('a window whose cleanup failed after creation keeps its anchor', async t => {
  const f = fixture(t, { nativeUrl: 'seed' });
  const created = await quietly({ ...f.deps, closeDiaWindow: async () => { throw Error('native close failed'); },
    // The seed closes but another tab keeps the window, so cleanup re-registers ownership.
    closeTarget: async id => { f.inventory.push(page('agent', 'https://kept.test/')); return f.deps.closeTarget(id); } });
  await assert.rejects(created.creation.close(), /ownership retained/);
  assert.equal(agentEntry(f).recoveredFromPending, true); assert.equal(agentEntry(f).cdpWindowId, 2);
});

// What a snapshot from before the close would still show of a window.
const fromOlderSnapshot = (f, id, closed) => windows.classifyWindows([page(id, 'about:blank')], f.registry.readRegistry(), { closedWindows: closed.active() })[0].owner;
for (const [name, closeDiaWindow, recorded] of [
  ['closes the window', undefined, true],
  ['closes the window by its seed after the native close failed', async () => { throw Error('native close failed'); }, true],
  ['leaves the window listed', async id => ({ windowId: id, closed: true, confirmedAbsent: false }), false],
  ['fails', async () => { throw Error('native close failed'); }, false]
]) test(`a failed create whose cleanup ${name} ${recorded ? 'records it as closed first' : 'records nothing'}`, async t => {
  const f = fixture(t, { nativeUrl: 'seed' }), closed = windows.createClosedWindows(), order = [];
  const created = await quietly({ ...f.deps, ...(closeDiaWindow ? { closeDiaWindow } : {}), ...(name === 'fails' ? { closeTarget: async () => ({ success: false }) } : {}),
    recordClosed: entry => { order.push(`record ${entry.windowId}`); closed.record(entry); },
    unregisterWindow: id => { order.push(`unregister ${id}`); f.registry.unregisterWindow(id); } });
  if (name === 'fails') await assert.rejects(created.creation.close()); else await created.creation.close();
  assert.deepEqual(order, recorded ? ['record agent', 'unregister agent'] : []);
  assert.equal(fromOlderSnapshot(f, 'agent', closed), 'this_session'); assert.equal(Boolean(agentEntry(f)), !recorded);
});

for (const closeFails of [false, true]) test(`pending recovery ${closeFails ? 'that cannot confirm the close records nothing' : 'records the empty window it closed'}`, async t => {
  const f = goneFixture(t, { closeFails }), closed = windows.createClosedWindows();
  const running = quietly({ ...f.deps, recordClosed: entry => closed.record(entry) });
  if (closeFails) await assert.rejects(running, /cleanup not confirmed/); else await running;
  assert.deepEqual([...closed.active().keys()], closeFails ? [] : ['agent-1']);
  if (!closeFails) assert.equal(fromOlderSnapshot(f, 'agent-1', closed), 'this_session');
});

for (const path of ['failed create', 'pending recovery', 'late cleanup']) test(`the bridge never shows a window closed by ${path} as the user's`, async t => {
  const f = fixture(t, { nativeUrl: 'seed' }), handlers = new Map(), id = path === 'failed create' ? 'agent' : 'empty';
  const bridge = createBridge({ sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(), logger: () => {},
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, windows: f.registry, readInventory: f.readInventory,
    dia: { frontmostApp: async () => null, closeDiaWindow: async window => { await f.deps.closeDiaWindow(window); f.inventory = f.inventory.filter(row => row.id !== window); } },
    cdp: { getBrowserTargets: f.targets, getWindowForTarget: f.deps.getWindowForTarget, createWindowTarget: f.deps.createWindowTarget, closeTarget: f.deps.closeTarget, closeTargetViaBrowser: f.deps.closeTarget },
    tabs: { createMappedTab: async () => { throw Error('no profile tab'); } } });
  t.after(() => bridge.stopSweeps());
  if (path === 'failed create') assert.match((await handlers.get('dia_window_create')({ profileName: 'Alpha', url: 'about:blank' })).content[0].text, /no profile tab; agent window closed/);
  else {
    // Late cleanup: an earlier close timed out here, and Dia has carried it out since.
    const late = path === 'late cleanup';
    if (!late) f.inventory.push({ id, profiles: [{ name: 'Alpha', tabs: [] }] });
    f.registry.registerPendingWindow('about:blank#dia-agent-window-recovery-call', { profileName: 'Alpha', seedTargetId: 'dead-target', beforeWindowIds: ['owner'],
      beforeTabIds: ['owner-tab'], beforeTabsByWindow: [{ id: 'owner', tabIds: ['owner-tab'] }], beforeTargetIds: ['owner-target'], ...(late ? { closing: true, windowId: id } : {}) });
    const result = JSON.parse((await handlers.get('dia_window_close')({ windowId: 'pending-recovery-call', force: false })).content[0].text);
    assert.deepEqual([result.state, result.reason], ['closed', late ? 'late_cleanup_confirmed' : 'empty_seed_gone_closed']);
  }
  assert.equal(f.closed.includes(id), path !== 'late cleanup'); assert.equal(f.registry.readRegistry().length, 0);
  // Listed first, as an older snapshot would still have it.
  f.seed = null; f.inventory = [page(id, 'about:blank'), page('owner', 'https://owner.test/')];
  const listed = JSON.parse((await handlers.get('dia_windows')({ detail: 'full' })).content[0].text);
  assert.equal(listed.windows.find(row => row.id === id).owner, 'this_session'); assert.equal(listed.mainWindowId, 'owner');
});

const scriptlessClose = async (f, created) => {
  await created.closeSeed(); f.closed.length = 0;
  f.extraTargets = [{ type: 'page', targetId: 'own', url: 'https://own.test/' }, { type: 'page', targetId: 'foreign', url: 'https://foreign.test/' }];
  const entry = { ...agentEntry(f), lifecycleTargets: [{ tabId: 'own-tab', targetId: 'own' }] }, skipped = [];
  const result = await closeWindowTargets(entry, { bindings: new Map(), targets: async () => (await f.targets()).filter(row => !f.closed.includes(row.targetId)),
    getWindowForTarget: async id => ({ windowId: id === 'owner-target' ? 1 : 2 }), closeTarget: f.deps.closeTarget, assertOwner() {}, onUnproven: row => skipped.push(row) });
  assert.deepEqual(f.closed, ['own']);
  assert.equal(result.closedTargets, 1); assert.equal(result.selectedTargets, 1);
  assert.deepEqual(skipped.map(row => [row.targetId, row.reason]), [['foreign', 'target_unproven']]);
};
test('after the seed is closed, a scriptless close removes only the window\'s proven tab', async t => {
  const f = fixture(t, { nativeUrl: 'seed' });
  await scriptlessClose(f, await quietly(f.deps));
});

// Another call's listing can promote the pending record by its exact seed URL,
// which proves no CDP window, before this create claims it.
for (const during of ['the native poll', 'the seed lookup']) test(`a peer promotion during ${during} keeps the anchor this create resolved`, async t => {
  const f = fixture(t, { nativeUrl: 'seed' });
  let promoted;
  const promote = async () => {
    if (promoted) return;
    await resolvePending(f);
    promoted = agentEntry(f);
  };
  const created = await quietly({ ...f.deps,
    readInventory: async options => { const state = await f.deps.readInventory(options); if (f.seed && during === 'the native poll') await promote(); return state; },
    getWindowForTarget: async id => { if (id === 'seed-target') await promote(); return f.deps.getWindowForTarget(id); } });
  assert.equal(promoted.recoveredFromPending, true); assert.equal(promoted.cdpWindowId, undefined);
  assert.equal(created.adopted, true); assert.equal(agentEntry(f).adopted, true); assert.equal(agentEntry(f).cdpWindowId, 2);
  assert.equal(f.registry.readRegistry().some(row => row.pending), false);
  await scriptlessClose(f, created);
});

test('an anchor a peer already recorded outranks the one this create resolved', async t => {
  const f = fixture(t, { nativeUrl: 'seed' });
  const created = await quietly({ ...f.deps, getWindowForTarget: async id => {
    await resolvePending(f);
    f.registry.registerWindow('agent', { ...agentEntry(f), cdpWindowId: 7 });
    return f.deps.getWindowForTarget(id);
  } });
  assert.equal(created.adopted, true); assert.equal(agentEntry(f).cdpWindowId, 7);
});

// #94 R2: the focus guard's settle starts when the native profile tab create
// returns; the same 250 ms settle, after-read and single restore follow.
function focusBridge(t, { failure, hook = true, focusTab, sweep = isolatedSweep(), focusVia, otherProcess } = {}) {
  const f = fixture(t, { nativeUrl: 'seed' });
  const handlers = new Map(), order = [];
  let restoredSignal, afterReadSignal, releaseFocus;
  f.restoredOnce = new Promise(resolve => restoredSignal = resolve);
  const afterRead = new Promise(resolve => afterReadSignal = resolve);
  const focusGate = new Promise(resolve => releaseFocus = resolve);
  f.reads = 0; f.restored = 0;
  createBridge({ logger: () => {}, toolTimeoutMs: 10_000,
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    sweepOptions: sweep, lifecycleOptions: isolatedLifecycle(),
    windows: f.registry, readInventory: f.readInventory,
    dia: { frontmostApp: async () => {
      f.reads++; order.push(`read${f.reads}`);
      if (f.reads === 2) afterReadSignal();
      return f.reads === 1 ? { name: failure === 'dia was frontmost' ? 'Dia' : 'Editor', bundleId: failure === 'dia was frontmost' ? 'company.thebrowser.dia' : 'com.example.editor', pid: 1 }
        : { name: 'Dia', bundleId: 'company.thebrowser.dia', pid: 2 };
    }, activateApp: async pid => { assert.equal(pid, 1); f.restored++; order.push('restore'); restoredSignal(); },
    focusDiaTab: async tabId => {
      order.push('focusStart');
      if (focusTab === 'in flight') await focusGate;
      order.push('focusDone');
      return { tabId, profile: 'Alpha', windowId: 'owner', focused: true };
    },
    closeDiaWindow: async id => { order.push(`closeWindow:${id}`); return f.deps.closeDiaWindow(id); } },
    cdp: { getBrowserTargets: f.targets, getWindowForTarget: f.deps.getWindowForTarget, createWindowTarget: f.deps.createWindowTarget,
      closeTarget: async id => { order.push(`closeTarget:${id}`); return f.deps.closeTarget(id); } },
    tabs: { createMappedTab: (profile, url, options) => {
      let seed;
      return createMappedTab(profile, url, { ...options, ...(hook ? {} : { onNativeCreated: undefined }), wait: async () => {}, attempts: 3, close: async () => {},
        create: async (_profile, value) => {
          seed = value; order.push('nativeCreate');
          if (failure === 'native create fails') throw Error('profile failed');
          return { tabId: 'new-tab' };
        },
        targets: async () => failure === 'profile target never unique' ? [] : [{ targetId: 'new-target', url: seed, type: 'page' }],
        navigate: async () => {
          order.push('navigate');
          if (focusTab === 'during create') {
            // A dia_tab_focus that returns between the native create and the after-read,
            // in this bridge or (focusVia) another bridge of the same process.
            await (focusVia || f).focus();
            await afterRead;
            await new Promise(resolve => setImmediate(resolve));
            order.push('navigated');
            return {};
          }
          if (focusTab === 'other process') {
            // Another live process's focus: only its marker file in the shared dir tells.
            const other = createFocusIntent({ dir: sweep.dir, pid: process.ppid });
            if (otherProcess === 'in flight') f.focusing = other.run(() => focusGate);
            else await other.run(async () => ({ focused: true }));
            await afterRead;
            await new Promise(resolve => setImmediate(resolve));
            releaseFocus();
            order.push('navigated');
            return {};
          }
          if (focusTab === 'in flight') {
            f.focusing = (focusVia || f).focus();
            await afterRead;
            await new Promise(resolve => setImmediate(resolve));
            releaseFocus();
            order.push('navigated');
            return {};
          }
          // With the settle started at the native create, the restore lands while
          // navigation is still running; without it this waits out the cap.
          await Promise.race([f.restoredOnce, new Promise(resolve => setTimeout(resolve, hook ? 2000 : 0))]);
          order.push('navigated');
          if (failure === 'navigation fails') return { errorText: 'net::ERR_NAME_NOT_RESOLVED' };
          return {};
        },
        checkNavigation: async () => ({ coverage: 'known' })
      });
    } }
  });
  f.order = order;
  f.call = () => handlers.get('dia_window_create')({ profileName: 'Alpha', url: 'https://example.test/' });
  f.focus = () => handlers.get('dia_tab_focus')({ tabId: 'owner-tab' });
  return f;
}

test('focus guard settle starts at the native create and restores once while navigation runs', async t => {
  const f = focusBridge(t);
  const result = await f.call();
  assert.ok(!result.isError, JSON.stringify(result));
  assert.equal(JSON.parse(result.content[0].text).focusRestored, true);
  assert.equal(f.restored, 1);
  assert.equal(f.reads, 2);
  assert.ok(f.order.indexOf('restore') < f.order.indexOf('navigated'), f.order.join(' > '));
  assert.ok(f.order.indexOf('nativeCreate') < f.order.indexOf('read2'), f.order.join(' > '));
});

// Review 1 #7: a dia_tab_focus that overlaps a create's guard put Dia in front on
// purpose, so the guard's after-check must not hand focus back to the old app.
for (const focusTab of ['during create', 'in flight']) test(`focus guard leaves an intentional dia_tab_focus in front: ${focusTab}`, async t => {
  const f = focusBridge(t, { focusTab });
  const result = await f.call();
  assert.ok(!result.isError, JSON.stringify(result));
  assert.equal(JSON.parse(result.content[0].text).focusRestored, false);
  assert.equal(f.restored, 0, f.order.join(' > '));
  assert.equal(f.reads, 2, 'the after-read still runs');
  if (f.focusing) assert.ok(!(await f.focusing).isError);
  assert.ok(f.order.indexOf('focusStart') < f.order.indexOf('read2'), f.order.join(' > '));
});

// Review 1 P2-1: which app is in front is machine-wide, so a focus in another
// bridge of this process, or in another process, must count as well.
for (const focusTab of ['during create', 'in flight']) test(`a dia_tab_focus in another bridge sharing the state dir keeps Dia in front: ${focusTab}`, async t => {
  const sweep = isolatedSweep();
  const a = focusBridge(t, { sweep });
  const b = focusBridge(t, { sweep, focusTab, focusVia: a });
  const result = await b.call();
  assert.ok(!result.isError, JSON.stringify(result));
  assert.equal(JSON.parse(result.content[0].text).focusRestored, false);
  assert.equal(b.restored, 0, b.order.join(' > '));
  assert.equal(b.reads, 2);
  if (b.focusing) assert.ok(!(await b.focusing).isError);
  assert.ok(a.order.includes('focusDone'), 'bridge A ran the focus');
});

for (const otherProcess of ['returned', 'in flight']) test(`a focus in another live process keeps Dia in front through its marker file: ${otherProcess}`, async t => {
  const f = focusBridge(t, { focusTab: 'other process', otherProcess });
  const result = await f.call();
  assert.ok(!result.isError, JSON.stringify(result));
  assert.equal(JSON.parse(result.content[0].text).focusRestored, false);
  assert.equal(f.restored, 0, f.order.join(' > '));
  if (f.focusing) await f.focusing;
});

test('a focus in a bridge with its own state dir does not stop another bridge restoring a steal', async t => {
  const a = focusBridge(t);
  const b = focusBridge(t, { focusTab: 'during create', focusVia: a });
  const result = await b.call();
  assert.ok(!result.isError, JSON.stringify(result));
  assert.equal(JSON.parse(result.content[0].text).focusRestored, true);
  assert.equal(b.restored, 1);
});

test('a dia_tab_focus that returned before the create started does not stop the guard restoring a steal', async t => {
  const f = focusBridge(t);
  assert.ok(!(await f.focus()).isError);
  await new Promise(resolve => setTimeout(resolve, 5));
  const result = await f.call();
  assert.ok(!result.isError, JSON.stringify(result));
  assert.equal(JSON.parse(result.content[0].text).focusRestored, true);
  assert.equal(f.restored, 1);
});

test('a caller that never reports the native create still gets the guard after it returns', async t => {
  const f = focusBridge(t, { hook: false });
  const result = await f.call();
  assert.ok(!result.isError, JSON.stringify(result));
  assert.equal(f.restored, 1);
  assert.equal(f.reads, 2);
  assert.ok(f.order.indexOf('restore') > f.order.indexOf('navigated'), f.order.join(' > '));
});

for (const [failure, expected] of [
  ['profile target never unique', { restored: 1, reads: 2, message: /did not become unique.*agent window closed/ }],
  ['navigation fails', { restored: 1, reads: 2, message: /navigation failed: net::ERR_NAME_NOT_RESOLVED.*kept open/ }],
  ['native create fails', { restored: 0, reads: 1, message: /profile failed; agent window closed/ }],
  ['dia was frontmost', { restored: 0, reads: 1, ok: true }]
]) test(`focus guard on a create that fails after the guard could start: ${failure}`, async t => {
  const f = focusBridge(t, { failure });
  const result = await f.call();
  assert.equal(Boolean(result.isError), !expected.ok, JSON.stringify(result));
  if (expected.message) assert.match(result.content[0].text, expected.message);
  assert.equal(f.restored, expected.restored, `restored exactly ${expected.restored}: ${f.order.join(' > ')}`);
  assert.equal(f.reads, expected.reads);
  // Nothing runs after the tool returns: no late restore can happen.
  const settled = [...f.order];
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(f.order, settled);
});
