import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseProcessSample, resourceProps, footprintTotals, createResourceSampler } from '../src/resource-sample.js';
import { readFootprints } from '../src/footprint.js';
import { windowMemory, measureWindowCpu, attributeProcesses } from '../src/process-attribution.js';
import { reportLongLivedWindows } from '../src/long-lived-windows.js';
import { readRegistry } from '../src/windows.js';
import { safeLine } from '../src/toollog.js';
import { summarizeDay, readDailyTrend, ROLLUP_VERSION } from '../src/log-rollup.js';
import { formatReport } from '../src/log-report.js';

const temp = t => { const dir = mkdtempSync(join(tmpdir(), 'dia-memory-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const start = 'Mon Nov 30 10:00:00 2026';
const proc = (pid, ppid, rss, command) => `${pid} ${ppid} 0 1.0 ${rss} 01:00:00 ${start} ${command}`;
const helper = '/Applications/Dia.app/Contents/Frameworks/ArcCore.framework/Helpers';
const renderer = `${helper}/Browser Helper (Aperitif Renderer).app/Contents/MacOS/Browser Helper (Aperitif Renderer) --type=renderer`;
const psText = [
  proc(100, 1, 600_000, '/Applications/Dia.app/Contents/MacOS/Dia --remote-debugging-port=9222'),
  proc(101, 100, 120_000, `${helper}/Browser Helper (Aperitif).app/Contents/MacOS/Browser Helper (Aperitif) --type=gpu-process`),
  proc(102, 100, 50_000, renderer),
  proc(103, 100, 1_000_000, `${renderer} --extension-process`),
  proc(104, 100, 10_000, `${helper}/Browser Helper (Aperitif).app/Contents/MacOS/Browser Helper (Aperitif) --type=utility`),
  proc(105, 104, 5_000, '/Applications/Dia.app/Contents/Resources/agent-server-resources/dist/agent-server --app-name Dia'),
  // Another Chromium's renderer and a sibling of Dia are not Dia's tree.
  proc(200, 1, 999_999, '/Other/Browser Helper (Aperitif Renderer) --type=renderer'),
  proc(201, 1, 999_999, '/Applications/Other.app/Contents/MacOS/Other')
].join('\n');

test('Dia tree counts and RSS by role include grandchildren and exclude other browsers', () => {
  let tree;
  const parsed = parseProcessSample(psText, { onDiaTree: rows => { tree = rows; } });
  assert.deepEqual({ count: parsed.diaProcCount, renderers: parsed.diaRendererCount, total: parsed.diaRssTotalKiB, main: parsed.diaRssMainKiB,
    gpu: parsed.diaRssGpuKiB, rendererRss: parsed.diaRssRenderersKiB, max: parsed.diaRssMaxRendererKiB },
  { count: 6, renderers: 2, total: 1_785_000, main: 600_000, gpu: 120_000, rendererRss: 1_050_000, max: 1_000_000 });
  assert.deepEqual(tree.map(row => [row.pid, row.role]), [[100, 'main'], [101, 'gpu'], [102, 'renderer'], [103, 'renderer'], [104, 'other'], [105, 'other']]);
});

test('no Dia means no Dia tree fields; Dia without renderers omits the largest-renderer field', () => {
  let tree = 'unset';
  const none = parseProcessSample(psText.split('\n').slice(6).join('\n'), { onDiaTree: rows => { tree = rows; } });
  assert.deepEqual(tree, []);
  for (const key of Object.keys(none)) assert.doesNotMatch(key, /^diaProc|^diaRss|^diaRenderer/);
  const bare = parseProcessSample(psText.split('\n').filter(line => !/--type=renderer/.test(line)).join('\n'));
  assert.equal(bare.diaRendererCount, 0); assert.equal(bare.diaRssRenderersKiB, 0); assert.equal(bare.diaRssMaxRendererKiB, undefined);
});

test('resource props keep the Dia memory fields additively and drop malformed ones', () => {
  const props = resourceProps({ diaProcCount: 6, diaRendererCount: 2, diaRssTotalKiB: 1, diaRssMainKiB: 2, diaRssGpuKiB: 3, diaRssRenderersKiB: 4, diaRssMaxRendererKiB: 5,
    diaFootprintPids: 6, diaFootprintTotalKiB: 7, diaFootprintMainKiB: 8, diaFootprintGpuKiB: 9, diaFootprintRenderersKiB: 10, diaFootprintMaxRendererKiB: 11,
    diaFootprintError: 'timeout', gpuPcpu: 2 });
  assert.equal(props.diaFootprintMaxRendererKiB, 11); assert.equal(props.diaFootprintError, 'timeout'); assert.equal(props.gpuPcpu, 2);
  const bad = resourceProps({ diaProcCount: -1, diaRssTotalKiB: 'PRIVATE', diaRssGpuKiB: Infinity, diaFootprintError: 'PRIVATE /Users/x' });
  for (const key of ['diaProcCount', 'diaRssTotalKiB', 'diaRssGpuKiB', 'diaFootprintError']) assert.equal(bad[key], undefined);
  // The shared HTTP daemon's lines keep numeric memory fields; only host fields are stripped.
  const line = safeLine({ component: 'resources', kind: 'event', name: 'resource.sample', ok: true, ids: { transport: 'http', origin: 'live' },
    props: { diaProcCount: 6, diaRssTotalKiB: 10, diaFootprintTotalKiB: 20, host: 'private.test' } });
  assert.deepEqual([line.props.diaProcCount, line.props.diaRssTotalKiB, line.props.diaFootprintTotalKiB, line.props.host], [6, 10, 20, undefined]);
});

test('footprint totals by role; pids that exited after ps are missing, not zero', () => {
  const tree = [{ pid: 1, role: 'main' }, { pid: 2, role: 'gpu' }, { pid: 3, role: 'renderer' }, { pid: 4, role: 'renderer' }, { pid: 5, role: 'other' }];
  assert.deepEqual(footprintTotals(tree, new Map([[1, 100], [2, 20], [3, 7], [4, 9], [5, 1]])), { diaFootprintPids: 5, diaFootprintTotalKiB: 137,
    diaFootprintMainKiB: 100, diaFootprintGpuKiB: 20, diaFootprintRenderersKiB: 16, diaFootprintMaxRendererKiB: 9 });
});

// Every way the read can come back short: a role nobody read logs no field, never 0.
const readTable = [
  ['all read', [[1, 100], [2, 20], [3, 7], [4, 9], [5, 1]], { diaFootprintPids: 5, diaFootprintTotalKiB: 137, diaFootprintMainKiB: 100, diaFootprintGpuKiB: 20, diaFootprintRenderersKiB: 16, diaFootprintMaxRendererKiB: 9 }],
  ['none read (EPERM/ESRCH for every pid)', [], { diaFootprintPids: 0, diaFootprintError: 'error' }],
  ['main missing', [[2, 20], [3, 7], [4, 9], [5, 1]], { diaFootprintPids: 4, diaFootprintTotalKiB: 37, diaFootprintGpuKiB: 20, diaFootprintRenderersKiB: 16, diaFootprintMaxRendererKiB: 9 }],
  ['gpu missing', [[1, 100], [3, 7], [4, 9], [5, 1]], { diaFootprintPids: 4, diaFootprintTotalKiB: 117, diaFootprintMainKiB: 100, diaFootprintRenderersKiB: 16, diaFootprintMaxRendererKiB: 9 }],
  ['every renderer missing', [[1, 100], [2, 20], [5, 1]], { diaFootprintPids: 3, diaFootprintTotalKiB: 121, diaFootprintMainKiB: 100, diaFootprintGpuKiB: 20 }],
  ['some renderers missing', [[1, 100], [2, 20], [4, 9], [5, 1]], { diaFootprintPids: 4, diaFootprintTotalKiB: 130, diaFootprintMainKiB: 100, diaFootprintGpuKiB: 20, diaFootprintRenderersKiB: 9, diaFootprintMaxRendererKiB: 9 }],
  ['only an other-role pid read', [[5, 1]], { diaFootprintPids: 1, diaFootprintTotalKiB: 1 }],
  ['zero footprint is a real reading', [[1, 0]], { diaFootprintPids: 1, diaFootprintTotalKiB: 0, diaFootprintMainKiB: 0 }]
];
for (const [name, entries, expected] of readTable) test(`footprint totals: ${name}`, () => {
  const tree = [{ pid: 1, role: 'main' }, { pid: 2, role: 'gpu' }, { pid: 3, role: 'renderer' }, { pid: 4, role: 'renderer' }, { pid: 5, role: 'other' }];
  assert.deepEqual(footprintTotals(tree, new Map(entries)), expected);
});

test('footprint totals: a tree without a GPU process logs no GPU field', () => {
  assert.deepEqual(footprintTotals([{ pid: 1, role: 'main' }, { pid: 3, role: 'renderer' }], new Map([[1, 10], [3, 5]])),
    { diaFootprintPids: 2, diaFootprintTotalKiB: 15, diaFootprintMainKiB: 10, diaFootprintRenderersKiB: 5, diaFootprintMaxRendererKiB: 5 });
});

test('an empty footprint answer is logged as unavailable and never enters the rollup as 0 GiB', async t => {
  const f = sampler(t, { footprints: async () => new Map() });
  await f.sample({ trigger: 'timer', windows: [] });
  const props = f.events[0].props;
  assert.equal(f.events[0].ok, true); assert.equal(props.diaFootprintError, 'error'); assert.equal(props.diaFootprintPids, 0);
  for (const key of Object.keys(props)) if (/^diaFootprint.*KiB$/.test(key)) assert.fail(`unexpected ${key}`);
  const dir = temp(t);
  writeDay(dir, day, [sampleLine('01:00:00', props), sampleLine('02:00:00', mem(100, 6_000_000, 18_000_000))]);
  const result = await summarizeDay(day, dir, { now, origin: 'live' });
  assert.deepEqual(result.resources.diaFootprintKiB.total, { count: 1, p50: 18_000_000, max: 18_000_000 });
  assert.deepEqual(result.resources.diaFootprintErrors, { error: 1 });
  assert.equal(result.trend.diaFootprintMaxKiB, 18_000_000);
});

test('readFootprints is one isolated python call with only the asked pids and sane values', async () => {
  const calls = [];
  const run = async (cmd, args, options) => { calls.push({ cmd, args, options }); return { stdout: JSON.stringify({ 10: 2048, 11: -1, 12: 'x', 99: 5, 13: 1.5 }) }; };
  const result = await readFootprints([10, 11, 12, 13, 10, 0, -4, 'PRIVATE'], { run });
  assert.deepEqual([...result], [[10, 2048]]);
  assert.equal(calls.length, 1); assert.equal(calls[0].cmd, '/usr/bin/python3');
  assert.equal(calls[0].args[0], '-I'); assert.deepEqual(calls[0].args.slice(3), ['10', '11', '12', '13']);
  assert.equal(calls[0].options.timeout, 2000); assert.equal(calls[0].options.killSignal, 'SIGKILL');
  assert.deepEqual([...await readFootprints([], { run })], []); assert.equal(calls.length, 1);
});

test('readFootprints reads this process on macOS', { skip: process.platform !== 'darwin' }, async () => {
  const result = await readFootprints([process.pid]);
  assert.ok(result.get(process.pid) > 1024);
});

function sampler(t, extra = {}) {
  const dir = temp(t), events = [];
  const emit = (name, fields) => events.push(safeLine({ component: 'resources', kind: fields.ok === false ? 'error' : 'event', name, ...fields }));
  return { events, sample: createResourceSampler({ dir, origin: 'dev', emit, ps: async () => ({ stdout: psText }), ...extra }) };
}

test('sampler logs footprints for exactly the Dia tree pids', async t => {
  let asked;
  const f = sampler(t, { footprints: async pids => { asked = pids; return new Map(pids.map(pid => [pid, pid])); } });
  await f.sample({ trigger: 'timer', windows: [] });
  assert.deepEqual(asked, [100, 101, 102, 103, 104, 105]);
  const props = f.events[0].props;
  assert.equal(f.events[0].ok, true);
  assert.deepEqual([props.diaProcCount, props.diaRssTotalKiB, props.diaFootprintPids, props.diaFootprintTotalKiB, props.diaFootprintRenderersKiB], [6, 1_785_000, 6, 615, 205]);
  assert.equal(props.failedStep, undefined);
});

for (const [name, error, expected] of [['timeout', Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL' }), 'timeout'],
  ['exit', Object.assign(new Error('exit 1'), { code: 1 }), 'error'], ['bad JSON', new SyntaxError('Unexpected token'), 'error']]) {
  test(`footprint ${name} keeps the ps sample and names why footprint is missing`, async t => {
    const f = sampler(t, { footprints: async () => { throw error; } });
    await f.sample({ trigger: 'timer', windows: [] });
    const props = f.events[0].props;
    assert.equal(f.events[0].ok, true); assert.equal(props.diaFootprintError, expected);
    assert.equal(props.diaProcCount, 6); assert.equal(props.diaFootprintTotalKiB, undefined); assert.equal(props.failedStep, undefined);
  });
}

test('a stubbed ps never pairs with real footprints; ps failure logs no Dia fields', async t => {
  const stub = sampler(t);
  await stub.sample({ trigger: 'timer', windows: [] });
  assert.equal(stub.events[0].props.diaFootprintPids, undefined); assert.equal(stub.events[0].props.diaProcCount, 6);
  let called = false;
  const failed = sampler(t, { ps: async () => { throw Object.assign(new Error('ps'), { code: 1 }); }, footprints: async () => { called = true; return new Map(); } });
  await failed.sample({ trigger: 'timer', windows: [] });
  assert.equal(failed.events[0].ok, false); assert.equal(failed.events[0].props.failedStep, 'ps');
  assert.equal(called, false); assert.equal(failed.events[0].props.diaProcCount, undefined);
});

const snapshot = (pids, extra = {}) => ({ processes: pids.map(([id, rssKiB, startTime = 1]) => ({ id, type: 'renderer', startTime, ...(rssKiB === undefined ? {} : { rssKiB }) })), ...extra });
test('window memory: exclusive sum, shared and mixed renderers, identity, missing values, target churn', () => {
  const before = snapshot([[10, 1], [11, 1], [12, 1]]), after = snapshot([[10, 100], [11, 200], [12, 400]]);
  const footprints = new Map([[10, 1000], [11, 2000], [12, 4000]]);
  const memory = input => windowMemory({ before, after, footprints, ...input });
  assert.deepEqual(memory({ rendererPids: [10, 11], exclusive: [10, 11] }), { rendererCount: 2, rssKiB: 300, footprintKiB: 3000 });
  // A window on one exclusive and one shared renderer counts only the exclusive one.
  assert.deepEqual(memory({ rendererPids: [10, 12], exclusive: [10] }), { rendererCount: 2, rssKiB: 100, footprintKiB: 1000 });
  assert.deepEqual(memory({ rendererPids: [12], exclusive: [] }), { rendererCount: 1, memoryReason: 'shared_renderer' });
  assert.deepEqual(memory({ rendererPids: [], exclusive: [] }), { rendererCount: 0, memoryReason: 'frame_pid_mapping_missing' });
  assert.deepEqual(memory({ rendererPids: [10], exclusive: [10], targetsStable: false }), { rendererCount: 1, memoryReason: 'targets_changed' });
  assert.deepEqual(memory({ rendererPids: [10], exclusive: [10], after: snapshot([[10, 100, 2]]) }), { rendererCount: 1, memoryReason: 'renderer_identity_unavailable' });
  assert.deepEqual(memory({ rendererPids: [10], exclusive: [10], after: snapshot([]) }), { rendererCount: 1, memoryReason: 'renderer_identity_unavailable' });
  assert.deepEqual(memory({ rendererPids: [10], exclusive: [10], after: snapshot([[10]]) }), { rendererCount: 1, footprintKiB: 1000 });
  assert.deepEqual(memory({ rendererPids: [10, 11], exclusive: [10, 11], footprints: new Map([[10, 5]]) }), { rendererCount: 2, rssKiB: 300 });
  assert.deepEqual(memory({ rendererPids: [10], exclusive: [10], after: snapshot([[10]]), footprints: null }), { rendererCount: 1, memoryReason: 'process_snapshot_unavailable' });
});

// Browser-target CDP only: the mapping, two ps snapshots and one footprint read for exclusive renderers.
function measureFixture({ shared = false } = {}) {
  const page = id => ({ id, profiles: [{ name: 'Alpha', tabs: [{ id: `${id}-tab`, url: `https://${id}.test/` }] }] });
  const inventory = [page('aaaa'), page('bbbb')];
  const registry = [{ windowId: 'aaaa', pid: 99, createdAt: '2026-11-22T00:00:00Z', seedTargetId: 'aa' }, { windowId: 'bbbb', pid: 99, createdAt: '2026-11-22T00:00:00Z', seedTargetId: 'bb' }];
  const targets = [{ targetId: 'aa', type: 'page', url: 'https://aaaa.test/' }, { targetId: 'bb', type: 'page', url: 'https://bbbb.test/' }];
  const processes = [{ id: 10, type: 'renderer', cpuTime: 1, startTime: 5, rssKiB: 300 }, { id: 20, type: 'renderer', cpuTime: 1, startTime: 6, rssKiB: 700 }];
  const traceEvents = [{ name: 'frame', args: { frame: 'aa', processId: 10 } }, { name: 'frame', args: { frame: 'bb', processId: shared ? 10 : 20 } }];
  let clock = 0;
  return { inventory, registry, windowIds: ['aaaa', 'bbbb'], now: () => clock, wait: async ms => { clock += ms; },
    sample: async () => ({ at: clock, targets: structuredClone(targets), processes: structuredClone(processes) }),
    attribute: async () => attributeProcesses({ inventory, registry, targets, traceEvents, before: processes, after: processes }) };
}

test('measureWindowCpu adds renderer memory per window (exclusive renderers only) and every renderer to a bucket', async () => {
  const asked = [];
  const measured = await measureWindowCpu({ ...measureFixture(), footprints: async pids => { asked.push(pids); return new Map([[10, 3000], [20, 7000]]); } });
  assert.deepEqual(asked, [[10, 20]]);
  assert.deepEqual(measured.perWindow.map(row => [row.windowId, row.rendererCount, row.rssKiB, row.footprintKiB]), [['aaaa', 1, 300, 3000], ['bbbb', 1, 700, 7000]]);
  assert.deepEqual(measured.rendererBuckets.window, { renderers: 2, rssKiB: 1000, footprintKiB: 10000 });
  const shared = await measureWindowCpu({ ...measureFixture({ shared: true }), footprints: async pids => { asked.push(pids); return new Map([[10, 3000], [20, 7000]]); } });
  // A shared renderer's memory is never split between windows; it is counted once, in its bucket.
  assert.deepEqual(asked[1], [10, 20]);
  assert.deepEqual(shared.perWindow.map(row => [row.shared, row.rssKiB, row.memoryReason]), [[true, undefined, 'shared_renderer'], [true, undefined, 'shared_renderer']]);
  assert.deepEqual(shared.rendererBuckets.shared, { renderers: 1, rssKiB: 300, footprintKiB: 3000 });
  assert.deepEqual(shared.rendererBuckets.no_frame_evidence, { renderers: 1, rssKiB: 700, footprintKiB: 7000 });
  const failing = await measureWindowCpu({ ...measureFixture(), footprints: async () => { throw new Error('python'); } });
  assert.deepEqual(failing.perWindow.map(row => [row.rssKiB, row.footprintKiB]), [[300, undefined], [700, undefined]]);
});

const at = Date.parse('2026-11-22T12:00:00Z'), old = new Date(at - 10_800_000).toISOString();
const page = id => ({ id, profiles: [{ name: 'Alpha', tabs: [{ id: `${id}-tab`, url: `https://${id}.test/` }] }] });
const owner = (id, extra = {}) => ({ windowId: id, pid: 99, createdAt: old, lastUsedAt: at - 3_600_000, profileName: 'Alpha', ...extra });
const longLived = { now: () => at, pid: 50, alive: () => false, assertLeader() {} };

test('windows.long_lived ranks flagged windows by memory and totals the measured ones', async () => {
  const ids = ['aaaa', 'bbbb', 'cccc'];
  const result = await reportLongLivedWindows({ ...longLived, inventory: ids.map(page), registry: ids.map(id => owner(id)),
    measure: async () => ({ attribution: 'unavailable', attributionReason: 'shared_renderer', perWindow: [
      { windowId: 'aaaa', rendererPids: [1], rendererCount: 1, rssKiB: 100, footprintKiB: 1000, cpuPct: 1 },
      { windowId: 'bbbb', rendererPids: [2, 3], rendererCount: 2, shared: true, memoryReason: 'shared_renderer' },
      { windowId: 'cccc', rendererPids: [4], rendererCount: 1, rssKiB: 500, footprintKiB: 5000, cpuPct: 0 }] }) });
  assert.deepEqual(result.rows.map(row => row.windowId), ['cccc', 'aaaa', 'bbbb']);
  assert.deepEqual([result.props.memoryWindows, result.props.rssKiB, result.props.footprintKiB], [2, 600, 6000]);
  assert.deepEqual(result.rows.map(row => [row.rendererCount, row.memoryReason]), [[1, undefined], [1, undefined], [2, 'shared_renderer']]);
  const line = safeLine({ component: 'windows', kind: 'event', name: 'windows.long_lived', props: result.props });
  assert.deepEqual(line.props.windows.map(row => [row.rendererCount, row.rssKiB, row.footprintKiB, row.memoryReason]),
    [[1, 500, 5000, undefined], [1, 100, 1000, undefined], [2, undefined, undefined, 'shared_renderer']]);
  assert.deepEqual([line.props.memoryWindows, line.props.rssKiB, line.props.footprintKiB], [2, 600, 6000]);
});

test('unmeasured windows say why, and a failed measurement leaves no memory', async () => {
  const result = await reportLongLivedWindows({ ...longLived, inventory: [page('aaaa')], registry: [owner('aaaa')],
    measure: async () => { throw new Error('ps'); } });
  assert.equal(result.rows[0].memoryReason, 'process_snapshot_unavailable'); assert.equal(result.rows[0].rendererCount, 0);
  assert.deepEqual([result.props.memoryWindows, result.props.rssKiB, result.props.footprintKiB], [0, null, null]);
  const unmapped = await reportLongLivedWindows({ ...longLived, inventory: [page('aaaa')], registry: [owner('aaaa')],
    measure: async () => ({ attribution: 'unavailable', attributionReason: 'frame_pid_mapping_missing', perWindow: [] }) });
  assert.equal(unmapped.rows[0].memoryReason, 'frame_pid_mapping_missing');
  const line = safeLine({ component: 'windows', kind: 'event', name: 'windows.long_lived', props: { windows: [
    { owner: 'orphaned_agent', windowId: 'aaaa', memoryReason: 'PRIVATE https://x.test', rssKiB: -1, footprintKiB: 1.5, rendererCount: 'x' }] } });
  assert.deepEqual(line.props.windows[0].memoryReason, 'other');
  for (const key of ['rssKiB', 'footprintKiB', 'rendererCount']) assert.equal(line.props.windows[0][key], undefined);
  assert.doesNotMatch(JSON.stringify(line), /PRIVATE|x\.test/);
});

test('dia_windows longLived shows the last pass memory; older schedule files show none', t => {
  const dir = temp(t);
  const createdAt = old;
  writeFileSync(join(dir, 'aaaa.json'), JSON.stringify({ windowId: 'aaaa', pid: 99, createdAt }));
  writeFileSync(join(dir, 'bbbb.json'), JSON.stringify({ windowId: 'bbbb', pid: 99, createdAt }));
  writeFileSync(join(dir, 'sweep-schedule'), JSON.stringify({ longLivedResults: [
    { windowId: 'aaaa', pid: 99, createdAt, hot: false, cpuPct: 1, at, rendererCount: 2, shared: false, rssKiB: 300, footprintKiB: 900 },
    { windowId: 'bbbb', pid: 99, createdAt, hot: false, cpuPct: 1, at }] }));
  const entries = Object.fromEntries(readRegistry(dir).map(entry => [entry.windowId, entry.longLived]));
  assert.deepEqual(entries.aaaa, { at, hot: false, cpuPct: 1, rendererCount: 2, rssKiB: 300, footprintKiB: 900, shared: false });
  assert.deepEqual(entries.bbbb, { at, hot: false, cpuPct: 1 });
});

const day = '2026-12-02', now = new Date('2026-12-03T01:00:00Z');
const sampleLine = (ts, props) => ({ ts: `${day}T${ts}Z`, tool: 'dia', component: 'resources', kind: 'event', name: 'resource.sample', ok: true, ids: { origin: 'live', pid: '1' }, props });
const longLine = (ts, windows, extra = {}) => ({ ts: `${day}T${ts}Z`, tool: 'dia', component: 'windows', kind: 'event', name: 'windows.long_lived', ids: { origin: 'live', pid: '1' },
  props: { checked: windows.length, flagged: windows.length, keepOpen: 0, hot: 0, attribution: 'ok', windows, ...extra } });
const writeDay = (dir, date, lines) => writeFileSync(join(dir, `${date}.ndjson`), lines.map(line => JSON.stringify(line)).join('\n') + '\n');
const mem = (procs, total, footprint, extra = {}) => ({ diaProcCount: procs, diaRendererCount: procs - 8, diaRssTotalKiB: total, diaRssMainKiB: 600_000, diaRssGpuKiB: 120_000,
  diaRssRenderersKiB: total - 720_000, diaRssMaxRendererKiB: 1_000_000, diaFootprintPids: procs, diaFootprintTotalKiB: footprint, diaFootprintMainKiB: 2_000_000,
  diaFootprintGpuKiB: 500_000, diaFootprintRenderersKiB: footprint - 2_500_000, diaFootprintMaxRendererKiB: 3_000_000, ...extra });

test(`rollup v${ROLLUP_VERSION} summarises Dia memory, mixes with legacy samples, and keeps each window's largest memory`, async t => {
  assert.ok(ROLLUP_VERSION >= 51, "#89 memory fields arrived in rollup 51");
  const dir = temp(t);
  writeDay(dir, day, [
    sampleLine('01:00:00', { gpuPresent: true, gpuPcpu: 1, rendererCount: 90 }),
    sampleLine('02:00:00', mem(86, 5_000_000, 13_000_000)),
    sampleLine('03:00:00', mem(108, 7_000_000, 18_000_000)),
    sampleLine('04:00:00', { ...mem(100, 6_000_000, 0), diaFootprintTotalKiB: undefined, diaFootprintError: 'timeout' }),
    longLine('05:00:00', [{ windowId: 'aaaa', owner: 'orphaned_agent', keepOpen: true, hosts: ['a.test'], ageMs: 1, rendererCount: 1, rssKiB: 100, footprintKiB: 900 },
      { windowId: 'bbbb', owner: 'other_agent', hosts: ['b.test'], ageMs: 1, rendererCount: 2, memoryReason: 'shared_renderer' }], { memoryWindows: 1, rssKiB: 100, footprintKiB: 900 }),
    longLine('06:00:00', [{ windowId: 'aaaa', owner: 'orphaned_agent', keepOpen: true, hosts: ['a.test'], ageMs: 2, rendererCount: 1, rssKiB: 150, footprintKiB: 1200 },
      { windowId: 'cccc', owner: 'orphaned_agent', hosts: ['c.test'], ageMs: 2, rendererCount: 1, rssKiB: 400 }], { memoryWindows: 2, rssKiB: 550, footprintKiB: 1200 })
  ]);
  const result = await summarizeDay(day, dir, { now, origin: 'live' });
  const r = result.resources;
  assert.deepEqual(r.diaProcCount, { count: 3, p50: 100, max: 108 });
  assert.deepEqual(r.diaRssKiB.total, { count: 3, p50: 6_000_000, max: 7_000_000 });
  assert.deepEqual(r.diaFootprintKiB.total, { count: 2, p50: 13_000_000, max: 18_000_000 });
  assert.deepEqual(r.diaFootprintErrors, { timeout: 1 });
  assert.deepEqual(result.trend.diaProcMax, 108); assert.equal(result.trend.diaFootprintMaxKiB, 18_000_000); assert.equal(result.trend.diaRssMaxKiB, 7_000_000);
  assert.deepEqual(r.longLived.topMemory.map(row => [row.windowId, row.footprintKiB, row.rssKiB]), [['aaaa', 1200, 150], ['cccc', null, 400]]);
  assert.deepEqual([r.longLived.memoryWindows, r.longLived.rssKiBMax, r.longLived.footprintKiBMax], [2, 550, 1200]);
  const text = formatReport(result);
  assert.match(text, /Dia processes p50\/max 100\/108 \(renderers p50\/max 92\/100; 3 samples\)/);
  assert.match(text, /Dia footprint GiB p50\/max: total 12\.40\/17\.17, .*\(2 samples; unavailable timeout 1; what Mac Guard reports\)/);
  assert.match(text, /Dia RSS GiB p50\/max: total 5\.72\/6\.68/);
  assert.match(text, /Long-lived window memory: max per pass footprint 1\.2 MiB, RSS 0\.5 MiB over 2 windows max; top: a\.test orphaned_agent keepOpen 1\.2 MiB footprint, 1 renderers, cpu unavailable; c\.test orphaned_agent 0\.4 MiB RSS/);
});

test('legacy day: no Dia tree fields prints one plain line, and older rollups trend as unknown', async t => {
  const dir = temp(t);
  writeDay(dir, day, [sampleLine('01:00:00', { gpuPresent: true, gpuPcpu: 1, rendererCount: 90 }),
    longLine('02:00:00', [{ windowId: 'aaaa', owner: 'orphaned_agent', hosts: [], ageMs: 1, rendererPids: [] }], { attribution: 'unavailable', attributionReason: 'frame_pid_mapping_missing' })]);
  const result = await summarizeDay(day, dir, { now, origin: 'live' });
  const text = formatReport(result);
  assert.match(text, /Dia processes and memory: not logged \(samples predate Dia tree fields\)/);
  assert.match(text, /Long-lived window memory: none measured \(1 hourly passes/);
  assert.doesNotMatch(text, /NaN|undefined/);
  writeFileSync(join(dir, 'rollup-2026-12-01.json'), JSON.stringify({ version: 50, day: '2026-12-01', origin: 'live',
    trend: { day: '2026-12-01', windowCount: { max: 10, p95: 9 }, tabCount: { max: 100, p95: 90 }, bridgesMax: 3 }, resources: { bridgesMax: 3 } }));
  const trend = await readDailyTrend('2026-12-01', dir, { origin: 'live' });
  assert.deepEqual(trend, { day: '2026-12-01', windowCount: { max: 10, p95: 9 }, tabCount: { max: 100, p95: 90 }, bridgesMax: 3 });
  const lines = formatReport({ ...result, dailyTrend: [trend, result.trend] }).split('\n');
  assert.ok(lines.includes('2026-12-01  10  9  100  90  3  -  -  -'));
});
