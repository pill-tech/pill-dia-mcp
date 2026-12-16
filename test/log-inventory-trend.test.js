import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logReport, reportOptions } from '../src/log-report.js';
import { summarizeDay, rollupDay, rollupPending, ROLLUP_VERSION } from '../src/log-rollup.js';
import { OWNER_CLASSES } from '../src/resource-sample.js';

const day = '2026-11-16', now = new Date('2026-11-17T01:00:00Z');
const owners = values => Object.fromEntries(OWNER_CLASSES.map((owner, i) => [owner, values[i] || 0]));
const sample = (windows = [1, 2, 3, 4, 5], tabs = [10, 20, 30, 40, 50], extra = {}) => ({
  ts: `${day}T12:00:00Z`, component: 'resources', kind: 'event', name: 'resource.sample', ok: true,
  ids: { origin: 'live', pid: '101', build: 'abcdef01' },
  props: { inventoryAvailable: true, windowsByOwner: owners(windows), tabsByOwner: owners(tabs), bridgeCount: 4 }, ...extra
});
const call = props => ({ ...sample(), component: 'inventory', name: 'inventory.read', ids: { origin: 'live', callId: 'abc' }, props });
const dirs = [];
after(() => dirs.forEach(dir => rmSync(dir, { recursive: true, force: true })));
function fixture(rows = []) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-inventory-trend-'));
  dirs.push(dir);
  writeFileSync(join(dir, `${day}.ndjson`), rows.map(JSON.stringify).join('\n') + (rows.length ? '\n' : ''));
  return dir;
}

test('sampler totals include every owner, use paired observations and nearest-rank p95', async () => {
  const rows = Array.from({ length: 20 }, (_, i) => sample([i + 1, 20 - i, 3, 4, 5], [i, 2 * i, 3, 4, 5]));
  const dir = fixture(rows);
  const result = await summarizeDay(day, dir, { now, origin: 'live' });
  assert.deepEqual(result.inventorySize.windowCount, { count: 20, max: 33, p95: 33, maxCallIds: [] });
  assert.deepEqual(result.inventorySize.tabCount, { count: 20, max: 69, p95: 66, maxCallIds: [] });
  assert.deepEqual(result.trend, { day, windowCount: { max: 33, p95: 33 }, tabCount: { max: 69, p95: 66 }, bridgesMax: 4 });
  assert.match(await logReport(['--day', day], dir, now), /Inventory size: windows max 33, p95 33 .*tabs max 69, p95 66/);
});

for (const [label, row, count, max] of [
  ['zero counts', sample([], []), 1, 0],
  ['failed sample', sample(undefined, undefined, { ok: false }), 0, null],
  ['unavailable inventory', { ...sample(), props: { ...sample().props, inventoryAvailable: false } }, 0, null],
  ['missing owner', { ...sample(), props: { ...sample().props, windowsByOwner: { user: 99 } } }, 0, null],
  ['negative owner', { ...sample(), props: { ...sample().props, windowsByOwner: { ...owners([]), user: -1 } } }, 0, null],
  ['fractional owner', { ...sample(), props: { ...sample().props, windowsByOwner: { ...owners([]), user: 1.5 } } }, 0, null],
  ['string owner', { ...sample(), props: { ...sample().props, windowsByOwner: { ...owners([]), user: '99' } } }, 0, null],
  ['other origin', sample(undefined, undefined, { ids: { origin: 'dev' } }), 0, null],
  ['test origin', sample(undefined, undefined, { test: true }), 0, null]
]) test(`sampler fallback input: ${label}`, async () => {
  const result = await summarizeDay(day, fixture([row]), { now, origin: 'live' });
  assert.equal(result.inventorySize.windowCount.count, count);
  assert.equal(result.inventorySize.windowCount.max, max);
});

test('per-call fields take precedence independently, with tied callIds preserved', async () => {
  const dir = fixture([sample(), call({ windowCount: 2, tabCount: 3 }), { ...call({ windowCount: 2, tabCount: 1 }), ids: { origin: 'live', callId: 'def' } }]);
  let result = await summarizeDay(day, dir, { now, origin: 'live' });
  assert.deepEqual(result.inventorySize.windowCount, { count: 2, max: 2, p95: 2, maxCallIds: ['abc', 'def'] });
  assert.deepEqual(result.inventorySize.tabCount, { count: 2, max: 3, p95: 3, maxCallIds: ['abc'] });
  writeFileSync(join(dir, `${day}.ndjson`), [sample(), call({ windowCount: 0 })].map(JSON.stringify).join('\n') + '\n');
  result = await summarizeDay(day, dir, { now, origin: 'live' });
  assert.equal(result.inventorySize.windowCount.max, 0);
  assert.equal(result.inventorySize.tabCount.max, 150);
  assert.deepEqual(result.inventorySize.tabCount.maxCallIds, []);
});

test('seven UTC days mix raw samples, v12 origin rollups, old shapes and absent days without writes', async () => {
  const dir = fixture([sample()]);
  const old = (date, origin, inventorySize) => ({ version: 11, day: date, origin, inventorySize, resources: { bridgesMax: 8 } });
  writeFileSync(join(dir, 'rollup-2026-11-10.json'), JSON.stringify(old('2026-11-10', 'live', { windowCount: { max: 9, p95: 7 }, tabCount: { max: 90, p95: 70 } })));
  // Old owner maxima cannot reconstruct simultaneous totals or percentiles.
  writeFileSync(join(dir, 'rollup-2026-11-11.json'), JSON.stringify(old('2026-11-11', 'live')));
  // Historical all-origin counts must not leak into a live-only trend.
  writeFileSync(join(dir, 'rollup-2026-11-12.json'), JSON.stringify(old('2026-11-12', 'all', { windowCount: { max: 999, p95: 999 } })));
  const scoped = { day: '2026-11-13', windowCount: { max: 5, p95: 4 }, tabCount: { max: 50, p95: 40 }, bridgesMax: 3 };
  writeFileSync(join(dir, 'rollup-2026-11-13.json'), JSON.stringify({ version: ROLLUP_VERSION, day: scoped.day, origin: 'all', trend: { ...scoped, bridgesMax: 999 }, perOrigin: { live: { trend: scoped } } }));
  writeFileSync(join(dir, '2026-11-15.ndjson'), JSON.stringify(sample([2], [20], { ts: '2026-11-15T12:00:00Z' })) + '\n');
  const before = readdirSync(dir).map(file => [file, readFileSync(join(dir, file), 'utf8')]);
  const args = ['--day', day, '--days', '7'];
  const result = JSON.parse(await logReport([...args, '--json'], dir, now));
  assert.equal(result.dailyTrend.length, 7);
  assert.deepEqual(result.dailyTrend.map(row => row.windowCount.max), [9, null, null, 5, null, 2, 15]);
  assert.deepEqual(result.dailyTrend.map(row => row.tabCount.p95), [70, null, null, 40, null, 20, 150]);
  assert.deepEqual(result.dailyTrend.map(row => row.bridgesMax), [8, 8, null, 3, null, 4, 4]);
  const text = await logReport(args, dir, now);
  assert.match(text, /Daily inventory trend \(UTC\)/);
  assert.match(text, /2026-11-10  9  7  90  70  8/);
  assert.match(text, /2026-11-14  -  -  -  -  -/);
  assert.deepEqual(readdirSync(dir).map(file => [file, readFileSync(join(dir, file), 'utf8')]), before);
  const all = JSON.parse(await logReport([...args, '--origin', 'all', '--json'], dir, now));
  assert.equal(all.dailyTrend[2].windowCount.max, 999);
  const filtered = JSON.parse(await logReport([...args, '--tool', 'dia_windows', '--json'], dir, now));
  assert.ok(filtered.dailyTrend.every(row => row.windowCount.max === null));
});

for (const version of [11, 12]) test(`rollups persist per-origin daily trends and v${version} cache is rebuilt`, async () => {
  const dir = fixture([sample(), sample([100], [1000], { ids: { origin: 'dev' } })]);
  const result = await rollupDay(day, dir, { now });
  assert.equal(result.version, ROLLUP_VERSION); assert.equal(result.trend.windowCount.max, 100);
  assert.equal(result.perOrigin.live.trend.windowCount.max, 15);
  assert.equal(result.perOrigin.dev.trend.tabCount.max, 1000);
  writeFileSync(join(dir, `rollup-${day}.json`), JSON.stringify({ ...result, version }));
  assert.equal((await rollupPending(day, dir, { now }))[0].version, ROLLUP_VERSION);
  assert.deepEqual(await rollupPending(day, dir, { now }), []);
});

for (const value of ['', '0', '-1', '1.5', 'NaN', '367', '7x']) test(`reject days ${JSON.stringify(value)}`, () => {
  assert.throws(() => reportOptions(['--days', value], now));
});
test('days accepts endpoints and rejects missing/duplicate values', () => {
  for (const value of ['1', '7', '366']) assert.equal(reportOptions(['--days', value], now).days, Number(value));
  assert.throws(() => reportOptions(['--days'], now));
  assert.throws(() => reportOptions(['--days', '7', '--days', '7'], now));
});

const invalidCases = [
  ['truncated object', '{"ids":{"pid":"123"},"props":', 'truncated_json', '123'],
  ['truncated ids', '{"ids":{"pid":"124",', 'truncated_json', '124'],
  ['complete prefix then another writer', '{"ids":{"pid":"125"}}{"ids":{"pid":"999"}}', 'truncated_json', '125'],
  ['unfinished pid string', '{"ids":{"pid":"126', 'truncated_json', null],
  ['numeric pid', '{"ids":{"pid":127},"props":', 'truncated_json', '127'],
  ['untrusted pid', '{"ids":{"pid":"PRIVATE_SENTINEL"},"props":', 'truncated_json', null],
  ['pid inside a message', '{"message":"\\\"ids\\\":{\\\"pid\\\":\\\"999\\\"}","props":', 'truncated_json', null],
  ['pid in nested data', '{"props":{"ids":{"pid":"999"}},"other":', 'truncated_json', null],
  ['empty', '', 'empty', null],
  ['whitespace', ' \t', 'empty', null],
  ['non JSON', 'PRIVATE_SENTINEL 漢', 'non_json', null],
  ['truncated array', '[{"ids":{"pid":"999"}}', 'truncated_json', null],
  ['scalar', 'null', 'invalid_record', null],
  ['array', '[]', 'invalid_record', null],
  ['unknown event', '{"ids":{"pid":"128"},"name":"PRIVATE_SENTINEL"}', 'invalid_record', '128'],
  ['wrong day', JSON.stringify(call({})).replace(day, '2026-11-15'), 'invalid_record', null],
  ['invalid timestamp', JSON.stringify(sample()).replace(`${day}T12:00:00Z`, 'PRIVATE_SENTINEL'), 'invalid_record', '101']
];
for (const [label, text, kind, pid] of invalidCases) test(`invalid-line input: ${label}`, async () => {
  const dir = fixture();
  writeFileSync(join(dir, `${day}.ndjson`), text + '\n');
  const result = await rollupDay(day, dir, { now });
  assert.equal(result.invalid, 1); assert.equal(result.total, 0);
  assert.deepEqual(result.invalidLines, [{ class: kind, pid, count: 1, ranges: [{ start: 0, end: Buffer.byteLength(text) + 1 }] }]);
  for (const args of [[], ['--json']]) {
    const output = await logReport(['--day', day, ...args], dir, now);
    assert.doesNotMatch(output, /PRIVATE_SENTINEL|message|props|漢/);
  }
  assert.doesNotMatch(readFileSync(join(dir, `rollup-${day}.json`), 'utf8'), /PRIVATE_SENTINEL|message|props|漢/);
});

test('invalid offsets include CRLF and multibyte bytes across chunks; final line needs no delimiter', async () => {
  const dir = fixture(), valid = JSON.stringify(sample()) + '\r\n';
  const first = 'PRIVATE_SENTINEL é' + 'x'.repeat(70_000) + '\r\n';
  const empty = '\r\n', last = '{"ids":{"pid":"123"},';
  writeFileSync(join(dir, `${day}.ndjson`), valid + first + empty + last);
  const result = await summarizeDay(day, dir, { now });
  const a = Buffer.byteLength(valid), b = a + Buffer.byteLength(first), c = b + 2, end = c + Buffer.byteLength(last);
  assert.equal(result.total, 1); assert.equal(result.invalid, 3);
  assert.deepEqual(result.invalidLines, [
    { class: 'non_json', pid: null, count: 1, ranges: [{ start: a, end: b }] },
    { class: 'empty', pid: null, count: 1, ranges: [{ start: b, end: c }] },
    { class: 'truncated_json', pid: '123', count: 1, ranges: [{ start: c, end }] }
  ]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SENTINEL/);
  writeFileSync(join(dir, `${day}.ndjson`), last + '\n' + last + '\n');
  const grouped = await summarizeDay(day, dir, { now });
  assert.equal(grouped.invalidLines.length, 1); assert.equal(grouped.invalidLines[0].count, 2);
  assert.equal(grouped.invalidLines[0].ranges.length, 2);
});
