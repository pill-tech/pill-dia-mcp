import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireLockCause, safeLockCause, SWEEP_STOPPED } from '../src/sweep-metadata.js';
import { acquireSweepLock, createWindowSweeper } from '../src/window-sweep.js';
import { cancelCause, createWindowPhases, TAB_CREATE_PHASES, WINDOW_PHASES } from '../src/window-phases.js';
import { instrumentTools, logContext, safeLine, windowPhase, startWindowPhase, emit, setLogTabRef } from '../src/toollog.js';
import { fetchJson } from '../src/cdp.js';
import { inventoryCall } from '../src/inventory-context.js';
import { agentWindowAge } from '../src/error-metadata.js';
import { summarizeDay, rollupDay, rollupPending, ROLLUP_VERSION } from '../src/log-rollup.js';
import { formatReport } from '../src/log-report.js';
import { createBridge } from '../src/server.js';
import { logLauncherRun } from '../src/log-launcher.js';
import { probeScreenLocked } from '../src/screen-lock.js';
import { execFileSync } from 'node:child_process';
import { isolatedSweep, isolatedLifecycle } from './sweep-fixture.js';

const now = Date.parse('2026-11-26T12:00:00Z');
const secret = 'PRIVATE https://private.test/?token=secret';
const err = (code, message = secret) => Object.assign(new Error(message), code ? { code } : {});
const live = pid => pid === 4242;

// Every acquire_lock cause shape: thrown error x holder record seen at failure.
for (const [label, error, holder, expected] of [
  ['own shutdown', err(SWEEP_STOPPED, 'Sweep stopped'), { pid: 4242, startedAt: now - 1000 }, 'sweep_stopped'],
  ['EEXIST at write', err('EEXIST'), { pid: 4242, startedAt: now - 1000 }, 'fs_error'],
  ['EACCES', err('EACCES'), null, 'fs_error'],
  ['ENOENT', err('ENOENT'), undefined, 'fs_error'],
  ['spawn EAGAIN', err('EAGAIN'), null, 'fs_error'],
  ['ELOCKED with live holder', err('ELOCKED'), { pid: 4242, startedAt: now - 1000 }, 'lock_held_live'],
  ['helper timed out, live holder', err(null, 'Window lock helper timed out'), { pid: 4242, startedAt: now - 5000 }, 'lock_held_live'],
  ['helper failed, dead holder', err(null, 'Sweep lock helper failed'), { pid: 77, startedAt: now - 5000 }, 'lock_stale'],
  ['live holder past TTL', err(null, 'Sweep lock helper failed'), { pid: 4242, startedAt: now - 121_000 }, 'lock_stale'],
  ['live holder, no start time', err(null), { pid: 4242 }, 'other'],
  ['no holder, plain error', err(null), null, 'other'],
  ['non-error', secret, null, 'other'],
  ['numeric code', Object.assign(err(null), { code: 20 }), null, 'other'],
  ['secret-shaped code', err('PRIVATE https://x'), null, 'other']
]) test(`acquire_lock cause: ${label} -> ${expected}`, () => {
  const cause = acquireLockCause(error, { holder, alive: live, now, stage: 'write' });
  assert.equal(cause.class, expected);
  assert.equal(cause.stage, 'write');
  assert.deepEqual(safeLockCause(cause), cause);
  assert.doesNotMatch(JSON.stringify(cause), /PRIVATE|private|secret/);
  if (holder?.pid) assert.equal(cause.holderPid, holder.pid);
});

test('lock cause diagnostics never throw and reject unsafe shapes', () => {
  const cause = acquireLockCause(err('EEXIST'), { holder: { pid: 4242, startedAt: now }, alive: () => { throw err(); }, now });
  assert.equal(cause.holderAlive, null); assert.equal(cause.class, 'fs_error'); assert.equal(cause.stage, null);
  assert.equal(safeLockCause({ class: 'mystery' }), undefined);
  assert.deepEqual(safeLockCause({ class: 'other', causeCode: secret, stage: 'nope', holderPid: -1, holderAlive: 'yes', lockAgeMs: NaN }),
    { class: 'other', causeCode: null, stage: null, holderPid: null, holderAlive: null, lockAgeMs: null });
});

function sweeper(acquire, logs, dir) {
  return createWindowSweeper({ dir, acquire, now: () => now, alive: live, logger: input => logs.push(safeLine(input)),
    readInventory: async () => ({ inventory: [] }), readRegistry: () => [], sweepAgentWindows: async () => [], targets: async () => [],
    close: async () => {}, closeTarget: async () => ({ success: true }), register() {}, registerIfAbsent() {}, retain() {}, unregister() {}, unregisterPending() {} });
}

test('an acquire_lock failure logs the cause while every pre-#81 sweep field stays the same', async () => {
  const { dir } = isolatedSweep(), logs = [];
  await sweeper(async ({ diagnostics }) => {
    diagnostics.stage = 'write'; diagnostics.holder = { pid: 4242, startedAt: now - 2000, token: 'x' };
    throw err('EEXIST');
  }, logs, dir).run('create');
  const line = logs.find(row => row.name === 'windows.sweep');
  assert.equal(line.ok, false);
  // Old fields: the class, step and code are what #79's reader produced.
  assert.deepEqual(line.props.failures, ['unexpected']);
  assert.equal(line.props.failedStep, 'acquire_lock'); assert.equal(line.props.errorCode, 'Error');
  assert.deepEqual(line.props.lockCause, { class: 'fs_error', causeCode: 'EEXIST', stage: 'write', holderPid: 4242, holderAlive: true, lockAgeMs: 2000 });
  assert.doesNotMatch(JSON.stringify(line), /PRIVATE|private|secret|token/);
});

test('a failure before the guard reads the lock file at failure time', async () => {
  const { dir } = isolatedSweep(), logs = [];
  fs.writeFileSync(join(dir, 'sweep.lock'), JSON.stringify({ pid: 77, startedAt: now - 9000, token: 'other' }));
  await sweeper(async ({ diagnostics }) => { diagnostics.stage = 'guard'; throw err(null, 'Sweep lock helper failed'); }, logs, dir).run('create');
  const line = logs.find(row => row.name === 'windows.sweep');
  assert.deepEqual(line.props.failures, ['lock_held']);
  assert.deepEqual(line.props.lockCause, { class: 'lock_stale', causeCode: null, stage: 'guard', holderPid: 77, holderAlive: false, lockAgeMs: 9000 });
});

test('the real lock reports its stage and the holder it saw, without changing its decision', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-lock-cause-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(join(dir, 'sweep.lock'), JSON.stringify({ pid: 4242, startedAt: now - 1000, token: 't' }));
  const held = {};
  assert.equal(await acquireSweepLock({ dir, now: () => now, alive: live, diagnostics: held }), null);
  assert.equal(held.stage, 'check'); assert.equal(held.holder.pid, 4242);
  // A dangling link reads as no holder, yet the exclusive create after the guard
  // refuses it for every user. Root ignores a read-only dir, so that can't stand in.
  fs.rmSync(join(dir, 'sweep.lock'));
  fs.symlinkSync(join(dir, 'missing'), join(dir, 'sweep.lock'));
  const denied = {};
  const refusal = await acquireSweepLock({ dir, now: () => now, alive: live, diagnostics: denied }).then(() => null, error => error);
  assert.equal(refusal?.code, 'EEXIST');
  assert.equal(denied.stage, 'write'); assert.equal(denied.holder, null);
  assert.equal(acquireLockCause(refusal, { ...denied, alive: live, now }).class, 'fs_error');
  assert.equal(fs.existsSync(join(dir, 'missing')), false);
  fs.unlinkSync(join(dir, 'sweep.lock'));
  const lock = await acquireSweepLock({ dir, now: () => now, alive: live, diagnostics: {} });
  assert.ok(lock); await lock.release();
});

// Abort reasons as they reach the HTTP observer, including a reason an earlier
// cancellation already annotated (diagnosis mutates the shared reason in place).
for (const [label, reason, expected] of [
  ['wake deadline', Object.assign(new Error('Wake deadline exceeded'), { tag: 'deadline' }), 'deadline'],
  ['wake deadline, already annotated', Object.assign(new Error('Wake deadline exceeded'), { tag: 'cdp_cancelled', cdpStep: 'version_fetch' }), 'deadline'],
  ['sweep deadline', new Error('Sweep deadline exceeded'), 'deadline'],
  ['tool deadline', new Error('dia_tab_create timed out after 30000ms'), 'tool_deadline'],
  ['caller AbortError', new DOMException('aborted', 'AbortError'), 'caller_abort'],
  ['own shutdown', Object.assign(new Error('Sweep stopped'), { code: 'SWEEP_STOPPED' }), 'caller_abort'],
  ['socket reset', Object.assign(new Error('x'), { code: 'ECONNRESET' }), 'socket'],
  ['socket closed', new Error('CDP socket closed'), 'socket'],
  ['plain error', new Error(secret), 'other'],
  ['undefined', undefined, 'other'],
  ['hostile', { get message() { throw new Error('boom'); } }, 'other']
]) test(`cancel cause: ${label} -> ${expected}`, () => assert.equal(cancelCause(reason), expected));

test('13 cancelled version fetches are summarised once on the tool.call line with their cause', async t => {
  const server = http.createServer(() => {}); // never answers
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/json/version`;
  const rows = [], handlers = new Map();
  const tools = instrumentTools({ tool: (name, _d, _s, handler) => handlers.set(name, handler) }, { write: row => rows.push(safeLine(row)) });
  tools.tool('dia_tab_create', '', {}, async () => {
    setLogTabRef(agentWindowAge({ createdAt: new Date(Date.now() - 2 * 86_400_000).toISOString() }));
    await windowPhase('wake', async () => {
      const controller = new AbortController();
      const fetches = Array.from({ length: 13 }, () => inventoryCall.run({ signal: controller.signal }, () => fetchJson(url, {}, 5000)).catch(error => error));
      await new Promise(resolve => setTimeout(resolve, 20));
      controller.abort(Object.assign(new Error('Wake deadline exceeded'), { tag: 'deadline' }));
      await Promise.all(fetches);
      emit('windows', 'window.unfreeze', { ok: false, props: { reason: 'tool', idleMs: 1 }, error: { tag: 'frozen_wake_failed' } });
    });
    return {};
  });
  await handlers.get('dia_tab_create')({ profileName: 'Bravo' });
  const cancels = rows.filter(row => row.name === 'cdp.version_fetch');
  assert.equal(cancels.length, 13);
  for (const row of [...cancels, rows.find(row => row.name === 'window.unfreeze')]) {
    assert.equal(row.ok, false);
    assert.ok(Object.hasOwn(row.props, 'screenLockedAtStart'));
    assert.equal(row.props.tabSeen, true); assert.equal(row.props.tabAgeBucket, 'ge_1d'); assert.equal(row.props.tabAgeSource, 'agent_window');
    assert.equal(row.props.cdpCancelled, undefined);
  }
  const call = rows.find(row => row.name === 'tool.call');
  assert.deepEqual(call.props.cdpCancelled, { count: 13, causes: { deadline: 13 }, steps: { version_fetch: 13 } });
  assert.equal(call.props.versionFetch.attempts, 13); assert.equal(call.props.versionFetch.cancelled, 13);
  assert.equal(call.props.versionFetch.attemptMs.length, 13);
  assert.ok(call.props.phaseMs.wake >= 15);
  assert.equal(call.props.tabAgeBucket, 'ge_1d');
});

test('version fetch attempts keep the latest 20 durations and count the rest', () => {
  const phases = createWindowPhases('dia_tab_create');
  for (let i = 0; i < 44; i++) phases.versionFetch(i, i < 31, i < 31 ? undefined : 'cancelled');
  const { versionFetch } = phases.snapshot();
  assert.deepEqual({ ...versionFetch, attemptMs: undefined }, { attempts: 44, ok: 31, failed: 0, cancelled: 13, totalMs: 946, maxMs: 43, attemptMs: undefined, attemptsTruncated: 24 });
  assert.deepEqual(versionFetch.attemptMs, Array.from({ length: 20 }, (_, i) => i + 24));
});

test('tab_create phases alias the shared tab helpers and leave window_create untouched', () => {
  let now = 0;
  const tab = createWindowPhases('dia_tab_create', { now: () => now });
  const open = tab.start('profileTab'); now = 1400; open();
  const nav = tab.start('firstNavigate'); now = 2500; nav();
  const nested = tab.start('newWindow'); const inner = tab.start('windowPrepare'); now = 2600; inner(); nested();
  assert.deepEqual(Object.keys(tab.snapshot().phaseMs), TAB_CREATE_PHASES);
  assert.equal(tab.snapshot().phaseMs.tabOpen, 1400); assert.equal(tab.snapshot().phaseMs.navigate, 1100);
  assert.equal(tab.snapshot().phaseMs.newWindow, 100);
  const create = createWindowPhases('dia_window_create', { now: () => now });
  const end = create.start('newWindow'); now = 3000; end();
  assert.deepEqual(Object.keys(create.snapshot().phaseMs), WINDOW_PHASES.dia_window_create);
  assert.equal(Object.values(create.snapshot().phaseMs).reduce((a, b) => a + b), 0);
});

test('dia_tab_create hard deadline includes the unfinished inventory wait', async t => {
  const handlers = new Map(), rows = [];
  let started;
  const reached = new Promise(resolve => started = resolve);
  createBridge({ toolTimeoutMs: 100, logger: row => rows.push(safeLine(row)), sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(),
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, windows: { readRegistry: () => [] }, dia: { frontmostApp: async () => null },
    readInventory: () => { started(); return new Promise(() => {}); } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = handlers.get('dia_tab_create')({ profileName: 'Alpha', url: 'about:blank', target: 'agent' });
  await reached; t.mock.timers.tick(101);
  assert.equal((await running).isError, true);
  const call = rows.find(row => row.name === 'tool.call');
  assert.deepEqual(Object.keys(call.props.phaseMs), TAB_CREATE_PHASES);
  assert.ok(call.props.phaseMs.inventoryWait > 0);
  assert.ok(Object.values(call.props.phaseMs).reduce((a, b) => a + b) <= call.durationMs + .001);
  assert.ok(Object.hasOwn(call.props, 'screenLocked'));
});

test('tab_create extras reject unsafe shapes in the log line', () => {
  const row = safeLine({ component: 'mcp', name: 'tool.call', kind: 'perf', props: { tool: 'dia_tab_create', phaseMs: { wake: 5 },
    versionFetch: { attempts: 2, ok: 1, failed: 0, cancelled: 1, totalMs: 3, maxMs: 2, attemptMs: [1, 2, secret, -1], attemptsTruncated: 0, extra: secret },
    cdpCancelled: { count: 1, causes: { deadline: 1, [secret]: 3 }, steps: { version_fetch: 1, 'PRIVATE x': 1 } }, tabAgeSource: secret } });
  assert.deepEqual(row.props.versionFetch, { attempts: 2, ok: 1, failed: 0, cancelled: 1, totalMs: 3, maxMs: 2, attemptMs: [1, 2], attemptsTruncated: 0 });
  assert.deepEqual(row.props.cdpCancelled, { count: 1, causes: { deadline: 1 }, steps: { version_fetch: 1 } });
  assert.equal(row.props.tabAgeSource, undefined);
  assert.doesNotMatch(JSON.stringify(row), /PRIVATE|private|secret/);
});

// The 26 Nov shapes: legacy acquire_lock lines (with and without an own exit
// during the sweep), a #81 line with a cause, and the 16 s dia_tab_create.
test('report classifies acquire_lock failures and attributes a slow tab create to its step', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-81-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const day = '2026-11-26', ids = pid => ({ pid, build: '49de2329', origin: 'live' });
  const sweep = (ts, pid, durationMs, extra = {}) => ({ ts, tool: 'dia', component: 'windows', kind: 'error', name: 'windows.sweep', durationMs, ok: false, ids: ids(pid),
    props: { closedWindows: [], closedWindowsTruncated: 0, failedStep: 'acquire_lock', errorCode: 'Error', trigger: 'startup', closed: 0, failures: ['unexpected'], ...extra },
    error: { tag: 'operation_failed', message: 'Window sweep failed at acquire_lock' } });
  const exit = (ts, pid) => ({ ts, tool: 'dia', component: 'mcp', kind: 'event', name: 'bridge.exit', ids: ids(pid), props: { reason: 'stdin_end', uptimeMs: 300 } });
  const phaseMs = Object.fromEntries(TAB_CREATE_PHASES.map(name => [name, 0]));
  Object.assign(phaseMs, { inventoryWait: 1272, profileLookup: 40, wake: 2350, focusGuardBefore: 351, tabOpen: 1368, navigate: 1129, focusGuardAfter: 2955, inventoryRefresh: 5420, seedClose: 280 });
  const lines = [
    exit('2026-11-26T04:46:11.787Z', '85147'), sweep('2026-11-26T04:46:11.814Z', '85147', 36),
    sweep('2026-11-26T06:00:00.000Z', '555', 12),
    exit('2026-11-26T06:00:05.000Z', '555'),
    // A guard that stayed busy keeps its logged class even when the bridge exits meanwhile.
    exit('2026-11-26T08:00:04.000Z', '777'),
    sweep('2026-11-26T08:00:05.000Z', '777', 5000, { errorCode: 'LOCK_UNAVAILABLE', failures: ['lock_held'], trigger: 'timer' }),
    sweep('2026-11-26T07:00:00.000Z', '666', 9, { lockCause: { class: 'fs_error', causeCode: 'EEXIST', stage: 'write', holderPid: 4242, holderAlive: true, lockAgeMs: 30 } }),
    { ts: '2026-11-26T13:37:29.382Z', tool: 'dia', component: 'mcp', kind: 'perf', name: 'tool.call', durationMs: 16002.4, ok: true, ids: { ...ids('41012'), callId: '92a54b69' },
      props: { tool: 'dia_tab_create', profile: 'Bravo', deadlineHit: false, phaseMs, inFlightMachine: 1, screenLocked: false, tabSeen: true, tabAgeBucket: '1h_1d', tabAgeSource: 'agent_window',
        versionFetch: { attempts: 44, ok: 31, failed: 0, cancelled: 13, totalMs: 120, maxMs: 25.7, attemptMs: [2, 16.1], attemptsTruncated: 24 },
        cdpCancelled: { count: 13, causes: { deadline: 13 }, steps: { version_fetch: 13 } } } }
  ];
  fs.writeFileSync(join(dir, `${day}.ndjson`), lines.map(JSON.stringify).join('\n') + '\n');
  const result = await summarizeDay(day, dir, { now: new Date('2026-11-27T12:00:00Z'), origin: 'live' });
  assert.equal(result.version, ROLLUP_VERSION); assert.ok(ROLLUP_VERSION >= 45); // 44 is #74's
  assert.deepEqual(result.sweepLockFailures.map(row => [row.class, row.source, row.causeCode, row.count, row.sample.pid]), [
    ['fs_error', 'logged', 'EEXIST', 1, '666'], ['lock_held', 'legacy_logged_class', null, 1, '777'], ['other', 'legacy', null, 1, '555'],
    ['sweep_stopped', 'legacy_exit_during_sweep', null, 1, '85147']]);
  // Old error rows stay unexpected; only a logged cause renames its row.
  const lockRows = result.errorDetails.filter(row => row.step === 'acquire_lock').map(row => [row.errorClass, row.count]).sort();
  assert.deepEqual(lockRows, [['fs_error', 1], ['lock_unavailable', 1], ['unexpected', 2]]);
  assert.equal(result.resources.sweepLockFailures, undefined);
  const slow = result.tabCreatePhases.slowest[0];
  const [step] = Object.entries(slow.phaseMs).sort(([, a], [, b]) => b - a)[0];
  assert.equal(step, 'inventoryRefresh');
  assert.equal(result.tabCreatePhases.cdpCancelledCauses.deadline, 13);
  assert.equal(result.tabCreatePhases.versionFetch.attemptsPerCall.max, 44);
  const text = formatReport(result);
  assert.match(text, /\nTab create phases\n/);
  assert.match(text, /ok {2}inventoryRefresh {2}1 {2}5420\.0/);
  assert.match(text, /CDP cancellations by cause \(once per call\): deadline 13/);
  assert.match(text, /Sweep lock failures \(acquire_lock\)/);
  assert.match(text, /sweep_stopped {2}legacy_exit_during_sweep/);
  assert.match(text, /16002\.4 {2}ok {2}92a54b69 .*44\/13\/25\.7 {2}deadline:13 {2}1h_1d {2}1 {2}false/);
  // An older rollup without the new fields still renders.
  const { tabCreatePhases, sweepLockFailures, ...old } = result;
  assert.match(formatReport(old), /Tab create phases: not in this rollup/);
  assert.match(formatReport(old), /Sweep lock failures \(acquire_lock\): not in this rollup/);
  // A cached v44 rollup (#74's, without these fields) of a completed day is rebuilt.
  const cached = await rollupDay(day, dir, { now: new Date('2026-11-27T12:00:00Z') });
  cached.version = 44; delete cached.tabCreatePhases; delete cached.sweepLockFailures;
  fs.writeFileSync(join(dir, `rollup-${day}.json`), JSON.stringify(cached));
  const [rebuilt] = await rollupPending(day, dir, { now: new Date('2026-11-27T12:00:00Z') });
  assert.equal(rebuilt.version, ROLLUP_VERSION); assert.equal(rebuilt.sweepLockFailures.length, 4);
});

// A failed launcher run awaits one bounded probe: the bridge's cached reader is
// background-only (#74) and would always be null in this one-shot process.
for (const [label, args, locked, expected] of [
  ['failed run, screen locked', ['guard', '1', '244000', '1'], true, true],
  ['failed run, screen unlocked', ['login', '1', '152000', '1'], false, false],
  ['failed run, probe unknown', ['login', '1', '10', '0'], null, null],
  ['healthy run never probes', ['guard', '0', '10', '0'], true, undefined],
  ['code 3 never probes', ['guard', '3', '10', '0'], true, undefined]
]) test(`launcher screenLocked: ${label}`, async t => {
  const stateDir = fs.mkdtempSync(join(tmpdir(), 'dia-81-launcher-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const rows = [];
  let probes = 0;
  await logLauncherRun(args, { stateDir, write: row => rows.push(safeLine(row)), readScreenLock: async () => { probes++; return locked; } });
  const run = rows.find(row => row.name === 'launcher.run');
  assert.equal(run.props.screenLocked, expected);
  assert.equal(probes, expected === undefined ? 0 : 1);
  const relaunch = rows.find(row => row.name === 'launcher.relaunch');
  if (relaunch && expected !== undefined) assert.equal(relaunch.props.screenLocked, expected);
});

const ioregOut = locked => `<dict><key>IOConsoleLocked</key>\n<${locked}/>\n</dict>`;
for (const [label, execute, platform, expected] of [
  ['locked', (_f, _a, _o, done) => done(null, ioregOut('true')), 'darwin', true],
  ['unlocked', (_f, _a, _o, done) => done(null, ioregOut('false')), 'darwin', false],
  ['no key', (_f, _a, _o, done) => done(null, '<dict/>'), 'darwin', null],
  ['ioreg failed or timed out', (_f, _a, _o, done) => done(Object.assign(new Error('killed'), { killed: true }), ''), 'darwin', null],
  ['spawn throws', () => { throw new Error('EAGAIN'); }, 'darwin', null],
  ['not macOS', () => { throw new Error('must not run'); }, 'linux', null]
]) test(`bounded screen-lock probe: ${label}`, async () => {
  let options;
  const value = await probeScreenLocked({ platform, timeoutMs: 700, execute: (file, args, opts, done) => { options = opts; return execute(file, args, opts, done); } });
  assert.equal(value, expected);
  if (platform === 'darwin' && options) { assert.equal(options.timeout, 700); assert.equal(options.killSignal, 'SIGKILL'); }
});

test('the launcher CLI still writes its line when run as a script', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-81-launcher-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = new URL('../src/log-launcher.js', import.meta.url).pathname;
  execFileSync(process.execPath, [cli, 'guard', '1', '20', '0'], { env: { ...process.env, DIA_TOOL_LOG_DIR: dir } });
  const lines = fs.readdirSync(dir).flatMap(name => fs.readFileSync(join(dir, name), 'utf8').trim().split('\n').map(JSON.parse));
  assert.equal(lines.length, 1); assert.equal(lines[0].ok, false);
  assert.ok(lines[0].props.screenLocked === null || typeof lines[0].props.screenLocked === 'boolean');
  if (process.platform === 'darwin') assert.equal(typeof lines[0].props.screenLocked, 'boolean');
});
