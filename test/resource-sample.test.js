import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, readdirSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createResourceSampler, parseProcessSample, elapsedSeconds, ownerResources, alertTransition, DIA_FLAGS } from '../src/resource-sample.js';
import { createWindowSweeper } from '../src/window-sweep.js';
import { safeLine } from '../src/toollog.js';
import * as windows from '../src/windows.js';

// Snapshot columns reordered to the sampler's ps request; private arguments
// stripped. The top-60 snapshot contains no bridges, so those rows are synthetic.
const snapshot = readFileSync(new URL('./fixtures/resource-ps-1116.txt', import.meta.url), 'utf8');
const bridges = `
70000 54633 0 0.1 1000 00:30 /usr/local/bin/node /Users/test/.local/share/pill-dia-mcp/src/server.js
70001 70010 0 0.2 2000 00:40 node /Users/test/.local/share/pill-dia-mcp/src/server.js
70002 70011 0 0.3 3000 00:50 /opt/homebrew/bin/node /Volumes/work/pill-dia-mcp/src/server.js
70003 1 0 0.4 4000 01:00 node pill-dia-mcp/src/server.js
70010 1 0 0.0 5000 02:00 /usr/local/bin/codex app-server
70011 1 0 0.0 6000 03:00 /usr/local/bin/pill-node serve
70012 1 0 0.0 7000 04:00 /bin/sh -c node pill-dia-mcp/src/server.js
70013 1 0 0.0 8000 05:00 /usr/local/bin/claude --prompt node pill-dia-mcp/src/server.js
70014 1 0 0.0 9000 06:00 node /work/unrelated.js --prompt pill-dia-mcp/src/server.js.secret
70015 1 0 99.0 9999 07:00 /Other/Browser Helper (Aperitif Renderer) --type=renderer
70016 1 0 99.0 9999 07:00 /Other/Browser Helper (Aperitif) --type=gpu-process
`;
const gpu = value => snapshot.replace('101.1 151024', `${value} 151024`);
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-resources-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const events = [];
  const options = { dir, origin: 'live', emit: (name, fields) => events.push(safeLine({ component: 'resources', kind: fields.ok === false ? 'error' : 'event', name, ...fields })),
    ps: async () => ({ stdout: snapshot }) };
  return { dir, events, options, sample: extra => createResourceSampler({ ...options, ...extra }) };
}

test('16 Nov snapshot: Dia ancestry, flags, GPU, renderers, and synthetic bridge parent groups', () => {
  const parsed = parseProcessSample(snapshot + bridges);
  assert.equal(parsed.diaPid, 11790); assert.equal(parsed.diaElapsedSeconds, 7351);
  assert.deepEqual(parsed.flags, Object.fromEntries(DIA_FLAGS.map(flag => [flag, true])));
  assert.equal(parsed.gpuPid, 11798); assert.equal(parsed.gpuPcpu, 101.1); assert.equal(parsed.gpuRssKiB, 151024); assert.equal(parsed.gpuNice, 0);
  assert.equal(parseProcessSample(snapshot.replace('11798 11790 0 ', '11798 11790 +10 ')).gpuNice, 10);
  assert.equal(parsed.rendererCount, 2); assert.ok(Math.abs(parsed.rendererPcpu - 42.7) < 1e-9); assert.equal(parsed.rendererRssKiB, 964320);
  assert.deepEqual(parsed.rendererTopPcpu, [35.9, 6.8]);
  assert.equal(parsed.bridgeCount, 4); assert.equal(parsed.bridgeRssKiB, 10000);
  assert.equal(parsed.bridgeRssP50KiB, 2000); assert.equal(parsed.bridgeRssMaxKiB, 4000);
  assert.deepEqual(parsed.bridgeParents, { claude: 1, codex: 1, "pill-node": 1, other: 1 });
});

for (const [shape, command, expected] of [
  ['absolute launch', '/opt/bin/node /work/pill-dia-mcp/src/server.js', 1],
  ['release bundle', 'node /opt/pill/installs/pill-dia-mcp/dist/server.mjs', 1],
  ['release bin entry', 'node /opt/pill/bin/pill-dia-mcp', 1],
  ['different bin', 'node /opt/pill/bin/not-pill-dia-mcp', 0],
  ['relative launch and args', 'node pill-dia-mcp/src/server.js --arg value', 1],
  ['flag and equals value', 'node --enable-source-maps --conditions=development /work/pill-dia-mcp/src/server.js', 1],
  ['V8 nursery limit', 'node --max-semi-space-size=1 /work/pill-dia-mcp/src/server.js', 1],
  ['preload arguments', 'node -r shim --import profiler --loader loader /work/pill-dia-mcp/src/server.js', 1],
  ['end of options', 'node -- /work/pill-dia-mcp/src/server.js', 1],
  ['unrelated script argument', 'node /work/other.js --prompt /work/pill-dia-mcp/src/server.js', 0],
  ['eval code argument', 'node --eval /work/pill-dia-mcp/src/server.js', 0],
  ['eval equals', 'node --eval=code /work/pill-dia-mcp/src/server.js', 0],
  ['attached short eval', 'node -econsole.log(1) /work/pill-dia-mcp/src/server.js', 0],
  ['attached short print', 'node -p1 /work/pill-dia-mcp/src/server.js', 0],
  ['stdin code', 'node - /work/pill-dia-mcp/src/server.js', 0],
  ['test runner', 'node --test /work/pill-dia-mcp/src/server.js', 0],
  ['syntax checker', 'node --check /work/pill-dia-mcp/src/server.js', 0],
  ['different basename', 'node /work/not-pill-dia-mcp/src/server.js', 0],
  ['script suffix', 'node /work/pill-dia-mcp/src/server.js.bak', 0],
  ['shell mention', '/bin/sh -c node /work/pill-dia-mcp/src/server.js', 0],
  ['agent prompt mention', '/bin/codex --prompt node /work/pill-dia-mcp/src/server.js', 0]
]) test(`bridge command: ${shape}`, () => {
  assert.equal(parseProcessSample(`7 1 0 0.0 1000 00:01 ${command}`).bridgeCount, expected);
});

for (const [value, expected] of [['00:00', 0], ['11:50', 710], ['02:02:31', 7351], ['1-02:03:04', 93784], ['125:59:59', 453599], ['1-24:00:00', null], ['1-02:03', null], ['00:60', null], ['no', null]]) {
  test(`elapsed ${value}`, () => assert.equal(elapsedSeconds(value), expected));
}

test('missing GPU stays missing, absent Dia cannot adopt another browser, and ancestry cycles terminate', () => {
  const missing = parseProcessSample(snapshot.split('\n').filter(line => !line.startsWith('11798 ')).join('\n'));
  assert.equal(missing.gpuPresent, false); assert.equal(missing.gpuPcpu, undefined);
  const absent = parseProcessSample(bridges + '\n9 10 0 1.0 1000 00:01 Aperitif Renderer --type=renderer\n10 9 0 1.0 1000 00:01 other');
  assert.equal(absent.diaPresent, false); assert.equal(absent.rendererCount, 0); assert.equal(absent.gpuPresent, false);
});

test('owner counts use classified inventory, include all classes, deduplicate a tab within its window, and retain no browser text', () => {
  const windows = ['user', 'other_agent', 'orphaned_agent', 'unknown', 'this_session'].map((owner, i) => ({ owner, keepOpen: i === 2,
    name: 'PRIVATE TITLE', profiles: [{ tabs: [{ id: 'a', url: 'https://private.test/secret' }, { id: 'b' }] }, { tabs: [{ id: 'a' }] }] }));
  const metrics = ownerResources(windows);
  assert.deepEqual(Object.values(metrics.windowsByOwner), [1, 1, 1, 1, 1]);
  assert.deepEqual(Object.values(metrics.tabsByOwner), [2, 2, 2, 2, 2]);
  assert.equal(metrics.keepOpenOrphans, 1); assert.equal(metrics.inventoryAvailable, true);
  assert.deepEqual(ownerResources(null), { inventoryAvailable: false });
  assert.doesNotMatch(JSON.stringify(metrics), /PRIVATE|private|secret/);
});

test('alert threshold is strict; missing readings break the streak without inventing recovery', () => {
  let state = {};
  const alerts = [51, 50, 51, 52, undefined, 51, 52, 53, 99, undefined, 50, 0].map(value => {
    state = alertTransition(state, value); return state.alert;
  }).filter(Boolean);
  assert.deepEqual(alerts, ['high', 'recovered']);
});

test('leaders persist hysteresis across instances; failed and missing samples reset streak; dev state is separate', async t => {
  const f = fixture(t);
  const sample = async (value, extra = {}) => f.sample({ ps: async () => { if (value === 'fail') throw new Error('PRIVATE https://private.test'); return { stdout: value === undefined ? '' : gpu(value) }; }, ...extra })({ trigger: 'timer', windows: [] });
  await sample(51); await sample(52); await sample('fail'); await sample(53); await sample(54);
  assert.equal(f.events.filter(event => event.name === 'resource.alert').length, 0);
  await sample(99, { origin: 'dev' }); await sample(55); await sample(90); await sample(undefined);
  await sample(50); await sample(20);
  assert.deepEqual(f.events.filter(event => event.name === 'resource.alert').map(event => event.props.state), ['high', 'recovered']);
  assert.equal(f.events.filter(event => event.name === 'resource.sample' && !event.ok).length, 1);
  assert.equal(JSON.parse(readFileSync(join(f.dir, 'resource-state-dev'))).streak, 1);
  assert.equal(readdirSync(f.dir).some(name => name.endsWith('.tmp')), false);
  assert.doesNotMatch(JSON.stringify(f.events), /PRIVATE|private/);
});

test('one bounded ps invocation and sanitized optional CDP process totals', async t => {
  const f = fixture(t); let calls = 0;
  await f.sample({ ps: async (file, args, options) => {
    calls++; assert.equal(file, '/bin/ps'); assert.deepEqual(args, ['-Ao', 'pid,ppid,ni,pcpu,rss,etime,lstart,command']);
    assert.equal(options.timeout, 5000); assert.equal(options.killSignal, 'SIGKILL');
    return { stdout: snapshot + bridges };
  }, processInfo: async () => ({ processInfo: [{ id: 11798, type: 'GPU', cpuTime: 1.5, url: 'https://private.test' }, { id: 9, type: 'PRIVATE TITLE', cpuTime: 3 }, { id: 10, type: 'renderer', cpuTime: -1 }] }) })({ trigger: 'startup', windows: [] });
  assert.equal(calls, 1); assert.equal(f.events[0].props.cdpProcessInfo, true);
  assert.deepEqual(f.events[0].props.cdpByType, { browser: { count: 0, cpuTime: 0 }, renderer: { count: 0, cpuTime: 0 }, gpu: { count: 1, cpuTime: 1.5 }, other: { count: 1, cpuTime: 3 } });
  assert.equal(f.events[0].props.cdpProcesses, undefined);
  assert.doesNotMatch(JSON.stringify(f.events), /private|PRIVATE/);
});

const bridgeRow = (pid, elapsed, rss = 1000, start = 'Tue Nov 17 01:00:00 2026') =>
  `${pid} 1 0 0.0 ${rss} ${elapsed} ${start} node --max-semi-space-size=1 /work/pill-dia-mcp/src/server.js`;
const emptyBand = { count: 0, rssP50KiB: null, rssMaxKiB: null };
for (const [elapsed, band, seconds] of [
  ['00:00', 'lt10m', 0], ['09:59', 'lt10m', 599], ['10:00', 'lt1h', 600], ['59:59', 'lt1h', 3599],
  ['01:00:00', 'lt6h', 3600], ['05:59:59', 'lt6h', 21599], ['06:00:00', 'ge6h', 21600], ['1-02:03:04', 'ge6h', 93784]
]) test(`bridge age band boundary ${elapsed}`, () => {
  let bridges;
  const props = parseProcessSample(bridgeRow(123, elapsed), { onBridges: rows => { bridges = rows; } });
  for (const key of ['lt10m', 'lt1h', 'lt6h', 'ge6h']) assert.deepEqual(props.bridgeAgeBands[key],
    key === band ? { count: 1, rssP50KiB: 1000, rssMaxKiB: 1000 } : emptyBand);
  assert.equal(props.bridgeYoungestSec, seconds); assert.equal(props.bridgeOldestSec, seconds);
  assert.equal(bridges[0].startTime, Date.parse('Tue Nov 17 01:00:00 2026') / 1000);
  assert.equal(props.startTime, undefined);
});

test('age RSS percentiles use disjoint bands from the same snapshot and handle empty or invalid ages', () => {
  const props = parseProcessSample([bridgeRow(1, '00:01', 3000), bridgeRow(2, '00:02', 1000), bridgeRow(3, '00:03', 2000),
    bridgeRow(4, '10:00', 4000), bridgeRow(5, '1-00:00:00', 5000), bridgeRow(6, '00:99', 6000)].join('\n'));
  assert.deepEqual(props.bridgeAgeBands.lt10m, { count: 3, rssP50KiB: 2000, rssMaxKiB: 3000 });
  assert.deepEqual(props.bridgeAgeBands.lt1h, { count: 1, rssP50KiB: 4000, rssMaxKiB: 4000 });
  assert.deepEqual(props.bridgeAgeBands.lt6h, emptyBand);
  assert.equal(props.bridgeYoungestSec, 1); assert.equal(props.bridgeOldestSec, 86400);
  assert.equal(props.bridgeCount, 6);
  assert.equal(parseProcessSample('').bridgeYoungestSec, null); assert.equal(parseProcessSample('').bridgeOldestSec, null);
});

test('churn persists pid/start pairs across leaders, detects reuse, and keeps live/dev baselines separate', async t => {
  const f = fixture(t); let clock = 1_000_000;
  const sample = async (rows, extra = {}) => {
    await f.sample({ now: () => clock, ps: async () => ({ stdout: rows.join('\n') }), ...extra })({ trigger: 'timer', windows: [] });
    return f.events.at(-1).props;
  };
  const a = bridgeRow(123, '00:20'), b = bridgeRow(456, '00:10');
  assert.equal((await sample([a, b])).sinceLastSec, null);
  const saved = JSON.parse(readFileSync(join(f.dir, 'resource-bridges-live')));
  assert.deepEqual(saved, { at: clock, bridges: [123, 456].map(pid => ({ pid, startTime: Date.parse('Tue Nov 17 01:00:00 2026') / 1000 })) });
  assert.equal(statSync(join(f.dir, 'resource-bridges-live')).mode & 0o777, 0o600);
  // A fractional sampling phase and changing etime must not count as churn.
  clock += 600_123;
  let props = await sample([bridgeRow(123, '10:20'), bridgeRow(456, '10:10')]);
  assert.equal(props.bridgeSpawnedSinceLast, 0); assert.equal(props.bridgeExitedSinceLast, 0); assert.equal(props.sinceLastSec, 600.123);
  clock += 600_000;
  props = await sample([a, bridgeRow(456, '00:10', 1000, 'Tue Nov 17 01:10:00 2026'), bridgeRow(789, '00:05')]);
  assert.equal(props.bridgeSpawnedSinceLast, 2); assert.equal(props.bridgeExitedSinceLast, 1); assert.equal(props.sinceLastSec, 600);
  assert.deepEqual(props.bridgeSpawned.map(row => row.pid), [456, 789]);
  assert.deepEqual(props.bridgeExited, [{ pid: 456, startTime: Date.parse('Tue Nov 17 01:00:00 2026') / 1000 }]);
  clock += 1000;
  assert.equal((await sample([], { origin: 'dev' })).sinceLastSec, null);
  props = await sample([]);
  assert.equal(props.bridgeSpawnedSinceLast, 0); assert.equal(props.bridgeExitedSinceLast, 3);
  assert.equal(readdirSync(f.dir).some(name => name.endsWith('.tmp')), false);
  assert.doesNotMatch(JSON.stringify(f.events.map(event => event.props)), /server\.js/);
});

for (const [shape, baseline, ageMs, expected] of [
  ['missing', undefined, 1000, null], ['stale', 'valid', 1_200_001, null], ['fresh boundary', 'valid', 1_200_000, 1],
  ['future', 'valid', -1, null], ['same instant', 'valid', 0, null], ['corrupt', '{', 1000, null],
  ['bad schema', '{"at":1000000,"bridges":{}}', 1000, null],
  ['bad pid', '{"at":1000000,"bridges":[{"pid":0,"startTime":1}]}', 1000, null],
  ['duplicate pid', '{"at":1000000,"bridges":[{"pid":1,"startTime":1},{"pid":1,"startTime":1}]}', 1000, null],
  ['missing start time', '{"at":1000000,"bridges":[{"pid":1}]}', 1000, null]
]) test(`churn state ${shape}`, async t => {
  const f = fixture(t), file = join(f.dir, 'resource-bridges-live');
  if (baseline !== undefined) writeFileSync(file, baseline === 'valid' ? JSON.stringify({ at: 1_000_000, bridges: [] }) : baseline);
  await f.sample({ now: () => 1_000_000 + ageMs, ps: async () => ({ stdout: bridgeRow(123, '00:10') }) })({ trigger: 'timer', windows: [] });
  const props = f.events[0].props;
  assert.equal(props.bridgeSpawnedSinceLast, expected); assert.equal(props.bridgeExitedSinceLast, expected === null ? null : 0);
  assert.equal(props.bridgeSpawned === null, expected === null); assert.equal(props.bridgeExited === null, expected === null);
  assert.equal(props.sinceLastSec, expected === null ? null : ageMs / 1000);
  assert.equal(JSON.parse(readFileSync(file)).at, 1_000_000 + ageMs);
});

test('churn logs at most 50 spawned and exited identities, retaining exact counts', async t => {
  const f = fixture(t); let clock = 1_000_000;
  const sample = async offset => {
    await f.sample({ now: () => clock, ps: async () => ({ stdout: Array.from({ length: 57 }, (_, i) => bridgeRow(offset + i, '00:10')).join('\n') }) })({ trigger: 'timer', windows: [] });
    return f.events.at(-1).props;
  };
  await sample(100); clock += 1000;
  const props = await sample(200);
  for (const key of ['bridgeSpawned', 'bridgeExited']) {
    assert.equal(props[`${key}SinceLast`], 57); assert.equal(props[key].length, 50); assert.equal(props[`${key}Truncated`], 7);
    assert.deepEqual(Object.keys(props[key][0]), ['pid', 'startTime']);
  }
});

test('missing process start times never guess churn; stale uses the configured timer interval', async t => {
  const f = fixture(t), file = join(f.dir, 'resource-bridges-live');
  writeFileSync(file, JSON.stringify({ at: 1_000_000, bridges: [] }));
  await f.sample({ now: () => 1_003_000, intervalMs: 1000, ps: async () => ({ stdout: bridgeRow(123, '00:10') }) })({ trigger: 'timer', windows: [] });
  assert.equal(f.events.at(-1).props.sinceLastSec, null);
  await f.sample({ now: () => 1_003_500, ps: async () => ({ stdout: '123 1 0 0.0 1000 00:10 node /work/pill-dia-mcp/src/server.js' }) })({ trigger: 'timer', windows: [] });
  assert.equal(f.events.at(-1).props.sinceLastSec, null);
  assert.equal(JSON.parse(readFileSync(file)).bridges, null);
});

test('optional CDP unsupported or hanging does not suppress sample, with a three-second fake deadline', async t => {
  const f = fixture(t);
  await f.sample({ processInfo: async () => { throw new Error('not supported'); } })({ trigger: 'startup', windows: [] });
  let reached, aborted;
  const entered = new Promise(resolve => { reached = resolve; });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const work = f.sample({ processInfo: ({ signal }) => { signal.addEventListener('abort', () => { aborted = true; }); reached(); return new Promise(() => {}); } })({ trigger: 'timer', windows: [] });
  await entered;
  t.mock.timers.tick(3000); await work;
  assert.equal(aborted, true);
  assert.equal(f.events.length, 2); assert.ok(f.events.every(event => event.ok && !event.props.cdpProcessInfo));
});

test('shutdown abort cancels optional work and emits no late sample', async t => {
  const f = fixture(t), controller = new AbortController(); let reached;
  const entered = new Promise(resolve => { reached = resolve; });
  const work = f.sample({ processInfo: ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason)); reached();
  }) })({ trigger: 'startup', windows: [], signal: controller.signal });
  await entered; controller.abort(); await work; assert.equal(f.events.length, 0);
});

test('leader samples after cleanup, losers and coalesced timers skip, and creates never sample', async t => {
  const f = fixture(t); let clock = 1000000, tick, resume, reached;
  const entered = new Promise(resolve => { reached = resolve; });
  const hold = new Promise(resolve => { resume = resolve; });
  const inventory = [{ id: 'user', profiles: [{ tabs: [{ id: 'a' }] }] }, { id: 'dead', profiles: [] }];
  const base = { dir: f.dir, now: () => clock, readRegistry: () => [], readInventory: async () => ({ inventory }), targets: async () => [],
    sweepAgentWindows: async ({ onClosed }) => { onClosed('dead'); return ['dead']; }, logger: () => {},
    resourceSample: async args => { assert.deepEqual((await args.readInventory()).map(window => window.id), ['user']); reached(); await hold; await f.sample()(args); } };
  const first = createWindowSweeper({ ...base, schedule: callback => { tick = callback; return { unref() {} }; }, cancel() {} });
  t.after(() => first.stop());
  const startup = first.start(); await entered;
  await createWindowSweeper(base).run('startup'); assert.equal(f.events.length, 0);
  resume(); await startup; assert.equal(f.events.length, 1); assert.equal(f.events[0].props.trigger, 'startup');
  await createWindowSweeper(base).run('timer'); assert.equal(f.events.length, 1);
  clock += 600000; await tick(); assert.equal(f.events.length, 2); assert.equal(f.events[1].props.trigger, 'timer');
  await createWindowSweeper(base).run('create'); assert.equal(f.events.length, 2);
});

for (const remainingTabs of [0, 1, 2]) for (const refresh of ['fresh', 'stale', 'throws']) test(`post-seed cleanup sample with ${remainingTabs} remaining tabs, refresh=${refresh}`, async t => {
  const f = fixture(t), now = Date.now(), seed = 'about:blank#dia-agent-window-sample';
  const keptTabs = Array.from({ length: remainingTabs }, (_, i) => ({ id: `kept-${i}`, url: 'https://private.test/kept' }));
  let inventory = [{ id: 'agent', profiles: [{ name: 'Alpha', tabs: [{ id: 'seed', url: seed }, ...keptTabs] }] }];
  windows.registerPendingWindow(seed, { pid: 2147483647, profileName: 'Alpha', seedTargetId: 'seed-target', createdAt: new Date(now - 600_000).toISOString(), dir: f.dir });
  let reads = 0, seedCloses = 0;
  const sweeper = createWindowSweeper({ dir: f.dir, now: () => now, readRegistry: () => windows.readRegistry(f.dir),
    readInventory: async () => { reads++;
      if (reads > 1 && refresh === 'throws') throw new Error('Inventory read failed');
      return { inventory, inventoryStale: reads > 1 && refresh === 'stale' }; }, sweepAgentWindows: windows.sweepAgentWindows,
    register: (id, entry) => windows.registerWindow(id, { ...entry, dir: f.dir }),
    unregister: id => windows.unregisterWindow(id, f.dir), unregisterPending: seed => windows.unregisterPendingWindow(seed, f.dir),
    targets: async () => seedCloses ? [] : [{ targetId: 'seed-target', url: seed }],
    close: async () => assert.fail('seed cleanup must not close the whole window'),
    closeTarget: async id => { assert.equal(id, 'seed-target'); seedCloses++;
      inventory = remainingTabs ? [{ id: 'agent', profiles: [{ name: 'Alpha', tabs: keptTabs }] }] : [];
      return { success: true }; },
    logger: () => {}, resourceSample: f.sample() });
  await sweeper.run('startup'); await sweeper.stop();
  assert.equal(seedCloses, 1); assert.equal(reads, 2);
  const sample = f.events.find(event => event.name === 'resource.sample');
  assert.equal(sample.props.inventoryAvailable, refresh === 'fresh');
  assert.equal(sample.props.windowsByOwner?.orphaned_agent, refresh === 'fresh' ? remainingTabs ? 1 : 0 : undefined);
  assert.equal(sample.props.tabsByOwner?.orphaned_agent, refresh === 'fresh' ? remainingTabs : undefined);
  assert.doesNotMatch(JSON.stringify(sample), /private|kept-/);
});

for (const failure of ['throws', 'false']) test(`seed mutation ${failure} leaves inventory unavailable until a fresh read`, async t => {
  const f = fixture(t);
  const sweeper = createWindowSweeper({ dir: f.dir, readRegistry: () => [],
    readInventory: async () => ({ inventory: [{ id: 'agent', profiles: [{ name: 'Alpha', tabs: [{ id: 'seed' }] }] }] }),
    sweepAgentWindows: async ({ closeTarget }) => { await closeTarget('seed'); },
    closeTarget: async () => { if (failure === 'throws') throw new Error('Response lost'); return { success: false }; },
    logger: () => {}, resourceSample: f.sample() });
  await sweeper.run('startup'); await sweeper.stop();
  if (failure === 'throws') { assert.deepEqual(f.events, []); return; }
  const sample = f.events.find(event => event.name === 'resource.sample');
  assert.equal(sample.props.inventoryAvailable, false);
  assert.equal(sample.props.windowsByOwner, undefined); assert.equal(sample.props.tabsByOwner, undefined);
});
