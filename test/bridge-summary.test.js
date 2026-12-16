import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { summarizeDay, rollupDay, rollupPending } from '../src/log-rollup.js';
import { formatReport } from '../src/log-report.js';
import { safeLine } from '../src/toollog.js';

const day = '2026-11-18', from = Date.parse(day), hour = 3_600_000;
function row(name, hours, pid, props = {}, build = 'abcdef01', origin = 'live') {
  return { ts: new Date(from + hours * hour).toISOString(), component: 'mcp', kind: 'event', name,
    ids: { pid: String(pid), origin, build }, props };
}
const start = (at, pid, build = 'abcdef01', origin = 'live') => row('bridge.start', at, pid,
  { startedAt: new Date(from + at * hour).toISOString(), ppid: 1, node: 'v22.22.0' }, build, origin);
const exit = (at, began, pid, reason = 'stdin_end', build = 'abcdef01') => row('bridge.exit', at, pid, { reason, uptimeMs: (at - began) * hour }, build);
function fixture(t, rows, previous = []) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-bridge-hours-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, `${day}.ndjson`), rows.map(JSON.stringify).join('\n') + '\n');
  if (previous.length) writeFileSync(join(dir, '2026-11-17.ndjson'), previous.map(JSON.stringify).join('\n') + '\n');
  return dir;
}

test('bridge-hours use explicit exits first, last sampled exit next, then the range end', async t => {
  const rows = [start(1, 10), exit(3, 1, 10), start(2, 20), start(4, 30, '12345678'),
    row('resource.sample', 5, 90, { bridgeExited: [{ pid: 20, startTime: (from + 2 * hour) / 1000 }] }),
    row('resource.sample', 6, 90, { bridgeExited: [{ pid: 20, startTime: (from + 2 * hour) / 1000 }, { pid: 10, startTime: (from + hour) / 1000 }] }),
    start(1, 50, '12345678', 'dev'), row('windows.sweep', 7, 90, { closed: 3, closedWindowsTruncated: 1, closedWindows: [
      { windowId: 'w1', profile: 'Alpha', owner: 'orphaned_agent', ownerPid: 10, windowAgeMs: 1000, ownerIdleMs: 800 },
      { windowId: 'w2', profile: 'Alpha', owner: 'orphaned_agent', ownerPid: 20, windowAgeMs: null, ownerIdleMs: 900 }
    ] })];
  const dir = fixture(t, rows), options = { now: new Date(from + 8 * hour), origin: 'live' };
  const result = await summarizeDay(day, dir, options);
  assert.deepEqual(result.resources.bridges, { started: 3, exited: 1, exitReasons: { stdin_end: 1 },
    hoursByBuild: { abcdef01: 6, '12345678': 4 }, fallbacks: { sample: 1, rangeEnd: 1, legacy: 0 } });
  assert.deepEqual(result.resources.sweepCloses, { count: 3, truncated: 1,
    windowAgeMs: { count: 1, p50: 1000, max: 1000 }, ownerIdleMs: { count: 2, p50: 800, max: 900 } });
  const text = formatReport(result);
  assert.match(text, /Bridges: started 3, exited 1 \(stdin_end 1\); bridge-hours by build/);
  assert.match(text, /missing-exit fallbacks: sample 1, range end 1/);
  assert.match(text, /Sweep closes: 3, window age p50\/max 1000.0\/1000.0 ms \(1 measured\), owner idle p50\/max 800.0\/900.0/);
  assert.equal((await summarizeDay(day, dir, { ...options, origin: 'dev' })).resources.bridges.hoursByBuild['12345678'], 7);
  const prior = await rollupDay(day, dir, options);
  writeFileSync(join(dir, `rollup-${day}.json`), JSON.stringify({ ...prior, version: 19 }));
  assert.deepEqual((await rollupPending(day, dir, options))[0].resources.bridges, result.resources.bridges);
});

test('retained starts cross midnight, PID reuse does not inherit exits, and prior exits contribute no hours', async t => {
  const dir = fixture(t, [exit(2, -2, 10, 'SIGTERM'), start(3, 10), start(22, 20, '12345678'),
    row('resource.sample', 4, 90, { bridgeExited: [{ pid: 10, startTime: (from - 2 * hour) / 1000 }] })],
    [start(-2, 10), start(-10, 30), exit(-1, -10, 30)]);
  const result = await summarizeDay(day, dir, { now: new Date(from + 30 * hour), origin: 'live' });
  assert.deepEqual(result.resources.bridges, { started: 2, exited: 1, exitReasons: { SIGTERM: 1 },
    hoursByBuild: { abcdef01: 23, '12345678': 2 }, fallbacks: { sample: 0, rangeEnd: 2, legacy: 0 } });
});

test('identities and window details have a closed log projection and capped lists', () => {
  const secret = 'PRIVATE https://private.test';
  const line = safeLine(row('resource.sample', 1, 1, { bridgeSpawned: Array.from({ length: 55 }, (_, pid) => ({ pid: pid + 1, startTime: 100, command: secret })),
    bridgeExited: [{ pid: 0, startTime: 1 }, { pid: 1, startTime: null }] }));
  assert.equal(line.props.bridgeSpawned.length, 50); assert.deepEqual(line.props.bridgeExited, []);
  assert.doesNotMatch(JSON.stringify(line), /PRIVATE|private/);
  const closed = { windowId: 'w', profile: secret, owner: 'orphaned_agent', ownerPid: 1, windowAgeMs: null, ownerIdleMs: null, label: secret };
  const sweep = safeLine(row('windows.sweep', 1, 1, { closedWindows: [{ ...closed, owner: 'user' }, { ...closed, owner: 'unknown' }, closed] }));
  assert.equal(sweep.props.closedWindows.length, 1); assert.equal(sweep.props.closedWindows[0].profile, 'other');
  assert.doesNotMatch(JSON.stringify(sweep), /PRIVATE|private|user|unknown/);
});
