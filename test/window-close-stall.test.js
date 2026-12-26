import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridge } from '../src/server.js';
import * as windows from '../src/windows.js';
import { safeLine, logContext } from '../src/toollog.js';
import { isolatedSweep, isolatedLifecycle } from './sweep-fixture.js';
import { createWindowSweeper } from '../src/window-sweep.js';
import { ownerContext } from '../src/session-owner.js';

const timeout = () => Object.assign(Error('osascript timed out after 15000ms'), { errorClass: 'apple_event_timeout', step: 'bulk_read' });
function fixture(t, owner) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-close-stall-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = { dir, logs: [], closed: [], native: [], reads: [], fault: timeout(), pages: ['seed', 'tab', 'user'].map(targetId => ({ targetId, type: 'page' })),
    mappings: new Map([['seed', 1], ['tab', 1], ['user', 2]]), bindings: new Map([['native-tab', { windowId: 'agent', tabId: 'native-tab', targetId: 'tab', profileName: 'Alpha' }]]),
    inventory: [{ id: 'agent', profiles: [{ name: 'Alpha', tabs: [{ id: 'native-tab', url: 'about:blank' }] }] }], histories: new Map() };
  f.registry = {
    readRegistry: () => windows.readRegistry(dir),
    registerWindow: (id, entry) => windows.registerWindow(id, { ...entry, dir }),
    unregisterWindow: id => windows.unregisterWindow(id, dir),
    requestWindowClose: entry => windows.requestWindowClose(entry, dir),
    pidAlive: pid => pid === process.pid || pid === 999
  };
  f.entry = ownerContext.run(owner, () => f.registry.registerWindow('agent', { profileName: 'Alpha', seedTargetId: 'seed' }));
  const closeTarget = async id => { f.closed.push(id); if (f.onCloseTarget) await f.onCloseTarget(id); if (!f.retainTargets) f.pages = f.pages.filter(row => row.targetId !== id); return { success: true }; };
  const handlers = new Map();
  f.bridge = createBridge({ owner, sharedResources: Boolean(owner?.sessionId), logger: row => f.logs.push(safeLine(row)),
    sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(),
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    windows: f.registry, tabs: { tabBindings: f.bindings },
    readInventory: async options => { f.reads.push(options); f.onRead?.(f.reads.length); if (f.fault) throw f.fault; return { inventory: f.inventory, inventoryStale: f.stale, inventoryShared: f.shared, inventoryReused: f.reused, bulkFallback: f.bulkFallback, ...f.readFlags }; },
    dia: { closeDiaWindow: async id => { f.native.push(id); if (f.onNative) await f.onNative(id); if (f.nativeFault) throw f.nativeFault; f.inventory = f.inventory.filter(row => row.id !== id); } },
    cdp: { getBrowserTargets: async () => { if (f.cdpFault) throw f.cdpFault; return [...f.pages]; },
      getWindowForTarget: async id => { if (f.map) return f.map(id); return { windowId: f.mappings.get(id) }; },
      closeTarget, closeTargetViaBrowser: closeTarget,
      callTarget: async target => {
        (f.historyReads ||= []).push(target.targetId);
        const history = f.histories.get(target.targetId);
        if (history instanceof Error) throw history;
        return history || { currentIndex: 0, entries: [{ id: 1, url: 'about:blank', transitionType: 'typed' }] };
      } }
  });
  f.call = async (tool = 'dia_window_close', args = {}) => {
    const response = await handlers.get(tool)({ windowId: 'agent', ...args });
    if (tool === 'dia_window_close') {
      const summary = f.logs.filter(row => row.name === 'tool.call').at(-1);
      assert.deepEqual(Object.keys(summary.props.phaseMs), ['inventoryWait', 'cdpClose', 'nativeClose', 'verify']);
      assert.ok(Object.values(summary.props.phaseMs).reduce((a, b) => a + b) <= summary.durationMs + .001);
      if (f.native.length) assert.ok(summary.props.phaseMs.nativeClose > 0);
      if (f.closed.length) assert.ok(summary.props.phaseMs.cdpClose > 0);
    }
    return response.isError ? response : JSON.parse(response.content[0].text);
  };
  return f;
}

for (const stalled of [false, true]) {
  for (const route of ['tool', 'shutdown', 'deadline']) test(`HTTP ${route} close isolates a same-PID peer; stalled=${stalled}`, async t => {
    const owner = { pid: process.pid, sessionId: 'close-owner', daemonStartedAt: 'close-generation' };
    const peer = { ...owner, sessionId: 'close-peer' };
    const f = fixture(t, owner);
    const peerEntry = ownerContext.run(peer, () => f.registry.registerWindow('peer', { profileName: 'Alpha' }));
    if (!stalled) f.fault = null;
    if (route === 'tool') {
      const result = await f.call('dia_window_close', { windowId: 'peer' });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /another agent session/);
      assert.deepEqual(f.reads, []);
    } else if (route === 'shutdown') await f.bridge.closeOwnWindows();
    else f.bridge.deferOwnWindows();
    assert.deepEqual(f.registry.readRegistry().find(entry => entry.windowId === 'peer'), peerEntry);
    assert.equal(f.native.includes('peer'), false);
    assert.equal(f.closed.includes('user'), false);
  });
}

function twoTabNavigation(f) {
  f.histories.set('tab', Error('Not attached to an active page'));
  f.pages.push({ targetId: 'second', type: 'page' });
  f.mappings.set('second', 1);
  f.bindings.set('second-tab', { windowId: 'agent', tabId: 'second-tab', targetId: 'second', profileName: 'Alpha', nav: { entryId: 1, index: 0, entryIds: [1] } });
  f.inventory[0].profiles[0].tabs.push({ id: 'second-tab', url: 'about:blank' });
  f.histories.set('second', { currentIndex: 1, entries: [{ id: 1, url: 'about:blank' }, { id: 2, url: 'https://outside.test/', transitionType: 'typed' }] });
}

for (const stalled of [false, true]) test(`unavailable history must not hide a later outside navigation; stalled=${stalled}`, async t => {
  const f = fixture(t);
  if (!stalled) f.fault = null;
  twoTabNavigation(f);
  const result = await f.call();
  assert.equal(result.actionPerformed, false, JSON.stringify(result));
  assert.deepEqual(result.tabIds, ['second-tab']);
  assert.deepEqual(f.historyReads, ['tab', 'second']);
  assert.deepEqual(f.closed, []); assert.deepEqual(f.native, []);
  assert.equal(f.registry.readRegistry()[0].closeRequested, undefined);
});

for (const stalled of [false, true]) {
  for (const scenario of ['outside first', 'pending unreadable', 'clean sibling', 'acknowledged sibling', 'wrong acknowledgement', 'force']) {
    test(`mixed tab history: ${scenario}; stalled=${stalled}`, async t => {
      const f = fixture(t);
      if (!stalled) f.fault = null;
      twoTabNavigation(f);
      const args = {};
      if (scenario === 'outside first') {
        const unreadable = f.bindings.get('native-tab');
        f.bindings.delete('native-tab'); f.bindings.set('native-tab', unreadable);
      }
      if (scenario === 'pending unreadable') f.bindings.get('native-tab').pendingNavigation = { change: { kind: 'outside', entryId: 3 } };
      if (scenario === 'clean sibling') f.histories.set('second', { currentIndex: 0, entries: [{ id: 1, url: 'about:blank' }] });
      if (scenario === 'acknowledged sibling') args.acknowledgeNavigation = [2];
      if (scenario === 'wrong acknowledgement') args.acknowledgeNavigation = [99];
      if (scenario === 'force') args.force = true;
      const result = await f.call('dia_window_close', args);
      const blocks = ['outside first', 'pending unreadable', 'wrong acknowledgement'].includes(scenario);
      assert.equal(result.isError, undefined, JSON.stringify(result));
      if (blocks) {
        assert.equal(result.actionPerformed, false);
        assert.deepEqual(result.tabIds, ['second-tab']);
        assert.deepEqual(f.closed, []); assert.deepEqual(f.native, []);
        assert.equal(f.registry.readRegistry()[0].closeRequested, undefined);
      } else if (stalled) {
        assert.equal(result.deferred, true);
        assert.ok(f.registry.readRegistry()[0].closeRequested);
        assert.deepEqual(f.closed, scenario === 'force' ? ['seed', 'tab', 'second'] : []);
      } else {
        assert.equal(result.closed, true);
        assert.deepEqual(f.native, ['agent']); assert.deepEqual(f.registry.readRegistry(), []);
      }
      assert.deepEqual(f.historyReads || [], scenario === 'force' ? [] : scenario === 'outside first' ? ['second', 'tab'] : ['tab', 'second']);
      if (scenario === 'acknowledged sibling') assert.equal(f.bindings.get('second-tab').pendingNavigation, undefined);
    });
  }
}

for (const stalled of [false, true]) test(`shutdown checks later tabs after an unavailable history; stalled=${stalled}`, async t => {
  const f = fixture(t);
  if (!stalled) f.fault = null;
  twoTabNavigation(f);
  await f.bridge.closeOwnWindows();
  assert.deepEqual(f.historyReads, ['tab', 'second']);
  assert.deepEqual(f.native, []); assert.deepEqual(f.closed, []);
  const [entry] = f.registry.readRegistry();
  assert.equal(entry.keepOpen, true); assert.equal(entry.closeRequested, undefined);
  assert.equal(f.logs.find(row => row?.name === 'window.kept_after_outside_navigation').props.tabCount, 1);
});

test('a blocked close cannot reach the live-owner sweep through the shutdown deadline handoff', async t => {
  const f = fixture(t);
  twoTabNavigation(f);
  assert.equal((await f.call()).actionPerformed, false);
  f.bridge.deferOwnWindows();
  const [entry] = f.registry.readRegistry();
  assert.equal(entry.keepOpen, true); assert.equal(entry.closeRequested, undefined);
  f.fault = null;
  const sweeper = createWindowSweeper({ ...isolatedSweep(),
    readInventory: async () => ({ inventory: f.inventory }),
    readRegistry: f.registry.readRegistry, sweepAgentWindows: windows.sweepAgentWindows,
    close: async id => f.native.push(id), targets: async () => f.pages,
    unregister: f.registry.unregisterWindow, alive: () => true });
  await sweeper.run('startup');
  assert.deepEqual(f.native, []); assert.deepEqual(f.closed, []);
  assert.deepEqual(f.registry.readRegistry(), [entry]);
});

test('registered close reads once and removes CDP targets without claiming the native window closed', async t => {
  const f = fixture(t);
  const result = await f.call();
  assert.deepEqual(result, { windowId: 'agent', closed: false, closeRequested: true, deferred: true, owner: 'this_session',
    closedTargets: 2, knownTargets: 2, selectedTargets: 2, remainingTargets: 0, reason: 'window_unresolved',
    hint: "The sweep will close it when Dia's scripting answers again" });
  assert.deepEqual(f.closed, ['seed', 'tab']); assert.deepEqual(f.native, []);
  assert.deepEqual(f.reads, [{ retry: false, allowStale: false }]); assert.ok(f.registry.readRegistry()[0].closeRequested);
  const row = f.logs.find(row => row?.name === 'window.close');
  assert.equal(row.ok, true); assert.equal(row.props.route, 'deferred'); assert.equal(row.props.inventory, 'failed');
  assert.equal(row.props.closedTargets, 2); assert.equal(row.props.errorClass, 'apple_event_timeout');
});

test('a bound tab moved into a different CDP window is left alone', async t => {
  const f = fixture(t);
  f.pages.push({ targetId: 'moved', type: 'page' }); f.mappings.set('moved', 2);
  f.bindings.set('moved-tab', { windowId: 'agent', targetId: 'moved' });
  assert.equal((await f.call()).deferred, true); assert.deepEqual(f.closed, ['seed', 'tab']);
  assert.ok(f.pages.some(row => row.targetId === 'moved'));
});

test('a tab moved between discovery and close is rechecked and retained', async t => {
  const f = fixture(t); let tabReads = 0;
  f.map = id => ({ windowId: id === 'tab' && ++tabReads > 1 ? 2 : f.mappings.get(id) });
  const result = await f.call(); assert.equal(result.deferred, true);
  assert.deepEqual(f.closed, ['seed']); assert.ok(f.registry.readRegistry()[0].closeRequested);
});

test('a live seed skips unproven targets sharing its CDP window and logs the reason', async t => {
  const f = fixture(t);
  f.pages.push({ targetId: '436649D213D7401C2F60CC34E4DEF797', type: 'page', url: 'https://chatgpt.com/private?secret=x' }); f.mappings.set('436649D213D7401C2F60CC34E4DEF797', 1);
  const result = await f.call();
  assert.deepEqual(f.closed, ['seed', 'tab']);
  const event = f.logs.find(row => row.name === 'window.close');
  assert.deepEqual(event.props.skippedTargets, [{ reason: 'target_unproven', targetId: '436649D213D7401C2F60CC34E4DEF797', host: 'chatgpt.com', windowId: 1, anchorWindowId: 1 }]);
  assert.doesNotMatch(JSON.stringify(event), /private|secret/);
  assert.ok(f.pages.some(page => page.targetId === '436649D213D7401C2F60CC34E4DEF797'));
  assert.equal(result.selectedTargets, 2); assert.equal(result.deferred, true);
});

test('a seed-only window remains registered after its sole target disappears', async t => {
  const f = fixture(t); f.bindings.clear(); f.pages = f.pages.filter(row => row.targetId !== 'tab');
  const result = await f.call();
  assert.deepEqual(f.closed, ['seed']); assert.equal(result.remainingTargets, 0);
  assert.equal(result.closed, false); assert.equal(result.closeRequested, true);
  assert.equal(result.deferred, true); assert.ok(f.registry.readRegistry()[0].closeRequested);
});

for (const known of [false, true]) test(`missing seed with known bindings=${known} retains ownership for the sweep`, async t => {
  const f = fixture(t); f.pages = f.pages.filter(row => row.targetId !== 'seed');
  if (!known) f.bindings.clear();
  const result = await f.call(); assert.equal(result.closed, false); assert.equal(result.deferred, true); assert.equal(result.isError, undefined);
  assert.deepEqual(f.closed, []);
  assert.equal(result.reason, 'window_unresolved');
  const entry = f.registry.readRegistry()[0]; assert.equal(entry.pid, process.pid); assert.ok(Number.isFinite(Date.parse(entry.closeRequested)));
  assert.equal(fs.statSync(join(f.dir, 'close-request-agent.state')).mode & 0o777, 0o600);
  const swept = await logContext.run({ write: row => f.logs.push(safeLine(row)) }, () => windows.sweepAgentWindows({
    windows: f.inventory, registry: f.registry.readRegistry(), refreshRegistry: f.registry.readRegistry,
    alive: () => true, close: async id => f.native.push(id), unregister: f.registry.unregisterWindow
  }));
  assert.deepEqual(swept, ['agent']); assert.deepEqual(f.native, ['agent']); assert.deepEqual(f.registry.readRegistry(), []);
  assert.equal(f.logs.find(row => row?.props?.sweepReason === 'close_requested').props.route, 'native');
  assert.equal(fs.existsSync(join(f.dir, 'close-request-agent.state')), false);
});

for (const proof of ['lifecycle', 'frozen']) {
  for (const timing of ['before discovery', 'before close']) test(`seed absent and native inventory unavailable: ${proof} moved ${timing}`, async t => {
    const f = fixture(t);
    f.bindings.clear(); f.pages = f.pages.filter(row => row.targetId !== 'seed');
    f.entry.frozen = { windowId: 1, ...(proof === 'frozen' ? { targetIds: ['tab'] } : {}) };
    if (proof === 'lifecycle') f.entry.lifecycleTargets = [{ tabId: 'native-tab', targetId: 'tab' }];
    windows.updateWindowLifecycle(f.entry, { frozen: f.entry.frozen, lifecycleTargets: f.entry.lifecycleTargets }, f.dir);
    let reads = 0;
    f.map = id => ({ windowId: id === 'tab' && (++reads > 1 || timing === 'before discovery') ? 2 : f.mappings.get(id) });
    const result = await f.call();
    assert.equal(result.deferred, true); assert.equal(result.closed, false);
    assert.deepEqual(f.closed, []); assert.deepEqual(f.native, []);
    assert.ok(reads >= (timing === 'before close' ? 2 : 1));
    assert.ok(f.pages.some(row => row.targetId === 'tab'));
    assert.ok(f.registry.readRegistry()[0].closeRequested);
  });
}

test('CDP failure and residual targets return a recorded non-error deferral', async t => {
  for (const reason of ['cdp_unavailable', 'targets_remain']) {
    const f = fixture(t); if (reason === 'cdp_unavailable') f.cdpFault = Error('CDP down'); else f.retainTargets = true;
    const result = await f.call(); assert.equal(result.deferred, true); assert.equal(result.reason, reason);
    assert.ok(f.registry.readRegistry()[0].closeRequested);
    assert.equal(f.logs.find(row => row?.name === 'window.close').props.route, 'deferred');
  }
});

test('an unregistered window and non-script errors do not enter the fallback', async t => {
  const f = fixture(t); f.registry.unregisterWindow('agent');
  assert.equal((await f.call()).isError, true); assert.deepEqual(f.closed, []);
  f.registry.registerWindow('agent', {}); f.fault = Error('unrelated I/O failure');
  assert.equal((await f.call()).isError, true); assert.deepEqual(f.closed, []);
});

test('another live owner requires force before inventory or CDP is used', async t => {
  const f = fixture(t); f.entry = f.registry.registerWindow('agent', { pid: 999, seedTargetId: 'seed' });
  assert.equal((await f.call()).isError, true); assert.deepEqual(f.reads, []); assert.deepEqual(f.closed, []);
  const forced = await f.call('dia_window_close', { force: true });
  assert.equal(forced.deferred, true); assert.equal(forced.owner, 'other_agent');
});

test('healthy inventory preserves the native close path; a later script failure can fall back', async t => {
  const f = fixture(t); f.fault = null;
  assert.equal((await f.call()).closed, true); assert.deepEqual(f.native, ['agent']); assert.deepEqual(f.closed, []);
  assert.equal(f.logs.find(row => row?.name === 'window.close').props.route, 'native');
  const later = fixture(t); later.fault = null; later.nativeFault = timeout();
  assert.equal((await later.call()).deferred, true); assert.deepEqual(later.native, ['agent']);
});

test('navigation guard runs from binding.windowId without inventory and accepts only the reported acknowledgement', async t => {
  const f = fixture(t), binding = f.bindings.get('native-tab');
  binding.nav = { entryId: 1, index: 0, entryIds: [1] };
  f.histories.set('tab', { currentIndex: 1, entries: [{ id: 1, url: 'about:blank' }, { id: 2, url: 'https://outside.test/', transitionType: 'typed' }] });
  const blocked = await f.call(); assert.equal(blocked.actionPerformed, false); assert.deepEqual(f.closed, []);
  assert.equal(f.registry.readRegistry()[0].closeRequested, undefined);
  assert.equal((await f.call('dia_window_close', { acknowledgeNavigation: [2] })).deferred, true);
});

test('CDP failure cannot turn a known outside-navigation block into an automatic sweep request', async t => {
  const f = fixture(t);
  f.bindings.get('native-tab').pendingNavigation = { change: { kind: 'outside', entryId: 2 } };
  f.cdpFault = Error('CDP unavailable');
  assert.equal((await f.call()).actionPerformed, false);
  assert.deepEqual(f.closed, []); assert.equal(f.registry.readRegistry()[0].closeRequested, undefined);
});

test('deferred windows cannot be reused or receive tabs, and later state writes preserve the request', async t => {
  const f = fixture(t); f.registry.requestWindowClose(f.entry); f.fault = null;
  assert.equal((await f.call('dia_tab_create', { profileName: 'Alpha', url: 'about:blank', target: 'agent' })).isError, true);
  assert.equal(windows.sessionWindowFor('Alpha', f.inventory, f.registry.readRegistry()), null);
  assert.equal(windows.claimRecoveredWindow('Alpha', f.inventory, { read: f.registry.readRegistry, register: f.registry.registerWindow }), null);
  f.registry.registerWindow('agent', f.entry); windows.updateWindowLifecycle(f.entry, { lastUsedAt: 123 }, f.dir);
  assert.ok(f.registry.readRegistry()[0].closeRequested);
  f.registry.registerWindow('agent', { ...f.entry, createdAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(f.registry.readRegistry()[0].closeRequested, undefined);
});

test('shutdown uses the fallback and its hard-exit handoff records requests without waiting', async t => {
  const f = fixture(t); await f.bridge.closeOwnWindows(); assert.deepEqual(f.closed, ['seed', 'tab']);
  assert.ok(f.registry.readRegistry()[0].closeRequested);
  const hard = fixture(t); hard.bridge.deferOwnWindows(); assert.ok(hard.registry.readRegistry()[0].closeRequested);
});

test('shutdown handles native failure after a healthy read and preserves known outside navigation', async t => {
  const f = fixture(t); f.fault = null; f.nativeFault = timeout();
  await f.bridge.closeOwnWindows(); assert.deepEqual(f.closed, ['seed', 'tab']); assert.ok(f.registry.readRegistry()[0].closeRequested);
  const outside = fixture(t);
  outside.bindings.get('native-tab').pendingNavigation = { change: { kind: 'outside' } };
  outside.bridge.deferOwnWindows();
  assert.equal(outside.registry.readRegistry()[0].keepOpen, true);
  assert.equal(outside.registry.readRegistry()[0].closeRequested, undefined);
});

test('an ownership change during CDP discovery prevents every mutation', async t => {
  const f = fixture(t);
  f.map = id => { f.registry.registerWindow('agent', { pid: 999, createdAt: '2026-01-01T00:00:00.000Z' }); return { windowId: f.mappings.get(id) }; };
  assert.equal((await f.call()).isError, true); assert.deepEqual(f.closed, []);
  assert.equal(f.registry.readRegistry()[0].closeRequested, undefined);
});

test('an ownership change during the final target check prevents its close', async t => {
  const f = fixture(t); let seedReads = 0;
  // Discovery reuses the anchor read, so the seed's second read is the pre-close check.
  f.map = id => {
    if (id === 'seed' && ++seedReads === 2) f.registry.registerWindow('agent', { pid: 999, createdAt: '2026-01-01T00:00:00.000Z' });
    return { windowId: f.mappings.get(id) };
  };
  assert.equal((await f.call()).isError, true); assert.deepEqual(f.closed, []);
  assert.equal(f.registry.readRegistry()[0].closeRequested, undefined);
});

test('the next healthy startup sweep closes a requested window while its owner remains alive', async t => {
  const f = fixture(t);
  f.registry.requestWindowClose(f.entry);
  const sweeper = createWindowSweeper({ ...isolatedSweep(),
    readInventory: async options => { assert.equal(options.retry, true); return { inventory: f.inventory, inventoryStale: f.stale }; },
    readRegistry: f.registry.readRegistry, sweepAgentWindows: windows.sweepAgentWindows,
    close: async id => { f.native.push(id); f.inventory = f.inventory.filter(row => row.id !== id); },
    targets: async () => f.pages, closeTarget: async () => assert.fail('native close should be used'),
    unregister: f.registry.unregisterWindow, alive: () => true,
    logger: row => f.logs.push(safeLine(row)) });
  await sweeper.run('startup');
  assert.deepEqual(f.native, ['agent']);
  assert.deepEqual(f.registry.readRegistry(), []);
  assert.equal(f.logs.find(row => row?.props?.sweepReason === 'close_requested').props.route, 'native');
});

test('invalid or unrelated request files cannot mark an owned window for closure', t => {
  const f = fixture(t), file = join(f.dir, 'close-request-agent.state');
  for (const contents of ['{', 'null', '{}',
    JSON.stringify({ ...f.entry, pid: 999, closeRequested: new Date().toISOString() }),
    JSON.stringify({ ...f.entry, createdAt: 'different', closeRequested: new Date().toISOString() }),
    JSON.stringify({ ...f.entry, closeRequested: 'invalid' })]) {
    fs.writeFileSync(file, contents);
    assert.equal(f.registry.readRegistry()[0].closeRequested, undefined);
  }
});


test('a second registry owner sweeping a requested window before native close finishes is success', async t => {
  const f = fixture(t); f.fault = null;
  f.registry.requestWindowClose(f.entry);
  // The peer sees the same on-disk registry but owns a different window.
  windows.registerWindow('peer-window', { pid: 999, profileName: 'Alpha', dir: f.dir });
  f.onNative = async () => {
    const peerClosed = await windows.sweepAgentWindows({ windows: f.inventory,
      registry: windows.readRegistry(f.dir), refreshRegistry: () => windows.readRegistry(f.dir), alive: () => true,
      close: async id => { f.inventory = f.inventory.filter(row => row.id !== id); },
      unregister: id => windows.unregisterWindow(id, f.dir) });
    assert.deepEqual(peerClosed, ['agent']);
    throw Object.assign(Error('window no longer exists'), { errorClass: 'no_such_window', step: 'close' });
  };
  const result = await f.call();
  assert.equal(result.closed, true); assert.equal(result.closedBy, 'peer_sweep');
  assert.deepEqual(f.reads.at(-1), { retry: false, allowStale: false });
  const log = f.logs.find(row => row.name === 'window.close' && row.props.closedBy);
  assert.equal(log.ok, true); assert.equal(log.props.closedBy, 'peer_sweep');
  assert.equal(f.logs.at(-1).ok, true);
});

for (const confirmation of ['present', 'stale', 'shared', 'reused', 'bulkFallback', 'unavailable', 'replaced']) test(`close failure cannot become peer success with ${confirmation} inventory`, async t => {
  const f = fixture(t); f.fault = null;
  f.onNative = async () => {
    if (confirmation === 'unavailable') f.fault = timeout();
    if (confirmation === 'replaced') {
      f.inventory = [];
      f.registry.registerWindow('agent', { pid: 999, createdAt: '2026-01-01T00:00:00Z' });
    }
    if (confirmation === 'stale') { f.stale = true; f.inventory = []; }
    if (confirmation === 'shared') { f.shared = true; f.inventory = []; }
    if (confirmation === 'reused') { f.reused = true; f.inventory = []; }
    if (confirmation === 'bulkFallback') { f.bulkFallback = true; f.inventory = []; }
    throw timeout();
  };
  const result = await f.call();
  assert.notEqual(result.closedBy, 'peer_sweep');
});


test('a peer sweep after a recorded CDP close request succeeds only with a fresh native absence', async t => {
  const f = fixture(t);
  windows.registerWindow('peer-window', { pid: 999, profileName: 'Alpha', dir: f.dir });
  f.onCloseTarget = async () => {
    f.onCloseTarget = null;
    await windows.sweepAgentWindows({ windows: f.inventory, registry: windows.readRegistry(f.dir),
      refreshRegistry: () => windows.readRegistry(f.dir), alive: () => true,
      close: async id => { f.inventory = f.inventory.filter(row => row.id !== id); f.pages = []; },
      unregister: id => windows.unregisterWindow(id, f.dir) });
    f.fault = null;
  };
  const result = await f.call();
  assert.equal(result.closed, true); assert.equal(result.closedBy, 'peer_sweep');
  assert.deepEqual(f.reads, [{ retry: false, allowStale: false }, { retry: false, allowStale: false }]);
  const log = f.logs.find(row => row.name === 'window.close' && row.props.closedBy);
  assert.equal(log.ok, true); assert.equal(log.props.route, 'cdp');
  assert.equal(f.logs.at(-1).ok, true);
});

// The peer closes the window natively and drops its record while this call awaits.
const peerSweeps = f => { f.inventory = f.inventory.filter(row => row.id !== 'agent'); f.registry.unregisterWindow('agent'); };
const takesOver = f => f.registry.registerWindow('agent', { pid: 999, createdAt: '2026-01-01T00:00:00.000Z' });
const PEER_CLOSED = { windowId: 'agent', closed: true, owner: 'this_session', closedBy: 'peer_sweep' };
const closeRows = f => f.logs.filter(row => row.name === 'window.close');
// Runs `during` while the call's first inventory read is pending, then fails it.
const failFirstRead = (f, during) => {
  f.onRead = read => {
    if (read === 1) during();
    f.fault = read === 1 ? timeout() : f.laterFault || null;
  };
};

test('a retry whose window a peer swept during the failing inventory read reports the peer close', async t => {
  const f = fixture(t); f.registry.requestWindowClose(f.entry);
  failFirstRead(f, () => peerSweeps(f));
  assert.deepEqual(await f.call(), PEER_CLOSED);
  assert.equal(f.historyReads, undefined, 'a window already gone is not checked for navigation');
  assert.deepEqual(f.closed, []); assert.deepEqual(f.native, []);
  assert.deepEqual(f.reads, [{ retry: false, allowStale: false }, { retry: false, allowStale: false }]);
  const [row] = closeRows(f);
  assert.equal(row.ok, true); assert.equal(row.props.closedBy, 'peer_sweep'); assert.equal(row.props.inventory, 'fresh');
});

for (const confirmation of ['unavailable', 'stale', 'shared', 'reused', 'bulkFallback', 'present']) test(`an unregistered window with ${confirmation} inventory is neither closed nor a takeover`, async t => {
  const f = fixture(t); f.registry.requestWindowClose(f.entry);
  failFirstRead(f, () => {
    f.registry.unregisterWindow('agent');
    if (confirmation === 'unavailable') f.laterFault = timeout();
    else if (confirmation !== 'present') { f[confirmation] = true; f.inventory = []; }
  });
  const result = await f.call();
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /no longer registered and its closure could not be verified/);
  assert.doesNotMatch(result.content[0].text, /ownership changed/);
  assert.deepEqual(f.closed, []); assert.deepEqual(f.native, []);
  const [row] = closeRows(f);
  assert.equal(row.ok, false); assert.equal(row.props.closedBy, undefined);
});

for (const when of ['before the fallback', 'while verifying the peer close']) test(`a replacement owner ${when} is still refused as a takeover`, async t => {
  const f = fixture(t); f.registry.requestWindowClose(f.entry);
  failFirstRead(f, () => {
    f.inventory = [];
    if (when === 'before the fallback') { takesOver(f); return; }
    f.registry.unregisterWindow('agent');
    Object.defineProperty(f, 'stale', { get() { takesOver(f); return false; } });
  });
  const result = await f.call();
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Agent window ownership changed before close/);
  assert.equal(f.registry.readRegistry()[0].pid, 999, 'the replacement keeps its record');
  assert.deepEqual(f.closed, []);
  assert.ok(closeRows(f).every(row => row.props.closedBy === undefined));
});

test('a window that became another live agent\'s is refused without force even after a peer sweep', async t => {
  const f = fixture(t);
  // Orphaned when the call starts, so it gets past the first ownership check;
  // its owner is live again by the time the inventory read fails.
  let alive = false;
  const pidAlive = f.registry.pidAlive;
  f.registry.pidAlive = pid => pid === 998 ? alive : pidAlive(pid);
  const handlers = new Map(), logs = [];
  let reads = 0;
  f.registry.registerWindow('agent', { pid: 998, profileName: 'Alpha', seedTargetId: 'seed' });
  createBridge({ logger: row => logs.push(safeLine(row)), sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(),
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, windows: f.registry, tabs: { tabBindings: f.bindings },
    readInventory: async () => { if (++reads > 1) return { inventory: [] }; alive = true; f.registry.unregisterWindow('agent'); throw timeout(); },
    cdp: { getBrowserTargets: async () => assert.fail('no CDP work for a refused close') } });
  const result = await handlers.get('dia_window_close')({ windowId: 'agent' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /belongs to another agent session/);
  assert.equal(reads, 1, 'the peer close is never looked up');
  assert.ok(logs.every(row => row.props?.closedBy === undefined));
});

for (const record of ['unregistered', 'left registered']) test(`a requested window missing from a fresh read is confirmed closed: record ${record}`, async t => {
  const f = fixture(t); f.registry.requestWindowClose(f.entry);
  f.fault = null;
  f.onRead = read => { if (read > 1) return; if (record === 'unregistered') peerSweeps(f); else f.inventory = []; };
  assert.deepEqual(await f.call(), PEER_CLOSED);
  assert.deepEqual(f.registry.readRegistry(), []);
  assert.equal(fs.existsSync(join(f.dir, 'close-request-agent.state')), false);
  assert.deepEqual(f.native, []); assert.deepEqual(f.closed, []);
  const [row] = closeRows(f);
  assert.equal(row.ok, true); assert.equal(row.props.closedBy, 'peer_sweep'); assert.equal(row.props.route, 'native');
});

for (const scenario of ['never requested', 'replaced', 'cached read', 'fallback read']) test(`a missing window stays unknown: ${scenario}`, async t => {
  const f = fixture(t);
  if (scenario !== 'never requested') f.registry.requestWindowClose(f.entry);
  f.fault = null;
  f.onRead = read => {
    if (read > 1) return;
    peerSweeps(f);
    if (scenario === 'replaced') takesOver(f);
    if (scenario === 'cached read') f.shared = true;
    if (scenario === 'fallback read') f.bulkFallback = true;
  };
  const result = await f.call();
  assert.equal(result.isError, true); assert.match(result.content[0].text, /Unknown Dia window: agent/);
  assert.deepEqual(closeRows(f), []);
  assert.deepEqual(f.registry.readRegistry().map(row => row.pid), scenario === 'replaced' ? [999] : []);
});

for (const read of ['shared', 'bulkFallback']) test(`an inconclusive read cannot forget a registered close request: ${read}`, async t => {
  const f = fixture(t); f.fault = null; f[read] = true; f.inventory = [];
  f.registry.requestWindowClose(f.entry);
  const result = await f.call();
  assert.equal(result.isError, true); assert.match(result.content[0].text, /has a close requested/);
  assert.ok(f.registry.readRegistry()[0].closeRequested);
});

// A bulk read restarted because a window changed mid-read, shaped as getDiaInventory
// and the reader return it: flags on the array are non-enumerable.
const retriedRead = (f, { state = {}, inventory = {} } = {}) => {
  const metadata = { fallbackReason: 'identity_changed', bulkRetried: true };
  f.readFlags = { ...metadata, ...state };
  f.inventory = f.inventory.filter(row => row.id !== 'agent');
  for (const [key, value] of Object.entries({ bulkFallback: false, ...metadata, ...inventory })) Object.defineProperty(f.inventory, key, { value });
};
const absenceSites = {
  'verifying after a failed read': (f, flags) => failFirstRead(f, () => { peerSweeps(f); retriedRead(f, flags); }),
  'a fresh read, record unregistered': (f, flags) => { f.fault = null; f.onRead = read => { if (read === 1) { peerSweeps(f); retriedRead(f, flags); } }; },
  'a fresh read, record left registered': (f, flags) => { f.fault = null; f.onRead = read => { if (read === 1) retriedRead(f, flags); }; }
};
for (const [site, arrange] of Object.entries(absenceSites)) {
  test(`a complete retried bulk read confirms a peer close: ${site}`, async t => {
    const f = fixture(t); f.registry.requestWindowClose(f.entry);
    arrange(f);
    assert.deepEqual(await f.call(), PEER_CLOSED);
    assert.deepEqual(f.registry.readRegistry(), []);
    const [row] = closeRows(f);
    assert.equal(row.ok, true); assert.equal(row.props.closedBy, 'peer_sweep');
  });
  for (const [flaw, flags] of [
    ['bulkFallback on the state', { state: { bulkFallback: true } }], ['bulkFallback on the inventory', { inventory: { bulkFallback: true } }],
    ['truncated state', { state: { truncated: true } }], ['truncated inventory', { inventory: { truncated: true } }],
    ['another reason on the state', { state: { fallbackReason: 'unsupported_shape' } }], ['another reason on the inventory', { inventory: { fallbackReason: 'unsupported_shape' } }],
    ['no retry', { state: { bulkRetried: false } }], ['shared read', { state: { inventoryShared: true } }]
  ]) test(`a retried bulk read is no proof of a peer close with ${flaw}: ${site}`, async t => {
    const f = fixture(t); f.registry.requestWindowClose(f.entry);
    arrange(f, flags);
    const result = await f.call();
    assert.equal(result.isError, true, JSON.stringify(result));
    assert.match(result.content[0].text, /could not be verified|Unknown Dia window|has a close requested/);
    assert.ok(closeRows(f).every(row => row.props.closedBy === undefined));
    assert.equal(f.registry.readRegistry().length, site.endsWith('left registered') ? 1 : 0);
  });
}
