import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { once, EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createToolLogger, safeLine, startRollup } from '../src/toollog.js';
import { isFailedRestore } from '../src/focus-intent.js';
import { summarizeDay, rollupDay, rollupPending, ROLLUP_VERSION } from '../src/log-rollup.js';
import { formatReport } from '../src/log-report.js';

const day = '2026-11-13', now = new Date('2026-11-14T00:06:00Z');
const event = { ts: `${day}T12:00:00Z`, tool: 'dia', component: 'mcp', name: 'tool.call', kind: 'perf', ok: true,
  ids: { callId: '123', pid: '101', build: 'abcdef01', origin: 'live' }, props: { tool: 'dia_evaluate', profile: 'lima' } };
function fixture(t, rows = []) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-rollup-test-')), file = join(dir, `${day}.ndjson`);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (rows.length) fs.writeFileSync(file, rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n') + '\n');
  return { dir, file };
}

test('busy episodes group failure lines at <=60s, separate isolated failures, and preserve historical uncertainty and lock states', async t => {
  const rows = fs.readFileSync(new URL('./fixtures/busy-episodes.ndjson', import.meta.url), 'utf8').trim().split('\n');
  // Reverse input to prove episode membership does not depend on append order.
  const f = fixture(t, rows.reverse()), result = await summarizeDay(day, f.dir, { now, origin: 'live' });
  assert.equal(result.busyEpisodes.length, 2);
  assert.deepEqual(result.busyEpisodes[0], {
    start: `${day}T16:27:00.000Z`, end: `${day}T16:28:45.000Z`, durationMs: 105000,
    cdpTimeoutsByStep: { version_fetch: 1, unknown: 1 }, appleScriptTimeouts: 1, legacyCdpUnreachable: 1,
    maxInFlightMachine: 9, bridgePids: ['101', '102', '103', '104'], tools: ['dia_profiles', 'dia_window_create'],
    screenLocked: true, screenLockStates: [true, false]
  });
  assert.equal(result.busyEpisodes[1].screenLocked, null);
  assert.equal(result.busyEpisodes[1].end, `${day}T16:30:00.000Z`);
  assert.equal(result.busyEpisodes[1].durationMs, 0);
  assert.equal(result.errorTags.find(row => row.tag === 'cdp_cancelled').count, 2);
  assert.equal(result.errorTags.find(row => row.tag === 'cdp_timeout').count, 2);
  assert.equal(result.errorTags.find(row => row.tag === 'cdp_unreachable').count, 2);
  assert.ok(result.busyEpisodes.every(episode => !episode.bridgePids.includes('999')));
  assert.ok(ROLLUP_VERSION > 24);
  assert.deepEqual(result.busyEpisodes[1].cdpTimeoutsByStep, { ws_open: 1 });
  assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  const report = formatReport(result); assert.match(report, /Dia busy episodes/); assert.match(report, /version_fetch:1/);
  assert.match(report, /true \(true,false\)/); assert.match(report, /unknown \(unknown\)/);
  const dev = await summarizeDay(day, f.dir, { now, origin: 'dev' }); assert.equal(dev.busyEpisodes.length, 1);
  const filtered = await summarizeDay(day, f.dir, { now, origin: 'live', tool: 'dia_window_create' });
  assert.equal(filtered.busyEpisodes.length, 1); assert.equal(filtered.busyEpisodes[0].appleScriptTimeouts, 1);
});

test('a skipped focus restore counts as ok and only a failed one as failed', async t => {
  const outcomes = [null, 'app_not_frontmost', 'agent_not_frontmost', 'focus_intent', 'previous_minimized', 'previous_missing', 'error', 'focus_failed', 'not_raised']
    .map(reason => ({ restored: reason === null, reason }));
  const rows = outcomes.map(props => ({ ...event, ...safeLine({ component: 'windows', kind: 'event', name: 'window.focus_restore', ok: !isFailedRestore(props), ids: event.ids, props }), ts: event.ts }));
  const f = fixture(t, rows), result = await summarizeDay(day, f.dir, { now });
  assert.deepEqual([result.total, result.invalid, result.ok, result.failed], [9, 0, 6, 3]);
  assert.deepEqual(result.kinds, { event: 9 });
});

test('v24 caches rebuild cancelled counts while retaining window phase summaries and reports', async t => {
  const rows = ['window-phases', 'busy-episodes'].flatMap(name =>
    fs.readFileSync(new URL(`./fixtures/${name}.ndjson`, import.meta.url), 'utf8')
      .trim().split('\n').map(line => line.replace('2026-11-18', day)));
  const f = fixture(t, rows), old = await rollupDay(day, f.dir, { now });
  old.version = 24;
  old.errorTags = old.errorTags.filter(row => row.tag !== 'cdp_cancelled');
  fs.writeFileSync(join(f.dir, `rollup-${day}.json`), JSON.stringify(old));

  const rebuilt = (await rollupPending(day, f.dir, { now }))[0];
  assert.ok(ROLLUP_VERSION > 24); assert.equal(rebuilt.version, ROLLUP_VERSION);
  assert.equal(rebuilt.errorTags.find(row => row.tag === 'cdp_cancelled').count, 2);
  assert.equal(rebuilt.errorTags.find(row => row.tag === 'cdp_unreachable').count, 2);
  assert.deepEqual(rebuilt.windowPhases, old.windowPhases);
  assert.equal(rebuilt.windowPhases.dia_window_create.outcomes.ok.count, 5);
  assert.equal(rebuilt.windowPhases.dia_window_close.outcomes.ok.count, 2);
  const report = formatReport(rebuilt);
  assert.match(report, /Window create phases/); assert.match(report, /Window close phases/);
  assert.match(report, /cdp_cancelled  2/);
});

for (const origin of ['all', 'live']) test(`version-35 completed cache rebuilds gone windows with unchanged source: ${origin}`, async t => {
  const f = fixture(t, [{ ...event, component: 'windows', name: 'window.gone', kind: 'event',
    ids: { ...event.ids, windowId: '123', ownerPid: 101 },
    props: { cause: 'host_rebooted', keepOpen: true, label: 'capture', profile: 'lima',
      lastSeenAt: `${day}T10:00:00Z`, goneAt: `${day}T12:00:00Z`, bootTime: `${day}T11:00:00Z` } }]);
  const previous = await rollupDay(day, f.dir, { now, origin });
  previous.version = 35;
  delete previous.resources.goneWindows;
  const cache = join(f.dir, `rollup-${day}.json`);
  fs.writeFileSync(cache, JSON.stringify(previous));
  assert.equal(previous.partial, false);

  const results = await rollupPending(day, f.dir, { now, origin });
  assert.equal(results.length, 1, 'the cache from #66 must rebuild even when the day file has not changed');
  const [rebuilt] = results;
  assert.ok(rebuilt.version > 35);
  assert.equal(rebuilt.version, ROLLUP_VERSION);
  assert.deepEqual(rebuilt.source, previous.source);
  assert.deepEqual(rebuilt.resources.goneWindows, { count: 1, keepOpen: 1,
    byCause: { host_rebooted: { count: 1, keepOpen: 1 } }, labels: ['capture'] });
  assert.match(formatReport(rebuilt), /Gone windows: 1 \(keepOpen 1\).*host_rebooted 1/);
  assert.deepEqual(JSON.parse(fs.readFileSync(cache, 'utf8')).resources.goneWindows, rebuilt.resources.goneWindows);
  assert.deepEqual(await rollupPending(day, f.dir, { now, origin }), []);
});

test('call counts and percentiles exclude internal events; profiles, writers, errors and slow samples correlate by callId', async t => {
  const rows = Array.from({ length: 20 }, (_, index) => ({ ...event, durationMs: index + 1,
    ids: { ...event.ids, callId: String(index + 1) }, props: { tool: 'dia_evaluate', profile: index % 2 ? 'lima' : 'Alpha' } }));
  const failure = { ...event, durationMs: 100, kind: 'error', ok: false, error: { tag: 'osascript_timeout', message: 'SECRET' } };
  rows.push({ ...failure, ts: new Date(Date.parse(failure.ts) + 1).toISOString() },
    { ...failure, component: 'osascript', name: 'osascript.call', durationMs: 99 },
    { ...failure, component: 'inventory', name: 'inventory.read', durationMs: 99 },
    { ...event, props: { tool: 'dia_profiles' }, ids: { pid: '102', build: 'abcdef02', origin: 'dev' }, durationMs: 200 },
    { ...event, ids: {}, props: {}, durationMs: 5 });
  const f = fixture(t, rows), result = await rollupDay(day, f.dir, { now });
  assert.equal(result.total, 25); assert.equal(result.calls.count, 23);
  assert.equal(result.tools.dia_evaluate.count, 21); assert.equal(result.tools.dia_evaluate.okRate, 20 / 21);
  assert.deepEqual(result.tools.dia_evaluate.durationMs, { count: 21, p50: 11, p95: 20, max: 100 });
  assert.equal(result.profiles.Alpha.count, 10); assert.equal(result.profiles.lima.count, 11);
  assert.equal(result.profiles.unknown.count, 2); assert.equal(result.tools.unknown.count, 1);
  assert.deepEqual(result.errorTags, [{ tag: 'osascript_timeout', count: 2, sampleId: '123' }]);
  assert.equal(result.osascriptTimeouts, 1, 'nested errors describe one failed call');
  assert.equal(result.slowestCalls.length, 10); assert.equal(result.slowestCalls[0].tool, 'dia_profiles');
  assert.equal(result.slowestCalls[1].callId, '123'); assert.equal(result.slowestCalls[1].errorTag, 'osascript_timeout');
  assert.ok(result.slowestCalls.every(call => call.tool !== 'osascript.call'));
  assert.equal(result.writers.length, 3); assert.equal(result.writers[0].calls.count, 21);
  assert.equal(result.writers[1].origin, 'dev'); assert.equal(result.writers[2].origin, 'unknown');
  assert.deepEqual(result.origins, { live: 23, dev: 1, unknown: 1 }); assert.equal(result.pids, 3);
  assert.equal(result.partial, false); assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  assert.equal(fs.statSync(join(f.dir, `rollup-${day}.json`)).mode & 0o777, 0o600);
});

test('fifty launcher processes fold behind three bridges while total pids stay distinct', async t => {
  const launchers = Array.from({ length: 50 }, (_, index) => ({ ...event, component: 'launcher', name: 'launcher.run',
    ids: { ...event.ids, pid: String(200 + index) }, props: { mode: 'guard' } }));
  const bridges = [1, 3, 2].flatMap((count, index) => Array.from({ length: count }, () => ({ ...event,
    ids: { ...event.ids, pid: String(101 + index) } })));
  const f = fixture(t, [...launchers, ...bridges]), result = await summarizeDay(day, f.dir, { now });
  assert.equal(result.pids, 53); assert.equal(result.bridgePids, 3); assert.equal(result.launcherRuns, 50);
  assert.deepEqual(result.writers.map(writer => [writer.pid, writer.calls.count]), [['102', 3], ['103', 2], ['101', 1], ['launcher', 0]]);
  const launcher = result.writers.at(-1);
  assert.equal(launcher.runs, 50); assert.equal(launcher.lines, 50);
  assert.ok(result.writers.slice(0, 3).every(writer => !('runs' in writer)));
  const filtered = await summarizeDay(day, f.dir, { now, tool: 'dia_evaluate' });
  assert.equal(filtered.pids, 3); assert.equal(filtered.bridgePids, 3); assert.equal(filtered.launcherRuns, 0);
  assert.equal(filtered.writers.length, 3);
});

test('launcher grouping uses component, origin and build; repeated and unknown pids count once', async t => {
  const launcher = { ...event, component: 'launcher', name: 'launcher.run', props: {},
    ids: { ...event.ids, pid: '201' } };
  const cases = [
    ['first run', launcher],
    ['same run relaunch', { ...launcher, name: 'launcher.relaunch' }],
    ['another run', { ...launcher, ids: { ...launcher.ids, pid: '202' } }],
    ['another origin', { ...launcher, ids: { ...launcher.ids, origin: 'dev' } }],
    ['another build', { ...launcher, ids: { ...launcher.ids, build: 'abcdef02' } }],
    ['non-launcher with launcher name', { ...launcher, component: 'mcp', ids: { ...launcher.ids, pid: '203' } }],
    ['bridge reusing launcher pid', { ...event, ids: launcher.ids }],
    ['legacy bridge', { ...event, ids: undefined }],
    ['legacy bridge again', { ...event, ids: {} }],
    ['legacy launcher', { ...launcher, ids: undefined }],
    ['legacy launcher again', { ...launcher, ids: {} }],
    ['excluded test launcher', { ...launcher, test: true, ids: { ...launcher.ids, pid: '999' } }]
  ];
  const f = fixture(t, cases.map(([, row]) => row)), result = await summarizeDay(day, f.dir, { now });
  assert.equal(result.pids, 4); assert.equal(result.bridgePids, 3); assert.equal(result.launcherRuns, 3);
  assert.equal(result.excludedTests, 1); assert.equal(result.writers.length, 7);
  const folded = result.writers.filter(writer => writer.pid === 'launcher');
  assert.deepEqual(folded.map(writer => [writer.origin, writer.build, writer.runs, writer.lines]), [
    ['live', 'abcdef01', 2, 3], ['unknown', 'unknown', 1, 2], ['dev', 'abcdef01', 1, 1], ['live', 'abcdef02', 1, 1]
  ]);
  assert.equal(result.writers.find(writer => writer.pid === '203').lines, 1);
  const legacy = result.writers.find(writer => writer.pid === 'unknown');
  assert.equal(legacy.origin, 'unknown'); assert.equal(legacy.build, 'unknown'); assert.equal(legacy.calls.count, 2);
});

test('writer call ties sort by lines and quiet bridge writers remain visible', async t => {
  const f = fixture(t, [event,
    { ...event, ids: { ...event.ids, pid: '102' } },
    { ...event, component: 'cdp', name: 'cdp.connect', ids: { ...event.ids, pid: '103' } },
    { ...event, component: 'cdp', name: 'cdp.connect', ids: { ...event.ids, pid: '102' } },
    { ...event, component: 'cdp', name: 'cdp.connect', ids: { ...event.ids, pid: '104' } },
    { ...event, component: 'cdp', name: 'cdp.connect', ids: { ...event.ids, pid: '104' } }
  ]);
  const result = await summarizeDay(day, f.dir, { now });
  assert.deepEqual(result.writers.map(writer => [writer.pid, writer.calls.count, writer.lines]), [
    ['102', 1, 2], ['101', 1, 1], ['104', 0, 2], ['103', 0, 1]
  ]);
});

test('catch-up rebuilds unchanged version-3 rollups with folded launchers', async t => {
  const f = fixture(t, [{ ...event, component: 'launcher', name: 'launcher.run' }]);
  const previous = await rollupDay(day, f.dir, { now });
  fs.writeFileSync(join(f.dir, `rollup-${day}.json`), JSON.stringify({ ...previous, version: 3 }));
  const [result] = await rollupPending(day, f.dir, { now });
  assert.equal(result.version, ROLLUP_VERSION); assert.equal(result.bridgePids, 0); assert.equal(result.launcherRuns, 1);
  assert.equal(result.writers[0].pid, 'launcher'); assert.equal(result.writers[0].runs, 1);
  assert.deepEqual(await rollupPending(day, f.dir, { now }), []);
});

for (const [label, marker] of [
  ['top-level boolean', { test: true }], ['props boolean', { props: { ...event.props, test: true } }],
  ['legacy top-level test origin', { origin: 'test' }], ['legacy writer test origin', { ids: { ...event.ids, origin: 'test' } }]
]) test(`test exclusion: ${label}`, async t => {
  const f = fixture(t, [event, { ...event, ...marker, durationMs: 9999, error: { tag: 'deadline' } }]);
  const result = await rollupDay(day, f.dir, { now });
  assert.equal(result.total, 1); assert.equal(result.excludedTests, 1); assert.equal(result.invalid, 0);
  assert.deepEqual(result.errorTags, []); assert.equal(result.calls.count, 1);
});

test('logger preserves a boolean test marker for exclusion without admitting arbitrary props', async t => {
  const f = fixture(t), write = createToolLogger({ dir: f.dir, now: () => new Date(event.ts), rollup: () => {} });
  t.after(write.close);
  write({ ...event, props: { ...event.props, test: true, script: 'SECRET' } });
  const result = await rollupDay(day, f.dir, { now });
  assert.equal(result.excludedTests, 1); assert.equal(result.total, 0);
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /SECRET/);
});

test('empty, malformed, wrong-day and unsafe event rows have explicit counts', async t => {
  const f = fixture(t);
  let result = await rollupDay(day, f.dir, { now });
  assert.equal(result.total, 0); assert.equal(result.invalid, 0); assert.equal(result.calls.okRate, null);
  assert.equal(result.calls.durationMs.p50, null); assert.deepEqual(result.errorTags, []);
  const bad = ['broken', 'null', '[]', { ...event, ts: 'invalid' }, { ...event, ts: '2026-11-12T12:00:00Z' }, { ...event, name: 'unknown' }];
  fs.writeFileSync(f.file, bad.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n') + '\n');
  result = await rollupDay(day, f.dir, { now });
  assert.equal(result.invalid, bad.length); assert.equal(result.total, 0);
  for (const input of ['../bad', '2026-02-29', '2026-13-01', '2026-11-31']) await assert.rejects(rollupDay(input, f.dir));
});

test('on-demand current-day snapshot is partial, filterable and read-only', async t => {
  const f = fixture(t, [event, { ...event, props: { tool: 'dia_profiles', profile: 'Alpha' } }]);
  const result = await summarizeDay(day, f.dir, { now: new Date(event.ts), tool: 'dia_evaluate', profile: 'lima', slow: 0 });
  assert.equal(result.partial, true); assert.equal(result.calls.count, 1); assert.deepEqual(result.slowestCalls, []);
  assert.equal(fs.readdirSync(f.dir).length, 1);
});

test('catch-up skips absent days and replaces old empty, partial and changed summaries', async t => {
  const f = fixture(t, [event]);
  fs.writeFileSync(join(f.dir, `rollup-${day}.json`), JSON.stringify({ day, total: 0 }));
  let results = await rollupPending(day, f.dir, { now });
  assert.equal(results.length, 1); assert.equal(results[0].total, 1);
  assert.deepEqual(await rollupPending(day, f.dir, { now }), []);
  fs.appendFileSync(f.file, JSON.stringify(event) + '\n');
  assert.equal((await rollupPending(day, f.dir, { now }))[0].total, 2);
  await rollupDay(day, f.dir, { now: new Date(event.ts) });
  assert.equal((await rollupPending(day, f.dir, { now }))[0].partial, false);
  assert.equal(fs.existsSync(join(f.dir, 'rollup-2026-11-12.json')), false);
  assert.equal(fs.readdirSync(f.dir).some(name => name.endsWith('.tmp')), false);
});

test('idle daily timer runs the real scheduled child path without another tool call', async t => {
  const f = fixture(t);
  let date = new Date(`${day}T23:59:00Z`), scheduled, child;
  const write = createToolLogger({ dir: f.dir, now: () => date,
    schedule: (callback, delay) => { scheduled = { callback, delay }; return { unref() {} }; }, cancel: () => {},
    rollup: (day, dir) => { child = startRollup(day, dir); child.ref(); return child; } });
  t.after(write.close);
  write(event);
  if (child) assert.equal((await once(child, 'exit'))[0], 0);
  assert.equal(fs.existsSync(join(f.dir, 'rollup-2026-11-12.json')), false, 'startup does not fabricate yesterday');
  assert.equal(scheduled.delay, 6 * 60000);
  date = new Date('2026-11-14T00:05:00Z'); scheduled.callback();
  assert.equal((await once(child, 'exit'))[0], 0);
  const result = JSON.parse(fs.readFileSync(join(f.dir, `rollup-${day}.json`), 'utf8'));
  assert.equal(result.total, 1); assert.equal(result.calls.count, 1);
  assert.equal(fs.existsSync(join(f.dir, '2026-11-14.ndjson')), false, 'no midnight call was needed');
});

test('first write before 00:05 arms today, and failed child retries on a later write', t => {
  const f = fixture(t);
  let date = new Date('2026-11-14T00:01:00Z'), scheduled, attempts = 0, child;
  const write = createToolLogger({ dir: f.dir, now: () => date,
    schedule: (callback, delay) => { scheduled = { callback, delay }; return { unref() {} }; }, cancel: () => {},
    rollup: () => { attempts++; child = new EventEmitter(); return child; } });
  t.after(write.close);
  write(event); assert.equal(attempts, 0); assert.equal(scheduled.delay, 4 * 60000);
  date = new Date('2026-11-14T00:05:00Z'); scheduled.callback(); assert.equal(attempts, 1);
  child.emit('exit', 1); write(event); assert.equal(attempts, 1);
  date = new Date('2026-11-14T00:06:00Z'); write(event); assert.equal(attempts, 2);
});

test('freeze/wake report buckets age boundaries and counts the successful ladder steps', async t => {
  const rows = [0, 3_599_999, 3_600_000, 21_600_000, 21_600_001, null].map((age, i) => ({ ...event, component: 'windows', name: 'window.unfreeze', ok: i % 2 === 0,
    props: { ...(age === null ? {} : { frozenForMs: age }), pages: [{ workedStep: i % 2 === 0 ? 'fresh_session' : null }] } }));
  rows.push({ ...event, component: 'windows', name: 'window.freeze' });
  const f = fixture(t, rows), result = await summarizeDay(day, f.dir, { now });
  assert.deepEqual(result.resources.freezeWake.buckets, { lt1h: { ok: 1, failed: 1 }, '1to6h': { ok: 1, failed: 1 }, gt6h: { ok: 1, failed: 0 }, unknown: { ok: 0, failed: 1 } });
  assert.deepEqual(result.resources.freezeWake.workedSteps, { fresh_session: 3 });
  assert.match(formatReport(result), /Freeze\/wake: freezes 1; wakes ok\/failed 3\/3; stale marks cleared 0;.*fresh_session 3/);
});

test('stale frozen-mark clears are counted apart from real wakes and frozen-age buckets', async t => {
  const wake = (ok, props) => ({ ...event, component: 'windows', name: 'window.unfreeze', ok, props });
  const rows = [wake(true, { frozenForMs: 1000, pages: [{ workedStep: 'page_session' }] }),
    wake(true, { frozenForMs: 50 * 3_600_000, staleTargetsGone: true, targetCount: 0, pages: [{ workedStep: null }, { workedStep: null }] }),
    wake(true, { frozenForMs: 49 * 3_600_000, staleTargetsGone: true, targetCount: 0, pages: [] }),
    // A failed event can never be a stale clear, even if a field says so.
    wake(false, { frozenForMs: 48 * 3_600_000, staleTargetsGone: true })];
  const f = fixture(t, rows), result = await summarizeDay(day, f.dir, { now });
  assert.equal(result.version, ROLLUP_VERSION); assert.ok(ROLLUP_VERSION >= 48); // 47 is #43's
  assert.equal(result.resources.freezeWake.staleCleared, 2);
  assert.equal(result.resources.unfreezes, 1); assert.equal(result.resources.unfreezeFailures, 1);
  assert.deepEqual(result.resources.freezeWake.buckets, { lt1h: { ok: 1, failed: 0 }, '1to6h': { ok: 0, failed: 0 }, gt6h: { ok: 0, failed: 1 }, unknown: { ok: 0, failed: 0 } });
  assert.deepEqual(result.resources.freezeWake.workedSteps, { page_session: 1 });
  assert.match(formatReport(result), /wakes ok\/failed 1\/1; stale marks cleared 2;/);
});

test('stale answers given during a timeout cooldown count as inventory recoveries, and older caches are rebuilt', async t => {
  const recovery = props => ({ ...event, component: 'inventory', name: 'inventory.recovery', props: { tool: 'dia_cdp', event: 'timeout', recovered: true, ageMs: 5, ...props } });
  const f = fixture(t, [recovery({ recovery: 'stale', source: 'memory' }), recovery({ recovery: 'stale_cooldown', source: 'memory' }),
    recovery({ recovery: 'stale_cooldown', source: 'shared_file' }), recovery({ recovery: 'stale_cooldown', source: 'memory', recovered: false })]);
  const result = await rollupDay(day, f.dir, { now }), expected = { memory: 2, shared_file: 1, no_snapshot: 0, too_old: 0 };
  assert.deepEqual(result.inventoryRecovery, expected);
  fs.writeFileSync(join(f.dir, `rollup-${day}.json`), JSON.stringify({ ...result, version: 55, inventoryRecovery: { ...expected, memory: 1, shared_file: 0 } }));
  assert.deepEqual((await rollupPending(day, f.dir, { now }))[0].inventoryRecovery, expected);
});
