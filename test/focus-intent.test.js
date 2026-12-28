import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFocusIntent, sharedFocusIntent, FOCUS_INTENT_TTL_MS, FOCUS_INTENT_MAX_IN_FLIGHT_MS, FOCUS_INTENT_PRUNE_MS } from '../src/focus-intent.js';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-focus-intent-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const gate = () => { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; };

test('focus intent covers a guard while a focus runs and for a short while after it returns', async () => {
  let time = 100;
  const intent = createFocusIntent({ now: () => time });
  assert.equal(intent.covers(0), false, 'no focus yet');
  const g = gate();
  const running = intent.run(() => g.promise);
  assert.equal(intent.covers(time + 1_000), true, 'in flight covers any guard');
  time = 200; g.release({ focused: true });
  assert.deepEqual(await running, { focused: true });
  assert.equal(intent.covers(150), true, 'returned after the guard started');
  assert.equal(intent.covers(200), true);
  assert.equal(intent.covers(250), false, 'a guard that started after the focus restores as usual');
  time = 200 + FOCUS_INTENT_TTL_MS; assert.equal(intent.covers(150), true);
  time += 1; assert.equal(intent.covers(150), false, 'short-lived');
});

test('a focus that throws leaves no marker behind and is not counted in flight', async () => {
  let time = 0;
  const intent = createFocusIntent({ now: () => time });
  time = 10;
  await assert.rejects(intent.run(async () => { throw new Error('Unknown Dia tab: t9'); }), /Unknown Dia tab/);
  assert.equal(intent.covers(0), false);
});

test('inFlight is true only while a focus runs, never for the time after it returns', async () => {
  const intent = createFocusIntent({ now: () => 100 });
  assert.equal(intent.inFlight(), false);
  const first = gate(), second = gate();
  const runs = [intent.run(() => first.promise), intent.run(() => second.promise)];
  assert.equal(intent.inFlight(), true);
  first.release(); await runs[0]; assert.equal(intent.inFlight(), true, 'the other one still runs');
  second.release(); await runs[1];
  assert.equal(intent.inFlight(), false); assert.equal(intent.covers(100), true, 'covers keeps its own time after the return');
  await assert.rejects(intent.run(async () => { throw new Error('Unknown Dia tab: t9'); }));
  assert.equal(intent.inFlight(), false);
});

test('the default clock is wall-clock time, so markers compare across processes', () => {
  const intent = createFocusIntent();
  assert.ok(Math.abs(intent.now() - Date.now()) < 1_000);
});

test('every bridge of a process shares one tracker per state dir', t => {
  const dir = tempDir(t), other = tempDir(t);
  assert.equal(sharedFocusIntent({ dir }), sharedFocusIntent({ dir }));
  assert.notEqual(sharedFocusIntent({ dir }), sharedFocusIntent({ dir: other }));
});

test('another process sees a focus through its marker file, in flight and for the TTL after it returns', async t => {
  const dir = tempDir(t);
  let time = 1_000;
  const now = () => time;
  const a = createFocusIntent({ dir, pid: 111, now }), b = createFocusIntent({ dir, pid: 222, now, alive: pid => pid === 111 });
  const file = join(dir, 'focus-intent-111.state');
  const g = gate();
  const running = a.run(() => g.promise);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { pid: 111, inFlight: 1, inFlightSince: 1_000, lastAt: null });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(b.covers(time + 5_000), true, 'in flight in another process'); assert.equal(b.inFlight(), true);
  time = 1_500; g.release();
  await running;
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { pid: 111, inFlight: 0, inFlightSince: null, lastAt: 1_500 });
  assert.equal(b.covers(1_200), true, 'returned after the guard started'); assert.equal(b.inFlight(), false);
  assert.equal(b.covers(1_600), false, 'guard started after the focus returned');
  time = 1_500 + FOCUS_INTENT_TTL_MS + 1;
  assert.equal(b.covers(1_200), false, 'expired');
  assert.ok(existsSync(file), 'a live process keeps its idle row until it is long stale');
});

for (const check of ['covers', 'inFlight']) test(`a dead process or a stale in-flight row never suppresses a restore, and is pruned (${check})`, async t => {
  const dir = tempDir(t);
  const time = 1_000_000;
  const write = (pid, row) => writeFileSync(join(dir, `focus-intent-${pid}.state`), JSON.stringify({ pid, ...row }));
  write(301, { inFlight: 1, inFlightSince: time - 10, lastAt: null });                                       // dead, in flight
  write(302, { inFlight: 0, inFlightSince: null, lastAt: time - FOCUS_INTENT_TTL_MS - 1 });                   // dead, expired
  write(303, { inFlight: 1, inFlightSince: time - FOCUS_INTENT_MAX_IN_FLIGHT_MS - 1, lastAt: null });        // live, stuck in flight
  write(304, { inFlight: 1, inFlightSince: time - FOCUS_INTENT_PRUNE_MS - 1, lastAt: null });                // live (or reused pid), long stale
  write(305, { inFlight: 0, inFlightSince: null, lastAt: time + FOCUS_INTENT_TTL_MS + 1_000 });              // bogus future skew
  writeFileSync(join(dir, 'focus-intent-306.state'), JSON.stringify({ pid: 999, inFlight: 1, inFlightSince: time, lastAt: null })); // pid mismatch
  writeFileSync(join(dir, 'focus-intent-307.state'), '{not json');
  writeFileSync(join(dir, 'gone-x.state'), JSON.stringify({ pid: 308, inFlight: 1, inFlightSince: time }));   // not a marker
  const alive = pid => pid >= 303 && pid !== 309;
  const guard = createFocusIntent({ dir, pid: 1, now: () => time, alive });
  assert.equal(guard[check](time - 100), false);
  const left = name => existsSync(join(dir, name));
  assert.equal(left('focus-intent-301.state'), false, 'dead in-flight row pruned');
  assert.equal(left('focus-intent-302.state'), false, 'dead expired row pruned');
  assert.equal(left('focus-intent-303.state'), true, 'a live row is kept until long stale');
  assert.equal(left('focus-intent-304.state'), false, 'a long-stale live row is pruned');
  assert.equal(left('gone-x.state'), true, 'other state files are never touched');
  // A dead process's row still counts while its post-return marker is fresh.
  write(309, { inFlight: 0, inFlightSince: null, lastAt: time - 10 });
  assert.equal(guard.covers(time - 100), true);
  assert.equal(left('focus-intent-309.state'), true);
});

test('the marker file goes away when the first focus throws, and disk errors never break a focus', async t => {
  const dir = tempDir(t);
  const intent = createFocusIntent({ dir, pid: 401 });
  await assert.rejects(intent.run(async () => { throw new Error('Unknown Dia tab: t9'); }));
  assert.equal(existsSync(join(dir, 'focus-intent-401.state')), false);
  const blocked = join(dir, 'not-a-dir');
  writeFileSync(blocked, '');
  const broken = createFocusIntent({ dir: blocked, pid: 402 });
  assert.deepEqual(await broken.run(async () => ({ focused: true })), { focused: true });
  assert.equal(broken.covers(0), true, 'in-process state still works');
  assert.equal(createFocusIntent({ dir: join(dir, 'missing'), pid: 403 }).covers(0), false);
});
