import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInventoryReader, createMappedStateReader } from '../src/inventory.js';
import { inventorySnapshot, loadInventorySnapshot, saveInventorySnapshot } from '../src/inventory-snapshot.js';
import { logContext, safeLine } from '../src/toollog.js';
import { inventoryEpoch, markInventoryChanged } from '../src/inventory-context.js';
import { createMappedTab } from '../src/tabs.js';
import { createEvaluatePhases } from '../src/evaluate-phases.js';
import { createBridge } from '../src/server.js';
import { summarizeDay, rollupDay, rollupPending, ROLLUP_VERSION } from '../src/log-rollup.js';
import { formatReport } from '../src/log-report.js';
import { isolatedSweep, isolatedLifecycle } from './sweep-fixture.js';

const target = { type: 'page', targetId: 'abc', browserContextId: 'def', url: 'https://example.test/' };
const native = () => [{ id: '123', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: '456', title: '', url: target.url, loading: false }] }] }];
const binding = () => ({ profileName: 'Alpha', targetId: 'abc', browserContextId: 'def', windowId: '123', tabId: '456' });
const args = { profileName: 'Alpha', tabId: '456' }, reuse = { reuseInventoryForBoundTab: true };
function fixture(options = {}) {
  let now = 1000, reads = 0, targetReads = 0, error, value = native(), pages = [target], observes = 0, prunes = 0;
  const bindings = new Map([['456', binding()]]);
  const read = createInventoryReader({ hotMs: 0, read: async () => { reads++; if (error) throw error; return structuredClone(value); }, now: () => now, file: null, log() {} });
  const reader = createMappedStateReader({ inventory: read, targets: async () => { targetReads++; return pages; }, bindings,
    observe: () => observes++, prune: () => prunes++, ...options });
  const context = { evaluatePhases: createEvaluatePhases(), write() {} };
  return { read, reader, bindings, context, lookup: (input = args, opts = reuse) => logContext.run(context, () => reader.tabTarget(input, opts)),
    now: () => now, age: ms => now += ms, pages: value => pages = value, inventory: next => value = next, fail: next => error = next,
    stats: () => ({ reads, targetReads, observes, prunes }) };
}

test('bound live tab reuses this process snapshot, checks CDP every time, and never extends its age', async () => {
  const f = fixture(); await f.read(); f.age(50);
  assert.equal((await f.lookup()).target, target);
  assert.deepEqual(f.context.inventoryReuse, { inventoryReuse: 'reused', inventoryAgeMs: 50 });
  assert.equal((await f.lookup({ profileName: 'Alpha', targetId: 'abc' })).target, target);
  assert.deepEqual(f.stats(), { reads: 1, targetReads: 2, observes: 0, prunes: 0 });
  f.age(59_950); await f.lookup();
  assert.deepEqual(f.context.inventoryReuse, { inventoryReuse: 'reused', inventoryAgeMs: 60_000 }, 'the default window');
  f.age(1); await f.lookup();
  assert.equal(f.context.inventoryReuse.inventoryReuse, 'too_old');
  assert.equal(f.stats().reads, 2);
});

for (const pages of [[], [{ ...target, type: 'worker' }], [{ ...target, browserContextId: 'different' }], [{ ...target, targetId: 'different' }]]) {
  for (const input of [args, { profileName: 'Alpha', targetId: 'abc' }]) test(`gone/replaced bound target cannot URL-fallback: ${JSON.stringify(pages)} ${JSON.stringify(input)}`, async () => {
    const f = fixture(); await f.read(); f.pages(pages);
    await assert.rejects(f.lookup(input), error => error.errorClass === 'target_closed' && error.step === 'tab_lookup');
    assert.equal(f.stats().reads, 1);
    assert.equal(f.context.inventoryReuse.inventoryReuse, 'reused');
  });
}

for (const [name, setup, reason, input = args] of [
  ['unbound', f => f.bindings.clear(), 'no_binding'],
  ['profile mismatch', f => f.bindings.get('456').profileName = 'Charlie', 'mismatch'],
  ['target disagreement', () => {}, 'mismatch', { ...args, targetId: 'other' }],
  ['tab disagreement', () => {}, 'no_binding', { ...args, tabId: 'other', targetId: 'abc' }],
  ['too old', () => {}, 'too_old'],
  ['backwards clock', () => {}, 'too_old'],
  ['missing native tab', f => f.inventory([{ id: '123', profiles: [{ name: 'Alpha', tabs: [] }] }]), 'not_in_snapshot'],
  ['native profile changed', f => f.inventory([{ id: '123', profiles: [{ name: 'Charlie', tabs: native()[0].profiles[0].tabs }] }]), 'not_in_snapshot']
]) test(`${name} uses the normal inventory read`, async () => {
  const f = fixture(); setup(f); await f.read();
  if (name === 'too old') f.age(60_001);
  if (name === 'backwards clock') f.age(-1);
  await f.lookup(input).catch(() => {});
  assert.equal(f.context.inventoryReuse.inventoryReuse, reason);
  assert.equal(f.stats().reads, 2); assert.equal(f.stats().targetReads, 1);
  assert.equal(f.stats().observes, 1); assert.equal(f.stats().prunes, 1);
});

// A tab this process created after the snapshot cannot be listed in it.
const withoutTab = () => [{ id: '123', profiles: [{ name: 'Alpha', index: 1, tabs: [] }] }];
const created = f => { markInventoryChanged(); f.bindings.get('456').createdEpoch = inventoryEpoch(); };
for (const input of [args, { profileName: 'Alpha', targetId: 'abc' }]) test(`a snapshot older than the bound tab covers it through its window and profile: ${JSON.stringify(input)}`, async () => {
  const f = fixture(); f.inventory(withoutTab()); await f.read(); created(f);
  assert.equal((await f.lookup(input)).target, target);
  assert.equal(f.context.inventoryReuse.inventoryReuse, 'reused');
  assert.deepEqual(f.stats(), { reads: 1, targetReads: 1, observes: 0, prunes: 0 });
  f.pages([{ ...target, targetId: 'same-url' }]);
  await assert.rejects(f.lookup(input), error => error.errorClass === 'target_closed');
  assert.equal(f.stats().reads, 1);
});

for (const [name, setup] of [
  ['read after the tab was created', async f => { created(f); await f.read(); }],
  ['without the tab\'s window', async f => { f.inventory([{ ...withoutTab()[0], id: '789' }]); await f.read(); created(f); }],
  ['without the tab\'s profile in its window', async f => { f.inventory([{ id: '123', profiles: [{ name: 'Charlie', tabs: [] }] }, { ...withoutTab()[0], id: '789' }]); await f.read(); created(f); }],
  ['of a binding with no creation date', async f => { await f.read(); markInventoryChanged(); }]
]) test(`a snapshot ${name} does not cover a tab it lacks`, async () => {
  const f = fixture(); f.inventory(withoutTab()); await setup(f);
  await f.lookup().catch(() => {});
  assert.equal(f.context.inventoryReuse.inventoryReuse, 'not_in_snapshot');
  assert.equal(f.stats().reads, 2); assert.equal(f.stats().prunes, 1);
});

// The same, dated on the reader's clock.
const createdNow = (f, extra = {}) => { created(f); Object.assign(f.bindings.get('456'), { createdAt: f.now(), ...extra }); };
test('a snapshot older than the bound tab ages from the native create, and reuse never moves that date', async () => {
  const f = fixture(); f.inventory(withoutTab()); await f.read(); f.age(70_000); createdNow(f);
  for (const [step, age] of [[0, 0], [1300, 1300], [58_700, 60_000]]) {
    f.age(step); assert.equal((await f.lookup()).inventoryAgeMs, age);
    assert.deepEqual(f.context.inventoryReuse, { inventoryReuse: 'reused', inventoryAgeMs: age });
  }
  assert.equal(f.stats().reads, 1);
  f.age(1); await f.lookup().catch(() => {});
  assert.equal(f.context.inventoryReuse.inventoryReuse, 'too_old'); assert.equal(f.stats().reads, 2);
});

test('a clock that stepped back past the create never reuses the older snapshot', async () => {
  const f = fixture(); f.inventory(withoutTab()); await f.read(); f.age(5000); createdNow(f); f.age(-1);
  await f.lookup().catch(() => {});
  assert.equal(f.context.inventoryReuse.inventoryReuse, 'too_old'); assert.equal(f.stats().reads, 2);
});

for (const [name, createdAt] of [['missing', undefined], ['not a number', NaN], ['before the snapshot', 999]]) test(`a creation date ${name} leaves the snapshot its own age`, async () => {
  const f = fixture(); f.inventory(withoutTab()); await f.read(); f.age(60_000); createdNow(f, { createdAt });
  assert.equal((await f.lookup()).inventoryAgeMs, 60_000);
  f.age(1); await f.lookup().catch(() => {});
  assert.equal(f.context.inventoryReuse.inventoryReuse, 'too_old');
});

test('a snapshot read after the tab was created keeps its own age and must list the tab', async () => {
  const f = fixture(); await f.read(); f.age(10_000); createdNow(f, { newWindow: true }); f.age(1000); await f.read(); f.age(60_000);
  assert.equal((await f.lookup()).inventoryAgeMs, 60_000, 'from its read, not from the create');
  f.age(1); await f.lookup(); assert.equal(f.context.inventoryReuse.inventoryReuse, 'too_old');
  f.inventory(withoutTab()); await f.read();
  delete f.context.inventoryReuse; // a tool call keeps its first miss
  await f.lookup().catch(() => {});
  assert.equal(f.context.inventoryReuse.inventoryReuse, 'not_in_snapshot');
});

for (const [name, newWindow, inventory, reason] of [
  ['a new window', true, () => [{ ...withoutTab()[0], id: '789' }], 'reused'],
  ['an existing window', false, () => [{ ...withoutTab()[0], id: '789' }], 'not_in_snapshot'],
  ['a window with no flag', undefined, () => [{ ...withoutTab()[0], id: '789' }], 'not_in_snapshot'],
  ['a new window of an unknown profile', true, () => [{ id: '789', profiles: [{ name: 'Charlie', index: 1, tabs: [] }] }], 'not_in_snapshot']
]) test(`a snapshot without the window of a tab made in ${name}: ${reason}`, async () => {
  const f = fixture(); f.inventory(inventory()); await f.read(); createdNow(f, { newWindow });
  await f.lookup().catch(() => {});
  assert.equal(f.context.inventoryReuse.inventoryReuse, reason); assert.equal(f.stats().reads, reason === 'reused' ? 1 : 2);
});

test('an older read that finishes last does not hide a newer one', async () => {
  const f = fixture(), replies = [], started = () => new Promise(resolve => replies.push(resolve));
  const read = createInventoryReader({ hotMs: 0, read: started, file: null, log() {} });
  const reader = createMappedStateReader({ inventory: read, targets: async () => [target], bindings: f.bindings, observe() {}, prune() {} });
  const lookup = () => logContext.run(f.context, () => reader.tabTarget(args, reuse));
  const older = read(); created(f);
  const newer = read(), epoch = inventoryEpoch();
  assert.equal(replies.length, 2);
  replies[1](withoutTab()); await newer;
  replies[0]([...withoutTab(), { id: '789', profiles: [] }]);
  assert.equal((await older).inventory.length, 2, 'its own caller still gets what it read');
  assert.equal(read.freshSnapshot().inventoryEpoch, epoch);
  assert.equal(read.freshSnapshot().inventory.length, 1);
  // The newer read shows the tab gone from its window, so the lookup reads again.
  const pending = lookup();
  for (let turn = 0; turn < 20 && replies.length < 3; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(replies.length, 3);
  replies[2](native()); await pending;
  assert.equal(f.context.inventoryReuse.inventoryReuse, 'not_in_snapshot');
  assert.equal(read.freshSnapshot().inventory[0].profiles[0].tabs.length, 1, 'a read of the same epoch still replaces it');
});

// Reads whose replies the test sends, on a clock it sets.
function ordered(t, { shared = false } = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-read-order-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = shared ? join(dir, 'snapshot.json') : null, replies = [], clock = { now: 1000 };
  const read = createInventoryReader({ hotMs: 0, timeoutCooldownMs: 15_000, file, readGuardFile: null, now: () => clock.now, log() {},
    read: () => new Promise((resolve, reject) => replies.push({ resolve, reject })) });
  return { file, replies, clock, read, timeout: () => Error('osascript timed out after 15000ms') };
}
const windows = count => Array.from({ length: count }, (_, index) => ({ id: String(index), profiles: [] }));

for (const shared of [false, true]) test(`an older read that finishes last does not become the stale fallback${shared ? ', in memory or in the shared file' : ''}`, async t => {
  const { file, replies, clock, read, timeout } = ordered(t, { shared });
  const older = read(); markInventoryChanged(); const newer = read();
  replies[1].resolve(windows(1)); await newer;
  clock.now = 7000; // past the shared file's 5 s write limit
  replies[0].resolve(windows(2));
  assert.equal((await older).inventory.length, 2, 'its own caller still gets what it read');
  if (shared) assert.deepEqual(loadInventorySnapshot(file).inventory, windows(1));
  clock.now = 8000;
  const failed = read({ allowStale: true }); replies[2].reject(timeout());
  const { inventory, inventoryStale, inventoryAgeMs } = await failed;
  assert.deepEqual({ inventory, inventoryStale, inventoryAgeMs }, { inventory: windows(1), inventoryStale: true, inventoryAgeMs: 7000 });
  // A read of the same epoch still replaces it.
  const same = read(); replies[3].resolve(windows(3)); await same;
  const again = read({ allowStale: true }); replies[4].reject(timeout());
  assert.equal((await again).inventory.length, 3);
});

test("an older read that finishes last stays out of the stale fallback also after another process's snapshot replaced the newer one", async t => {
  const { file, replies, clock, read, timeout } = ordered(t, { shared: true });
  const older = read(); markInventoryChanged(); const newer = read();
  replies[1].resolve(windows(1)); await newer;
  fs.writeFileSync(file, JSON.stringify({ ...inventorySnapshot(windows(3), 6000, 5000), pid: 1 }), { mode: 0o600 });
  clock.now = 7000;
  assert.equal(read.staleSnapshot().source, 'shared_file', 'the other process\'s snapshot was loaded');
  replies[0].resolve(windows(2)); assert.equal((await older).inventory.length, 2);
  assert.equal(loadInventorySnapshot(file).inventory.length, 3);
  clock.now = 8000;
  const failed = read({ allowStale: true }); replies[2].reject(timeout());
  const { inventory, inventoryStale, inventoryAgeMs } = await failed;
  assert.deepEqual({ inventory, inventoryStale, inventoryAgeMs }, { inventory: windows(3), inventoryStale: true, inventoryAgeMs: 2000 });
});

test('an older read that finishes during a timed-out one still shows that Dia answers', async t => {
  const { replies, clock, read, timeout } = ordered(t);
  const older = read(); markInventoryChanged(); const newer = read();
  replies[1].resolve(windows(1)); await newer;
  clock.now = 3000; const failed = read({ allowStale: true });
  clock.now = 10_000; replies[0].resolve(windows(2)); await older;
  clock.now = 18_000; replies[2].reject(timeout());
  assert.equal((await failed).inventory.length, 1);
  const next = read({ allowStale: true });
  assert.equal(replies.length, 4, 'no cooldown: the next read asks Dia');
  replies[3].resolve(windows(4)); assert.equal((await next).inventoryStale, false);
});

test('createMappedTab dates its binding from the native create, before its target resolves', async () => {
  const f = fixture(); f.bindings.clear(); f.inventory(withoutTab());
  let seed, lookups = 0;
  const before = inventoryEpoch();
  let clock = 5000;
  await createMappedTab('Alpha', target.url, { bindings: f.bindings, windowId: '123', now: () => clock, wait: async () => { clock += 100; }, navigate: async () => { clock += 9000; return {}; }, checkNavigation: async () => ({}),
    create: async (_profile, url) => { seed = url; return { tabId: '456' }; },
    targets: async () => { if (++lookups === 1) { await f.read(); return []; } return [{ ...target, url: seed }]; } });
  assert.equal(f.bindings.get('456').createdAt, 5000, 'before target polling and navigation');
  assert.equal(Object.hasOwn(f.bindings.get('456'), 'newWindow'), false);
  assert.ok(f.bindings.get('456').createdEpoch > before, 'even when create itself marks no change');
  assert.equal(f.read.freshSnapshot().inventoryEpoch, f.bindings.get('456').createdEpoch);
  await f.lookup().catch(() => {});
  assert.equal(f.context.inventoryReuse.inventoryReuse, 'not_in_snapshot', 'the read made meanwhile began after the tab existed');
});

test('no fresh snapshot does a full read and logs fresh', async () => {
  const f = fixture(); await f.lookup();
  assert.equal(f.context.inventoryReuse.inventoryReuse, 'fresh'); assert.equal(f.stats().reads, 1);
});
test('environment zero disables reuse', async t => {
  const prior = process.env.DIA_EVALUATE_INVENTORY_REUSE_MS;
  process.env.DIA_EVALUATE_INVENTORY_REUSE_MS = '0';
  t.after(() => prior === undefined ? delete process.env.DIA_EVALUATE_INVENTORY_REUSE_MS : process.env.DIA_EVALUATE_INVENTORY_REUSE_MS = prior);
  const f = fixture(); await f.read(); await f.lookup();
  assert.equal(f.context.inventoryReuse.inventoryReuse, 'disabled'); assert.equal(f.stats().reads, 2);
});
test('nonzero environment window is respected', async t => {
  const prior = process.env.DIA_EVALUATE_INVENTORY_REUSE_MS;
  process.env.DIA_EVALUATE_INVENTORY_REUSE_MS = '50';
  t.after(() => prior === undefined ? delete process.env.DIA_EVALUATE_INVENTORY_REUSE_MS : process.env.DIA_EVALUATE_INVENTORY_REUSE_MS = prior);
  const f = fixture(); await f.read(); f.age(50); await f.lookup(); assert.equal(f.stats().reads, 1);
  f.age(1); await f.lookup(); assert.equal(f.stats().reads, 2);
});

test('shared-file fallback never becomes a fresh process snapshot', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-reuse-shared-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'snapshot.json'); let now = 2000;
  await saveInventorySnapshot(inventorySnapshot(native(), 1000), file, () => now);
  const read = createInventoryReader({ file, now: () => now, read: async () => { throw Error('Dia scripting unavailable'); }, log() {} });
  assert.equal((await read({ allowStale: true })).inventoryStale, true);
  assert.equal(read.freshSnapshot(), undefined);
  const f = fixture({ inventory: read }); await f.lookup();
  assert.equal(f.context.inventoryReuse.inventoryReuse, 'fresh');
});

test('a newer shared snapshot does not reset the local native timestamp', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-reuse-shared-newer-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'snapshot.json'); let now = 1000, error;
  const read = createInventoryReader({ file, now: () => now, read: async () => { if (error) throw error; return native(); }, log() {} });
  await read(); now = 10_000;
  const changed = native(); changed[0].profiles[0].tabs = [];
  await saveInventorySnapshot(inventorySnapshot(changed, now), file, () => now);
  error = Error('Dia scripting unavailable');
  assert.equal((await read({ allowStale: true })).inventoryAgeMs, 0);
  assert.equal(read.freshSnapshot().inventoryAgeMs, 9000);
  assert.equal(read.freshSnapshot().inventory[0].profiles[0].tabs[0].id, '456');
});

for (const opts of [undefined, { mutation: true }, { ...reuse, mutation: true }]) test(`reuse requires evaluate opt in and a non-mutation lookup: ${JSON.stringify(opts)}`, async () => {
  const f = fixture(); await f.read(); await f.lookup(args, opts || {}); assert.equal(f.stats().reads, 2);
});

function bridgeFixture({ onEvaluate = () => {} } = {}) {
  const handlers = new Map(), rows = [], bindings = new Map([['456', binding()]]);
  let reads = 0, executions = 0, stopRead = false, entries = [{ id: 1, url: target.url, transitionType: 'typed' }];
  bindings.get('456').nav = { entryId: 1, entryIds: [1], index: 0 };
  const read = createInventoryReader({ hotMs: 0, read: async () => { reads++; if (stopRead) throw Error('fixture inventory stop'); return native(); }, file: null, log() {} });
  const bridge = createBridge({ logger: row => rows.push(safeLine(row)), server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(), windows: { readRegistry: () => [] }, tabs: { tabBindings: bindings },
    dia: { frontmostApp: async () => ({ name: 'Terminal', pid: 1 }), activateApp: async () => {}, createDiaTab: async () => { throw Error('unexpected native creation'); } },
    readInventory: read, cdp: { getBrowserTargets: async () => [target], callTarget: async () => ({ entries, currentIndex: entries.length - 1 }),
      evaluateTarget: async () => { executions++; onEvaluate(executions, read); return { result: { value: 2 } }; },
      navigateTarget: async () => ({}), screenshotTarget: async () => ({ data: '' }) } });
  return { bridge, handlers, rows, read, stopRead: () => stopRead = true, reads: () => reads, executions: () => executions, navigateOutside: () => entries.push({ id: 2, url: 'https://outside.test/', transitionType: 'typed' }) };
}

test('evaluate opts in, logs zero inventoryWait, and still blocks outside navigation', async () => {
  const f = bridgeFixture(); await f.read();
  const evaluate = () => f.handlers.get('dia_evaluate')({ ...args, expression: '1+1' });
  assert.equal(Boolean((await evaluate()).isError), false); assert.equal(f.executions(), 1);
  assert.equal(f.reads(), 1);
  const call = f.rows.find(row => row.name === 'tool.call');
  assert.equal(call.props.inventoryReuse, 'reused'); assert.ok(call.props.inventoryAgeMs >= 0); assert.equal(call.props.phaseMs.inventoryWait, 0);
  f.navigateOutside(); const blocked = await evaluate();
  assert.equal(JSON.parse(blocked.content[0].text).actionPerformed, false);
  assert.equal(f.executions(), 1); assert.equal(f.reads(), 1);
});

// 0.1.4: the other bound-tab CDP tools reuse the snapshot too; only dia_evaluate logs the reuse reason.
for (const tool of ['dia_page_state', 'dia_navigate', 'dia_screenshot']) test(`${tool} reuses a fresh snapshot for a bound tab without logging evaluate metadata`, async t => {
  const f = bridgeFixture(); await f.read();
  const result = await f.handlers.get(tool)({ ...args, url: 'https://example.test/next', format: 'png' });
  let path; try { path = JSON.parse(result.content[0].text).path; } catch { /* An error reply has no capture. */ }
  if (path) t.after(() => fs.rmSync(path, { force: true }));
  assert.equal(f.reads(), 1); assert.equal(f.rows.find(row => row.name === 'tool.call').props.inventoryReuse, undefined);
});
test('dia_page_state with breakHang keeps its fresh read for a reusable binding', async () => {
  const f = bridgeFixture(); await f.read();
  await f.handlers.get('dia_page_state')({ ...args, breakHang: true });
  assert.equal(f.reads(), 2);
});

for (const tool of ['dia_window_create', 'dia_window_close']) test(`${tool} still reads inventory`, async () => {
  const f = bridgeFixture(); await f.read();
  // Stop just after the native read: the window operation must reach it even
  // though this process already has a recent bound tab snapshot.
  f.stopRead();
  f.read.freshSnapshot = () => { throw Error('window tools must not query reuse'); };
  const result = await f.handlers.get(tool)({ profileName: 'Alpha', url: 'about:blank', windowId: '123' });
  assert.equal(result.isError, true); assert.match(result.content[0].text, /fixture inventory stop/);
  assert.equal(f.reads(), 2);
});

test('reuse rollup includes failures and legacy, respects filters, and rebuilds v33', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-reuse-report-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const day = '2026-11-20', now = new Date('2026-11-21T12:00:00Z');
  const row = (inventoryReuse, durationMs, ok = true, tool = 'dia_evaluate', origin = 'live') => safeLine({
    component: 'mcp', name: 'tool.call', kind: ok ? 'perf' : 'error', ok, durationMs, ids: { origin }, props: { tool, profile: 'Alpha', phaseMs: { inventoryWait: 0 }, inventoryReuse, inventoryAgeMs: 25 }
  }, new Date(`${day}T12:00:00Z`));
  const rows = [row('reused', 10), row('reused', 30, false), row('fresh', 500), row('no_binding', 1000, false),
    row('disabled', 1500), row('too_old', 2000), row('mismatch', 2500), row('not_in_snapshot', 3000), row(undefined, 9999, false),
    row('reused', 10000, true, 'dia_page_state'), row('reused', 10000, true, 'dia_evaluate', 'dev')];
  fs.writeFileSync(join(dir, `${day}.ndjson`), rows.map(JSON.stringify).join('\n') + '\n');
  const result = await summarizeDay(day, dir, { now, origin: 'live' });
  assert.deepEqual(result.inventoryReuse.counts, { reused: 2, fresh: 1, no_binding: 1, too_old: 1, disabled: 1, not_in_snapshot: 1, mismatch: 1, legacy: 1 });
  assert.deepEqual(result.inventoryReuse.durationMs, { reused: { count: 2, p50: 10, p95: 30 }, fresh: { count: 6, p50: 1500, p95: 3000 } });
  const report = formatReport(result);
  assert.match(report, /Inventory reuse: reused 2; fresh 1/); assert.match(report, /legacy 1/);
  assert.match(report, /Inventory reused: total duration p50 10.0, p95 30.0 ms \(2 calls; all outcomes/);
  assert.match(report, /Inventory fresh: total duration p50 1500.0, p95 3000.0/);
  assert.equal((await summarizeDay(day, dir, { now, origin: 'dev' })).inventoryReuse.counts.reused, 1);
  assert.equal((await summarizeDay(day, dir, { now, tool: 'dia_page_state' })).inventoryReuse.counts.reused, 0);
  const old = await rollupDay(day, dir, { now }); old.version = 33; delete old.inventoryReuse;
  fs.writeFileSync(join(dir, `rollup-${day}.json`), JSON.stringify(old));
  await rollupPending(day, dir, { now });
  const rebuilt = JSON.parse(fs.readFileSync(join(dir, `rollup-${day}.json`)));
  assert.equal(rebuilt.version, ROLLUP_VERSION); assert.ok(ROLLUP_VERSION > 33); assert.equal(rebuilt.inventoryReuse.counts.legacy, 1);
});

test('reuse log fields reject unknown reasons, negative ages and metadata on other tools', () => {
  for (const reason of ['SECRET', {}, null]) {
    const row = safeLine({ component: 'mcp', name: 'tool.call', kind: 'perf', props: { tool: 'dia_evaluate', phaseMs: { inventoryWait: 0 }, inventoryReuse: reason, inventoryAgeMs: 3 } });
    assert.equal(row.props.inventoryReuse, undefined); assert.equal(row.props.inventoryAgeMs, undefined);
  }
  for (const age of [-1, NaN, Infinity, 'SECRET']) {
    const row = safeLine({ component: 'mcp', name: 'tool.call', kind: 'perf', props: { tool: 'dia_evaluate', phaseMs: { inventoryWait: 0 }, inventoryReuse: 'reused', inventoryAgeMs: age } });
    assert.equal(row.props.inventoryAgeMs, undefined);
  }
});

for (const change of ['removed', 'profile', 'target', 'context', 'ownership']) test(`binding ${change} during CDP lookup forces fresh native verification`, async () => {
  let changed = false;
  const f = fixture({ targets: async () => {
    if (!changed) {
      changed = true;
      if (change === 'removed') f.bindings.clear();
      else f.bindings.get('456')[{ profile: 'profileName', target: 'targetId', context: 'browserContextId', ownership: 'windowId' }[change]] = 'changed';
    }
    return [target];
  } });
  await f.read(); await f.lookup().catch(() => {});
  assert.equal(f.stats().reads, 2); assert.equal(f.context.inventoryReuse.inventoryReuse, 'mismatch');
});

test('both native and target IDs may agree, including the default CDP context', async () => {
  const f = fixture({ targets: async () => [{ ...target, browserContextId: undefined }] });
  f.bindings.get('456').browserContextId = 'default';
  await f.read();
  const result = await f.lookup({ ...args, targetId: 'abc' });
  assert.equal(result.target.targetId, 'abc'); assert.equal(f.stats().reads, 1);
});

// Each race is exercised by native id, CDP id, and both ids. A same-URL
// replacement is deliberately present so an unsafe fallback would succeed.
for (const input of [args, { profileName: 'Alpha', targetId: 'abc' }, { ...args, targetId: 'abc' }]) {
  for (const disappearedAt of ['first lookup', 'fallback lookup']) {
    for (const replacement of ['gone', 'different context', 'worker']) test(`pruned binding pins original identity: ${disappearedAt}/${replacement}/${JSON.stringify(input)}`, async () => {
      const substitute = { ...target, targetId: 'xyz' };
      const original = replacement === 'gone' ? [] : [{ ...target, ...(replacement === 'worker' ? { type: 'worker' } : { browserContextId: 'other' }) }];
      let targetCalls = 0;
      const f = fixture({ targets: async () => {
        targetCalls++;
        f.bindings.clear();
        return disappearedAt === 'fallback lookup' && targetCalls === 1 ? [target, substitute] : [...original, substitute];
      } });
      await f.read();
      await assert.rejects(f.lookup(input), error => error.errorClass === 'target_closed');
      assert.equal(f.stats().reads, disappearedAt === 'first lookup' ? 1 : 2);
    });
  }
}

for (const [name, prefill, expire, alwaysFail, reason] of [
  ['fresh then reused', false, false, false, 'fresh'],
  ['reused then reused', true, false, false, 'reused'],
  ['reused then fresh', true, true, false, 'fresh'],
  ['fresh then reused failure', false, false, true, 'fresh']
]) test(`socket retry logs the whole call: ${name}`, async () => {
  const f = bridgeFixture({ onEvaluate: (attempt, read) => {
    if (attempt === 1 || alwaysFail) {
      if (expire) read.freshSnapshot = () => undefined;
      throw Error('Unable to open target abc');
    }
  } });
  if (prefill) await f.read();
  const result = await f.handlers.get('dia_evaluate')({ ...args, expression: '1+1' });
  assert.equal(Boolean(result.isError), alwaysFail);
  assert.equal(f.executions(), 2);
  assert.equal(f.reads(), expire ? 2 : 1);
  const call = f.rows.find(row => row.name === 'tool.call');
  assert.equal(call.props.inventoryReuse, reason);
  if (reason === 'reused') { assert.equal(call.props.phaseMs.inventoryWait, 0); assert.ok(call.props.inventoryAgeMs >= 0); }
  else { assert.ok(call.props.phaseMs.inventoryWait > 0); assert.equal(call.props.inventoryAgeMs, undefined); }
});
