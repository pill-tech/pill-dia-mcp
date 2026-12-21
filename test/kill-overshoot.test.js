import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { runOsascript, execFileAsync } from '../src/dia.js';
import { createScriptTracker } from '../src/osascript-inflight.js';
import { deadlineLagMs, killMetadata, safePostKillMs, wrappedScriptMetadata } from '../src/osascript-metadata.js';
import { createInventoryReader, inventoryCall } from '../src/inventory.js';
import { logContext, safeLine } from '../src/toollog.js';
import { logReport } from '../src/log-report.js';

function trackerFixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-kill-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, tracker: createScriptTracker({ dir }) };
}
const capture = (fn, extra = {}) => {
  const lines = [];
  return logContext.run({ write: line => lines.push(safeLine(line)), ...extra }, async () => {
    let error;
    try { await fn(); } catch (caught) { error = caught; }
    return { lines, error };
  });
};
// A wedged child: never settles until the test releases it, with a streaming stderr.
function wedged() {
  const child = new EventEmitter(); child.stderr = new PassThrough();
  let release;
  const promise = new Promise((_, reject) => { release = reject; });
  promise.child = child;
  return { promise, child, release };
}
function noUnhandled(t) {
  const seen = [];
  const listener = reason => seen.push(reason);
  process.on('unhandledRejection', listener);
  t.after(() => process.off('unhandledRejection', listener));
  return seen;
}

// Our own child spawns a grandchild that inherits stdout/stderr, prints its pid,
// then idles. Killing the child leaves the pipes open until the grandchild exits.
const HOLDER = `const g = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
  process.stdout.write(g.pid + '\\n'); setInterval(() => {}, 1000);`;
function holder(t, options) {
  const pending = execFileAsync(process.execPath, ['-e', HOLDER], options);
  const state = { pending, settled: false, grandchild: undefined };
  pending.then(() => { state.settled = true; }, () => { state.settled = true; });
  state.ready = new Promise(resolve => pending.child.stdout.once('data', chunk => { state.grandchild = Number(String(chunk).trim()); resolve(); }));
  t.after(() => { if (state.grandchild) try { process.kill(state.grandchild, 'SIGKILL'); } catch {} });
  t.after(() => { if (pending.child.exitCode === null && pending.child.signalCode === null) pending.child.kill('SIGKILL'); });
  return state;
}
const exited = child => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise(resolve => child.once('exit', resolve));
// Sweeps pass a guard fd, so their osascript runs through spawn() and waits for 'close'.
function guarded(t, fn) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-kill-guard-'));
  const fd = fs.openSync(join(dir, 'guard'), 'w');
  t.after(() => { try { fs.closeSync(fd); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  return inventoryCall.run({ mutationGuardFd: fd, caller: 'periodic_sweep' }, fn);
}

test('characterisation: the guarded spawn path waits for stdio close after its own timeout kill', { timeout: 15_000 }, async t => {
  const h = guarded(t, () => holder(t, { timeout: 1500, killSignal: 'SIGKILL', maxBuffer: 1024 }));
  await h.ready;
  await exited(h.pending.child);
  assert.equal(h.pending.child.signalCode, 'SIGKILL');
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(h.settled, false, 'the killed child is gone, but the promise still waits for the pipes');
  process.kill(h.grandchild, 'SIGKILL');
  await assert.rejects(h.pending, error => error.signal === 'SIGKILL');
});

test('a killed child whose grandchild holds stdio open rejects at timeoutMs, not when the pipes close', { timeout: 15_000 }, async t => {
  const f = trackerFixture(t), unhandled = noUnhandled(t);
  let h;
  const started = Date.now();
  const running = capture(() => guarded(t, () => runOsascript(['-e', 'x'], 1024 * 1024, 1500, 'read profile inventory',
    (_file, _args, options) => (h = holder(t, options)).pending, 'bulk_read', f.tracker)));
  await h.ready;
  const { lines, error } = await running;
  const elapsed = Date.now() - started;
  assert.match(error.message, /osascript timed out after 1500ms/);
  assert.ok(elapsed < 1500 + 1500, `rejected after ${elapsed} ms`);
  assert.deepEqual(fs.readdirSync(f.dir), [], 'tracker released at rejection');
  const line = lines.find(row => row.name === 'osascript.call');
  assert.equal(line.props.caller, 'periodic_sweep');
  assert.equal(line.props.killPath, 'exec_timeout');
  assert.ok(Number.isInteger(line.props.killLagMs) && line.props.killLagMs >= 0 && line.props.killLagMs < 1500, String(line.props.killLagMs));
  assert.equal(line.props.signal, 'SIGKILL'); assert.equal(line.props.errorClass, 'apple_event_timeout'); assert.equal(line.props.step, 'bulk_read');
  assert.equal(error.killPath, 'exec_timeout'); assert.ok(Number.isFinite(error.osascriptRejectedAt));
  // The deadline killed the child through the AbortSignal with execute's killSignal.
  await exited(h.pending.child);
  assert.equal(h.pending.child.signalCode, 'SIGKILL');
  process.kill(h.grandchild, 'SIGKILL');
  await h.pending.catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
});

// Tool calls run unguarded through execFile, which aborts with spawn's SIGTERM only.
// A child that traps SIGTERM must still be SIGKILLed (review round 1).
const TRAPS_SIGTERM = "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000);";
function trapping(t, options) {
  const pending = execFileAsync(process.execPath, ['-e', TRAPS_SIGTERM], options);
  t.after(() => { if (pending.child.exitCode === null && pending.child.signalCode === null) pending.child.kill('SIGKILL'); });
  pending.catch(() => {});
  return { pending, ready: new Promise(resolve => pending.child.stdout.once('data', resolve)) };
}
const exitWithin = (child, ms) => Promise.race([exited(child).then(() => child.signalCode),
  new Promise(resolve => setTimeout(() => resolve('still running'), ms))]);

for (const ending of ['deadline', 'caller abort']) test(`unguarded execFile path: ${ending} SIGKILLs a child that traps SIGTERM`, { timeout: 15_000 }, async t => {
  const f = trackerFixture(t), controller = new AbortController();
  let child;
  const call = () => runOsascript(['-e', 'x'], 1024, ending === 'deadline' ? 1500 : 60_000, 'focus tab',
    (_file, _args, options) => { child = trapping(t, options); return child.pending; }, 'activate', f.tracker);
  const running = capture(() => ending === 'deadline' ? call() : inventoryCall.run({ signal: controller.signal, caller: 'tool' }, call));
  await new Promise(resolve => { const wait = () => child ? child.ready.then(resolve) : setImmediate(wait); wait(); });
  if (ending === 'caller abort') controller.abort(new Error('tool deadline'));
  const { lines, error } = await running;
  assert.equal(await exitWithin(child.pending.child, 1000), 'SIGKILL');
  const line = lines.find(row => row.name === 'osascript.call');
  if (ending === 'deadline') { assert.equal(line.props.killPath, 'exec_timeout'); assert.equal(line.props.signal, 'SIGKILL'); assert.match(error.message, /timed out after 1500ms/); }
  else { assert.equal(line.props.killPath, 'abort'); assert.equal(error.message, 'tool deadline'); }
  assert.deepEqual(fs.readdirSync(f.dir), []);
});

test('unguarded execFileAsync applies killSignal for an already-aborted signal and detaches after exit', async t => {
  const controller = new AbortController(); controller.abort();
  const { pending } = trapping(t, { killSignal: 'SIGKILL', signal: controller.signal });
  await assert.rejects(pending);
  assert.equal(await exitWithin(pending.child, 1000), 'SIGKILL');
  // A normal exit removes the listener, so a later abort signals nothing.
  const late = new AbortController();
  const done = execFileAsync(process.execPath, ['-e', ''], { killSignal: 'SIGKILL', signal: late.signal });
  await done; await exited(done.child);
  let killed = 0; done.child.kill = () => { killed++; return false; };
  late.abort(); assert.equal(killed, 0);
});

test('a wedged fake child rejects at the deadline; streamed bulk fallback, step and later exit are kept', async t => {
  const f = trackerFixture(t), unhandled = noUnhandled(t), w = wedged();
  const started = Date.now();
  const running = capture(() => runOsascript([], 1024, 100, 'read profile inventory', () => {
    setImmediate(() => { w.child.stderr.write('DIA_SCRIPT_STEP:inventory_walk\n'); w.child.stderr.write('DIA_INVENTORY_BULK_TO_WALK\n'); });
    return w.promise;
  }, 'bulk_read', f.tracker));
  const { lines, error } = await running;
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `rejected after ${elapsed} ms`);
  assert.equal(error.bulkFallback, true); assert.equal(error.step, 'inventory_walk'); assert.equal(error.killPath, 'exec_timeout');
  assert.deepEqual(fs.readdirSync(f.dir), []);
  const line = lines.find(row => row.name === 'osascript.call');
  assert.deepEqual([line.props.killPath, line.props.step, line.props.fallbackReason, line.props.bulkFirstMs], ['exec_timeout', 'inventory_walk', null, null]);
  assert.ok(Number.isInteger(line.props.killLagMs) && line.props.killLagMs >= 0 && line.props.killLagMs < 1500, `killLagMs ${line.props.killLagMs}`);
  w.release(Object.assign(new Error('late exit'), { killed: true, signal: 'SIGKILL' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
});

// Pins the clock wiring: dispatch and rejection must both read performance.now().
// A one-sided regression to Date.now() would clamp to 0 (or overflow) and miss 5.
test('killLagMs is measured between monotonic dispatch and rejection readings', async t => {
  const f = trackerFixture(t), w = wedged();
  let mono = 1000;
  t.mock.method(performance, 'now', () => mono);
  const running = capture(() => runOsascript([], 1024, 100, 'read profile inventory', () => {
    // Dispatch has read the clock; the wedged child runs 105 ms on it before the real 100 ms deadline fires.
    mono = 1105;
    return w.promise;
  }, 'bulk_read', f.tracker));
  const { lines, error } = await running;
  const line = lines.find(row => row.name === 'osascript.call');
  assert.equal(line.props.killPath, 'exec_timeout');
  assert.equal(line.props.killLagMs, 5);
  assert.equal(error.killLagMs, 5);
  // osascriptRejectedAt stays on the wall clock that inventory.read's now() compares it with.
  assert.ok(error.osascriptRejectedAt > 1e12, String(error.osascriptRejectedAt));
  w.release(new Error('child gone'));
});

test('caller abort before the deadline logs abort without a lag', async t => {
  const f = trackerFixture(t), w = wedged(), controller = new AbortController();
  const running = capture(() => inventoryCall.run({ signal: controller.signal, caller: 'tool' }, () =>
    runOsascript([], 1024, 10_000, 'focus tab', () => w.promise, 'activate', f.tracker)));
  setTimeout(() => controller.abort(new Error('tool deadline')), 20);
  const { lines, error } = await running;
  assert.equal(error.message, 'tool deadline');
  const line = lines.find(row => row.name === 'osascript.call');
  assert.deepEqual([line.props.killPath, line.props.killLagMs], ['abort', null]);
  assert.deepEqual(fs.readdirSync(f.dir), []);
  w.release(new Error('child gone'));
});

test('success and ordinary failures carry null kill props; a maxBuffer kill is not a timeout', async t => {
  const f = trackerFixture(t);
  const ok = await capture(() => runOsascript([], 1024, 100, 'x', async () => ({ stdout: '{}', stderr: '' }), 'other', f.tracker));
  const okLine = ok.lines.find(row => row.name === 'osascript.call');
  assert.equal(okLine.ok, true); assert.deepEqual([okLine.props.killPath, okLine.props.killLagMs], [null, null]);
  const big = await capture(() => runOsascript([], 1024, 100, 'x', async () => {
    throw Object.assign(new Error('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true, signal: 'SIGKILL' });
  }, 'other', f.tracker));
  const bigLine = big.lines.find(row => row.name === 'osascript.call');
  assert.notEqual(bigLine.props.errorClass, 'apple_event_timeout');
  assert.deepEqual([bigLine.props.killPath, bigLine.props.killLagMs], [null, null]);
  assert.equal(big.error.osascriptRejectedAt, undefined);
  // execFile's own timeout (killed + SIGKILL, no deadline marker) still counts as exec_timeout.
  const execTimeout = await capture(() => runOsascript([], 1024, 100, 'x', async () => {
    throw Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL' });
  }, 'other', f.tracker));
  assert.equal(execTimeout.lines.find(row => row.name === 'osascript.call').props.killPath, 'exec_timeout');
});

test('a timed-out bulk read gives a read-only caller last-good at once with postKillMs; a mutation still refuses', async () => {
  let time = 1000, failure;
  const inventory = [{ id: 'w', name: 'n', activeProfile: 'Alpha', activeTabId: 't', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: 't', title: 'x', url: 'https://example.test/', loading: false }] }] }];
  const waits = [];
  const read = createInventoryReader({ hotMs: 0, file: null, now: () => time, wait: async ms => { waits.push(ms); },
    read: async () => { if (!failure) return inventory; time += 3; throw failure; }, log: () => {} });
  await read();
  time = 20_000;
  failure = Object.assign(new Error('Unable to read profile inventory through Dia scripting: osascript timed out after 15000ms'),
    wrappedScriptMetadata({ osascriptRejectedAt: 20_000, errorClass: 'apple_event_timeout' }, 'bulk_read'));
  const stale = await capture(async () => {
    const state = await read({ allowStale: true });
    assert.equal(state.inventoryStale, true); assert.equal(state.inventoryTimeout, true); assert.equal(state.inventory, inventory);
  });
  const line = stale.lines.find(row => row.name === 'inventory.read');
  assert.equal(line.ok, false); assert.equal(line.props.postKillMs, 3);
  assert.deepEqual(waits, [], 'a read-only caller does not wait');
  const mutation = await capture(() => read({ retry: true }));
  assert.equal(mutation.error, failure, 'mutations never take stale data');
  assert.deepEqual(waits, [2000]);
  // Successful reads and non-kill failures log postKillMs null.
  failure = undefined;
  const fresh = await capture(() => read());
  assert.equal(fresh.lines.find(row => row.name === 'inventory.read').props.postKillMs, null);
});

test('deadline lag clamps a timer that fires just before its fractional deadline to 0 and rounds to whole ms', () => {
  // Node fires setTimeout on a ms-truncated loop clock, so the rejection can land up to ~1 ms early.
  assert.equal(deadlineLagMs(1000.7, 1100.0, 100), 0);
  assert.equal(deadlineLagMs(1000, 1099, 100), 0, 'a whole ms early is still not late');
  assert.equal(deadlineLagMs(1000, 1100, 100), 0);
  assert.equal(deadlineLagMs(1000.2, 1100.6, 100), 0);
  assert.equal(deadlineLagMs(1000, 1100.5, 100), 1);
  assert.equal(deadlineLagMs(1000, 1103.6, 100), 4);
  assert.equal(deadlineLagMs(1000, 1000, 15_000), 0, 'never negative, even far below the deadline');
  for (const missing of [[undefined, 1100, 100], [1000, NaN, 100], [1000, 1100, Infinity]]) assert.equal(deadlineLagMs(...missing), null);
  // The clamped value always survives the int32 allowlist.
  assert.deepEqual(killMetadata({ killPath: 'exec_timeout', killLagMs: deadlineLagMs(1000.9, 1100.1, 100) }), { killPath: 'exec_timeout', killLagMs: 0 });
});

test('kill metadata allowlist parses the enum and ints, drops junk, and leaves old lines without the keys', () => {
  assert.deepEqual(killMetadata({ killPath: 'exec_timeout', killLagMs: 4 }), { killPath: 'exec_timeout', killLagMs: 4 });
  assert.deepEqual(killMetadata({ killPath: 'backstop', killLagMs: -2 }), { killPath: 'backstop', killLagMs: -2 });
  for (const junk of [{ killPath: 'kill -9', killLagMs: '5' }, { killPath: 'ABORT', killLagMs: 2.5 }, { killPath: null, killLagMs: 2 ** 40 }, {}])
    assert.deepEqual(killMetadata(junk), { killPath: null, killLagMs: null });
  assert.equal(safePostKillMs(7), 7); assert.equal(safePostKillMs(-1), null); assert.equal(safePostKillMs('7'), null); assert.equal(safePostKillMs(1.5), null);
  const base = { component: 'osascript', kind: 'error', name: 'osascript.call', ok: false };
  assert.deepEqual(['killPath', 'killLagMs'].map(key => safeLine({ ...base, props: { killPath: 'abort', killLagMs: null } }).props[key]), ['abort', null]);
  const junk = safeLine({ ...base, props: { killPath: 'SECRET', killLagMs: 'SECRET' } });
  assert.deepEqual([junk.props.killPath, junk.props.killLagMs], [null, null]); assert.doesNotMatch(JSON.stringify(junk), /SECRET/);
  const legacy = safeLine({ ...base, props: { errorClass: 'apple_event_timeout' } });
  assert.equal(Object.hasOwn(legacy.props, 'killPath'), false); assert.equal(Object.hasOwn(legacy.props, 'killLagMs'), false);
  const inv = { component: 'inventory', kind: 'error', name: 'inventory.read', ok: false };
  assert.equal(safeLine({ ...inv, props: { postKillMs: 12 } }).props.postKillMs, 12);
  assert.equal(safeLine({ ...inv, props: { postKillMs: -5 } }).props.postKillMs, null);
  assert.equal(Object.hasOwn(safeLine({ ...inv, props: {} }).props || {}, 'postKillMs'), false);
  // Other lines never carry kill props.
  assert.equal(safeLine({ component: 'mcp', kind: 'error', name: 'tool.call', ok: false, props: { killPath: 'abort', postKillMs: 1 } }).props?.killPath, undefined);
  assert.equal(wrappedScriptMetadata({ osascriptRejectedAt: 'x' }, 'other').osascriptRejectedAt, undefined);
});

test('log report shows kill lag by path and postKillMs, with and without the new props', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-kill-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const day = '2026-11-24';
  fs.copyFileSync(new URL('./fixtures/kill-overshoot.ndjson', import.meta.url), join(dir, `${day}.ndjson`));
  const now = new Date('2026-11-25T06:00:00Z');
  const json = JSON.parse(await logReport(['--day', day, '--json'], dir, now));
  assert.deepEqual(json.killLagMs, {
    abort: { calls: 1, count: 0, p50: null, p95: null, max: null },
    exec_timeout: { calls: 3, count: 3, p50: 4, p95: 90, max: 90 },
    legacy_backstop: { calls: 1, count: 0, p50: null, p95: null, max: null },
    legacy_exec_timeout: { calls: 1, count: 0, p50: null, p95: null, max: null }
  });
  assert.deepEqual(json.postKillMs, { count: 2, p50: 2, p95: 9, max: 9 });
  assert.deepEqual(json.timedOutInventoryReads, { count: 3, p50: 15006, p95: 16863.7, max: 16863.7, over15200: 1 });
  const text = await logReport(['--day', day], dir, now);
  assert.match(text, /AppleScript kill lag .*: abort 1 calls; exec_timeout 3 calls, p50 4, p95 90, max 90; legacy_backstop 1 calls; legacy_exec_timeout 1 calls/);
  assert.match(text, /Inventory read after kill \(postKillMs\): p50 2, max 9 ms \(2 reads\); timed-out reads p50 15006\.0, max 16863\.7 ms, over 15\.2 s 1 of 3/);
  // A day with only old lines still reports.
  const old = fs.readFileSync(join(dir, `${day}.ndjson`), 'utf8').split('\n').filter(line => line && !/killPath|postKillMs/.test(line));
  fs.writeFileSync(join(dir, '2026-11-23.ndjson'), old.map(line => line.replaceAll(day, '2026-11-23')).join('\n') + '\n');
  const legacy = JSON.parse(await logReport(['--day', '2026-11-23', '--json'], dir, now));
  assert.deepEqual(Object.keys(legacy.killLagMs), ['legacy_backstop', 'legacy_exec_timeout']);
  assert.deepEqual(legacy.postKillMs, { count: 0, p50: null, p95: null, max: null });
});
