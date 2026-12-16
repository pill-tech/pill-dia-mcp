import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeLine } from '../src/toollog.js';
import { logReport } from '../src/log-report.js';
import { rollupDay } from '../src/log-rollup.js';

const day = '2026-11-17', at = `${day}T12:00:00.000Z`;
const base = { component: 'osascript', name: 'osascript.call', kind: 'error', ok: false, error: { tag: 'osascript_timeout' },
  ids: { origin: 'live', pid: '1', build: 'abcdef01' }, props: { tool: 'dia_profiles' } };
const line = props => safeLine({ ...base, props: { ...base.props, ...props } }, new Date(at));

test('dispatch projection accepts only a canonical timestamp, positive integer counts and fixed caller', () => {
  const row = line({ dispatchedAt: at, inFlightProcess: 2, inFlightMachine: 9, caller: 'periodic_sweep', url: 'PRIVATE' });
  assert.equal(row.props.dispatchedAt, at); assert.equal(row.props.inFlightMachine, 9);
  assert.equal(row.props.inFlightProcess, 2); assert.equal(row.props.caller, 'periodic_sweep');
  assert.deepEqual(safeLine(row).props, row.props); assert.doesNotMatch(JSON.stringify(row), /PRIVATE/);
  for (const dispatchedAt of ['PRIVATE', '2026-02-30T12:00:00.000Z', '2026-11-17', null, 1]) {
    assert.equal(line({ dispatchedAt }).props.dispatchedAt, undefined);
  }
  for (const count of ['1', 0, -1, 1.5, Infinity, NaN, 'PRIVATE']) {
    assert.equal(line({ inFlightMachine: count, inFlightProcess: count }).props.inFlightMachine, undefined);
    assert.equal(line({ inFlightMachine: count, inFlightProcess: count }).props.inFlightProcess, undefined);
  }
  assert.equal(line({ inFlightMachine: null }).props.inFlightMachine, null);
  assert.equal(line({ caller: 'PRIVATE' }).props.caller, undefined);
});

test('reports summarize dispatch concurrency and timeout buckets by caller, preserving unknowns and origin filters', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-dispatch-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rows = [1, 2, 3, 4, 8, 9].map(inFlightMachine => line({ inFlightMachine, caller: 'tool' }));
  for (const [caller, inFlightMachine] of [['startup_sweep', 3], ['periodic_sweep', 4], ['resource_sample', 9], ['freeze_tick', 1], ['other', null]]) {
    rows.push(line({ caller, inFlightMachine }));
  }
  rows.push(line({}), { ...line({ caller: 'tool', inFlightMachine: 100 }), ids: { origin: 'dev' } },
    { ...line({ caller: 'tool', inFlightMachine: 200 }), ok: true, kind: 'perf', error: undefined });
  fs.writeFileSync(join(dir, `${day}.ndjson`), rows.map(JSON.stringify).join('\n') + '\n');
  const options = ['--day', day];
  const live = JSON.parse(await logReport([...options, '--json'], dir));
  assert.deepEqual(live.scriptConcurrency.inFlightMachine, { count: 11, p50: 4, p95: 200, max: 200 });
  const callers = live.scriptConcurrency.callers;
  assert.deepEqual(callers.tool.timeouts, { '1': 1, '2-3': 2, '4-8': 2, '>8': 1, unknown: 0 });
  assert.equal(callers.tool.inFlightMachine.count, 7);
  assert.equal(callers.startup_sweep.timeouts['2-3'], 1); assert.equal(callers.periodic_sweep.timeouts['4-8'], 1);
  assert.equal(callers.resource_sample.timeouts['>8'], 1); assert.equal(callers.freeze_tick.timeouts['1'], 1);
  assert.equal(callers.other.timeouts.unknown, 1); assert.equal(callers.unknown.unknown, 1);
  assert.equal(callers.unknown.timeouts.unknown, 1); assert.equal(live.calls.count, 0);
  const all = JSON.parse(await logReport([...options, '--origin', 'all', '--json'], dir));
  assert.equal(all.scriptConcurrency.callers.tool.timeouts['>8'], 2);
  const text = await logReport(options, dir);
  assert.match(text, /AppleScript in flight \(machine\): p50 4, p95 200, max 200/);
  assert.match(text, /unknown\s+p50 -, p95 -, max - \(0 samples\)\s+1/);
  const rolled = await rollupDay(day, dir, { origin: 'live' });
  assert.deepEqual(rolled.scriptConcurrency, live.scriptConcurrency);
});
