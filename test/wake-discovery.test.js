import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWindowLifecycle } from '../src/window-lifecycle.js';
import { registerWindow, readRegistry, updateWindowLifecycle, classifyWindows } from '../src/windows.js';
import { safeLine } from '../src/toollog.js';

// #83: a wake looks up only owned and recorded targets, never the user's other
// tabs, and clears a frozen mark only when every recorded target is gone.
function fixture(t, { delayMs = 1, unrelated = 150 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-wake-discovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = { dir, at: 1_800_000, calls: [], logs: [], lookups: [], inFlight: 0, maxInFlight: 0, frozen: new Set(), visible: 'visible',
    bounds: { left: 20, top: 30, width: 1000, height: 800, windowState: 'maximized' } };
  f.original = { ...f.bounds };
  f.window = { id: 'agent', activeTabId: 'tab', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: 'tab', url: 'https://fixture.test/' }, { id: 'tab2', url: 'https://second.test/' }] }] };
  f.inventory = [f.window];
  f.pages = [{ type: 'page', targetId: 'target', url: 'https://fixture.test/' }, { type: 'page', targetId: 'target2', url: 'https://second.test/' }];
  for (let i = 0; i < unrelated; i++) f.pages.push({ type: 'page', targetId: `other-${i}`, url: `https://other${i}.test/` });
  f.read = () => readRegistry(dir);
  f.update = (entry, patch) => updateWindowLifecycle(entry, patch, dir);
  const entry = registerWindow('agent', { pid: process.pid, createdAt: new Date(0).toISOString(), profileName: 'Alpha', dir });
  f.update(entry, { lifecycleVersion: 1, lastUsedAt: 0, lifecycleTargets: [{ tabId: 'tab', targetId: 'target' }] });
  f.bindings = new Map([['tab2', { windowId: 'agent', targetId: 'target2' }]]);
  f.options = { bindings: f.bindings, dir, now: () => f.at, read: f.read, update: f.update, targets: async () => f.pages, targetList: async () => f.pages,
    classify: (windows, registry) => classifyWindows(windows, registry, { alive: pid => pid === process.pid, now: f.at }),
    acquire: async () => openSync('/dev/null', 'r'), breakTargetHang: async () => {},
    callBrowser: async method => method === 'Target.getTargetInfo' ? { targetInfo: { type: 'page', attached: false, url: 'https://fixture.test/' } } : {},
    callTarget: async (page, method, params) => {
      f.calls.push({ target: page.targetId, method, params });
      if (method === 'Page.setWebLifecycleState') { if (params.state === 'frozen') f.frozen.add(page.targetId); else f.frozen.delete(page.targetId); return {}; }
      if (method === 'Runtime.evaluate') return { result: { value: params.expression === '1' ? (f.frozen.has(page.targetId) ? 0 : 1) : 'visible' } };
      if (method === 'Browser.getWindowBounds') return { bounds: { ...f.bounds } };
      if (method === 'Browser.setWindowBounds') return {};
      assert.fail('Unexpected method ' + method);
    },
    getWindowForTarget: async target => {
      f.lookups.push(target); f.inFlight++; f.maxInFlight = Math.max(f.maxInFlight, f.inFlight);
      try {
        await new Promise(resolve => setTimeout(resolve, delayMs));
        return { windowId: target.startsWith('other-') ? 33 : f.moved === target ? 22 : 11, bounds: { ...f.bounds } };
      } finally { f.inFlight--; }
    },
    log: (name, value) => f.logs.push({ name, ...value }) };
  f.make = options => createWindowLifecycle({ ...f.options, ...options });
  f.manager = f.make();
  f.freeze = () => f.manager.freeze({ windows: f.inventory, assertLeader() {} });
  f.touch = reference => f.manager.touch({ ...f.window, owner: 'this_session' }, reference, 'tool', f.inventory);
  f.wakes = () => f.logs.filter(row => row.name === 'window.unfreeze');
  f.reset = () => { f.calls.length = 0; f.lookups.length = 0; f.maxInFlight = 0; };
  return f;
}

// The sibling's native tab now shows up only in a user window, so it is no
// longer proven to belong to the agent window.
function unprove(f) {
  f.update(f.read()[0], { lifecycleTargets: [...f.read()[0].lifecycleTargets, { tabId: 'tab2', targetId: 'target2' }] });
  f.window.profiles[0].tabs.pop();
  f.inventory.push({ id: 'user', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: 'tab2', url: 'https://second.test/' }] }] });
}

test('wake looks up only known and frozen targets among 150 unrelated tabs, inside its 2 s discovery deadline', async t => {
  // 20 ms per lookup: the old serial scan of 152 pages took ~3 s and hit the deadline.
  const f = fixture(t, { delayMs: 20 });
  await f.freeze();
  assert.deepEqual(f.read()[0].frozen.targetIds, ['target', 'target2']);
  assert.equal(f.lookups.length, 152, 'freeze still scans every page once');
  assert.ok(f.maxInFlight > 1 && f.maxInFlight <= 8, `freeze lookups are bounded: ${f.maxInFlight}`);
  f.reset();
  const started = performance.now();
  await f.touch({ tabId: 'tab', targetId: 'target' });
  const [wake] = f.wakes();
  assert.equal(wake.ok, true, JSON.stringify(wake.props.failures));
  assert.equal(wake.props.targetCount, 2);
  assert.deepEqual(f.lookups.sort(), ['target', 'target2']);
  assert.ok(performance.now() - started < 1000);
  assert.equal(f.read()[0].frozen, null);
  assert.equal(f.frozen.size, 0);
  assert.ok(!f.calls.some(call => call.target.startsWith('other-')));
});

for (const proof of ['unproven', 'moved']) for (const anchorGone of [false, true]) {
  test(`wake keeps the frozen mark when a recorded target is ${proof}${anchorGone ? ' and the other is gone' : ''}`, async t => {
    const f = fixture(t);
    await f.freeze();
    if (proof === 'unproven') unprove(f); else f.moved = 'target2';
    if (anchorGone) f.pages.shift();
    const frozen = f.read()[0].frozen;
    f.reset();
    await f.touch(anchorGone ? undefined : { tabId: 'tab', targetId: 'target' });
    const [wake] = f.wakes();
    assert.equal(wake.ok, false);
    assert.equal(wake.error.tag, 'frozen_wake_failed');
    assert.equal(wake.props.staleTargetsGone, undefined);
    assert.deepEqual(f.read()[0].frozen, frozen);
    assert.ok(f.frozen.has('target2'));
    assert.ok(!f.calls.some(call => call.target === 'target2'), 'an unproven or moved frozen target is never touched');
    assert.ok(f.lookups.every(target => !target.startsWith('other-')));
    if (proof === 'unproven' && !anchorGone) {
      assert.deepEqual(wake.props.skippedTargets, [{ reason: 'target_unproven', targetId: 'target2', host: 'second.test', windowId: 11, anchorWindowId: 11 }]);
    }
  });
}

test('a recorded frozen target whose lookup fails keeps the mark even when unproven', async t => {
  const f = fixture(t);
  await f.freeze();
  unprove(f);
  const frozen = f.read()[0].frozen;
  f.manager = f.make({ getWindowForTarget: async target => {
    if (target === 'target2') throw Object.assign(Error('lookup failed'), { code: 'ETIMEDOUT' });
    return { windowId: 11, bounds: { ...f.bounds } };
  } });
  await f.touch({ tabId: 'tab', targetId: 'target' });
  assert.equal(f.wakes()[0].ok, false);
  assert.deepEqual(f.read()[0].frozen, frozen);
});

test('a frozen mark whose targets are all gone is cleared as stale, without failing or disabling the window', async t => {
  const f = fixture(t);
  await f.freeze();
  f.reset(); f.at += 48 * 3_600_000;
  // The window still has a live tab; neither recorded frozen target exists.
  f.pages.splice(0, 2, { type: 'page', targetId: 'replacement', url: 'https://fixture.test/' });
  f.window.profiles[0].tabs.pop();
  f.update(f.read()[0], { lifecycleTargets: [{ tabId: 'tab', targetId: 'replacement' }] });
  await f.touch({ tabId: 'tab', targetId: 'replacement' });
  assert.equal(f.read()[0].frozen, null);
  assert.equal(f.lookups.length, 0, 'no window lookups for a stale mark');
  assert.ok(!f.calls.some(call => call.method === 'Page.setWebLifecycleState'));
  const wakes = f.wakes();
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].ok, true); assert.equal(wakes[0].error, undefined);
  assert.equal(wakes[0].props.targetCount, 0); assert.deepEqual(wakes[0].props.failures, []);
  assert.equal(wakes[0].props.staleTargetsGone, true);
  assert.equal(wakes[0].props.frozenForMs, 48 * 3_600_000);
  assert.deepEqual(wakes[0].props.pages.map(page => [page.targetId, page.inTargetList]), [['target', false], ['target2', false]]);
  assert.equal(safeLine({ component: 'windows', kind: 'event', ...wakes[0] }).props.staleTargetsGone, true);
  await f.touch({ tabId: 'tab', targetId: 'replacement' });
  assert.equal(f.wakes().length, 1, 'a later tool call does not wake again');
  f.at += 3_600_000;
  await f.freeze();
  assert.deepEqual(f.read()[0].frozen?.targetIds, ['replacement'], 'the window was not disabled');
});

for (const variant of ['one_present_unproven', 'present_as_other_type', 'targets_error', 'update_fails']) {
  test(`a stale-looking frozen mark is kept: ${variant}`, async t => {
    const f = fixture(t);
    await f.freeze();
    const frozen = f.read()[0].frozen;
    let options = {};
    if (variant === 'one_present_unproven') { f.pages.shift(); unprove(f); }
    // Recorded ids still listed by CDP under another type are not gone.
    if (variant === 'present_as_other_type') f.pages.splice(0, 2, { ...f.pages[0], type: 'other' }, { ...f.pages[1], type: 'other' });
    if (variant === 'targets_error') options = { targets: async () => { throw Object.assign(Error('CDP down'), { code: 'ECONNREFUSED' }); } };
    if (variant === 'update_fails') {
      f.pages.splice(0, 2);
      options = { update: (entry, patch) => patch.frozen === null ? false : f.update(entry, patch) };
    }
    f.manager = f.make(options);
    f.reset();
    await f.touch();
    assert.deepEqual(f.read()[0].frozen, frozen);
    const [wake] = f.wakes();
    assert.equal(wake.ok, false);
    assert.equal(wake.error.tag, 'frozen_wake_failed');
    assert.equal(wake.props.staleTargetsGone, undefined);
    assert.ok(!f.calls.some(call => call.params?.state === 'active'));
    assert.ok(f.lookups.every(target => !target.startsWith('other-')));
  });
}

test('wake metadata keeps staleTargetsGone only as literal true', () => {
  for (const [value, expected] of [[true, true], ['true', undefined], [1, undefined], [false, undefined]]) {
    const line = safeLine({ component: 'windows', kind: 'event', name: 'window.unfreeze', ok: true, props: { staleTargetsGone: value, frozenForMs: 1 } });
    assert.equal(line.props.staleTargetsGone, expected, String(value));
  }
});
