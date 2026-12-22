import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { logReport, reportOptions } from '../src/log-report.js';
import { safeLine, safeFileExtension } from '../src/toollog.js';

const now = new Date('2026-11-13T18:00:00Z'), day = '2026-11-13';
const event = { ts: `${day}T12:00:00Z`, component: 'mcp', kind: 'perf', name: 'tool.call', ok: true,
  durationMs: 12, ids: { callId: '123', windowId: '456', origin: 'live', build: 'abcdef01', pid: '101' },
  props: { tool: 'dia_evaluate', profile: 'lima' } };
function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-report-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(join(dir, `${day}.ndjson`), [event,
    { ...event, kind: 'error', ok: false, durationMs: 50, error: { tag: 'osascript_timeout' } },
    { ...event, props: { tool: 'dia_profiles', profile: 'Alpha' } }].map(JSON.stringify).join('\n') + '\n');
  return dir;
}

test('inventory recovery preserves safe source, age and miss reasons through reports and rollups', async t => {
  const dir = fixture(t);
  const base = { ...event, name: 'inventory.recovery', component: 'inventory', props: { tool: 'dia_profiles', event: 'timeout' } };
  const props = [
    { recovery: 'stale', source: 'memory', recovered: true, ageMs: 1000 },
    { recovery: 'stale', source: 'shared_file', recovered: true, ageMs: 750000 },
    { recovery: 'none', reason: 'no_snapshot', recovered: false },
    { recovery: 'none', reason: 'too_old', recovered: false, ageMs: 1800000 }
  ];
  const rows = props.map(props => safeLine({ ...base, ok: props.recovered,
    props: { ...base.props, ...props, inventory: 'PRIVATE_TITLE', path: 'PRIVATE_URL' },
    ...(props.recovered ? {} : { error: { tag: 'osascript_timeout' } }) }, new Date(event.ts)));
  fs.writeFileSync(join(dir, `${day}.ndjson`), rows.map(JSON.stringify).join('\n') + '\n');
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE_TITLE|PRIVATE_URL/);
  assert.deepEqual(safeLine(rows[1]).props, rows[1].props);
  assert.equal(rows[1].props.ageMs, 750000);
  const report = JSON.parse(await logReport(['--day', day, '--json'], dir, now));
  assert.deepEqual(report.inventoryRecovery, { memory: 1, shared_file: 1, no_snapshot: 1, too_old: 1 });
  assert.equal(report.errorDetails.find(row => row.errorClass === 'inventory_timeout').count, 2);
  assert.match(await logReport(['--day', day], dir, now), /Inventory recovery: memory 1; shared file 1; no snapshot 1; too old 1/);
  const { rollupDay } = await import('../src/log-rollup.js');
  await rollupDay(day, dir, { now });
  const rolled = JSON.parse(fs.readFileSync(join(dir, `rollup-${day}.json`)));
  assert.deepEqual(rolled.inventoryRecovery, report.inventoryRecovery);
});

test('one-command text and JSON show call latency, tags, callId and writer identity without writing', async t => {
  const dir = fixture(t), before = fs.readdirSync(dir);
  const text = await logReport(['--day', day], dir, now);
  assert.match(text, /Dia log 2026-11-13 \(partial\)/);
  assert.match(text, /p50 ms  p95 ms  max ms/);
  assert.match(text, /dia_evaluate  2  50.0%  12.0  50.0  50.0/);
  assert.match(text, /osascript_timeout  1  123/); assert.match(text, /live\/101\/abcdef01/);
  assert.match(text, /123  456/);
  const json = JSON.parse(await logReport(['--day', day, '--json'], dir, now));
  assert.equal(json.tools.dia_evaluate.count, 2); assert.equal(json.errorTags[0].sampleId, '123');
  assert.deepEqual(fs.readdirSync(dir), before);
});

test('report shows bridge and launcher counts with one folded launcher row after active bridges', async t => {
  const dir = fixture(t), file = join(dir, `${day}.ndjson`);
  const launchers = Array.from({ length: 50 }, (_, index) => ({ ...event, component: 'launcher', name: 'launcher.run',
    ids: { ...event.ids, pid: String(200 + index) }, props: { mode: 'guard' } }));
  const bridges = [1, 3, 2].flatMap((count, index) => Array.from({ length: count }, () => ({ ...event,
    ids: { ...event.ids, pid: String(101 + index) } })));
  fs.writeFileSync(file, [...launchers, ...bridges].map(JSON.stringify).join('\n') + '\n');
  const text = await logReport(['--day', day], dir, now);
  assert.match(text, /Bridges 3; launcher runs 50; pids 53\nWriters:/);
  const writerLines = text.split('Writers:')[1].split('\n\n')[0].split('\n').slice(1);
  assert.equal(writerLines.length, 4);
  assert.deepEqual(writerLines.map(line => line.split('  ')[1]), ['102', '103', '101', 'launcher (50 runs)']);
  assert.equal(writerLines.filter(line => line.includes('launcher')).length, 1);
  assert.match(writerLines.at(-1), /^live  launcher \(50 runs\)  abcdef01  0  -  -  -  -$/);
  fs.appendFileSync(file, JSON.stringify({ ...event, component: 'cdp', name: 'cdp.connect', ids: { ...event.ids, pid: '104' } }) + '\n');
  const quiet = await logReport(['--day', day], dir, now);
  assert.match(quiet, /Bridges 4; launcher runs 50; pids 54/);
  assert.match(quiet, /launcher \(50 runs\)[^\n]*\nlive  104  abcdef01  0  -  -  -  -/);
});

test('tool/profile filters apply together and slow count is configurable including zero', async t => {
  const dir = fixture(t);
  const json = JSON.parse(await logReport(['--tool', 'dia_evaluate', '--profile', 'lima', '--slow', '1', '--json'], dir, now));
  assert.equal(json.calls.count, 2); assert.deepEqual(Object.keys(json.tools), ['dia_evaluate']);
  assert.deepEqual(Object.keys(json.profiles), ['lima']); assert.equal(json.slowestCalls.length, 1);
  assert.equal(json.slowestCalls[0].durationMs, 50);
  const zero = JSON.parse(await logReport(['--slow', '0', '--json'], dir, now));
  assert.deepEqual(zero.slowestCalls, []);
});

test('class x step table groups safe metadata and counts only failed calls without profiles', async t => {
  const dir = fixture(t);
  const failure = { ...event, kind: 'error', ok: false, error: { tag: 'operation_failed' } };
  const props = { tool: 'dia_window_close', profile: 'Alpha', errorClass: 'no_such_window', errorNumber: -1728, step: 'close' };
  fs.writeFileSync(join(dir, `${day}.ndjson`), [
    { ...failure, props }, { ...failure, props },
    { ...failure, props: { ...props, step: 'find_window' } },
    { ...failure, props: { tool: 'dia_window_close', profile: null, profileSource: 'unresolved' } },
    { ...failure, props: { tool: 'dia_profiles', profile: null, profileSource: 'global' } },
    { ...failure, props: { tool: 'dia_tab_focus' } },
    { ...event, props: { tool: 'dia_profiles', profile: null, profileSource: 'global' } },
    { ...failure, name: 'osascript.call', component: 'osascript', ids: { ...failure.ids, callId: '124' }, props: { ...props, profile: null } }
  ].map(JSON.stringify).join('\n') + '\n');
  const result = JSON.parse(await logReport(['--day', day, '--json'], dir, now));
  assert.equal(result.failedCallsWithoutProfile, 3); assert.equal(result.unresolvedProfileFailures, 2); assert.equal(result.globalProfileFailures, 1);
  assert.equal(result.errorDetails.find(row => row.errorClass === 'no_such_window' && row.step === 'close').count, 3);
  assert.equal(result.errorDetails.find(row => row.step === 'find_window').count, 1);
  const filtered = JSON.parse(await logReport(['--day', day, '--tool', 'dia_window_close', '--profile', 'Alpha', '--json'], dir, now));
  assert.equal(filtered.unresolvedProfileFailures, 0); assert.equal(filtered.calls.failed, 3);
  const text = await logReport(['--day', day], dir, now);
  assert.match(text, /Error class x step/); assert.match(text, /no_such_window  close  operation_failed  3  123/);
  assert.match(text, /Failed calls without profile: 3 \(unresolved 2; global 1\)/);
});

test('expected downloads have their own distinct-call row and do not distort OK rates or failure tables', async t => {
  const dir = fixture(t);
  const download = { ...event, kind: 'error', ok: false, error: { tag: 'navigation_error' },
    props: { ...event.props, errorClass: 'download_navigation', step: 'navigate' } };
  const rows = [event, { ...event, ok: false, kind: 'error', error: { tag: 'deadline' } },
    download, { ...download, component: 'tabs', name: 'tab.navigate' },
    { ...download, ids: { ...event.ids, callId: '456' }, props: { ...download.props, downloadStarted: false } },
    { ...download, ok: true, kind: 'perf', error: undefined, ids: { ...event.ids, callId: '789' }, props: { ...download.props, downloadStarted: true } }];
  fs.writeFileSync(join(dir, `${day}.ndjson`), rows.map(JSON.stringify).join('\n') + '\n');
  const report = JSON.parse(await logReport(['--day', day, '--json'], dir, now));
  assert.equal(report.calls.count, 5); assert.equal(report.calls.ok, 2); assert.equal(report.calls.failed, 3);
  for (const stats of [report.calls, report.tools.dia_evaluate, report.profiles.lima, report.writers[0].calls, report.perOrigin.live.calls]) {
    assert.equal(stats.okRate, 1 / 3); assert.equal(stats.expectedOk, 1); assert.equal(stats.expectedFailed, 1);
  }
  assert.equal(report.okRate, 1 / 3); assert.equal(report.errorRate, 2 / 3);
  assert.deepEqual(report.downloadNavigation, { errorClass: 'download_navigation', lines: 4, distinctCallIds: 3,
    started: 1, notObserved: 1, legacy: 1, linesWithoutCallId: 0 });
  assert.equal(report.errorTags.find(row => row.tag === 'navigation_error').count, 1);
  assert.equal(report.errorDetails.find(row => row.errorClass === 'download_navigation').count, 1);
  const text = await logReport(['--day', day], dir, now);
  assert.match(text, /Calls 5; OK 33.3%/); assert.match(text, /download_navigation  4  3  1  1  1/);
});

test('download call identities include the writer and respect origin, tool and profile filters', async t => {
  const dir = fixture(t);
  const row = { ...event, props: { ...event.props, errorClass: 'download_navigation', downloadStarted: true } };
  fs.writeFileSync(join(dir, `${day}.ndjson`), [row, { ...row, ids: { ...row.ids, pid: '202' } },
    { ...row, ids: { ...row.ids, origin: 'dev' } }, { ...row, props: { ...row.props, tool: 'dia_tab_create', profile: 'Alpha' } },
    { ...row, ids: {} }].map(JSON.stringify).join('\n') + '\n');
  const report = JSON.parse(await logReport(['--day', day, '--tool', 'dia_evaluate', '--profile', 'lima', '--json'], dir, now));
  assert.equal(report.downloadNavigation.distinctCallIds, 2);
  const all = JSON.parse(await logReport(['--day', day, '--origin', 'all', '--json'], dir, now));
  assert.equal(all.downloadNavigation.distinctCallIds, 3); assert.equal(all.downloadNavigation.linesWithoutCallId, 1);
});

test('download metadata admits booleans, fixed outcomes and extensions only, including on re-sanitization', () => {
  const line = safeLine({ ...event, props: { ...event.props, downloadStarted: true, tabClosedAfter: false, resultToCaller: 'ok',
    fileExtension: 'zip', url: 'https://example.com/PRIVATE_PATH/PRIVATE_NAME.zip', filename: 'PRIVATE_NAME.zip' } });
  assert.equal(line.props.fileExtension, 'zip'); assert.equal(line.props.downloadStarted, true);
  assert.deepEqual(safeLine(line).props, line.props);
  for (const value of ['PRIVATE_NAME', 'PRIVATE_NAME.zip', '/PRIVATE_PATH/a.zip', 'https://example.com/a.zip', '.zip', 'private', 'zip?SECRET']) {
    assert.equal(safeLine({ ...event, props: { fileExtension: value, resultToCaller: value, downloadStarted: value, tabClosedAfter: value } }).props, undefined);
  }
  assert.doesNotMatch(JSON.stringify(line), /PRIVATE_PATH|PRIVATE_NAME/);
  assert.equal(safeFileExtension('https://example.com/private/archive.ZIP?token=SECRET'), 'zip');
  assert.equal(safeFileExtension('private.SECRET'), undefined);
});

for (const args of [
  ['--day'], ['--tool'], ['--profile'], ['--slow'], ['--unknown'], ['extra'], ['--day', '2026-02-29'],
  ['--day', '2026-11-31'], ['--day', '../secret'], ['--tool', '--json'], ['--json', '--json'],
  ['--slow', '-1'], ['--slow', '1.5'], ['--slow', 'NaN'], ['--slow', '1001'], ['--slow', '2x'], ['--tool', 'a', '--tool', 'b']
]) test(`reject malformed report flags: ${JSON.stringify(args)}`, () => {
  assert.throws(() => reportOptions(args, now));
});

test('CLI process supports both formats and does not create a missing day or directory', t => {
  const dir = fixture(t), cli = new URL('../src/log-report.js', import.meta.url).pathname;
  const env = { ...process.env, DIA_TOOL_LOG_DIR: dir };
  const json = JSON.parse(execFileSync(process.execPath, [cli, '--day', day, '--json'], { env, encoding: 'utf8', timeout: 10000 }));
  assert.equal(json.calls.count, 3);
  assert.match(execFileSync(process.execPath, [cli, '--day', day], { env, encoding: 'utf8', timeout: 10000 }), /dia_evaluate/);
  const missing = join(dir, 'missing');
  const empty = JSON.parse(execFileSync(process.execPath, [cli, '--day', day, '--json'], { env: { ...env, DIA_TOOL_LOG_DIR: missing }, encoding: 'utf8', timeout: 10000 }));
  assert.equal(empty.total, 0); assert.equal(fs.existsSync(missing), false);
  const invalid = spawnSync(process.execPath, [cli, '--slow', 'bad'], { env, encoding: 'utf8', timeout: 10000 });
  assert.equal(invalid.status, 1); assert.match(invalid.stderr, /Usage:/);
});

test('fallback reason counts use inventory reads once, preserve old lines, filter origin and rebuild v18 cache', async t => {
  const dir = fixture(t), file = join(dir, `${day}.ndjson`);
  const reasons = ['identity_changed', 'unsupported_shape', 'native_timeout', 'native_error', 'automation_denied'];
  const rows = reasons.flatMap(fallbackReason => ['inventory.read', 'osascript.call'].map(name => ({ ...event, name,
    component: name === 'inventory.read' ? 'inventory' : 'osascript', props: { fallbackReason, nativeCode: -1700, bulkRetried: false } })));
  rows.push({ ...event, component: 'inventory', name: 'inventory.read', props: {} });
  rows.push({ ...rows[0], ids: { ...event.ids, origin: 'dev' } });
  fs.writeFileSync(file, rows.map(JSON.stringify).join('\n') + '\n');
  const result = JSON.parse(await logReport(['--day', day, '--json'], dir, now));
  assert.deepEqual(result.inventoryFallbacks, Object.fromEntries(reasons.map(reason => [reason, 1])));
  assert.match(await logReport(['--day', day], dir, now), /Inventory bulk fallback reasons \(reads\): identity_changed 1; unsupported_shape 1; native_timeout 1; native_error 1/);
  const dev = JSON.parse(await logReport(['--day', day, '--origin', 'dev', '--json'], dir, now));
  assert.equal(dev.inventoryFallbacks.identity_changed, 1); assert.equal(dev.inventoryFallbacks.native_timeout, 0);
  const { rollupDay, rollupPending, ROLLUP_VERSION } = await import('../src/log-rollup.js');
  const later = new Date('2026-11-14T12:00:00Z');
  await rollupDay(day, dir, { now: later, origin: 'live' });
  const cache = join(dir, `rollup-${day}.json`);
  const old = JSON.parse(fs.readFileSync(cache)); old.version = 18; delete old.inventoryFallbacks;
  fs.writeFileSync(cache, JSON.stringify(old));
  await rollupPending('2026-11-14', dir, { now: later, origin: 'live' });
  const updated = JSON.parse(fs.readFileSync(cache));
  assert.ok(ROLLUP_VERSION > 18); assert.equal(updated.version, ROLLUP_VERSION);
  assert.deepEqual(updated.inventoryFallbacks, result.inventoryFallbacks);
});

test('inventory failure table and first-read timings keep legacy rows, filters, and refreshed rollups', async t => {
  const dir = fixture(t), file = join(dir, `${day}.ndjson`);
  const read = (ok, props, name = 'inventory.read') => ({ ...event, component: 'inventory', name, ok,
    kind: ok ? 'perf' : 'error', props: { tool: 'dia_profiles', profile: 'Alpha', ...props } });
  const churn = { step: 'bulk_read', fallbackReason: 'identity_changed', bulkRetried: true, bulkRetrySkipped: false, bulkFirstMs: 1000 };
  const skipped = { ...churn, bulkRetried: false, bulkRetrySkipped: true, bulkFirstMs: 7000 };
  const rows = [read(false, churn), read(false, churn), read(false, skipped),
    read(false, { step: 'inventory_walk', fallbackReason: 'unsupported_shape', bulkRetried: false, bulkRetrySkipped: false }),
    read(false, { step: 'bulk_read', fallbackReason: 'identity_changed', bulkRetried: true }),
    read(false, {}), read(false, churn, 'osascript.call'),
    ...[0, 1000, 2000, 9000, null, 'PRIVATE', -1, 2147483648].map(bulkFirstMs => read(true, { fallbackReason: null, bulkFirstMs, bulkRetrySkipped: false })),
    read(true, {}), { ...read(false, skipped), ids: { ...event.ids, origin: 'dev' } },
    { ...read(true, { fallbackReason: null, bulkFirstMs: 15000 }), ids: { ...event.ids, origin: 'dev' } }
  ];
  fs.writeFileSync(file, rows.map(JSON.stringify).join('\n') + '\n');
  const report = async args => JSON.parse(await logReport(['--day', day, ...args, '--json'], dir, now));
  const result = await report([]);
  assert.equal(result.inventoryFailures.reduce((n, row) => n + row.count, 0), 6);
  assert.deepEqual(result.inventoryFailures.find(row => row.count === 2), {
    step: 'bulk_read', fallbackReason: 'identity_changed', bulkRetried: true, bulkRetrySkipped: false, count: 2
  });
  assert.ok(result.inventoryFailures.some(row => row.step === 'unknown' && row.bulkRetried === null && row.bulkRetrySkipped === null));
  assert.ok(result.inventoryFailures.some(row => row.fallbackReason === 'identity_changed' && row.bulkRetried === true && row.bulkRetrySkipped === null));
  assert.deepEqual(result.bulkFirstMs, { count: 4, p50: 1000, p95: 9000, max: 9000 });
  const text = await logReport(['--day', day], dir, now);
  assert.match(text, /Inventory first bulk read \(OK reads\): p50 1000.0, max 9000.0 ms \(4 samples\)/);
  assert.match(text, /bulk_read  identity_changed  true  false  2/);
  assert.match(text, /bulk_read  identity_changed  false  true  1/);
  assert.match(text, /inventory_walk  unsupported_shape  false  false  1/);
  assert.match(text, /unknown  -  unknown  unknown  1/);
  assert.doesNotMatch(text, /PRIVATE/);
  assert.deepEqual((await report(['--tool', 'dia_profiles', '--profile', 'Alpha'])).inventoryFailures, result.inventoryFailures);
  assert.deepEqual((await report(['--tool', 'dia_evaluate'])).inventoryFailures, []);
  const dev = await report(['--origin', 'dev']);
  assert.equal(dev.inventoryFailures.length, 1); assert.equal(dev.bulkFirstMs.p50, 15000);
  const { rollupDay, rollupPending, ROLLUP_VERSION } = await import('../src/log-rollup.js');
  const later = new Date('2026-11-14T12:00:00Z');
  await rollupDay(day, dir, { now: later, origin: 'live' });
  const cache = join(dir, `rollup-${day}.json`), old = JSON.parse(fs.readFileSync(cache));
  old.version = 22; delete old.inventoryFailures; delete old.bulkFirstMs;
  fs.writeFileSync(cache, JSON.stringify(old));
  await rollupPending('2026-11-14', dir, { now: later, origin: 'live' });
  const updated = JSON.parse(fs.readFileSync(cache));
  assert.ok(ROLLUP_VERSION > 22); assert.equal(updated.version, ROLLUP_VERSION);
  assert.deepEqual(updated.inventoryFailures, result.inventoryFailures); assert.deepEqual(updated.bulkFirstMs, result.bulkFirstMs);
});

test('inventory share counts survive sanitizing, origin filtering and rollup rebuilds', async t => {
  const dir = fixture(t);
  const rows = [null, 'inflight', 'hot', undefined, 'PRIVATE_URL', 'page'].map(shared => ({ ...event,
    component: 'inventory', name: 'inventory.read', props: { shared, sharedAgeMs: 1900 } }));
  rows.push({ ...rows[2], ids: { ...event.ids, origin: 'dev' } });
  fs.writeFileSync(join(dir, `${day}.ndjson`), rows.map(JSON.stringify).join('\n') + '\n');
  const parsed = JSON.parse(await logReport(['--day', day, '--json'], dir, now));
  assert.deepEqual(parsed.inventoryShares, { fresh: 1, inflight: 1, hot: 1, page: 1, legacy: 2 });
  assert.match(await logReport(['--day', day], dir, now), /Inventory sharing \(reads\): inflight 1; hot 1; page 1; fresh 1; legacy 2/);
  const safe = safeLine(rows[2]); assert.equal(safe.props.sharedAgeMs, 1900);
  const unsafe = safeLine({ ...rows[2], props: { shared: 'PRIVATE_URL', sharedAgeMs: -1 } });
  assert.equal(unsafe.props?.shared, undefined); assert.equal(unsafe.props?.sharedAgeMs, undefined);
  assert.doesNotMatch(JSON.stringify(unsafe), /PRIVATE_URL/);
});
