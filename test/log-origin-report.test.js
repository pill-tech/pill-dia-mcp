import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { logReport, reportOptions } from '../src/log-report.js';
import { createToolLogger } from '../src/toollog.js';
import { summarizeDay, rollupDay, rollupPending, rollupOptions, ROLLUP_VERSION } from '../src/log-rollup.js';

const day = '2026-11-15', now = new Date('2026-11-16T01:00:00Z');
const event = { ts: `${day}T12:00:00Z`, component: 'mcp', kind: 'perf', name: 'tool.call', ok: true,
  durationMs: 10, ids: { origin: 'live', pid: '101', build: 'abcdef01', callId: '123' },
  props: { tool: 'dia_evaluate', profile: 'Alpha' } };
const failure = (tag, props = {}) => ({ ...event, kind: 'error', ok: false, error: { tag }, props: { ...event.props, ...props } });
function fixture(t, rows) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-origin-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(join(dir, `${day}.ndjson`), rows.map(JSON.stringify).join('\n') + '\n');
  return dir;
}

test('report defaults to live; all and dev select the same scope for calls, errors, writers and latency', async t => {
  const dev = { ...failure('deadline', { tool: 'dia_screenshot', profile: 'lima' }), durationMs: 999,
    ids: { ...event.ids, origin: 'dev', pid: '102' } };
  const dir = fixture(t, [event, dev, { ...dev, test: true }, { ...event, ids: {} }]);
  for (const [origin, count, failed, max, toolNames, profileNames] of [
    ['live', 1, 0, 10, ['dia_evaluate'], ['Alpha']],
    ['dev', 1, 1, 999, ['dia_screenshot'], ['lima']],
    ['all', 3, 1, 999, ['dia_evaluate', 'dia_screenshot'], ['Alpha', 'lima']]
  ]) {
    const args = origin === 'live' ? [] : ['--origin', origin];
    const result = JSON.parse(await logReport(['--day', day, '--json', ...args], dir, now));
    assert.equal(result.origin, origin); assert.equal(result.calls.count, count);
    assert.equal(result.calls.failed, failed); assert.equal(result.calls.durationMs.max, max);
    assert.deepEqual(Object.keys(result.tools), toolNames); assert.deepEqual(Object.keys(result.profiles), profileNames);
    assert.equal(result.errorTags.length, failed ? 1 : 0);
    assert.equal(result.errorDetails.length, failed ? 1 : 0);
    assert.ok(result.writers.every(writer => origin === 'all' || writer.origin === origin));
    assert.ok(result.slowestCalls.every(call => origin === 'all' || call.origin === origin));
    assert.equal(result.perOrigin.live.calls.count, 1); assert.equal(result.perOrigin.dev.calls.failed, 1);
    assert.equal(result.perOrigin.test.calls.failed, 1); assert.equal(result.perOrigin.unknown.calls.count, 1);
    assert.equal(result.excludedTests, 1);
    const text = await logReport(['--day', day, ...args], dir, now);
    assert.match(text, new RegExp(`Calls ${count};`));
    assert.match(text, /dev\/test origin: 2 calls, 2 failures/);
  }
  const filtered = JSON.parse(await logReport(['--day', day, '--profile', 'Alpha', '--json'], dir, now));
  assert.equal(filtered.perOrigin.dev, undefined); assert.equal(filtered.perOrigin.test, undefined);
});

test('rollups retain all-origin aggregate meanings and numeric origins while exposing per-origin calls', async t => {
  const dev = { ...failure('deadline'), ids: { ...event.ids, origin: 'dev' } };
  const dir = fixture(t, [event, dev, { ...event, ids: {} }]);
  const result = await rollupDay(day, dir, { now });
  assert.equal(result.version, ROLLUP_VERSION); assert.equal(result.origin, 'all');
  assert.equal(result.calls.count, 3); assert.equal(result.calls.failed, 1);
  assert.deepEqual(result.origins, { live: 1, dev: 1, unknown: 1 });
  assert.deepEqual(Object.fromEntries(Object.entries(result.perOrigin).map(([name, value]) => [name, [value.lines, value.calls.count, value.calls.failed]])),
    { live: [1, 1, 0], dev: [1, 1, 1], unknown: [1, 1, 0] });
  assert.deepEqual(await rollupPending(day, dir, { now }), []);
  const [live] = await rollupPending(day, dir, { now, origin: 'live' });
  assert.equal(live.calls.count, 1); assert.deepEqual(live.origins, { live: 1 });
  assert.deepEqual(await rollupPending(day, dir, { now, origin: 'live' }), []);
  assert.equal((await rollupPending(day, dir, { now }))[0].calls.count, 3);
});

for (const [label, ids, live, all] of [
  ['live stamp', { origin: 'live' }, 1, 1],
  ['dev stamp', { origin: 'dev' }, 0, 1],
  ['unknown stamp', { origin: 'unknown' }, 0, 1],
  ['missing stamp', {}, 0, 1],
  ['invalid stamp', { origin: 'private origin' }, 0, 1],
  ['legacy test stamp', { origin: 'test' }, 0, 0]
]) test(`historical writer input: ${label}`, async t => {
  const dir = fixture(t, [{ ...event, ids }]);
  const report = JSON.parse(await logReport(['--day', day, '--json'], dir, now));
  assert.equal(report.calls.count, live);
  assert.equal(JSON.parse(await logReport(['--day', day, '--origin', 'all', '--json'], dir, now)).calls.count, all);
});

test('logger-stamped fixtures can be inspected explicitly with all without being reattributed to live', async t => {
  const dir = fixture(t, []), write = createToolLogger({ dir, now: () => new Date(event.ts), rollup: () => {} });
  t.after(write.close);
  write({ ...failure('deadline'), ids: { callId: '123' } });
  const all = JSON.parse(await logReport(['--day', day, '--origin', 'all', '--json'], dir, now));
  const actualOrigin = all.writers[0].origin;
  assert.ok(['live', 'dev', 'unknown'].includes(actualOrigin));
  assert.equal(all.calls.failed, 1); assert.equal(all.errorDetails[0].errorClass, 'tool_deadline');
  const live = JSON.parse(await logReport(['--day', day, '--json'], dir, now));
  assert.equal(live.calls.failed, actualOrigin === 'live' ? 1 : 0);
});

for (const [method, expected] of [
  ['Runtime.evaluate', 'Runtime.evaluate'], ['Page.captureScreenshot', 'Page.captureScreenshot'], ['Page.navigate', 'Page.navigate'],
  ['Runtime.getProperties', 'other'], ['Secret.payload', 'other'], ['https://example.com/private', 'other'], [undefined, 'other']
]) test(`renderer class allowlist: ${method}`, async t => {
  const dir = fixture(t, [failure('renderer_unresponsive', { cdpMethod: method, lastSuccessAgeMs: 10 }),
    failure('renderer_unresponsive', { cdpMethod: method, lastSuccessAgeMs: 20 }),
    failure('renderer_unresponsive', { cdpMethod: method, lastSuccessAgeMs: null })]);
  const result = await summarizeDay(day, dir, { now });
  assert.equal(result.errorDetails.length, 1);
  const row = result.errorDetails[0];
  assert.equal(row.errorClass, `cdp:${expected}`); assert.equal(row.step, 'dia_evaluate');
  assert.equal(row.count, 3); assert.equal(row.lastSuccessAgeSamples, 2); assert.equal(row.medianLastSuccessAgeMs, 15);
});

test('deadline uses tool names; terminateExecution recovery counts are scoped and do not count unrelated recovered events', async t => {
  const recovered = { ...event, component: 'cdp', name: 'cdp.command', props: { ...event.props, cdpMethod: 'Runtime.terminateExecution', recovered: true } };
  const dir = fixture(t, [failure('deadline'), failure('deadline', { tool: 'dia_screenshot' }), recovered,
    { ...recovered, ids: { ...event.ids, origin: 'dev' } },
    { ...recovered, props: { ...recovered.props, recovered: false } },
    { ...recovered, props: { ...recovered.props, cdpMethod: 'Runtime.evaluate' } },
    { ...event, component: 'inventory', name: 'inventory.recovery', props: { ...event.props, event: 'slow_read', recovered: true } }]);
  const live = await summarizeDay(day, dir, { now, origin: 'live' });
  assert.deepEqual(live.errorDetails.map(row => [row.errorClass, row.step]), [['tool_deadline', 'dia_evaluate'], ['tool_deadline', 'dia_screenshot']]);
  assert.equal(live.rendererRecoveries, 1);
  assert.equal((await summarizeDay(day, dir, { now })).rendererRecoveries, 2);
  assert.match(await logReport(['--day', day], dir, now), /Renderer recoveries: 1 lines/);
});

for (const eventName of ['timeout', 'bulk_to_walk', 'slow_read', 'untrusted event', undefined]) {
  test(`inventory recovery classification and order-independent cause: ${eventName}`, async t => {
    const recovery = { ...failure(eventName === 'timeout' ? 'osascript_timeout' : 'operation_failed', { event: eventName }), component: 'inventory', name: 'inventory.recovery' };
    const sibling = { ...failure('osascript_timeout', { errorClass: 'apple_event_timeout', step: 'inventory_walk' }), component: 'inventory', name: 'inventory.read' };
    for (const rows of [[recovery, sibling], [sibling, recovery]]) {
      const dir = fixture(t, rows), result = await summarizeDay(day, dir, { now });
      const row = result.errorDetails.find(row => row.errorClass.startsWith('inventory_'));
      assert.equal(row.errorClass, `inventory_${['timeout', 'bulk_to_walk', 'slow_read'].includes(eventName) ? eventName : 'other'}`);
      assert.equal(row.step, 'dia_evaluate'); assert.equal(row.causeErrorClass, 'apple_event_timeout');
    }
  });
}

test('sibling causes cannot cross origin, pid, build or callId, or come from successful/unidentified events', async t => {
  const recovery = { ...failure('operation_failed', { event: 'bulk_to_walk' }), component: 'inventory', name: 'inventory.recovery' };
  const sibling = failure('osascript_timeout', { errorClass: 'apple_event_timeout', step: 'inventory_walk' });
  for (const other of [
    ...[{ origin: 'dev' }, { pid: '102' }, { build: 'abcdef02' }, { callId: '456' }].map(ids => ({ ...sibling, ids: { ...event.ids, ...ids } })),
    { ...sibling, ok: true }, { ...sibling, ids: { ...event.ids, callId: undefined } }
  ]) {
    const dir = fixture(t, [recovery, other]);
    const row = (await summarizeDay(day, dir, { now })).errorDetails.find(row => row.errorClass === 'inventory_bulk_to_walk');
    assert.equal(row.causeErrorClass, 'unknown');
  }
});

test('inventory size uses only valid inventory.read samples in the chosen origin and reports tied maxima', async t => {
  const inventory = { ...event, component: 'inventory', name: 'inventory.read' };
  const rows = Array.from({ length: 20 }, (_, i) => ({ ...inventory, ids: { ...event.ids, callId: String(i + 1) },
    props: { ...event.props, windowCount: i + 1, tabCount: 100 + i } }));
  const dir = fixture(t, [...rows,
    { ...inventory, ids: { ...event.ids, callId: '99' }, props: { windowCount: 20, tabCount: null } },
    { ...inventory, props: { windowCount: -1, tabCount: 1.5 } },
    { ...inventory, props: { windowCount: null, tabCount: -10 } },
    { ...inventory, props: { windowCount: '500', tabCount: '500' } },
    { ...event, props: { windowCount: 1000, tabCount: 1000 } },
    { ...inventory, ids: { ...event.ids, origin: 'dev' }, props: { windowCount: 500, tabCount: 500 } }]);
  const live = await summarizeDay(day, dir, { now, origin: 'live' });
  assert.deepEqual(live.inventorySize.windowCount, { count: 21, max: 20, p95: 20, maxCallIds: ['20', '99'] });
  assert.deepEqual(live.inventorySize.tabCount, { count: 20, max: 119, p95: 118, maxCallIds: ['20'] });
  assert.equal((await summarizeDay(day, dir, { now })).inventorySize.tabCount.max, 500);
  const text = await logReport(['--day', day], dir, now);
  assert.match(text, /Inventory size: windows max 20, p95 20 \(largest callIds: 20, 99\); tabs max 119, p95 118/);
});

test('new classifications and inventory ids never print raw URLs, messages, scripts or arbitrary class/method/tool strings', async t => {
  const secret = 'PRIVATE_SENTINEL', url = `https://example.com/path?token=${secret}`;
  const unsafe = { tool: url, event: secret, errorClass: secret, step: secret, cdpMethod: 'Private.SENTINEL',
    script: secret, message: secret, url, host: url, windowCount: 30, tabCount: 426 };
  const dir = fixture(t, [
    ...['renderer_unresponsive', 'deadline', 'operation_failed'].map(tag => ({ ...failure(tag, unsafe), ids: { ...event.ids, callId: url },
      name: tag === 'operation_failed' ? 'inventory.recovery' : 'tool.call', error: { tag, message: secret } })),
    { ...event, component: 'inventory', name: 'inventory.read', ids: { ...event.ids, callId: url }, props: unsafe }
  ]);
  for (const args of [[], ['--json'], ['--origin', 'all', '--json']]) {
    const output = await logReport(['--day', day, ...args], dir, now);
    assert.doesNotMatch(output, /PRIVATE|SENTINEL|Private|https:|example\.com|token=|path\?/);
  }
  const result = await rollupDay(day, dir, { now });
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|SENTINEL|Private|https:|example\.com|token=/);
  assert.deepEqual(result.errorDetails.map(row => row.errorClass).sort(), ['cdp:other', 'inventory_other', 'tool_deadline']);
});

test('both CLI entry points accept origin in either flag order and reject malformed origin options', t => {
  const dir = fixture(t, [event, { ...event, ids: { ...event.ids, origin: 'dev' } }]);
  for (const script of ['log-report', 'log-rollup']) {
    const cli = new URL(`../src/${script}.js`, import.meta.url).pathname;
    for (const args of [['--day', day, '--origin', 'dev'], ['--origin', 'all', '--day', day]]) {
      const child = spawnSync(process.execPath, [cli, ...args, ...(script === 'log-report' ? ['--json'] : [])],
        { env: { ...process.env, DIA_TOOL_LOG_DIR: dir }, encoding: 'utf8', timeout: 10000 });
      assert.equal(child.status, 0, child.stderr);
      const result = JSON.parse(child.stdout); assert.equal(result.calls.count, args.includes('all') ? 2 : 1);
    }
    for (const args of [['--origin'], ['--origin', 'unknown'], ['--origin', 'LIVE'], ['--origin', 'live', '--origin', 'dev']]) {
      const child = spawnSync(process.execPath, [cli, ...args], { env: { ...process.env, DIA_TOOL_LOG_DIR: dir }, encoding: 'utf8', timeout: 10000 });
      assert.equal(child.status, 1);
    }
  }
  assert.equal(reportOptions([], now).origin, 'live'); assert.equal(rollupOptions([], now).origin, 'all');
  assert.equal(rollupOptions(['--through', day, '--origin', 'dev'], now).through, true);
  assert.throws(() => rollupOptions(['--day', day, '--through', day], now));
});
