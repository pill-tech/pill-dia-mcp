// Each native inventory read is a full AppleScript bulk_read (up to three with the
// timeout retry). These tests count them per tool call: dia_tab_execute and
// dia_tab_close read once, and bound-tab CDP tools reuse a fresh snapshot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { createBridge } from '../src/server.js';
import { createInventoryReader } from '../src/inventory.js';
import { isolatedSweep, isolatedLifecycle } from './sweep-fixture.js';

const URL_A = 'https://example.test/a';
const history = (outside = false) => ({ entries: [{ id: 1, url: URL_A, transitionType: 'typed' }, ...(outside ? [{ id: 2, url: 'https://outside.test/', transitionType: 'typed' }] : [])], currentIndex: outside ? 1 : 0 });

function fixture({ registry = true, bound = true, outside = false, closeTargetError, closeTabError } = {}) {
  const handlers = new Map(), actions = [], options = [];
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
    dia: { executeDiaJavascript: act('execute'), closeDiaTab: async () => { if (closeTabError) throw closeTabError; return act('native-close')(); } },
    cdp: { getBrowserTargets: async () => [target], closeDownloadSubscriptions() {},
      callTarget: async (_target, method) => method === 'Page.getNavigationHistory' ? history(outside) : (actions.push('cdp'), { result: { value: 1 } }),
      closeTarget: async () => { if (closeTargetError) throw closeTargetError; return act('cdp-close')(); },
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

for (const [label, args, options] of [
  ['tabId and targetId', { targetId: 'b' }, { closeTargetError: Object.assign(Error('renderer did not answer'), { tag: 'renderer_unresponsive' }) }],
  ['tabId only', {}, { closeTabError: Error('osascript timed out after 25000ms') }]
]) test(`hung dia_tab_close by ${label} reads fresh inventory again before the browser-level close`, async t => {
  const f = fixture(options); t.after(() => f.bridge.stopSweeps());
  const result = await f.run('dia_tab_close', args);
  assert.equal(result.isError, undefined, result.error);
  assert.equal(result.route, 'target_close');
  assert.deepEqual(f.actions, ['browser-close']);
  assert.equal(f.reads(), 2, 'one read for the close, one fresh read for the recovery');
});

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
