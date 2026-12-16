import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createResourceSampler, aggregateProcessInfo } from '../src/resource-sample.js';
import { safeLine } from '../src/toollog.js';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function fixture(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-deadline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const events = [];
  return { dir, events, sample: createResourceSampler({ dir, emit: (name, fields) => events.push(safeLine({ component: 'resources', kind: fields.ok === false ? 'error' : 'event', name, ...fields })),
    ps: async () => ({ stdout: '' }), ...extra }), tick: ms => t.mock.timers.tick(ms) };
}

for (const [name, limit, ok, code] of [['ps', 5000, false, 'ps_timeout'], ['cdp', 3000, true, 'cdp_timeout'], ['inventory', 10000, false, 'inventory_timeout']]) {
  test(`${name} ignoring cancellation is bounded and names the failing step`, async t => {
    const entered = deferred(); let aborted = false;
    const hang = signal => { signal.addEventListener('abort', () => { aborted = true; }); entered.resolve(); return new Promise(() => {}); };
    const f = fixture(t, name === 'ps' ? { ps: (_file, _args, { signal }) => hang(signal) } : name === 'cdp' ? { processInfo: ({ signal }) => hang(signal) } : {});
    const work = f.sample({ trigger: 'startup', windows: [], ...(name === 'inventory' ? { readInventory: ({ signal }) => hang(signal) } : {}) });
    await entered.promise; f.tick(limit); const result = await work;
    assert.equal(result.ok, ok); assert.equal(aborted, true);
    const event = f.events[0];
    assert.equal(event.durationMs, limit); assert.equal(event.props.failedStep, name); assert.equal(event.props.failureCode, code);
    assert.equal(event.props.stepMs[name], limit);
    if (ok) assert.equal(event.props.cdpProcessInfo, false);
  });
}

test('overall ten seconds includes prior ps and CDP time before a stuck inventory read', async t => {
  const ps = deferred(), cdp = deferred(), stages = [deferred(), deferred(), deferred()];
  const f = fixture(t, { ps: () => { stages[0].resolve(); return ps.promise; }, processInfo: () => { stages[1].resolve(); return cdp.promise; } });
  const work = f.sample({ trigger: 'timer', readInventory: () => { stages[2].resolve(); return new Promise(() => {}); } });
  await stages[0].promise; f.tick(4000); ps.resolve({ stdout: '' });
  await stages[1].promise; f.tick(2500); cdp.resolve({ processInfo: [] });
  await stages[2].promise; f.tick(3500); await work;
  assert.equal(f.events[0].durationMs, 10000);
  assert.deepEqual(f.events[0].props.stepMs, { ps: 4000, parse: 0, cdp: 2500, inventory: 3500, state: 0 });
  assert.equal(f.events[0].props.failedStep, 'inventory'); assert.equal(f.events[0].props.failureCode, 'inventory_timeout');
});

for (const step of ['ps', 'cdp', 'inventory', 'classification']) test(`${step} errors log only a closed code, never browser text`, async t => {
  const fail = () => { throw Object.assign(new Error('PRIVATE https://private.test/secret'), { code: 'PRIVATE' }); };
  const f = fixture(t, step === 'ps' ? { ps: fail } : step === 'cdp' ? { processInfo: fail } : {});
  await f.sample({ trigger: 'timer', windows: [], ...(step === 'inventory' ? { readInventory: fail } : step === 'classification' ? { readInventory: () => [], classify: fail } : {}) });
  assert.equal(f.events[0].props.failedStep, step); assert.equal(f.events[0].props.failureCode, step === 'ps' ? 'ps_exit' : `${step}_error`);
  assert.equal(f.events[0].ok, step === 'cdp'); assert.doesNotMatch(JSON.stringify(f.events), /PRIVATE|private|https/);
});

test('shutdown abort bounds a ps promise that never settles and emits nothing', async t => {
  const entered = deferred(), controller = new AbortController();
  const f = fixture(t, { ps: () => { entered.resolve(); return new Promise(() => {}); } });
  const work = f.sample({ trigger: 'startup', windows: [], signal: controller.signal });
  await entered.promise; controller.abort(); await work; assert.deepEqual(f.events, []);
});

test('CDP aggregates all process types, validates values and keeps only the top three renderer cpuTimes', () => {
  const info = aggregateProcessInfo([{ type: 'browser', cpuTime: 1 }, { type: 'GPU', cpuTime: 2 }, { type: 'utility', cpuTime: 3 },
    ...[4, 1, 7, 3].map(cpuTime => ({ type: 'renderer', cpuTime })), { type: 'renderer', cpuTime: -1 }, { type: 'gpu', cpuTime: NaN }, null]);
  assert.deepEqual(info, { cdpByType: { browser: { count: 1, cpuTime: 1 }, renderer: { count: 4, cpuTime: 15 }, gpu: { count: 1, cpuTime: 2 }, other: { count: 1, cpuTime: 3 } }, rendererTopCpuTime: [7, 4, 3] });
});

test('production registry callback keeps its directory default and classifies owned windows correctly', async t => {
  const f = fixture(t), previous = process.env.DIA_AGENT_WINDOW_DIR;
  let windows;
  try {
    process.env.DIA_AGENT_WINDOW_DIR = f.dir;
    windows = await import(`../src/windows.js?registry-contract=${encodeURIComponent(f.dir)}`);
  } finally {
    if (previous === undefined) delete process.env.DIA_AGENT_WINDOW_DIR; else process.env.DIA_AGENT_WINDOW_DIR = previous;
  }
  const inventory = ['own', 'other', 'orphan', 'user'].map(id => ({ id, profiles: [] }));
  for (const [id, pid, keepOpen] of [['own', process.pid, false], ['other', process.ppid, false], ['orphan', 2147483647, true]]) {
    // Date is mocked to 0 here; a live owner's record must postdate its process (pidAlive checks start time).
    windows.registerWindow(id, { pid, keepOpen, createdAt: new Date(performance.timeOrigin + performance.now()).toISOString() });
  }
  await f.sample({ trigger: 'timer', readInventory: () => inventory, readRegistry: windows.readRegistry, classify: windows.classifyWindows });
  assert.equal(f.events[0].ok, true);
  assert.deepEqual(f.events[0].props.windowsByOwner, { user: 1, other_agent: 1, orphaned_agent: 1, unknown: 0, this_session: 1 });
  assert.equal(f.events[0].props.keepOpenOrphans, 1);
});

test('a realistic high-count resource line stays bounded with age/churn fields, header and timings', async t => {
  const stdout = readFileSync(new URL('./fixtures/resource-ps-1116.txt', import.meta.url), 'utf8') + '\n' + Array.from({ length: 143 }, (_, i) =>
    `${70000 + i} 1 0 0.0 ${80000 + i * 100} 10:00 node --max-semi-space-size=1 /work/pill-dia-mcp/src/server.js`).join('\n');
  // Worst-case footprints: every Dia pid answers with an 8-digit KiB value.
  const f = fixture(t, { ps: async () => ({ stdout }), footprints: async pids => new Map(pids.map(pid => [pid, 12_345_678])),
    processInfo: async () => ({ processInfo: Array.from({ length: 100 }, (_, i) => ({ type: i % 3 ? 'renderer' : 'utility', cpuTime: 1234.567891 })) }) });
  const windows = ['user', 'other_agent', 'orphaned_agent', 'unknown', 'this_session'].map(owner => ({ owner, profiles: [{ tabs: Array.from({ length: 200 }, (_, id) => ({ id })) }] }));
  await f.sample({ trigger: 'timer', windows, skippedStartups: 1234 });
  const line = safeLine({ ...f.events[0], ids: { pid: '99999', origin: 'dev', build: 'abcdef12' } });
  // #89's Dia tree memory fields have their own budget on top of the earlier ones.
  const withoutDia = structuredClone(line);
  for (const key of Object.keys(withoutDia.props)) if (/^dia(?:Proc|Renderer|Rss|Footprint)/.test(key)) delete withoutDia.props[key];
  delete withoutDia.props.stepMs.footprint;
  assert.equal(line.props.diaFootprintPids, line.props.diaProcCount);
  const before = structuredClone(withoutDia);
  for (const key of ['bridgeAgeBands', 'bridgeYoungestSec', 'bridgeOldestSec', 'bridgeSpawnedSinceLast', 'bridgeExitedSinceLast', 'sinceLastSec']) delete before.props[key];
  const bytes = Buffer.byteLength(JSON.stringify(withoutDia) + '\n'), oldBytes = Buffer.byteLength(JSON.stringify(before) + '\n');
  assert.ok(oldBytes <= 1500, JSON.stringify(before));
  assert.ok(bytes <= 2000 && bytes - oldBytes <= 500, `before=${oldBytes}, after=${bytes}, delta=${bytes - oldBytes}`);
  const diaBytes = Buffer.byteLength(JSON.stringify(line) + '\n') - bytes;
  assert.ok(diaBytes > 0 && diaBytes <= 450, `Dia memory fields add ${diaBytes} bytes`);
  assert.equal(line.props.cdpProcesses, undefined); assert.ok(line.props.stepMs); assert.ok(line.props.cdpByType);
  assert.equal(line.props.bridgeCount, 143); assert.equal(line.props.bridgeUnknownCount, 143);
  assert.equal(line.props.bridgeRssP50KiB, 87100); assert.equal(line.props.bridgeRssMaxKiB, 94200);
});
