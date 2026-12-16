import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { summarizeDay, rollupDay, rollupPending, ROLLUP_VERSION } from '../src/log-rollup.js';
import { formatReport } from '../src/log-report.js';
import { componentFailureMetadata } from '../src/log-failures.js';
import { SAMPLE_CODES, SAMPLE_STEPS } from '../src/resource-sample.js';
import { SWEEP_STEPS } from '../src/sweep-metadata.js';

const day = '2026-11-20', now = new Date('2026-11-21T01:00:00Z');
const recorded = readFileSync(new URL('./fixtures/sweep-sample-failures.ndjson', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse);
const sample = (props = {}, extra = {}) => ({ ...recorded[0], props: { ...recorded[0].props, ...props }, ...extra });
const sweep = (props = {}, extra = {}) => ({ ...recorded[1], props: { ...recorded[1].props, ...props }, ...extra });
const at = ms => new Date(Date.parse(`${day}T12:00:00Z`) + ms).toISOString();
function fixture(t, rows) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-failure-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, `${day}.ndjson`), rows.map(JSON.stringify).join('\n') + '\n');
  return dir;
}
const stats = (count, p50, p95, max) => ({ count, p50, p95, max });

test('failure-time registry counts stay separate from stale process censuses and successful sweeps', async t => {
  const rows = [sample({ bridgeCount: 200 }, { ok: true, ts: at(-60000) }),
    ...[3, null, 5].map((bridgeCountAtFailure, i) => sample({ bridgeCountAtFailure,
      bridgeCountAtFailureAt: Date.parse(at(i * 10000)), bridgeCountAtFailureSource: 'activity_registry_pid_probe' }, { ts: at(i * 10000) })),
    sweep({ closed: 1, failures: [], failedStep: undefined, errorCode: undefined, failedSample: true, failureCode: 'ps_timeout' },
      { ok: true, error: undefined, ts: at(20000) })];
  const result = await summarizeDay(day, fixture(t, rows), { now });
  assert.deepEqual(result.resources.windowSweepFailures, []);
  const [row] = result.resources.resourceSampleFailures;
  assert.equal(row.abortedSweeps.count, 0);
  assert.equal(row.bridgesAlive.p50, 200); assert.equal(row.bridgesAlive.direct, 0);
  assert.deepEqual(row.bridgeCountAtFailure, { ...stats(2, 3, 5, 5), source: 'activity_registry_pid_probe', unavailable: 1,
    observationAgeMs: stats(3, 0, 0, 0) });
  assert.match(formatReport(result), /Failure-time registered bridge PIDs \(activity_registry_pid_probe; excludes unregistered bridges\)/);
});

test('recorded ps timeout and aborted sweep reach both tables and the error matrix once per log line', async t => {
  const dir = fixture(t, [sample({ bridgeCount: 12, failureCode: undefined, failedStep: undefined }, { ok: true, error: undefined,
    ts: '2026-11-20T05:30:00Z' }), ...recorded]);
  const result = await summarizeDay(day, dir, { now, origin: 'live' });
  assert.equal(result.version, ROLLUP_VERSION);
  assert.equal(result.calls.count, 0);
  assert.equal(result.failed, 2);
  assert.deepEqual(result.resources.windowSweeps, { total: 1, failed: 1,
    failuresByClass: { unexpected: 1 }, failuresByStep: { resource_sample: 1 } });
  const [window] = result.resources.windowSweepFailures, [resource] = result.resources.resourceSampleFailures;
  assert.deepEqual(window, { failedStep: 'resource_sample', errorCode: 'RESOURCE_SAMPLE_FAILED', trigger: 'startup', count: 1,
    sample: { callId: null, pid: '101' }, closedZero: 1, durationMs: stats(1, 7819, 7819, 7819) });
  assert.equal(resource.failureCode, 'ps_timeout'); assert.equal(resource.failedStep, 'ps');
  assert.deepEqual(resource.stepMs, { ps: stats(1, 5085, 5085, 5085), state: stats(1, 0, 0, 0) });
  assert.deepEqual(resource.bridgesAlive, { ...stats(1, 12, 12, 12), direct: 0, unavailable: 0,
    observationAgeMs: stats(1, 75236, 75236, 75236) });
  assert.deepEqual(resource.abortedSweeps, { count: 1, fraction: 1 });
  assert.equal(result.errorDetails.reduce((sum, row) => sum + row.count, 0), 2);
  assert.deepEqual(result.errorDetails.map(row => [row.errorClass, row.step, row.count]).sort(),
    [['ps_timeout', 'ps', 1], ['resource_sample_failed', 'resource_sample', 1]]);
  assert.match(formatReport(result), /Window sweep failures.*\nfailedStep/s);
  assert.match(formatReport(result), /resource_sample  RESOURCE_SAMPLE_FAILED  startup  1  7819.0  7819.0  -\/101  1/);
  assert.match(formatReport(result), /ps_timeout  ps  startup  1  ps:5085.0\/5085.0 \(1\), state:0.0\/0.0 \(1\)  12.0\/12.0 \(0\/0; 75236.0\)  1\/1 \(100.0%\)/);
});

test('sweep class mapping covers generic and coded lock/inventory failures without duplicating class arrays', async t => {
  const cases = [
    ['acquire_lock', 'LOCK_UNAVAILABLE', ['lock_held'], 'lock_unavailable'],
    ['acquire_lock', 'Error', ['unexpected'], 'unexpected'],
    ['read_inventory', 'APPLE_EVENT_TIMEOUT', ['apple_event_timeout', 'unexpected'], 'apple_event_timeout'],
    ['read_inventory', 'Error', ['inventory_unavailable'], 'inventory_unavailable'],
    ['resource_sample', 'RESOURCE_SAMPLE_FAILED', ['unexpected'], 'resource_sample_failed'],
    ['close_target', 'TypeError', ['close_failed'], 'close_failed']
  ];
  const dir = fixture(t, cases.map(([failedStep, errorCode, failures], i) => sweep({ failedStep, errorCode, failures },
    { ids: { ...recorded[1].ids, callId: `call-${i}` } })));
  const result = await summarizeDay(day, dir, { now });
  for (const [step, , , errorClass] of cases) assert.equal(result.errorDetails.find(row => row.step === step && row.errorClass === errorClass)?.count, 1);
  assert.equal(result.errorDetails.reduce((n, row) => n + row.count, 0), cases.length);
  assert.equal(result.resources.windowSweepFailures.reduce((n, row) => n + row.count, 0), cases.length);
});

test('every sample failure code and step and every sweep step survives the safe reader boundary', async t => {
  const lines = [...SAMPLE_CODES.map((failureCode, i) => sample({ failureCode, failedStep: SAMPLE_STEPS[i % SAMPLE_STEPS.length] })),
    ...[...SWEEP_STEPS].map(failedStep => sweep({ failedStep, errorCode: 'Error', failures: ['unexpected'] }))];
  const result = await summarizeDay(day, fixture(t, lines), { now });
  assert.equal(result.errorDetails.reduce((n, row) => n + row.count, 0), lines.length);
  assert.ok(result.errorDetails.every(row => row.errorClass !== 'unknown' && row.step !== 'unknown'));
  for (const failureCode of SAMPLE_CODES) assert.equal(result.resources.resourceSampleFailures.find(row => row.failureCode === failureCode)?.count, 1);
  assert.equal(componentFailureMetadata({ ...sample(), component: 'cdp' }), null);
  assert.equal(componentFailureMetadata({ ...sample(), name: 'resource.alert' }), null);
});

test('correlation uses inclusive sweep interval and writer identity, consumes a sample only once, and ignores input order', async t => {
  const writer = recorded[0].ids;
  const lines = [
    sample({}, { ts: at(0) }), sample({}, { ts: at(8) }), sample({}, { ts: at(20) }),
    sample({}, { ts: at(21), ids: { ...writer, pid: '102' } }),
    sample({}, { ts: at(22), ids: { ...writer, build: 'bbbbbbbb' } }),
    sample({}, { ts: at(23), ids: { origin: 'live' } }),
    sample({}, { ts: at(24) }), sample({}, { ts: at(26) }), sample({}, { ts: at(31) }),
    sweep({}, { ts: at(10), durationMs: 10 }), sweep({}, { ts: at(10), durationMs: 3 }),
    sweep({}, { ts: at(20), durationMs: 0 }),
    sweep({}, { ts: at(30), durationMs: 10 }),
    sweep({ failedStep: 'read_inventory' }, { ts: at(26), durationMs: 0 }),
    sweep({}, { ts: at(26), durationMs: undefined })
  ];
  const result = await summarizeDay(day, fixture(t, lines.reverse()), { now });
  const [row] = result.resources.resourceSampleFailures;
  assert.deepEqual(row.abortedSweeps, { count: 4, fraction: 4 / 9 });
  assert.equal(row.bridgesAlive.unavailable, 9);
  assert.equal(result.resources.windowSweepFailures.reduce((sum, row) => sum + row.count, 0), 6);
});

test('grouped percentiles, zero closes and context counts distinguish missing values from zero and split triggers', async t => {
  const lines = Array.from({ length: 20 }, (_, i) => sample({ trigger: 'timer', bridgeCount: i + 1, stepMs: { ps: i + 1, state: 0 } },
    { ts: at(i * 10), durationMs: i + 2 }));
  lines.push(sample({ trigger: 'startup', stepMs: {} }, { ts: at(-10), durationMs: undefined }),
    // A later observation must not fill the earlier missing context.
    sample({ bridgeCount: 999 }, { ok: true, ts: at(999), error: undefined }),
    sweep({ trigger: 'timer', closed: 0 }, { durationMs: 10, ids: { ...recorded[1].ids, callId: '00000000-0000-4000-8000-000000000001' } }),
    sweep({ trigger: 'timer', closed: 2 }, { durationMs: 30 }), sweep({ trigger: 'timer', closed: undefined }, { durationMs: undefined }));
  const result = await summarizeDay(day, fixture(t, lines), { now });
  const timer = result.resources.resourceSampleFailures.find(row => row.trigger === 'timer');
  assert.deepEqual(timer.durationMs, stats(20, 11, 20, 21));
  assert.deepEqual(timer.stepMs.ps, stats(20, 10, 19, 20));
  assert.deepEqual(timer.bridgesAlive, { ...stats(20, 10, 19, 20), direct: 20, unavailable: 0, observationAgeMs: stats(20, 0, 0, 0) });
  const startup = result.resources.resourceSampleFailures.find(row => row.trigger === 'startup');
  assert.deepEqual(startup.stepMs, {}); assert.equal(startup.bridgesAlive.unavailable, 1);
  assert.deepEqual(result.resources.windowSweepFailures[0], { failedStep: 'resource_sample', errorCode: 'RESOURCE_SAMPLE_FAILED', trigger: 'timer',
    count: 3, durationMs: stats(2, 10, 30, 30), closedZero: 1, sample: { callId: '00000000-0000-4000-8000-000000000001', pid: '101' } });
});

test('new detail fields are additive, filters apply before correlation, and cached v31 rollups rebuild', async t => {
  const dir = fixture(t, [...recorded, sample({}, { ids: { ...recorded[0].ids, origin: 'dev' } }),
    sample({}, { ids: { ...recorded[0].ids, origin: 'test' } }),
    sample({ failedStep: 'cdp', failureCode: 'cdp_timeout' }, { ok: true, error: undefined })]);
  const live = await summarizeDay(day, dir, { now, origin: 'live' });
  assert.equal(live.resources.failedSamples, 1); assert.equal(live.resources.samples, 1);
  assert.deepEqual(live.resources.failuresByStep, { ps: 1, cdp: 1 });
  assert.equal(live.resources.resourceSampleFailures.length, 1);
  const dev = await summarizeDay(day, dir, { now, origin: 'dev' });
  assert.deepEqual(dev.resources.resourceSampleFailures[0].abortedSweeps, { count: 0, fraction: 0 });
  assert.deepEqual((await summarizeDay(day, dir, { now, tool: 'dia_windows' })).resources.resourceSampleFailures, []);
  assert.deepEqual((await summarizeDay(day, dir, { now, profile: 'Alpha' })).resources.windowSweepFailures, []);
  const prior = await rollupDay(day, dir, { now });
  writeFileSync(join(dir, `rollup-${day}.json`), JSON.stringify({ ...prior, version: 31, resources: {} }));
  const [rebuilt] = await rollupPending(day, dir, { now });
  assert.equal(rebuilt.version, ROLLUP_VERSION);
  assert.deepEqual(rebuilt.resources.resourceSampleFailures, prior.resources.resourceSampleFailures);
  assert.deepEqual(await rollupPending(day, dir, { now }), []);
});

test('legacy records and failed records without error tags remain visible without fabricating measurements', async t => {
  const result = await summarizeDay(day, fixture(t, [sample({}, { error: undefined }),
    sweep({ failedStep: undefined, errorCode: undefined, failures: undefined, trigger: undefined, closed: undefined },
      { error: undefined, durationMs: undefined })]), { now });
  assert.equal(result.errorDetails.reduce((sum, row) => sum + row.count, 0), 2);
  assert.deepEqual(result.errorTags, []);
  const row = result.resources.windowSweepFailures[0];
  assert.equal(row.failedStep, 'unknown'); assert.equal(row.errorCode, 'unknown'); assert.equal(row.trigger, 'unknown');
  assert.equal(row.closedZero, 0); assert.deepEqual(row.durationMs, stats(0, null, null, null));
  assert.equal(result.resources.resourceSampleFailures[0].abortedSweeps.count, 0);
});
