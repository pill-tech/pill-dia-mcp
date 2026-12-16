import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeLine } from '../src/toollog.js';
import { summarizeDay, rollupDay, rollupPending, ROLLUP_VERSION } from '../src/log-rollup.js';
import { formatReport } from '../src/log-report.js';
import { DIA_FLAGS } from '../src/resource-sample.js';

const day = '2026-11-16', now = new Date('2026-11-17T01:00:00Z');
const row = props => ({ ts: `${day}T12:00:00Z`, component: 'resources', kind: 'event', name: 'resource.sample', ok: true,
  ids: { origin: 'live', pid: '101', build: 'abcdef01' }, props });
function fixture(t, rows) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-resource-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, `${day}.ndjson`), rows.map(JSON.stringify).join('\n') + '\n');
  return dir;
}

test('resource log boundary excludes URLs, hosts, titles, commands, labels and unrecognized dictionary keys', () => {
  const secret = 'PRIVATE https://private.test/secret';
  const props = { title: secret, url: secret, host: 'private.test', profile: secret, label: secret, command: secret,
    rendererTopPcpu: [1, secret, 3, 4, 5], windowsByOwner: { user: 2, [secret]: 7 }, bridgeParents: { codex: 3, [secret]: 99 },
    flags: { [DIA_FLAGS[0]]: true, [secret]: true }, cdpProcesses: [{ pid: 1, type: secret, cpuTime: 1 }, { pid: 2, type: 'gpu', cpuTime: 3, title: secret }],
    gpuPcpu: Infinity, gpuNice: 10, trigger: 'timer', state: secret };
  for (const name of ['resource.sample', 'resource.alert']) {
    const line = safeLine({ ...row(props), name });
    assert.doesNotMatch(JSON.stringify(line), /PRIVATE|private|secret|https/);
    assert.deepEqual(line.props.windowsByOwner, { user: 2 }); assert.deepEqual(line.props.cdpProcesses, [{ pid: 2, type: 'gpu', cpuTime: 3 }]);
    assert.equal(line.props.gpuPcpu, undefined); assert.equal(line.props.gpuNice, 10);
    for (const props of [null, undefined, false, 'PRIVATE']) assert.equal(safeLine({ ...row(props), name }).props, undefined);
  }
});

test('Resources percentiles, owner maxima, alerts and flags respect origin and leave call totals unchanged', async t => {
  const rows = Array.from({ length: 20 }, (_, i) => row({ gpuPresent: true, gpuPcpu: i + 1, rendererCount: i + 3, bridgeCount: 80 + i, inventoryAvailable: true,
    windowsByOwner: { user: i % 2 ? 5 : 2, other_agent: i % 2 ? 1 : 3, orphaned_agent: 0, unknown: 0, this_session: 0 },
    tabsByOwner: { user: 20 + i, other_agent: 0, orphaned_agent: i, unknown: 0, this_session: 0 },
    keepOpenOrphans: i % 3, flags: { [DIA_FLAGS[i % 3]]: true } }));
  rows.push(row({ gpuPresent: false }), { ...row({ gpuPcpu: 999 }), ok: false },
    ...['high', 'recovered'].map(state => ({ ...row({ state }), name: 'resource.alert' })),
    { ...row({ gpuPresent: true, gpuPcpu: 999, bridgeCount: 999 }), ids: { origin: 'dev' } },
    { ...row({ gpuPresent: true, gpuPcpu: 999 }), ids: { origin: 'test' } },
    { ...row({ tool: 'dia_windows' }), component: 'mcp', name: 'tool.call', durationMs: 123 });
  const dir = fixture(t, rows), summary = await summarizeDay(day, dir, { now, origin: 'live' });
  assert.equal(summary.version, ROLLUP_VERSION); assert.ok(ROLLUP_VERSION > 21);
  assert.equal(summary.calls.count, 1); assert.equal(summary.calls.durationMs.p50, 123);
  assert.equal(summary.resources.samples, 21); assert.equal(summary.resources.failedSamples, 1);
  assert.equal(summary.resources.inventorySamples, 20); assert.equal(summary.resources.unavailableInventorySamples, 1);
  assert.deepEqual(summary.resources.gpuPcpu, { count: 20, p50: 10, p95: 19, max: 20 });
  assert.equal(summary.resources.rendererCountMax, 22); assert.equal(summary.resources.bridgesMax, 99); assert.equal(summary.resources.keepOpenOrphansMax, 2);
  assert.deepEqual(summary.resources.windowsByOwnerMax, { user: 5, other_agent: 3, orphaned_agent: 0, unknown: 0, this_session: 0 });
  assert.equal(summary.resources.tabsByOwnerMax.user, 39); assert.equal(summary.resources.tabsByOwnerMax.orphaned_agent, 19);
  assert.deepEqual(summary.resources.alerts, { high: 1, recovered: 1 }); assert.deepEqual(summary.resources.flagsSeen, DIA_FLAGS);
  const text = formatReport(summary);
  assert.match(text, /Resources\nSamples 21; failed 1; GPU pcpu p50 10.0, p95 19.0, max 20.0/);
  assert.match(text, /Renderers max 22; bridges max 99/); assert.match(text, /user  5  39/); assert.match(text, /GPU alerts: high 1, recovered 1/);
  assert.equal((await summarizeDay(day, dir, { now, origin: 'dev' })).resources.gpuPcpu.max, 999);
  assert.equal((await summarizeDay(day, dir, { now, tool: 'dia_windows' })).resources.samples, 0);
});

for (const version of Array.from({ length: ROLLUP_VERSION - 6 }, (_, index) => index + 6)) test(`version-${version} cached rollups rebuild and missing GPU has no zero-valued CPU sample`, async t => {
  const dir = fixture(t, [row({ gpuPresent: false, rendererCount: 0 })]);
  const prior = await rollupDay(day, dir, { now });
  writeFileSync(join(dir, `rollup-${day}.json`), JSON.stringify({ ...prior, version }));
  const [result] = await rollupPending(day, dir, { now });
  assert.equal(result.version, ROLLUP_VERSION); assert.equal(result.resources.samples, 1);
  assert.deepEqual(result.resources.gpuPcpu, { count: 0, p50: null, p95: null, max: null });
  assert.match(formatReport(result), /GPU pcpu p50 -, p95 -, max -/);
  assert.deepEqual(await rollupPending(day, dir, { now }), []);
});

test('window sweep rates count each class once per failure, preserve old unknowns and filter origins', async t => {
  const sweep = (failures, extra = {}) => ({ ...row({ failures, failedStep: 'read_inventory' }), component: 'windows', name: 'windows.sweep',
    ok: false, error: { tag: 'operation_failed' }, ...extra });
  const dir = fixture(t, [sweep(['apple_event_timeout', 'apple_event_timeout']), sweep(['cdp_unreachable', 'close_failed']),
    sweep(['inventory_unavailable']), sweep(['lock_held']), sweep(['unexpected']), sweep(['other']), sweep(undefined),
    sweep([], { ok: true }), sweep(['close_failed'], { ids: { origin: 'dev' } }), sweep(['close_failed'], { ids: { origin: 'test' } }),
    { ...row({ tool: 'dia_windows' }), component: 'mcp', name: 'tool.call', durationMs: 123 }]);
  const result = await summarizeDay(day, dir, { now, origin: 'live' });
  assert.deepEqual(result.resources.windowSweeps, { total: 8, failed: 7,
    failuresByClass: { apple_event_timeout: 1, cdp_unreachable: 1, close_failed: 1, inventory_unavailable: 1, lock_held: 1,
      unexpected: 1, legacy_other: 1, unknown: 1 }, failuresByStep: { read_inventory: 7 } });
  assert.equal(result.calls.count, 1); assert.equal(result.calls.failed, 0);
  assert.match(formatReport(result), /Window sweeps: 7\/8 failed \(87.5%\); by class apple_event_timeout 1 \(12.5%\), cdp_unreachable 1 \(12.5%\), close_failed 1 \(12.5%\)/);
  assert.equal((await summarizeDay(day, dir, { now, origin: 'dev' })).resources.windowSweeps.total, 1);
  assert.equal((await summarizeDay(day, dir, { now, origin: 'all' })).resources.windowSweeps.total, 9);
  assert.match(formatReport(await summarizeDay(day, dir, { now, tool: 'dia_windows' })), /Window sweeps: 0\/0 failed \(-\); by class -/);
});

test('rebuilding a version-17 cache keeps inventory, dispatch, close and sweep observations together', async t => {
  const events = [
    { component: 'inventory', name: 'inventory.recovery', ok: true,
      props: { recovery: 'stale', source: 'shared_file', recovered: true, ageMs: 1000 } },
    { component: 'osascript', name: 'osascript.call', ok: false, error: { tag: 'osascript_timeout' },
      props: { dispatchedAt: `${day}T12:00:00.000Z`, inFlightProcess: 1, inFlightMachine: 3, caller: 'periodic_sweep' } },
    { component: 'windows', name: 'window.close', ok: true,
      props: { route: 'deferred', inventory: 'failed', reason: 'targets_remain', closedTargets: 1, remainingTargets: 1 } },
    { component: 'windows', name: 'window.close', ok: true, props: { route: 'native', sweepReason: 'close_requested' } },
    { component: 'windows', name: 'windows.sweep', ok: false, error: { tag: 'operation_failed' },
      props: { failures: ['apple_event_timeout'], failedStep: 'read_inventory', errorCode: 'APPLE_EVENT_TIMEOUT' } }
  ].map(event => safeLine({ ...row({}), ...event, props: { ...event.props, url: 'PRIVATE_URL', message: 'PRIVATE_CONTENT' } }, new Date(`${day}T12:00:00Z`)));
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
  const dir = fixture(t, events), previous = await rollupDay(day, dir, { now });
  writeFileSync(join(dir, `rollup-${day}.json`), JSON.stringify({ ...previous, version: 17, resources: {} }));
  const rebuilt = await rollupDay(day, dir, { now });
  assert.equal(rebuilt.version, ROLLUP_VERSION);
  assert.equal(rebuilt.inventoryRecovery.shared_file, 1);
  assert.equal(rebuilt.scriptConcurrency.callers.periodic_sweep.timeouts['2-3'], 1);
  assert.deepEqual(rebuilt.windowCloses, { native: 1, cdp: 0, deferred: 1, unknown: 0, closeRequested: 1 });
  assert.deepEqual(rebuilt.resources.windowSweeps, { total: 1, failed: 1,
    failuresByClass: { apple_event_timeout: 1 }, failuresByStep: { read_inventory: 1 } });
  const report = formatReport(await summarizeDay(day, dir, { now }));
  assert.match(report, /Inventory recovery: memory 0; shared file 1/);
  assert.match(report, /AppleScript in flight \(machine\): p50 3, p95 3, max 3/);
  assert.match(report, /Window closes \(observations\): native 1, cdp 0, deferred 1, unknown 0; close-requested sweeps 1/);
  assert.match(report, /Window sweeps: 1\/1 failed \(100.0%\); by class apple_event_timeout 1 \(100.0%\)/);
});

const zero = { user: 0, other_agent: 0, orphaned_agent: 0, unknown: 0, this_session: 0 };
const empty = { inventoryAvailable: true, windowsByOwner: zero, tabsByOwner: zero, keepOpenOrphans: 0 };
test('old per-process and new aggregate samples keep report meaning; failures group by safe step', async t => {
  const dir = fixture(t, [row({ ...empty, gpuPresent: true, gpuPcpu: 2, cdpProcesses: [{ pid: 1, type: 'gpu', cpuTime: 40 }] }),
    row({ ...empty, gpuPresent: true, gpuPcpu: 4, cdpByType: { gpu: { count: 1, cpuTime: 42 } }, rendererTopCpuTime: [3], skippedStartups: 49 }),
    row({ ...empty, cdpProcessInfo: false, failedStep: 'cdp', failureCode: 'cdp_timeout' }),
    { ...row({ failedStep: 'ps', failureCode: 'ps_exit', skippedStartups: 3 }), ok: false },
    { ...row({}), ok: false }]);
  const result = await summarizeDay(day, dir, { now });
  assert.equal(result.resources.samples, 3); assert.equal(result.resources.failedSamples, 2);
  assert.deepEqual(result.resources.failuresByStep, { cdp: 1, ps: 1, unknown: 1 });
  assert.equal(result.resources.skippedStartups, 52);
  assert.deepEqual(result.resources.gpuPcpu, { count: 2, p50: 2, p95: 4, max: 4 });
  assert.match(formatReport(result), /Sample step failures: cdp 1, ps 1, unknown 1; startup skips 52/);
});

test('bridge memory reports daily RSS percentiles and a paired latest idle count, with old lines still usable', async t => {
  const dir = fixture(t, [row({ bridgeCount: 5, bridgeRssKiB: 5120 }),
    row({ bridgeCount: 4, bridgeIdleCount: 3, bridgeUnknownCount: 0, bridgeRssKiB: 4096, bridgeRssP50KiB: 1024, bridgeRssMaxKiB: 2048 }),
    { ...row({ bridgeCount: 2, bridgeIdleCount: 1, bridgeUnknownCount: 1, bridgeRssKiB: 6144, bridgeRssP50KiB: 2048, bridgeRssMaxKiB: 4096 }), ts: `${day}T13:00:00Z` },
    { ...row({ bridgeCount: 999, bridgeIdleCount: 998, bridgeRssKiB: 99999 }), ok: false },
    row({ bridgeCount: 4, bridgeIdleCount: 0, bridgeUnknownCount: 4, bridgeRssKiB: 4096, bridgeRssP50KiB: 1024, bridgeRssMaxKiB: 1024 })]);
  const result = await summarizeDay(day, dir, { now });
  assert.deepEqual(result.resources.bridgeActivity, { idle: 1, total: 2, unknown: 1 });
  assert.deepEqual(result.resources.bridgeRssKiB, { count: 4, p50: 4096, max: 6144 });
  assert.deepEqual(result.resources.perBridgeRssKiB, { count: 3, p50: 1024, max: 4096 });
  assert.match(formatReport(result), /Bridges idle 1 of 2 \(latest; unknown 1\); RSS sum p50\/max 4.0\/6.0 MiB; per-bridge p50\/max 1.0\/4.0 MiB/);
});

test('historical samples and version-9 rollups do not invent idle or per-bridge memory readings', async t => {
  const dir = fixture(t, [row({ bridgeCount: 2, bridgeRssKiB: 4096 })]);
  const result = await rollupDay(day, dir, { now });
  assert.equal(result.resources.bridgeActivity, null);
  assert.equal(result.resources.bridgeAgeBands, null);
  assert.equal(result.resources.bridgeChurn.spawnedPerHour, null);
  assert.match(formatReport(result), /Bridge age <10m\/<1h\/<6h\/≥6h \(latest\): -\/-\/-\/-; per-band RSS p50 -\/-\/-\/- MiB; spawned\/exited per hour -\/-/);
  const old = structuredClone(result);
  delete old.resources.bridgeAgeBands; delete old.resources.bridgeChurn;
  assert.match(formatReport(old), /spawned\/exited per hour -\/-/);
  assert.match(formatReport(result), /Bridges idle - of - \(latest; unknown -\); RSS sum p50\/max 4.0\/4.0 MiB; per-bridge p50\/max -\/- MiB/);
  writeFileSync(join(dir, `rollup-${day}.json`), JSON.stringify({ ...result, version: 9 }));
  assert.equal((await rollupPending(day, dir, { now }))[0].version, ROLLUP_VERSION);
});

const bands = (count = 1, rss = 1024) => Object.fromEntries(['lt10m', 'lt1h', 'lt6h', 'ge6h'].map((key, i) =>
  [key, { count: count + i, rssP50KiB: rss * (i + 1), rssMaxKiB: rss * (i + 2) }]));
test('age report pairs latest counts and RSS; churn rates weight observed seconds and exclude unknown gaps', async t => {
  const first = { bridgeAgeBands: bands(), bridgeYoungestSec: 10, bridgeOldestSec: 50000,
    bridgeSpawnedSinceLast: 2, bridgeExitedSinceLast: 1, sinceLastSec: 600 };
  const latest = { ...first, bridgeAgeBands: bands(2, 2048), bridgeYoungestSec: 2, bridgeOldestSec: 51000,
    bridgeSpawnedSinceLast: 1, bridgeExitedSinceLast: 0, sinceLastSec: 120 };
  const dir = fixture(t, [row(first), { ...row(latest), ts: `${day}T13:00:00Z` },
    row({ bridgeAgeBands: bands(9, 9999), bridgeSpawnedSinceLast: null, bridgeExitedSinceLast: null, sinceLastSec: null }),
    { ...row(first), ok: false }, { ...row(first), ids: { origin: 'dev' } },
    row({ bridgeSpawnedSinceLast: 999, bridgeExitedSinceLast: 999, sinceLastSec: 0 }), row({ bridgeCount: 2 })]);
  const result = await summarizeDay(day, dir, { now, origin: 'live' });
  assert.deepEqual(result.resources.bridgeAgeBands, latest.bridgeAgeBands);
  assert.equal(result.resources.bridgeYoungestSec, 2); assert.equal(result.resources.bridgeOldestSec, 51000);
  assert.deepEqual(result.resources.bridgeChurn, { intervals: 2, sinceLastSec: 720, spawned: 3, exited: 1, spawnedPerHour: 15, exitedPerHour: 5 });
  const line = formatReport(result).split('\n').find(line => line.startsWith('Bridge age'));
  assert.equal(line, 'Bridge age <10m/<1h/<6h/≥6h (latest): 2/3/4/5; per-band RSS p50 2.0/4.0/6.0/8.0 MiB; spawned/exited per hour 15.0/5.0');
  assert.doesNotMatch(line, /pid|title|url|https|abcdef/);
  const cached = await rollupDay(day, dir, { now, origin: 'live' });
  assert.deepEqual(cached.resources.bridgeAgeBands, latest.bridgeAgeBands);
  assert.equal(cached.resources.bridgeChurn.spawnedPerHour, 15);
});

test('age and churn projection accepts only fixed numeric fields or explicit unknowns', () => {
  const secret = 'PRIVATE https://private.test/title';
  const line = safeLine(row({ bridgeAgeBands: { ...bands(), lt1h: { count: 0, rssP50KiB: secret, rssMaxKiB: secret, pid: 1234567 },
    ge6h: { count: 2, rssP50KiB: secret, rssMaxKiB: 1024 }, [secret]: { count: 1, rssP50KiB: 1, rssMaxKiB: 1 } },
    bridgeYoungestSec: null, bridgeOldestSec: secret, bridgeSpawnedSinceLast: null, bridgeExitedSinceLast: -1, sinceLastSec: Infinity }));
  assert.deepEqual(line.props.bridgeAgeBands.lt1h, { count: 0, rssP50KiB: null, rssMaxKiB: null });
  assert.equal(line.props.bridgeAgeBands.ge6h, undefined);
  assert.equal(line.props.bridgeYoungestSec, null); assert.equal(line.props.bridgeSpawnedSinceLast, null);
  for (const key of ['bridgeOldestSec', 'bridgeExitedSinceLast', 'sinceLastSec']) assert.equal(line.props[key], undefined);
  assert.doesNotMatch(JSON.stringify(line.props), /PRIVATE|private|https|1234567|pid/);
});

test('new resource dictionaries and error codes retain no arbitrary strings', () => {
  const secret = 'PRIVATE https://private.test';
  const line = safeLine(row({ bridgeIdleCount: secret, bridgeUnknownCount: -1, bridgeRssP50KiB: Infinity, bridgeRssMaxKiB: secret,
    failedStep: secret, failureCode: secret, stepMs: { ps: 10, [secret]: 99, cdp: secret },
    cdpByType: { gpu: { count: 2, cpuTime: 5, title: secret }, [secret]: { count: 99, cpuTime: 99 } }, rendererTopCpuTime: [1, secret, 2, 3, 4] }));
  assert.doesNotMatch(JSON.stringify(line), /PRIVATE|private|https/);
  assert.deepEqual(line.props.stepMs, { ps: 10 }); assert.deepEqual(line.props.cdpByType, { gpu: { count: 2, cpuTime: 5 } });
  assert.deepEqual(line.props.rendererTopCpuTime, [1, 2, 3]);
  for (const field of ['bridgeIdleCount', 'bridgeUnknownCount', 'bridgeRssP50KiB', 'bridgeRssMaxKiB']) assert.equal(line.props[field], undefined);
});

test('Resources lifecycle counts preserve success/failure and origin boundaries', async t => {
  const rows = ['window.freeze', 'window.unfreeze'].flatMap(name => [
    { ...row({}), component: 'windows', name },
    { ...row({ failures: ['still_hidden'] }), component: 'windows', name, ok: false },
    { ...row({}), component: 'windows', name, ids: { origin: 'dev' } }
  ]);
  const summary = await summarizeDay(day, fixture(t, rows), { now, origin: 'live' });
  assert.equal(summary.resources.freezes, 1); assert.equal(summary.resources.unfreezes, 1);
  assert.equal(summary.resources.freezeFailures, 1); assert.equal(summary.resources.unfreezeFailures, 1);
  assert.match(formatReport(summary), /Window freezes 1; unfreezes 1; freeze failures 1; unfreeze failures 1/);
});

for (const version of [10, 11, 12, 13]) test(`version-${version} cache rebuild keeps bridge memory, lifecycle counts and download split together`, async t => {
  const dir = fixture(t, [row({ bridgeCount: 2, bridgeIdleCount: 1, bridgeRssKiB: 4096, bridgeRssP50KiB: 2048, bridgeRssMaxKiB: 2048 }),
    { ...row({}), component: 'windows', name: 'window.freeze' },
    { ...row({}), component: 'windows', name: 'window.unfreeze' },
    { ...row({ tool: 'dia_tab_create', profile: 'Alpha' }), component: 'mcp', name: 'tool.call' },
    { ...row({ tool: 'dia_tab_create', profile: 'Alpha', errorClass: 'download_navigation', step: 'navigate' }),
      component: 'mcp', name: 'tool.call', kind: 'error', ok: false, error: { tag: 'navigation_error' },
      ids: { origin: 'live', pid: '101', build: 'abcdef01', callId: '123' } }]);
  const prior = await rollupDay(day, dir, { now });
  writeFileSync(join(dir, `rollup-${day}.json`), JSON.stringify({ ...prior, version, resources: {}, downloadNavigation: undefined,
    calls: { ...prior.calls, okRate: .5, expectedOk: undefined, expectedFailed: undefined } }));
  const [result] = await rollupPending(day, dir, { now });
  assert.equal(result.version, ROLLUP_VERSION);
  assert.equal(result.resources.freezes, 1); assert.equal(result.resources.unfreezes, 1);
  assert.deepEqual(result.resources.bridgeActivity, { idle: 1, total: 2, unknown: null });
  assert.equal(result.downloadNavigation.distinctCallIds, 1);
  assert.equal(result.calls.okRate, 1); assert.equal(result.calls.expectedFailed, 1);
  assert.equal(result.calls.failed, 1);
  const report = formatReport(result);
  assert.match(report, /Bridges idle 1 of 2/);
  assert.match(report, /per-bridge p50\/max 2.0\/2.0 MiB/);
  assert.match(report, /Window freezes 1; unfreezes 1/);
  assert.match(report, /download_navigation  1  1/);
  assert.deepEqual(await rollupPending(day, dir, { now }), []);
});
for (const [shape, samples, expected, available, unavailable] of [
  ['unavailable', [{ inventoryAvailable: false }], null, 0, 1],
  ['availability omitted', [{}], null, 0, 1],
  ['stale counts with unavailable flag', [{ ...empty, inventoryAvailable: false, windowsByOwner: { user: 99 } }], null, 0, 1],
  ['empty inventory', [empty], 0, 1, 0],
  ['valid empty plus unavailable', [empty, { inventoryAvailable: false }], 0, 1, 1],
  ['valid occupied plus stale counts', [{ ...empty, windowsByOwner: { ...zero, user: 3 }, tabsByOwner: { ...zero, user: 3 } }, { inventoryAvailable: false, windowsByOwner: { user: 99 }, tabsByOwner: { user: 99 } }], 3, 1, 1]
]) test(`inventory availability: ${shape}`, async t => {
  const dir = fixture(t, samples.map(row)), summary = await summarizeDay(day, dir, { now });
  assert.equal(summary.resources.inventorySamples, available); assert.equal(summary.resources.unavailableInventorySamples, unavailable);
  assert.equal(summary.resources.windowsByOwnerMax.user, expected); assert.equal(summary.resources.tabsByOwnerMax.user, expected);
  assert.equal(summary.resources.keepOpenOrphansMax, available ? 0 : null);
  const text = formatReport(summary);
  assert.match(text, new RegExp(`Inventory samples ${available}; unavailable ${unavailable}`));
  assert.match(text, new RegExp(`user  ${expected ?? '-'}  ${expected ?? '-'}`));
});

test('GPU captures report count, latest attribution, each window and missing attribution without page data', async t => {
  const capture = (reason, time, topAttribution, extra = {}) => ({ ...row({ reason, topAttribution, ...extra }), name: 'resource.gpu_capture', ts: `${day}T${time}:00Z` });
  const dir = fixture(t, [
    capture('manual', '11:00', { windowId: null, owner: 'unknown', host: null, share: null }, { attribution: 'unavailable', attributionReason: 'frame_pid_mapping_missing' }),
    capture('auto', '12:00', { windowId: 'window-a', owner: 'orphaned_agent', host: 'canvas.test', share: 0.75 }, { attribution: 'ok' })
  ]);
  const result = await summarizeDay(day, dir, { now, origin: 'live' });
  assert.equal(result.resources.gpuCaptures.count, 2);
  const text = formatReport(result);
  assert.match(text, /GPU captures: 2 \(auto 1 \/ manual 1\); latest: canvas.test orphaned_agent share 75.0%/);
  assert.match(text, /window window-a/); assert.match(text, /unavailable \(frame_pid_mapping_missing\)/);
  assert.ok(ROLLUP_VERSION > 26);
});
test('GPU capture log projection admits hosts and capture filenames but rejects page content', () => {
  const line = safeLine({ ...row({ reason: 'manual', perWindow: [{ windowId: 'window-a', owner: 'user', profile: 'Alpha', hosts: ['canvas.test', 'https://private.test/path'],
    rendererPids: [3], paints: 1, title: 'PRIVATE', url: 'https://private.test' }],
    file: '/private/secret/file.json', topAttribution: { windowId: 'window-a', owner: 'user', host: 'canvas.test', share: 1 },
    sample: { gpu: 'ok', renderer: 'unavailable' }, attribution: 'ok', title: 'PRIVATE' }), name: 'resource.gpu_capture' });
  assert.doesNotMatch(JSON.stringify(line), /PRIVATE|private|secret|https:/);
  assert.deepEqual(line.props.perWindow[0].hosts, ['canvas.test']);
});

test('GPU capture failures show step/class counts and all automatic unavailable reasons, including legacy lines', async t => {
  const capture = (minute, props, ok = false) => ({ ...row(props), ts: `${day}T12:${minute}:00Z`, name: 'resource.gpu_capture', ok });
  const dir = fixture(t, [capture('01', { reason: 'auto', attributionReason: 'capture_step_failed' }),
    capture('02', { reason: 'auto', failedStep: 'ps.before', errorClass: 'TimeoutError', errorMessage: 'Step exceeded its time limit',
      failures: [{ step: 'ps.before', errorClass: 'TimeoutError', errorMessage: 'Step exceeded its time limit' }], attributionReason: 'renderer_identity_unavailable' }),
    capture('03', { reason: 'manual', failedStep: 'Tracing.start', errorClass: 'Error',
      failures: [{ step: 'Tracing.start', errorClass: 'Error' }], attributionReason: 'frame_pid_mapping_missing' }),
    capture('04', { reason: 'auto', attribution: 'ok' }, true),
    capture('05', { reason: 'auto', attribution: 'ok', topAttribution: { windowId: 'owned', host: 'canvas.test' } }, true)]);
  const result = await summarizeDay(day, dir, { now, origin: 'live' });
  assert.deepEqual(result.resources.gpuCaptures.failedSteps, { unknown: { unknown: 1 }, 'ps.before': { TimeoutError: 1 }, 'Tracing.start': { Error: 1 } });
  assert.deepEqual(result.resources.gpuCaptures.unavailableAuto, { capture_step_failed: 1, renderer_identity_unavailable: 1, no_unique_cpu_attribution: 1 });
  const text = formatReport(result);
  assert.match(text, /ps.before  TimeoutError  1/);
  assert.match(text, /Tracing.start  Error  1/);
  assert.match(text, /unknown  unknown  1/);
  assert.match(text, /GPU auto captures unavailable by reason: capture_step_failed 1, no_unique_cpu_attribution 1, renderer_identity_unavailable 1/);
  assert.match(text, /12:02:00.000Z auto:.*failed ps.before\/TimeoutError/);
});

test('capture step diagnostics reject arbitrary error strings, names, fields and malformed arrays', () => {
  const secret = 'PRIVATE https://private.test/path?token=1';
  for (const value of [secret, {}, null, 1]) {
    const line = safeLine({ ...row({ failedStep: 'Tracing.start', errorClass: secret, errorMessage: secret,
      steps: value, completedSteps: value, failures: [{ step: 'Tracing.start', errorClass: secret, errorMessage: secret, stack: secret }] }), name: 'resource.gpu_capture' });
    assert.equal(line.props.failedStep, 'Tracing.start');
    assert.doesNotMatch(JSON.stringify(line), /PRIVATE|private|token/);
  }
});
