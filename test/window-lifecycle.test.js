import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, openSync, fstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWindowLifecycle, idleMs } from '../src/window-lifecycle.js';
import { registerWindow, registerPendingWindow, readRegistry, updateWindowLifecycle, unregisterWindow, classifyWindows, sweepAgentWindows } from '../src/windows.js';
import { acquireKernelGuard, createWindowSweeper } from '../src/window-sweep.js';
import { inventoryCall } from '../src/inventory-context.js';
import { createInventoryReader } from '../src/inventory.js';
import { createBridge } from '../src/server.js';
import { safeLine } from '../src/toollog.js';
import { createHash } from 'node:crypto';

test('next admitted tick verifies both page and iframe CPU once without page commands', async t => {
  const f = fixture(t);
  const targets = [{ targetId: 'target', type: 'page', url: 'https://fixture.test/', parentId: null },
    { targetId: 'child', type: 'iframe', url: 'https://child.test/', parentId: 'target' }];
  const processes = [{ id: 10, type: 'renderer', cpuTime: 1, startTime: 123 }, { id: 11, type: 'renderer', cpuTime: 4, startTime: 456 }];
  let samples = 0;
  f.manager = f.make({ captureProcesses: async () => ({ at: f.at, targets: targets.map(({ url, ...rest }) => ({ ...rest,
    urlHash: createHash('sha256').update(url).digest('hex') })), processes }),
    processSample: async () => { samples++; return { at: f.at, targets, processes: processes.map(row => ({ ...row, cpuTime: row.cpuTime + .7 })) }; } });
  await f.freeze();
  f.calls.length = 0; f.at += 60000;
  await f.freeze();
  assert.equal(f.calls.length, 0, 'verification opened a page session');
  const event = f.logs.find(row => row.name === 'window.freeze_verify');
  assert.equal(event.ids.windowId, 'agent');
  assert.equal(event.props.owner, 'this_session'); assert.equal(event.props.keepOpen, false);
  assert.equal(event.props.host, 'fixture.test'); assert.equal(event.props.frozenForSec, 60);
  assert.deepEqual(event.props.rendererPids, [10, 11]);
  assert.ok(Math.abs(event.props.cpuSecDelta - 1.4) < 1e-9);
  assert.ok(event.props.cpuPct > 2); assert.equal(event.props.ineffective, true);
  await f.freeze(); assert.equal(samples, 1);
  assert.equal(f.logs.filter(row => row.name === 'window.freeze_verify').length, 1);
  await f.touch(); assert.equal(f.read()[0].frozen, null);
});

test('legacy freezes and unavailable process mapping produce one unavailable event', async t => {
  const f = fixture(t); await f.freeze(); f.at += 60000;
  f.update(f.read()[0], { frozen: { ...f.read()[0].frozen, verification: { reason: 'frame_pid_mapping_missing' } } });
  await f.freeze();
  assert.deepEqual(f.logs.find(row => row.name === 'window.freeze_verify').props.verify, 'unavailable');
  assert.equal(f.logs.find(row => row.name === 'window.freeze_verify').props.reason, 'frame_pid_mapping_missing');
  await f.freeze(); assert.equal(f.logs.filter(row => row.name === 'window.freeze_verify').length, 1);
});

test('verification sampling failure is unavailable and leaves a frozen page frozen', async t => {
  const f = fixture(t); f.manager = f.make({ captureProcesses: async () => ({ at: f.at, processes: [{ id: 10 }], targets: [] }),
    processSample: async () => { throw Error('PRIVATE'); } });
  await f.freeze(); f.calls.length = 0; f.at += 60000; await f.freeze();
  assert.equal(f.calls.length, 0); assert.ok(f.read()[0].frozen);
  assert.equal(f.logs.find(row => row.name === 'window.freeze_verify').props.reason, 'process_snapshot_unavailable');
});

for (const failure of ['cancelled_sample', 'leader_lost', 'log_error', 'update_error']) test(`verification ${failure} never rolls back or disables an existing freeze`, async t => {
  const f = fixture(t), controller = new AbortController();
  const target = { type: 'page', targetId: 'target', url: 'https://fixture.test/', parentId: null };
  const processes = [{ id: 10, type: 'renderer', cpuTime: 1, startTime: 123 }];
  let fail = true, sampled = false;
  f.manager = f.make({
    captureProcesses: async () => ({ at: f.at, processes, targets: [{ ...target,
      urlHash: createHash('sha256').update(target.url).digest('hex') }] }),
    processSample: async () => {
      sampled = true;
      if (fail && failure === 'cancelled_sample') { controller.abort(Error('cancelled')); throw controller.signal.reason; }
      return { at: f.at, targets: [target], processes };
    },
    log: (name, value) => { if (fail && failure === 'log_error' && name === 'window.freeze_verify') throw Error('log failed'); f.options.log(name, value); },
    update: (entry, patch) => { if (fail && failure === 'update_error' && patch.frozen?.verifiedAt) throw Error('update failed'); return f.update(entry, patch); }
  });
  await f.freeze(); f.at += 60000; f.calls.length = 0;
  const frozen = f.read()[0].frozen;
  await inventoryCall.run({ signal: controller.signal }, () => f.manager.freeze({ windows: f.inventory,
    assertLeader() { controller.signal.throwIfAborted(); if (fail && sampled && failure === 'leader_lost') throw Error('leader lost'); } }));
  assert.equal(f.calls.length, 0); assert.deepEqual(f.read()[0].frozen, frozen);
  assert.equal(f.logs.filter(row => row.name === 'window.unfreeze').length, 0);
  fail = false; await f.freeze();
  assert.ok(f.read()[0].frozen.verifiedAt, 'failed verification disabled subsequent checks');
});

test('verification never samples or logs user and unknown windows', async t => {
  for (const owner of ['user', 'unknown']) {
    const f = fixture(t); await f.freeze(); f.at += 60000;
    let samples = 0;
    f.manager = f.make({ classify: windows => windows.map(window => ({ ...window, owner })),
      processSample: async () => { samples++; throw Error('must not run'); } });
    f.calls.length = 0; await f.freeze();
    assert.equal(samples, 0); assert.equal(f.calls.length, 0);
    assert.equal(f.logs.filter(row => row.name === 'window.freeze_verify').length, 0);
  }
});

test('freeze verification threshold accepts zero and defaults invalid configuration', async t => {
  for (const [verifyPct, ineffective] of [['0', true], ['1', true], ['2', false], ['', false], ['bad', false], ['-1', false], ['Infinity', false]]) {
    const f = fixture(t);
    const target = { type: 'page', targetId: 'target', url: 'https://fixture.test/', parentId: null };
    const processes = [{ id: 10, type: 'renderer', cpuTime: 0, startTime: 123 }];
    f.manager = f.make({ verifyPct, captureProcesses: async () => ({ at: f.at, processes, targets: [{ ...target,
      urlHash: createHash('sha256').update(target.url).digest('hex') }] }),
      processSample: async () => ({ at: f.at, targets: [target], processes: [{ ...processes[0], cpuTime: 1 }] }) });
    await f.freeze(); f.at += 60000; await f.freeze();
    assert.equal(f.logs.find(row => row.name === 'window.freeze_verify').props.ineffective, ineffective, String(verifyPct));
  }
});

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-lifecycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = { dir, at: 1_800_000, calls: [], logs: [], frozen: new Set(), visible: 'visible', bounds: { left: 20, top: 30, width: 1000, height: 800, windowState: 'maximized' } };
  f.original = { ...f.bounds };
  f.window = { id: 'agent', activeTabId: 'tab', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: 'tab', url: 'https://fixture.test/' }] }] };
  f.page = { type: 'page', targetId: 'target', browserContextId: 'context', url: 'https://fixture.test/' };
  f.pages = [f.page];
  f.inventory = [f.window];
  f.entry = registerWindow('agent', { pid: process.pid, createdAt: new Date(0).toISOString(), profileName: 'Alpha', dir, ...options });
  f.read = () => readRegistry(dir);
  f.update = (entry, patch) => updateWindowLifecycle(entry, patch, dir);
  f.update(f.entry, { lifecycleVersion: 1, lastUsedAt: 0, lifecycleTargets: [{ tabId: 'tab', targetId: 'target' }] });
  f.callTarget = async (page, method, params) => {
    f.calls.push({ target: page.targetId, method, params });
    f.fail?.(method, params, page);
    if (method === 'Page.setWebLifecycleState') {
      if (params.state === 'frozen') { f.visible = 'hidden'; f.frozen.add(page.targetId); }
      else f.frozen.delete(page.targetId);
      return {};
    }
    if (method === 'Runtime.evaluate' && params.expression === '1') return { result: { value: f.frozen.has(page.targetId) ? 0 : 1 } };
    if (method === 'Runtime.evaluate') return { result: { value: f.frozen.has(page.targetId) ? 'hidden' : f.visible } };
    if (method === 'Browser.getWindowBounds') return { bounds: { ...f.bounds } };
    if (method === 'Browser.setWindowBounds') {
      Object.assign(f.bounds, params.bounds);
      if (!f.staysHidden && f.bounds.width === f.original.width + 1) f.visible = 'visible';
      return {};
    }
    assert.fail('Unexpected lifecycle method ' + method);
  };
  f.bindings = new Map();
  f.options = { bindings: f.bindings, dir, now: () => f.at, read: f.read, update: f.update, targets: async () => f.pages,
    classify: (windows, registry) => classifyWindows(windows, registry, { alive: pid => pid === process.pid, now: f.at }),
    callBrowser: async (method, params) => {
      f.browserCalls ||= []; f.browserCalls.push({ method, params });
      if (method === 'Target.getTargetInfo') return { targetInfo: { type: 'page', attached: true, url: 'https://fixture.test/private?q=secret' } };
      if (method === 'Target.activateTarget') return {};
      assert.fail(method);
    },
    breakTargetHang: async () => {}, targetList: async () => f.pages,
    acquire: async () => openSync('/dev/null', 'r'), callTarget: f.callTarget,
    getWindowForTarget: async target => { f.lookup?.(target); return { windowId: target === 'user-target' || f.moved === target ? 22 : 11, bounds: { ...f.bounds } }; },
    log: (name, value) => f.logs.push({ name, ...value }) };
  f.make = options => createWindowLifecycle({ ...f.options, ...options });
  f.manager = f.make();
  f.freeze = () => f.manager.freeze({ windows: f.inventory, assertLeader() {} });
  f.touch = (reference = { tabId: 'tab', targetId: 'target' }) => f.manager.touch({ ...f.window, owner: 'this_session' }, reference);
  return f;
}

test('idle clock handles missing, invalid, ISO, exact-boundary and future timestamps', async t => {
  for (const [entry, expected] of [[{ createdAt: new Date(0).toISOString() }, 600000], [{ lastUsedAt: 0 }, 600000], [{ lastUsedAt: 600001 }, 0], [{ createdAt: 'invalid' }, null]]) {
    assert.equal(idleMs(entry, 600000), expected);
  }
  const f = fixture(t); f.at = 599999; await f.freeze(); assert.equal(f.calls.length, 0);
  f.at++; await f.freeze(); assert.equal(f.read()[0].frozen.at, f.at);
});

test('freeze covers proven page targets in the window, never a sibling user window', async t => {
  const f = fixture(t);
  f.bindings.set('tab2', { windowId: 'agent', targetId: 'target2' });
  f.pages.push({ ...f.page, targetId: 'target2' }, { ...f.page, targetId: 'user-target' });
  await f.freeze();
  assert.deepEqual(f.calls.map(call => [call.target, call.params.state]), [['target', 'frozen'], ['target2', 'frozen']]);
  assert.equal(f.logs[0].props.targetCount, 2);
  await f.touch();
  assert.deepEqual([...new Set(f.calls.filter(call => call.params.state === 'active').map(call => call.target))], ['target', 'target2']);
  assert.equal(f.read()[0].frozen, null); assert.equal(f.visible, 'visible'); assert.deepEqual(f.bounds, f.original);
});

for (const failure of ['lookup', 'active', 'moved', 'closed', 'anchor-lookup', 'anchor-moved', 'anchor-closed']) test(`target recovery retains every live frozen target: ${failure}`, async t => {
  const f = fixture(t);
  f.bindings.set('tab2', { windowId: 'agent', targetId: 'target2' });
  f.pages.push({ ...f.page, targetId: 'target2', url: 'https://second.test/' });
  await f.freeze();
  assert.deepEqual([...f.frozen], ['target', 'target2']);
  f.calls.length = 0;
  if (failure === 'lookup') f.lookup = id => { if (id === 'target2') throw Error('lookup unavailable'); };
  if (failure === 'active') f.fail = (method, params, page) => { if (method === 'Page.setWebLifecycleState' && params.state === 'active' && page.targetId === 'target2') throw Error('active failed'); };
  if (failure === 'moved') f.moved = 'target2';
  if (failure === 'closed') f.pages.pop();
  if (failure === 'anchor-lookup') f.lookup = id => { if (id === 'target') throw Error('anchor lookup unavailable'); };
  if (failure === 'anchor-moved') f.moved = 'target';
  if (failure === 'anchor-closed') f.pages.shift();
  await f.touch(failure === 'anchor-closed' ? undefined : { tabId: 'tab', targetId: 'target' });
  if (failure === 'closed' || failure === 'anchor-closed') {
    assert.equal(f.read()[0].frozen, null);
    assert.equal(f.logs.at(-1).ok, true);
    return;
  }
  assert.ok(f.read()[0].frozen, 'unrecovered sibling must retain the window retry mark');
  assert.equal(f.logs.at(-1).ok, false);
  assert.ok(f.frozen.has('target2'));
  if (failure === 'moved') assert.ok(!f.calls.some(call => call.target === 'target2'), 'a moved target in another window must not be touched');
  if (failure === 'anchor-moved') assert.equal(f.calls.length, 0, 'a moved anchor must not resize its destination');
  f.lookup = undefined; f.fail = undefined; f.moved = undefined;
  f.manager = f.make();
  await f.touch();
  assert.deepEqual([...f.frozen], []);
  assert.equal(f.read()[0].frozen, null);
  assert.equal(f.logs.at(-1).ok, true);
});

for (const proof of ['lifecycle', 'frozen-set', 'binding']) for (const selector of ['target-only', 'tab-and-target']) {
  test(`duplicate URL call wakes the proven agent window: ${proof}, ${selector}`, async t => {
    const f = fixture(t), handlers = new Map(), bindings = new Map();
    f.window.profiles[0].tabs.push({ id: 'tab2', url: 'https://second.test/' });
    f.bindings.set('tab2', { windowId: 'agent', targetId: 'target2' });
    f.pages.push({ ...f.page, targetId: 'target2', url: 'https://second.test/' });
    await f.freeze();
    const user = { id: 'user', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: 'user-tab', url: f.page.url }] }] };
    f.inventory.push(user);
    f.pages.push({ ...f.page, targetId: 'user-target' });
    if (proof === 'frozen-set') f.update(f.entry, { lifecycleTargets: [{ tabId: 'tab2', targetId: 'target2' }] });
    if (proof === 'binding') {
      f.update(f.entry, { frozen: { at: f.at }, lifecycleTargets: [{ tabId: 'tab2', targetId: 'target2' }] });
      bindings.set('tab', { tabId: 'tab', targetId: 'target', windowId: 'agent', profileName: 'Alpha', browserContextId: 'context' });
    }
    const bridge = createBridge({ server: { tool: (name, _d, _s, fn) => handlers.set(name, fn) }, logger() {},
      readInventory: async () => ({ inventory: f.inventory }), sweepOptions: { dir: f.dir }, lifecycleOptions: f.options,
      windows: { readRegistry: f.read }, tabs: { tabBindings: bindings },
      cdp: { getBrowserTargets: async () => f.pages, getWindowForTarget: f.options.getWindowForTarget, callTarget: f.callTarget,
        evaluateTarget: async page => { assert.equal(f.frozen.has(page.targetId), false, 'action ran on a frozen target'); return { result: { value: 1 } }; } } });
    f.calls.length = 0;
    const result = await handlers.get('dia_evaluate')({ profileName: 'Alpha', targetId: 'target', expression: '1', ...(selector === 'tab-and-target' ? { tabId: 'tab' } : {}) });
    assert.equal(result.isError, undefined, result.content[0].text);
    assert.equal(f.read()[0].frozen, null);
    assert.ok(f.calls.some(call => call.target === 'target' && call.params?.state === 'active'));
    assert.ok(!f.calls.some(call => call.target === 'user-target'));
    await bridge.stopSweeps();
  });
}

for (const state of ['minimized', 'fullscreen']) test(`${state} windows are never frozen`, async t => {
  const f = fixture(t); f.bounds.windowState = state;
  await f.freeze(); assert.equal(f.calls.length, 0); assert.equal(f.read()[0].frozen, undefined);
});

test('non-leader never sends a freeze', async t => {
  const f = fixture(t);
  await f.manager.freeze({ windows: f.inventory, assertLeader: () => { throw Error('not leader'); } });
  assert.equal(f.calls.length, 0);
});

test('user, unknown, closing and unupgraded live owners are never frozen or resized', async t => {
  for (const kind of ['user', 'unknown', 'closing', 'old']) {
    const f = fixture(t);
    if (kind === 'user') unregisterWindow('agent', f.dir);
    if (kind === 'unknown') { unregisterWindow('agent', f.dir); registerPendingWindow('about:blank#dia-agent-window-12345678', { dir: f.dir, pid: 999, beforeWindowIds: [], profileName: 'Alpha' }); }
    if (kind === 'closing') registerWindow('agent', { ...f.entry, closing: true, dir: f.dir });
    if (kind === 'old') f.update(f.entry, { lifecycleVersion: 0 });
    await f.freeze(); assert.equal(f.calls.length, 0, kind);
  }
});

test('a keep-open orphan without lifecycle metadata can be mapped by an exclusive native URL', async t => {
  const f = fixture(t, { pid: 999, keepOpen: true });
  f.update(f.entry, { lifecycleTargets: [], lifecycleVersion: 0 });
  await f.freeze(); assert.ok(f.calls[0], JSON.stringify(f.logs)); assert.equal(f.calls[0].params.state, 'frozen');
  await f.touch(); assert.equal(f.read()[0].frozen, null); assert.equal(f.visible, 'visible');
});

for (const field of ['normal', 'maximized']) test(`${field} wake restores bounds and state after a mid-nudge failure`, async t => {
  const f = fixture(t); f.bounds.windowState = field; f.original = { ...f.bounds };
  await f.freeze();
  let thrown = false;
  f.fail = (method, params) => {
    if (!thrown && method === 'Browser.setWindowBounds' && params.bounds.width === f.original.width + 1) { thrown = true; throw Error('injected nudge failure'); }
  };
  await f.touch();
  assert.equal(thrown, true); assert.deepEqual(f.bounds, f.original);
  assert.equal(f.visible, 'hidden');
  assert.equal(f.logs.at(-1).name, 'window.unfreeze'); assert.equal(f.logs.at(-1).ok, false);
  assert.ok(f.read()[0].frozen, 'a failed wake retains retry state');
});

test('still-hidden wake exhausts the ladder, logs failure, keeps mark and never refreezes in that process', async t => {
  const f = fixture(t); await f.freeze(); f.staysHidden = true;
  await f.touch();
  assert.ok(f.read()[0].frozen); assert.equal(f.visible, 'hidden');
  assert.equal(f.calls.filter(call => call.method === 'Browser.setWindowBounds' && call.params.bounds.width === 1001).length, 1);
  assert.ok(f.logs.at(-1).props.failures.includes('still_hidden'));
  f.staysHidden = false; await f.touch(); assert.equal(f.read()[0].frozen, null);
  f.calls.length = 0; f.at += 600001; await f.freeze(); assert.equal(f.calls.length, 0);
});

test('failed freeze recovers any partially frozen pages and never throws', async t => {
  const f = fixture(t); let failed = false;
  f.fail = (method, params) => { if (!failed && params.state === 'frozen') { failed = true; f.visible = 'hidden'; throw Error('freeze failed after dispatch'); } };
  await f.freeze(); assert.equal(f.visible, 'visible'); assert.equal(f.read()[0].frozen, null);
  assert.equal(f.logs.findLast(row => row.name === 'window.freeze').ok, false);
});

for (const moved of ['target', 'target2']) test(`failed-freeze rollback preserves ownership and retry state when ${moved} moves`, async t => {
  const f = fixture(t);
  f.bindings.set('tab2', { windowId: 'agent', targetId: 'target2' });
  f.pages.push({ ...f.page, targetId: 'target2', url: 'https://second.test/' });
  let dispatched = false;
  f.fail = (method, params, page) => {
    if (!dispatched && method === 'Page.setWebLifecycleState' && params.state === 'frozen' && page.targetId === 'target2') {
      dispatched = true;
      f.frozen.add(page.targetId);
      f.moved = moved;
      throw Error('freeze failed after dispatch');
    }
  };
  await f.freeze();
  assert.equal(dispatched, true);
  assert.ok(f.read()[0].frozen, 'rollback must retain the complete retry snapshot');
  const recovery = f.logs.find(event => event.name === 'window.unfreeze' && event.props.reason === 'freeze_failed');
  assert.equal(recovery.ok, false);
  assert.ok(!f.calls.some(call => call.target === moved && call.params?.state === 'active'), 'rollback must not activate the moved target');
  if (moved === 'target') assert.ok(!f.calls.some(call => call.method === 'Browser.setWindowBounds'), 'rollback must not resize the moved anchor destination');
  f.fail = undefined; f.moved = undefined;
  await f.touch();
  assert.deepEqual([...f.frozen], []);
  assert.equal(f.read()[0].frozen, null);
});

test('same-process concurrent wakes serialize; already-visible wake does not resize', async t => {
  const f = fixture(t); await f.freeze(); f.calls.length = 0;
  await Promise.all([f.touch(), f.touch()]);
  assert.equal(f.calls.filter(call => call.method === 'Browser.setWindowBounds' && call.params.bounds.width === 1001).length, 1);
  f.update(f.entry, { frozen: { at: 0 } }); f.calls.length = 0;
  await f.touch(); assert.ok(!f.calls.some(call => call.method === 'Browser.setWindowBounds'));
});

test('two bridges share the kernel guard across tool use, freeze and concurrent wake', async t => {
  const f = fixture(t);
  const first = f.make({ acquire: undefined }), second = f.make({ acquire: undefined });
  const context = { windowLeases: new Map(), windowReleases: [] };
  await inventoryCall.run(context, async () => {
    await first.touch({ ...f.window, owner: 'this_session' });
    f.at += 600001;
    await second.freeze({ windows: f.inventory, assertLeader() {} });
    assert.equal(f.calls.length, 0);
  });
  for (const release of context.windowReleases) release();
  await second.freeze({ windows: f.inventory, assertLeader() {} });
  assert.equal(f.visible, 'hidden');
  await Promise.all([first.touch({ ...f.window, owner: 'this_session' }), second.touch({ ...f.window, owner: 'this_session' })]);
  assert.equal(f.visible, 'visible'); assert.equal(f.read()[0].frozen, null);
  assert.equal(f.calls.filter(call => call.method === 'Browser.setWindowBounds' && call.params.bounds.width === 1001).length, 1);
});

test('tool holds its window guard through the action until released', async t => {
  const f = fixture(t);
  const context = { windowLeases: new Map(), windowReleases: [] };
  await inventoryCall.run(context, async () => {
    await f.touch(); f.at += 600001; await f.freeze(); assert.equal(f.calls.length, 0);
  });
  for (const release of context.windowReleases) release();
  await f.freeze(); assert.equal(f.calls[0].params.state, 'frozen');
});

test('a tool deadline during the nudge restores bounds and releases its guard after cleanup', async t => {
  const f = fixture(t); await f.freeze();
  const controller = new AbortController();
  const context = { signal: controller.signal, windowLeases: new Map(), windowReleases: [] };
  let fd, interrupted = false;
  const manager = f.make({ acquire: async () => (fd = openSync('/dev/null', 'r')) });
  f.fail = (method, params) => {
    if (!interrupted && method === 'Browser.setWindowBounds' && params.bounds.width === f.original.width + 1) {
      interrupted = true;
      controller.abort(Error('tool deadline'));
      throw controller.signal.reason;
    }
  };
  await inventoryCall.run(context, () => manager.touch({ ...f.window, owner: 'this_session' }));
  assert.equal(interrupted, true); assert.deepEqual(f.bounds, f.original);
  assert.equal(context.windowReleases.length, 0, 'the deadline already drained this list');
  assert.throws(() => fstatSync(fd), { code: 'EBADF' });
});

test('frontmost frozen agent wakes using the existing inventory; user window stays alone', async t => {
  const f = fixture(t); await f.freeze(); f.window.frontmost = true;
  await f.manager.inventory(f.inventory);
  assert.equal(f.visible, 'visible'); assert.equal(f.logs.at(-1).props.reason, 'front');
  f.calls.length = 0; await f.freeze(); assert.equal(f.calls.length, 0);
});

test('the leader timer wakes a handoff that became frontmost, without a tool inventory read', async t => {
  const f = fixture(t); await f.freeze(); f.window.frontmost = true;
  await f.freeze();
  assert.equal(f.visible, 'visible'); assert.equal(f.read()[0].frozen, null);
  assert.equal(f.logs.findLast(row => row.name === 'window.unfreeze').props.reason, 'front');
});

test('stale inventory logs the failed wake without resizing an unproven window', async t => {
  const f = fixture(t); await f.freeze(); f.calls.length = 0;
  f.manager.unavailable('agent');
  assert.equal(f.calls.length, 0); assert.ok(f.read()[0].frozen);
  assert.deepEqual(f.logs.at(-1).props.failures, ['inventory_stale']);
});

for (const refresh of ['fresh', 'fresh_explicit', 'stale', 'missing', 'malformed', 'throws']) test(`timer freeze uses only validated confirmation inventory: ${refresh}`, async t => {
  const f = fixture(t), sweeps = []; let reads = 0;
  const sweeper = createWindowSweeper({ dir: f.dir, now: () => f.at, alive: pid => pid === process.pid,
    acquire: async () => ({ assertLeader() {}, release: async () => {} }),
    readInventory: async options => {
      assert.equal(options.retry, true);
      if (++reads === 1) return { inventory: [] };
      if (refresh === 'throws') throw new Error('Confirmation unavailable');
      if (refresh === 'missing') return null;
      if (refresh === 'malformed') return { inventory: {} };
      return { inventory: f.inventory, ...(refresh === 'fresh' ? {} : { inventoryStale: refresh === 'stale' }) };
    }, readRegistry: f.read, sweepAgentWindows, idleFreeze: f.manager.freeze,
    unregister: () => assert.fail('A present or unconfirmed window must stay registered'),
    logger: input => sweeps.push(safeLine(input)) });
  await sweeper.run('timer');
  const fresh = refresh.startsWith('fresh');
  assert.equal(reads, 2);
  assert.equal(f.calls.some(call => call.method === 'Page.setWebLifecycleState' && call.params.state === 'frozen'), fresh);
  assert.equal(Boolean(f.read()[0].frozen), fresh);
  const event = sweeps.find(line => line.name === 'windows.sweep');
  assert.equal(event.ok, fresh);
  if (!fresh) {
    assert.deepEqual(event.props.failures, ['inventory_unavailable']);
    assert.equal(event.props.failedStep, 'confirm_inventory');
    assert.equal(event.props.errorCode, refresh === 'stale' ? 'INVENTORY_STALE' : refresh === 'throws' ? 'Error' : 'INVENTORY_UNAVAILABLE');
  }
});

test('native execution with an empty registry does not read inventory or open CDP for wake checks', async () => {
  const handlers = new Map();
  let executed = false;
  const unexpected = async () => { assert.fail('No inventory or CDP needed for this native tool'); };
  const bridge = createBridge({ server: { tool: (name, _d, _s, fn) => handlers.set(name, fn) }, logger() {},
    readInventory: unexpected, windows: { readRegistry: () => [] }, tabs: { tabBindings: new Map() },
    cdp: { getBrowserTargets: unexpected, getWindowForTarget: unexpected, callTarget: unexpected },
    dia: { executeDiaJavascript: async () => { executed = true; return { result: 1 }; } } });
  const result = await handlers.get('dia_tab_execute')({ tabId: 'native', javascript: '1' });
  assert.equal(result.isError, undefined); assert.equal(executed, true);
  await bridge.stopSweeps();
});

for (const failure of ['stale', 'throw']) test(`native execution remains available when wake inventory is ${failure}`, async t => {
  const f = fixture(t); await f.freeze(); const handlers = new Map();
  let executed = false;
  const bridge = createBridge({ server: { tool: (name, _d, _s, fn) => handlers.set(name, fn) }, logger() {},
    readInventory: async () => { if (failure === 'throw') throw Error('inventory unavailable'); return { inventory: f.inventory, inventoryStale: true }; },
    sweepOptions: { dir: f.dir }, lifecycleOptions: f.options, windows: { readRegistry: f.read }, tabs: { tabBindings: new Map() },
    dia: { executeDiaJavascript: async () => { executed = true; return { result: 1 }; } } });
  const result = await handlers.get('dia_tab_execute')({ tabId: 'tab', javascript: '1' });
  assert.equal(result.isError, undefined); assert.equal(executed, true);
  assert.ok(f.read()[0].frozen);
  assert.deepEqual(f.logs.at(-1).props.failures, ['inventory_stale']);
  await bridge.stopSweeps();
});

test('lifecycle metadata cannot overwrite keepOpen or cross an ownership transfer', t => {
  const f = fixture(t);
  registerWindow('agent', { ...f.entry, keepOpen: true, dir: f.dir });
  f.update(f.entry, { lastUsedAt: 123 }); assert.equal(f.read()[0].keepOpen, true);
  registerWindow('agent', { ...f.entry, pid: 42, dir: f.dir });
  assert.equal(f.update(f.entry, { frozen: true }), null); assert.equal(f.read()[0].frozen, undefined);
});

test('lifecycle event logs redact arbitrary failure text', () => {
  const row = safeLine({ component: 'windows', kind: 'event', name: 'window.unfreeze', ok: false,
    ids: { windowId: 'agent' }, props: { idleMs: 100, targetCount: 2, reason: 'tool', failures: ['still_hidden', 'https://private.test/secret'] } });
  assert.deepEqual(row.props.failures, ['still_hidden']); assert.doesNotMatch(JSON.stringify(row), /private|secret/);
});

for (const [tool, failAction] of [...['dia_navigate', 'dia_evaluate', 'dia_page_state', 'dia_cdp', 'dia_screenshot', 'dia_upload', 'dia_tab_activate', 'dia_tab_focus', 'dia_tab_execute', 'dia_tab_close'].map(tool => [tool, false]), ['dia_tab_focus', true]]) {
  test(`${tool} wakes before its action and releases its guard (action throws: ${failAction})`, async t => {
    const f = fixture(t); await f.freeze(); const handlers = new Map();
    let shouldThrow = failAction;
    const act = async () => { assert.equal(f.visible, 'visible', 'action ran on a hidden frozen page'); f.calls.push({ method: 'ACTION' }); if (shouldThrow) { shouldThrow = false; throw Error('action failed'); } return {}; };
    const bridge = createBridge({ server: { tool: (name, _desc, _schema, fn) => handlers.set(name, fn) }, logger() {},
      readInventory: async () => ({ inventory: f.inventory }), sweepOptions: { dir: f.dir }, lifecycleOptions: f.options,
      windows: { readRegistry: f.read, updateWindowLifecycle: f.update }, tabs: { tabBindings: new Map() },
      cdp: { getBrowserTargets: async () => f.pages, getWindowForTarget: f.options.getWindowForTarget, callTarget: f.callTarget,
        evaluateTarget: async () => { await act(); return { result: { value: { title: 'fixture' } } }; },
        screenshotTarget: async () => { await act(); return ''; }, navigateTarget: act, uploadFilesTarget: act, activateTarget: act, closeTarget: act },
      dia: { focusDiaTab: act, executeDiaJavascript: act, closeDiaTab: act } });
    const args = { profileName: 'Alpha', tabId: 'tab', expression: '1', javascript: '1', method: 'Runtime.evaluate', params: { expression: '1' }, url: 'https://next.test/', format: 'png', selector: 'input', paths: [] };
    if (tool === 'dia_cdp') f.fail = (method, params) => { if (method === 'Runtime.evaluate' && params.expression === '1') assert.equal(f.visible, 'visible'); };
    const result = await handlers.get(tool)(args);
    assert.equal(result.isError, failAction ? true : undefined, result.content[0].text);
    assert.equal(f.visible, 'visible'); assert.equal(f.read()[0].frozen, null);
    if (tool === 'dia_screenshot') t.after(() => rmSync(JSON.parse(result.content[0].text).path, { force: true }));
    assert.equal(f.calls.find(call => call.params?.state === 'active')?.method, 'Page.setWebLifecycleState');
    if (failAction) {
      const next = await handlers.get('dia_page_state')({ profileName: 'Alpha', tabId: 'tab' });
      assert.equal(next.isError, undefined, next.content[0].text);
    }
    await bridge.stopSweeps();
  });
}

test('fresh session recovers a failed attached session and logs frozen age, ownership and safe browser diagnostics', async t => {
  const f = fixture(t); await f.freeze(); f.at += 7 * 3_600_000;
  const sessions = [];
  f.manager = f.make({ callTarget: async (page, method, params, timeout, options) => {
    if (method === 'Page.setWebLifecycleState' && params.state === 'active') {
      sessions.push(options?.reuseSession === true);
      if (options?.reuseSession) throw Object.assign(Error('renderer timed out'), { tag: 'renderer_unresponsive' });
      f.visible = 'visible';
    }
    return f.callTarget(page, method, params, timeout);
  } });
  await f.touch();
  assert.deepEqual(sessions, [true, false]); assert.equal(f.read()[0].frozen, null);
  const row = f.logs.at(-1);
  assert.equal(row.ok, true); assert.equal(row.props.frozenForMs, 7 * 3_600_000);
  assert.equal(row.props.owner, 'this_session'); assert.equal(row.props.ownerAlive, true);
  assert.equal(row.props.pages[0].workedStep, 'fresh_session');
  assert.equal(row.props.pages[0].targetInfo.host, 'fixture.test'); assert.equal(row.props.pages[0].inTargetList, true);
  assert.deepEqual(row.props.pages[0].steps.filter(step => step.cdpMethod === 'Page.setWebLifecycleState').map(step => step.ok), [false, true]);
  const safe = safeLine({ component: 'windows', kind: 'event', name: row.name, ...row });
  assert.equal(safe.props.pages[0].targetInfo.host, 'fixture.test');
  assert.doesNotMatch(JSON.stringify(safe), /private|secret|https:/);
});

test('failed wake allows the requested tool and annotates its renderer error, while never-frozen tabs keep their error', async t => {
  const f = fixture(t); await f.freeze(); f.at += 7 * 3_600_000;
  const handlers = new Map(), lines = []; let ran = 0;
  const renderer = () => Object.assign(Error('renderer did not answer'), { tag: 'renderer_unresponsive', targetId: 'target' });
  f.fail = method => { if (method === 'Page.setWebLifecycleState' || method === 'Runtime.evaluate') throw renderer(); };
  const bridge = createBridge({ server: { tool: (name, _d, _s, fn) => handlers.set(name, fn) }, logger: line => lines.push(safeLine(line)),
    readInventory: async () => ({ inventory: f.inventory }), sweepOptions: { dir: f.dir }, lifecycleOptions: f.options,
    windows: { readRegistry: f.read }, tabs: { tabBindings: new Map() },
    cdp: { getBrowserTargets: async () => f.pages, evaluateTarget: async () => { ran++; throw renderer(); } } });
  t.after(() => bridge.stopSweeps());
  const reply = await handlers.get('dia_evaluate')({ profileName: 'Alpha', tabId: 'tab', expression: '1' });
  assert.equal(ran, 1); assert.equal(reply.isError, true);
  assert.match(reply.content[0].text, /frozen_wake_failed.*7.0 h.*Dia itself is fine.*dia_tab_recreate.*rebind/);
  assert.equal(lines.findLast(row => row.name === 'tool.call').error.tag, 'frozen_wake_failed');
  const methods = new Set(['Page.setWebLifecycleState', 'Runtime.evaluate', 'Browser.getWindowBounds', 'Browser.setWindowBounds']);
  assert.ok(f.calls.every(call => methods.has(call.method)));
  assert.ok(f.browserCalls.every(call => ['Target.activateTarget', 'Target.getTargetInfo'].includes(call.method)));
  assert.deepEqual([...new Set(f.logs.at(-1).props.pages[0].steps.filter(step => step.step !== 'diagnostics').map(step => step.step))], ['page_session', 'fresh_session', 'activate_nudge', 'terminate_active']);
  await f.touch();
  f.update(f.entry, { frozen: null }); f.calls.length = 0; f.at += 600001;
  await f.freeze(); assert.equal(f.calls.length, 0, 'failed wake disables further freezes');
  lines.length = 0;
  const plain = await handlers.get('dia_evaluate')({ profileName: 'Alpha', tabId: 'tab', expression: '1' });
  assert.equal(plain.isError, true); assert.equal(lines.findLast(row => row.name === 'tool.call').error.tag, 'renderer_unresponsive');
});

for (const phase of ['no_reserve', 'during_mutation']) test(`a late nudge preserves maximized bounds after earlier pages: ${phase}`, { timeout: 5000 }, async t => {
  const f = fixture(t);
  for (let i = 1; i < 7; i++) {
    f.pages.push({ ...f.page, targetId: `target${i}` });
    f.window.profiles[0].tabs.push({ id: `tab${i}`, url: f.page.url });
  }
  f.window.activeTabId = 'tab6';
  f.update(f.entry, { lifecycleTargets: f.pages.map((page, i) => ({ tabId: i ? `tab${i}` : 'tab', targetId: page.targetId })) });
  await f.freeze(); f.calls.length = 0;
  const { wakeBudget } = await import('../src/wake-recovery.js');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let elapsed = 0, fresh = false, mutationSignal, entered;
  const mutating = new Promise(resolve => { entered = resolve; });
  f.manager = f.make({ createWakeBudget: () => wakeBudget({ clock: () => elapsed }),
    callBrowser: async (method, params) => { if (method === 'Target.activateTarget') elapsed += 50; return f.options.callBrowser(method, params); },
    callTarget: async (page, method, params, timeout, options) => {
      if (page.targetId !== 'target6') {
        if (method === 'Page.setWebLifecycleState' || method === 'Runtime.evaluate') elapsed += phase === 'no_reserve' ? 975 : 950;
      } else if (method === 'Page.setWebLifecycleState') {
        if (!options?.reuseSession) { fresh = true; throw Error('fresh session failed'); }
        elapsed += 975;
      } else if (method === 'Runtime.evaluate' && params.expression === '1') elapsed += 975;
      else if (method === 'Runtime.evaluate') elapsed += 400;
      else if (method === 'Browser.getWindowBounds') elapsed += 50;
      if (phase === 'during_mutation' && method === 'Browser.setWindowBounds' && params.bounds.width === f.original.width + 1) {
        await f.callTarget(page, method, params, timeout);
        mutationSignal = inventoryCall.getStore().signal;
        return new Promise((_resolve, reject) => {
          mutationSignal.addEventListener('abort', () => reject(mutationSignal.reason), { once: true });
          entered();
        });
      }
      return f.callTarget(page, method, params, timeout);
    }
  });
  const waking = f.touch();
  if (phase === 'during_mutation') {
    await mutating;
    assert.equal(f.bounds.width, f.original.width + 1);
    assert.equal(f.bounds.windowState, 'normal');
    const untilReserve = 14_000 - elapsed;
    elapsed = 14_000; t.mock.timers.tick(untilReserve);
  }
  await waking;
  assert.equal(fresh, true); assert.ok(elapsed >= 14_000); assert.ok(elapsed <= 15_000);
  assert.deepEqual(f.bounds, f.original);
  if (phase === 'no_reserve') assert.equal(f.calls.some(call => call.method === 'Browser.setWindowBounds'), false, 'insufficient cleanup reserve must skip bounds mutation');
  else assert.equal(mutationSignal.aborted, true);
  assert.equal(f.logs.at(-1).ok, false);
});

test('a failed sibling does not relabel a recovered tab through the requested tool error path', async t => {
  const f = fixture(t); f.pages.push({ ...f.page, targetId: 'target2' });
  f.window.profiles[0].tabs.push({ id: 'tab2', url: 'https://second.test/' });
  f.pages[1].url = 'https://second.test/';
  await f.freeze();
  const handlers = new Map(), lines = [], ran = [];
  const renderer = targetId => Object.assign(Error('requested script timed out'), { tag: 'renderer_unresponsive', targetId });
  f.fail = (method, _params, page) => { if (page.targetId === 'target2' && ['Page.setWebLifecycleState', 'Runtime.evaluate'].includes(method)) throw renderer('target2'); };
  const bridge = createBridge({ server: { tool: (name, _d, _s, fn) => handlers.set(name, fn) }, logger: line => lines.push(safeLine(line)),
    readInventory: async () => ({ inventory: f.inventory }), sweepOptions: { dir: f.dir }, lifecycleOptions: f.options,
    windows: { readRegistry: f.read }, tabs: { tabBindings: new Map() },
    cdp: { getBrowserTargets: async () => f.pages, evaluateTarget: async target => { ran.push(target.targetId); throw renderer(target.targetId); } } });
  t.after(() => bridge.stopSweeps());
  for (const [tabId, expected] of [['tab', 'renderer_unresponsive'], ['tab2', 'frozen_wake_failed']]) {
    const result = await handlers.get('dia_evaluate')({ profileName: 'Alpha', tabId, expression: '1' });
    assert.equal(result.isError, true);
    assert.equal(lines.findLast(row => row.name === 'tool.call').error.tag, expected);
    if (tabId === 'tab') assert.doesNotMatch(result.content[0].text, /frozen_wake_failed/);
  }
  assert.deepEqual(ran, ['target', 'target2']);
  assert.ok(f.read()[0].frozen, 'the unresolved sibling retains the retry record');
});

test('windowId-only foreign pages are neither frozen nor woken; new siblings are not woken', async t => {
  const f = fixture(t);
  f.pages.push({ ...f.page, targetId: 'foreign', url: 'https://chatgpt.com/private?secret=x' });
  f.inventory.push({ id: 'user', profiles: [{ name: 'Alpha', tabs: [{ id: 'foreign-tab', url: f.pages[1].url }] }] });
  // Dia can repeat shared native tabs in an agent window as well.
  f.window.profiles[0].tabs.push({ id: 'foreign-tab', url: f.pages[1].url });
  await f.freeze();
  assert.deepEqual(f.read()[0].frozen.targetIds, ['target']);
  f.pages.push({ ...f.page, targetId: 'later-bound', url: 'https://later.test/' });
  f.update(f.entry, { lifecycleTargets: [...f.read()[0].lifecycleTargets, { tabId: 'later', targetId: 'later-bound' }] });
  f.window.profiles[0].tabs.push({ id: 'later', url: 'https://later.test/' });
  await f.touch();
  assert.deepEqual([...new Set(f.calls.filter(call => call.params?.state === 'active').map(call => call.target))], ['target']);
  assert.ok(!f.calls.some(call => call.target === 'later-bound'));
  assert.ok(f.browserCalls.every(call => call.params.targetId === 'target'));
  const wake = f.logs.find(row => row.name === 'window.unfreeze');
  assert.equal(wake.ok, true); assert.equal(wake.props.pages[0].workedStep, 'activate_nudge');
  assert.deepEqual([...new Set(wake.props.pages[0].steps.filter(step => step.step !== 'diagnostics').map(step => step.step))], ['page_session', 'fresh_session', 'activate_nudge']);
  assert.ok(!f.calls.some(call => call.target === 'foreign'));
  for (const name of ['window.freeze', 'window.unfreeze']) {
    const event = f.logs.find(row => row.name === name);
    // A wake never looks up a target that is neither proven nor recorded (#83).
    assert.deepEqual(event.props.skippedTargets, name === 'window.freeze' ? [{ reason: 'target_unproven', targetId: 'foreign', host: 'chatgpt.com', windowId: 11, anchorWindowId: 11 }] : []);
    assert.doesNotMatch(JSON.stringify(safeLine({ component: 'windows', kind: 'event', ...event })), /private|secret/);
  }
});

test('freeze CPU verification observes only the admitted proven page beside a foreign windowId match', async t => {
  const f = fixture(t);
  const foreign = { ...f.page, targetId: 'foreign', url: 'https://foreign.test/private' };
  f.pages.push(foreign);
  f.window.profiles[0].tabs.push({ id: 'shared', url: foreign.url });
  f.inventory.push({ id: 'user', profiles: [{ name: 'Alpha', tabs: [{ id: 'shared', url: foreign.url }] }] });
  const { captureFreezeBaseline } = await import('../src/process-attribution.js');
  const processes = [{ id: 10, type: 'renderer', cpuTime: 1, startTime: 123 }, { id: 99, type: 'renderer', cpuTime: 100, startTime: 456 }];
  let captured, samples = 0;
  f.manager = f.make({
    captureProcesses: async options => {
      captured = options.pages.map(page => page.targetId);
      return captureFreezeBaseline({ ...options,
        sample: async () => ({ at: f.at, targets: f.pages, processes }),
        attribute: async () => ({ targetProcesses: [{ targetId: 'target', type: 'page',
          urlHash: createHash('sha256').update(f.page.url).digest('hex'), parentId: null, pid: 10, windowId: 'agent' }],
          perRenderer: [{ pid: 10, unmappedFrames: 0, windowIds: ['agent'] }] }) });
    },
    processSample: async () => { samples++; return { at: f.at, targets: f.pages,
      processes: processes.map(row => ({ ...row, cpuTime: row.cpuTime + (row.id === 10 ? 1 : 1000) })) }; }
  });
  await f.freeze();
  assert.deepEqual(captured, ['target']);
  assert.deepEqual(f.read()[0].frozen.verification.targets.map(row => row.targetId), ['target']);
  assert.deepEqual(f.calls.map(call => [call.target, call.params.state]), [['target', 'frozen']]);
  f.calls.length = 0; f.at += 60000;
  await f.freeze();
  const verification = f.logs.find(row => row.name === 'window.freeze_verify');
  assert.equal(verification.props.verify, 'ok'); assert.deepEqual(verification.props.rendererPids, [10]);
  assert.equal(verification.props.cpuSecDelta, 1); assert.equal(samples, 1); assert.equal(f.calls.length, 0);
});

test('an unproven windowId match cannot admit freeze baseline capture or later CPU verification', async t => {
  const f = fixture(t);
  f.update(f.entry, { lifecycleTargets: [] });
  f.inventory.push({ id: 'user', profiles: [{ name: 'Alpha', tabs: [{ id: 'tab', url: f.page.url }] }] });
  let captures = 0, samples = 0;
  f.manager = f.make({ captureProcesses: async () => { captures++; throw Error('must not capture'); },
    processSample: async () => { samples++; throw Error('must not sample'); } });
  await f.freeze(); f.at += 60000; await f.freeze();
  assert.equal(captures, 0); assert.equal(samples, 0); assert.equal(f.calls.length, 0);
  assert.equal(f.read()[0].frozen, undefined);
  assert.equal(f.logs.some(row => row.name === 'window.freeze_verify'), false);
});

for (const tool of ['dia_evaluate', 'dia_page_state', 'dia_navigate', 'dia_cdp', 'dia_upload']) {
  for (const selector of ['tabId', 'targetId']) test(`${tool} refreshes a hot ${selector} lookup and wakes before acting`, async t => {
    const f = fixture(t), handlers = new Map(); let reads = 0, actions = 0;
    const readInventory = createInventoryReader({ file: null, now: () => f.at, read: async () => { reads++; return f.inventory; } });
    readInventory.freshSnapshot = () => undefined;
    await readInventory({ allowStale: true }); await f.freeze();
    f.bindings.set('tab', { windowId: 'agent', profileName: 'Alpha', targetId: 'target', browserContextId: 'context' });
    const act = async () => { actions++; assert.equal(reads, 2, 'wake must read fresh inventory'); assert.equal(f.visible, 'visible'); return { result: { value: 1 } }; };
    const bridge = createBridge({ server: { tool: (name, _d, _s, fn) => handlers.set(name, fn) }, logger() {},
      readInventory, sweepOptions: { dir: f.dir }, lifecycleOptions: f.options,
      windows: { readRegistry: f.read, updateWindowLifecycle: f.update }, tabs: { tabBindings: f.bindings },
      cdp: { getBrowserTargets: async () => f.pages, getWindowForTarget: f.options.getWindowForTarget, callTarget: async (target, method, params) => {
        if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ id: 1, url: f.page.url }] };
        if (tool === 'dia_cdp' && method === 'Runtime.getIsolateId') return act();
        return f.callTarget(target, method, params);
      }, evaluateTarget: act, navigateTarget: act, uploadFilesTarget: act } });
    const result = await handlers.get(tool)({ profileName: 'Alpha', [selector]: selector === 'tabId' ? 'tab' : 'target', expression: '1',
      method: 'Runtime.getIsolateId', params: {}, url: 'https://next.test/', selector: 'input', paths: [] });
    assert.equal(result.isError, undefined, result.content[0].text); assert.equal(actions, 1);
    assert.equal(f.read()[0].frozen, null); await bridge.stopSweeps();
  });
}

for (const shared of ['fresh', 'hot', 'inflight', 'hot_new_tab', 'hot_new_window', 'evaluate_reused']) {
  for (const outcome of ['success', 'error']) test(`${shared} page action holds the lifecycle guard until ${outcome}`, async t => {
    const f = fixture(t), handlers = new Map(); let reads = 0;
    f.manager = f.make({ acquire: undefined });
    f.bindings.set('tab', { windowId: 'agent', profileName: 'Alpha', targetId: 'target', browserContextId: 'context' });
    let finishRead;
    const snapshot = shared === 'hot_new_tab' ? [{ ...f.window, profiles: [{ name: 'Alpha', tabs: [] }] }]
      : shared === 'hot_new_window' ? [] : f.inventory;
    const readInventory = createInventoryReader({ file: null, hotMs: shared === 'fresh' ? 0 : 2000, now: () => f.at,
      read: async () => { reads++; return reads === 1 ? shared === 'inflight' ? new Promise(resolve => { finishRead = resolve; }) : snapshot : f.inventory; } });
    if (shared !== 'evaluate_reused') readInventory.freshSnapshot = () => undefined;
    const leader = readInventory({ allowStale: true });
    if (shared !== 'inflight') await leader;
    let started, finishAction;
    const actionStarted = new Promise(resolve => { started = resolve; });
    const actionDone = new Promise(resolve => { finishAction = resolve; });
    t.after(() => finishAction());
    const bridge = createBridge({ server: { tool: (name, _d, _s, fn) => handlers.set(name, fn) }, logger() {},
      readInventory, sweepOptions: { dir: f.dir }, lifecycleOptions: { ...f.options, acquire: undefined },
      windows: { readRegistry: f.read, updateWindowLifecycle: f.update }, tabs: { tabBindings: f.bindings },
      cdp: { getBrowserTargets: async () => f.pages, evaluateTarget: async () => {
        started(); await actionDone;
        if (outcome === 'error') throw Error('action failed');
        return { result: { value: 1 } };
      } } });
    const action = handlers.get('dia_evaluate')({ profileName: 'Alpha', tabId: 'tab', expression: '1' });
    if (shared === 'inflight') { finishRead(snapshot); await leader; }
    await actionStarted;
    assert.equal(reads, ['fresh', 'hot_new_window'].includes(shared) ? 2 : 1);
    assert.equal(f.read()[0].lastUsedAt, f.at);
    f.at += 600001;
    await f.freeze();
    assert.equal(f.read()[0].frozen, undefined, 'freeze interrupted a pending page action');
    assert.equal(f.logs.findLast(row => row.name === 'window.freeze_tick').props.windows[0].reason, 'busy');
    finishAction();
    const result = await action;
    assert.equal(Boolean(result.isError), outcome === 'error', result.content[0].text);
    await f.freeze();
    assert.ok(f.read()[0].frozen, 'completed action leaked its lifecycle guard');
    await bridge.stopSweeps();
  });
}

for (const cached of ['hot', 'evaluate_reused']) test(`a freeze between a ${cached} lookup and its guard forces fresh inventory before waking`, async t => {
  const f = fixture(t), handlers = new Map(); let reads = 0, raced = false, actions = 0;
  f.manager = f.make({ acquire: undefined });
  f.bindings.set('tab', { windowId: 'agent', profileName: 'Alpha', targetId: 'target', browserContextId: 'context' });
  const readInventory = createInventoryReader({ file: null, now: () => f.at, read: async () => { reads++; return f.inventory; } });
  if (cached === 'hot') readInventory.freshSnapshot = () => undefined;
  await readInventory({ allowStale: true });
  const bridge = createBridge({ server: { tool: (name, _d, _s, fn) => handlers.set(name, fn) }, logger() {},
    readInventory, sweepOptions: { dir: f.dir }, lifecycleOptions: { ...f.options, acquire: async (file, options) => {
      if (!raced && options.wait) { raced = true; await f.freeze(); assert.ok(f.read()[0].frozen); }
      return acquireKernelGuard(file, options);
    } },
    windows: { readRegistry: f.read, updateWindowLifecycle: f.update }, tabs: { tabBindings: f.bindings },
    cdp: { getBrowserTargets: async () => f.pages, evaluateTarget: async () => {
      actions++; assert.equal(reads, 2); assert.equal(f.visible, 'visible'); return { result: { value: 1 } };
    } } });
  const result = await handlers.get('dia_evaluate')({ profileName: 'Alpha', tabId: 'tab', expression: '1' });
  assert.equal(result.isError, undefined, result.content[0].text); assert.equal(actions, 1); assert.equal(raced, true);
  assert.equal(f.read()[0].frozen, null); await bridge.stopSweeps();
});

// Bound-tab CDP tools reuse a recent native snapshot, but never to wake a frozen
// window: cached native identity is revalidated with one fresh read first.
for (const tool of ['dia_navigate', 'dia_page_state', 'dia_cdp', 'dia_screenshot', 'dia_upload']) test(`${tool} on a bound tab in a frozen window reads fresh inventory before waking`, async t => {
  const f = fixture(t); await f.freeze(); const handlers = new Map();
  f.bindings.set('tab', { tabId: 'tab', profileName: 'Alpha', targetId: 'target', browserContextId: 'context', windowId: 'agent', nav: { entryId: 1, index: 0, entryIds: [1] } });
  const reads = [];
  const readInventory = async options => { reads.push(options); return { inventory: f.inventory }; };
  readInventory.freshSnapshot = () => ({ inventory: f.inventory, inventoryAgeMs: 10 });
  const act = async () => { assert.equal(f.visible, 'visible', 'action ran on a hidden frozen page'); f.calls.push({ method: 'ACTION' }); return {}; };
  const bridge = createBridge({ server: { tool: (name, _desc, _schema, fn) => handlers.set(name, fn) }, logger() {},
    readInventory, sweepOptions: { dir: f.dir }, lifecycleOptions: f.options,
    windows: { readRegistry: f.read, updateWindowLifecycle: f.update }, tabs: { tabBindings: f.bindings },
    cdp: { getBrowserTargets: async () => f.pages, getWindowForTarget: f.options.getWindowForTarget,
      callTarget: async (page, method, params) => method === 'Page.getNavigationHistory'
        ? { entries: [{ id: 1, url: 'https://fixture.test/', transitionType: 'typed' }], currentIndex: 0 } : f.callTarget(page, method, params),
      evaluateTarget: async () => { await act(); return { result: { value: { title: 'fixture' } } }; },
      screenshotTarget: async () => { await act(); return ''; }, navigateTarget: act, uploadFilesTarget: act } });
  t.after(() => bridge.stopSweeps());
  if (tool === 'dia_cdp') f.fail = (method, params) => { if (method === 'Runtime.evaluate' && params.expression === 'document.title') assert.equal(f.visible, 'visible'); };
  const args = { profileName: 'Alpha', tabId: 'tab', method: 'Runtime.evaluate', params: { expression: 'document.title' }, url: 'https://next.test/', format: 'png', selector: 'input', paths: [] };
  const result = await handlers.get(tool)(args);
  assert.equal(result.isError, undefined, result.content[0].text);
  if (tool === 'dia_screenshot') t.after(() => rmSync(JSON.parse(result.content[0].text).path, { force: true }));
  assert.equal(reads.length, 1, 'one fresh read, not the cached snapshot');
  assert.equal(reads[0].allowStale, false); assert.equal(reads[0].retry, true);
  assert.equal(f.visible, 'visible'); assert.equal(f.read()[0].frozen, null);
});

// A tool call's own context: its lease ends with release(), as safely() does it.
const toolCall = (signal) => {
  const context = { signal, windowLeases: new Map(), windowReleases: [] };
  return { context, run: fn => inventoryCall.run(context, fn), release: () => { for (const release of context.windowReleases.splice(0)) release(); } };
};
const bySibling = (f, manager, call, ref, options) => call.run(() => manager.touch({ ...f.window, owner: 'this_session' }, ref, 'tool', f.inventory, options));
const turns = async (count = 20) => { for (let turn = 0; turn < count; turn++) await new Promise(resolve => setImmediate(resolve)); };

test('sibling tabs of an unfrozen window hold their leases together, over one kernel lock, and freeze stays busy until the last', async t => {
  const f = fixture(t), locks = [];
  const manager = f.make({ acquire: async (file, options) => { locks.push(options); return acquireKernelGuard(file, options); } }), other = f.make({ acquire: undefined });
  const calls = [toolCall(), toolCall(), toolCall()];
  const refs = calls.map((_, index) => ({ tabId: `tab${index}`, targetId: `target${index}` }));
  // None is released yet, so an exclusive lock would leave the second one waiting forever.
  await Promise.all(calls.map((call, index) => bySibling(f, manager, call, refs[index])));
  assert.equal(locks.length, 1); assert.equal(locks[0].shared, true); assert.equal(locks[0].wait, true);
  for (const ref of refs) assert.ok(f.read()[0].lifecycleTargets.some(row => row.targetId === ref.targetId), 'no concurrent update lost a target');
  f.at += 600_001;
  for (const call of calls) {
    for (const freezer of [manager, other]) {
      await freezer.freeze({ windows: f.inventory, assertLeader() {} });
      assert.equal(f.logs.findLast(row => row.name === 'window.freeze_tick').props.windows[0].reason, 'busy');
    }
    call.release();
  }
  assert.equal(f.calls.length, 0);
  await other.freeze({ windows: f.inventory, assertLeader() {} }); assert.ok(f.read()[0].frozen, 'the last release freed the kernel lock');
});

test('two bridges share one unfrozen window', async t => {
  const f = fixture(t), first = f.make({ acquire: undefined }), second = f.make({ acquire: undefined }), calls = [toolCall(), toolCall()];
  await bySibling(f, first, calls[0]); await bySibling(f, second, calls[1]);
  assert.deepEqual(calls.map(call => call.context.windowReleases.length), [1, 1]);
  for (const call of calls) call.release();
});

test('parallel calls on a frozen window wake it once and then share it while the first still runs', async t => {
  const f = fixture(t); await f.freeze(); f.calls.length = 0;
  const manager = f.make({ acquire: undefined }), calls = [toolCall(), toolCall(), toolCall()];
  // All hold their lease at once: a waiter must not sit out the first caller's action.
  await Promise.all(calls.map(call => bySibling(f, manager, call)));
  assert.equal(f.read()[0].frozen, null);
  assert.equal(f.calls.filter(call => call.method === 'Browser.setWindowBounds' && call.params.bounds.width === 1001).length, 1);
  assert.equal(f.logs.filter(row => row.name === 'window.unfreeze').length, 1);
  assert.deepEqual(calls.map(call => call.context.windowReleases.length), [1, 1, 1]);
  f.at += 600_001; await manager.freeze({ windows: f.inventory, assertLeader() {} }); assert.equal(f.read()[0].frozen, null, 'busy');
  for (const call of calls) call.release();
  await manager.freeze({ windows: f.inventory, assertLeader() {} }); assert.ok(f.read()[0].frozen);
});

test('a wake that fails still leaves its caller a lease, and the next caller tries again after it', async t => {
  const f = fixture(t); await f.freeze();
  f.fail = method => { if (method === 'Page.setWebLifecycleState') throw Error('still hung'); };
  const calls = [toolCall(), toolCall()];
  assert.equal(await bySibling(f, f.manager, calls[0]), true); assert.ok(f.read()[0].frozen);
  f.fail = undefined;
  const second = bySibling(f, f.manager, calls[1]); await turns();
  assert.ok(f.read()[0].frozen, 'never while another call uses the window'); calls[0].release();
  assert.equal(await second, true); assert.equal(f.read()[0].frozen, null); calls[1].release();
});

test('a cached call on a frozen window asks for fresh inventory and leaves nothing held', async t => {
  const f = fixture(t); await f.freeze(); const call = toolCall();
  assert.equal(await bySibling(f, f.manager, call, undefined, { cached: true }), 'fresh');
  assert.equal(call.context.windowReleases.length, 0); assert.ok(f.read()[0].frozen);
  await f.freeze(); assert.equal(f.logs.findLast(row => row.name === 'window.freeze_tick').props.windows[0].reason, 'already_frozen');
});

for (const who of ['the only caller', 'one of two callers']) test(`${who} leaving while the shared lock is awaited strands neither a lock nor the others`, async t => {
  const f = fixture(t), fds = [], pending = [], signals = [];
  const manager = f.make({ acquire: async (_file, { wait, signal }) => {
    if (wait) { signals.push(signal); await new Promise(resolve => pending.push(resolve)); }
    const fd = openSync('/dev/null', 'r'); fds.push(fd); return fd;
  } });
  const controller = new AbortController(), leaver = toolCall(controller.signal), stayer = toolCall();
  const left = bySibling(f, manager, leaver), stayed = who === 'the only caller' ? null : bySibling(f, manager, stayer);
  await turns(); controller.abort(Error('left')); await left; await turns();
  assert.equal(signals[0].aborted, stayed === null, 'the lock request ends with its last caller only');
  pending[0](); await turns();
  if (stayed) { assert.equal(await stayed, true); assert.doesNotThrow(() => fstatSync(fds[0])); stayer.release(); }
  assert.throws(() => fstatSync(fds[0]), { code: 'EBADF' }); assert.equal(pending.length, 1);
});

test('a failed lock request is not kept: the next call takes its own', async t => {
  const f = fixture(t); let attempts = 0;
  const manager = f.make({ acquire: async () => { if (++attempts === 1) throw Error('helper failed'); return openSync('/dev/null', 'r'); } });
  assert.equal(await bySibling(f, manager, toolCall()), undefined);
  assert.equal(await bySibling(f, manager, toolCall()), true); assert.equal(attempts, 2);
});

for (const failure of ['returns null', 'throws']) for (const frozen of [true, false]) test(`a waited-for lock that ${failure} ends the touch of a ${frozen ? 'frozen' : 'live'} window instead of asking again`, async t => {
  const f = fixture(t); if (frozen) await f.freeze(); let attempts = 0;
  const manager = f.make({ acquire: async () => { if (++attempts > 3) throw Error('asked again and again'); if (failure === 'throws') throw Error('helper failed'); return null; } });
  const call = toolCall();
  assert.equal(await bySibling(f, manager, call), undefined, 'the tool itself still runs');
  assert.equal(attempts, 1); assert.equal(call.context.windowReleases.length, 0); assert.equal(Boolean(f.read()[0].frozen), frozen);
});

// An agent window that Dia shows in front, frozen, and that no wake helps: every call that
// reads it natively tries again and needs its lock alone, while a call that uses it keeps a share.
for (const tool of ['dia_tab_activate', 'dia_profiles']) test(`a lookup that holds a window lock does not wait for the mapping of a ${tool} that queues for it`, async t => {
  const f = fixture(t); await f.freeze(); f.window.frontmost = true;
  f.fail = (method, params) => { if (params?.state === 'active') throw Error('wake failed'); };
  let at = 10_000, reads = 0, evaluations = 0;
  const handlers = new Map(), acting = Promise.withResolvers(), stale = Promise.withResolvers(), read = Promise.withResolvers();
  const bridge = createBridge({ lazySweeps: true, toolTimeoutMs: 3000, logger() {}, server: { tool: (name, _d, _s, fn) => handlers.set(name, fn) },
    readInventory: createInventoryReader({ file: null, log() {}, now: () => at, read: async () => { if (++reads === 2) read.resolve(); return structuredClone(f.inventory); } }),
    sweepOptions: { dir: f.dir, acquire: async () => null }, lifecycleOptions: f.options, windows: { readRegistry: f.read }, tabs: { tabBindings: new Map() },
    dia: { getDiaActiveProfile: async () => ({}) },
    cdp: { getBrowserTargets: async () => f.pages, getWindowForTarget: f.options.getWindowForTarget, callTarget: f.callTarget, activateTarget: async () => ({}),
      getVersion: async () => ({}), getBrowserContexts: async () => [],
      evaluateTarget: async () => {
        if (++evaluations > 1) return { result: { value: 1 } };
        acting.resolve(); await stale.promise; throw Error('Unable to open target socket');
      } } });
  t.after(() => bridge.stopSweeps());
  const evaluate = handlers.get('dia_evaluate')({ profileName: 'Alpha', tabId: 'tab', expression: '1' });
  await acting.promise; at += 3000; // Past hot reuse: the other call reads for itself.
  let settled = false; const other = handlers.get(tool)({ profileName: 'Alpha', tabId: 'tab' }).finally(() => { settled = true; });
  await read.promise; await turns(); assert.equal(settled, false, 'it queues for the lock');
  stale.resolve();
  const result = await evaluate; assert.equal(result.isError, undefined, result.content[0].text);
  assert.equal(evaluations, 2); assert.equal(reads, 3, 'its retry got the rows of the other call, then read once for itself, as the window is frozen');
  const second = await other; assert.equal(second.isError, undefined, second.content[0].text);
});
