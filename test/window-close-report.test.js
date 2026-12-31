import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeLine } from '../src/toollog.js';
import { logReport } from '../src/log-report.js';
const at = new Date('2026-11-17T12:00:00.000Z');
const line = (props = {}, origin = 'live') => safeLine({ component: 'windows', name: 'window.close', kind: 'perf', ok: true, ids: { origin }, props }, at);

test('window close projection accepts only enum labels and nonnegative integer counts', () => {
  assert.deepEqual(line({ route: 'deferred', inventory: 'failed', closedTargets: 2, reason: 'targets_remain', sweepReason: 'close_requested' }).props,
    { route: 'deferred', inventory: 'failed', closedTargets: 2, reason: 'targets_remain', sweepReason: 'close_requested' });
  for (const value of ['PRIVATE', -1, 1.5, null, {}, NaN, Infinity]) {
    const row = line({ route: value, inventory: value, closedTargets: value, knownTargets: value,
      selectedTargets: value, remainingTargets: value, reason: value, sweepReason: value });
    assert.equal(row.props, undefined);
    assert.doesNotMatch(JSON.stringify(row), /PRIVATE/);
  }
  const row = line({ route: 'cdp', inventory: 'failed', closedTargets: 0, errorClass: 'apple_event_timeout' });
  assert.deepEqual(safeLine(row).props, row.props);
  assert.deepEqual(line({ knownTargets: 3, selectedTargets: 2, remainingTargets: 1 }).props,
    { knownTargets: 3, selectedTargets: 2, remainingTargets: 1 });
});

test('window close projection keeps whether Dia still lists the window, including that it never said', () => {
  for (const confirmedAbsent of [true, false, null]) assert.deepEqual(line({ route: 'native', confirmedAbsent }).props, { route: 'native', confirmedAbsent });
  for (const confirmedAbsent of ['PRIVATE', 0, {}, undefined]) assert.deepEqual(line({ route: 'native', confirmedAbsent }).props, { route: 'native' });
});

test('report counts native/CDP/deferred/legacy observations after origin filtering', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-close-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(join(dir, '2026-11-17.ndjson'), [line(), line({ route: 'native', sweepReason: 'close_requested' }), line({ route: 'cdp' }),
    line({ route: 'deferred' }), line({ route: 'deferred' }, 'dev')].map(JSON.stringify).join('\n') + '\n');
  const args = ['--day', '2026-11-17'];
  const live = JSON.parse(await logReport([...args, '--json'], dir));
  assert.deepEqual(live.windowCloses, { native: 1, cdp: 1, deferred: 1, unknown: 1, closeRequested: 1 });
  assert.equal(live.calls.count, 0);
  assert.equal(JSON.parse(await logReport([...args, '--json', '--origin', 'all'], dir)).windowCloses.deferred, 2);
  assert.match(await logReport(args, dir), /Window closes \(observations\): native 1, cdp 1, deferred 1, unknown 1; close-requested sweeps 1/);
});
