import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { frontmostApp, parseLsappinfoFront } from '../src/dia.js';
import { safeLine } from '../src/toollog.js';
import { createWindowPhases } from '../src/window-phases.js';
import { summarizeDay, rollupDay, rollupPending, ROLLUP_VERSION } from '../src/log-rollup.js';
import { formatReport } from '../src/log-report.js';

const ASN = 'ASN:0x0-0x57ef7ea:';
const info = ({ name = '"Editor"', front = ' (in front) ', bundle = 'bundleID="com.example.editor"', pid = 'pid = 4511' } = {}) =>
  `${name} ${ASN}${front}\n    ${bundle}\n    bundle path=[ NULL ] \n    executable path=[ NULL ] \n    ${pid} !cgsConnection !signalled type=[ NULL ]  flavor=[ NULL ]  Version=[ NULL ]  Arch=!!none \n\n`;

// Every lsappinfo output form: what it parses to, or null for "let JXA decide".
for (const [label, text, expected] of [
  ['named app in front', info(), { pid: 4511, bundleId: 'com.example.editor', name: 'Editor' }],
  ['Dia in front', info({ name: '"Dia"', bundle: 'bundleID="company.thebrowser.dia"', pid: 'pid = 9238' }), { pid: 9238, bundleId: 'company.thebrowser.dia', name: 'Dia' }],
  ['name with quotes and spaces', info({ name: '"My "Odd" App"' }), { pid: 4511, bundleId: 'com.example.editor', name: 'My "Odd" App' }],
  ['no name', info({ name: '[ NULL ]' }), { pid: 4511, bundleId: 'com.example.editor', name: '' }],
  ['no bundle id', info({ bundle: 'bundleID=[ NULL ] ' }), { pid: 4511, bundleId: '', name: 'Editor' }],
  ['front changed between calls', info({ front: ' ' }), null],
  ['no pid', info({ pid: 'pid=[ NULL ]' }), null],
  ['pid zero', info({ pid: 'pid = 0' }), null],
  ['empty', '', null],
  ['not a string', undefined, null]
]) test(`lsappinfo front parse: ${label}`, () => assert.deepEqual(parseLsappinfoFront(text), expected));

const jxaApp = { pid: 77, bundleId: 'company.thebrowser.dia', name: 'Dia' };
for (const [label, front, infoOut, expected] of [
  ['lsappinfo answers', `${ASN}\n`, info(), { pid: 4511, bundleId: 'com.example.editor', name: 'Editor', source: 'lsappinfo' }],
  ['front changed: jxa decides', `${ASN}\n`, info({ front: ' ' }), { ...jxaApp, source: 'jxa' }],
  ['malformed ASN: jxa decides', 'garbage\n', info(), { ...jxaApp, source: 'jxa' }],
  ['front call fails: jxa decides', 'throw', info(), { ...jxaApp, source: 'jxa' }],
  ['info call fails: jxa decides', `${ASN}\n`, 'throw', { ...jxaApp, source: 'jxa' }]
]) test(`frontmostApp: ${label}`, async () => {
  const calls = [];
  const execute = async (file, args) => {
    calls.push([file, ...args]);
    const out = args[0] === 'front' ? front : infoOut;
    if (out === 'throw') throw Object.assign(Error('lsappinfo failed'), { code: 1 });
    return { stdout: out, stderr: '' };
  };
  let jxaCalls = 0;
  const app = await frontmostApp({ execute, jxa: async () => { jxaCalls++; return jxaApp; } });
  assert.deepEqual(app, expected);
  assert.equal(jxaCalls, expected.source === 'jxa' ? 1 : 0);
  assert.deepEqual(calls[0], ['/usr/bin/lsappinfo', 'front']);
  if (calls[1]) assert.deepEqual(calls[1], ['/usr/bin/lsappinfo', 'info', '-only', 'name', '-only', 'bundleID', '-only', 'pid', ASN]);
});

test('frontmostApp rejects when both reads fail, so the guard records the read as failed', async () => {
  await assert.rejects(frontmostApp({ execute: async () => { throw Error('no lsappinfo'); }, jxa: async () => { throw Error('jxa failed'); } }), /jxa failed/);
});

test('window phases record guard reads, keep the first skip decision and stay out of other tools', () => {
  let now = 0;
  const phases = createWindowPhases('dia_window_create', { now: () => now });
  assert.equal(Object.hasOwn(phases.snapshot(), 'guardMs'), false);
  assert.equal(Object.hasOwn(phases.snapshot(), 'guardSkipped'), false);
  phases.focusGuardRead('before', 31, 'lsappinfo');
  phases.focusGuardRead('after', -1, 'jxa');
  phases.focusGuardRead('sideways', 5, 'jxa');
  phases.focusGuardRead('after', 40, 'SECRET');
  phases.focusGuardSkipped(null);
  phases.focusGuardSkipped('create_failed');
  const snapshot = phases.snapshot();
  assert.deepEqual(snapshot.guardMs, { before: 31, after: 40 });
  assert.deepEqual(snapshot.guardSource, { before: 'lsappinfo' });
  assert.equal(snapshot.guardSkipped, null);
  snapshot.guardMs.before = 1;
  assert.equal(phases.snapshot().guardMs.before, 31);
  const close = createWindowPhases('dia_window_close');
  assert.equal(close.focusGuardRead, undefined);
});

for (const [label, props, expected] of [
  ['ran', { guardMs: { before: 30, after: 40 }, guardSource: { before: 'lsappinfo', after: 'jxa' }, guardSkipped: null },
    { guardMs: { before: 30, after: 40 }, guardSource: { before: 'lsappinfo', after: 'jxa' }, guardSkipped: null }],
  ['skipped', { guardMs: { before: 20 }, guardSource: { before: 'failed' }, guardSkipped: 'before_unavailable' },
    { guardMs: { before: 20 }, guardSource: { before: 'failed' }, guardSkipped: 'before_unavailable' }],
  ['junk', { guardMs: { before: -1, after: '40', extra: 3 }, guardSource: { before: 'SECRET' }, guardSkipped: 'SECRET' }, {}],
  ['array', { guardMs: [1, 2], guardSkipped: 'dia_frontmost' }, { guardSkipped: 'dia_frontmost' }],
  ['source without ms', { guardSource: { before: 'lsappinfo' } }, {}],
  ['legacy', {}, {}]
]) test(`tool.call guard props are validated: ${label}`, () => {
  const row = safeLine({ component: 'mcp', name: 'tool.call', kind: 'perf', props: { tool: 'dia_window_create', phaseMs: { focusGuardBefore: 1 }, ...props } });
  const got = Object.fromEntries(['guardMs', 'guardSource', 'guardSkipped'].filter(key => Object.hasOwn(row.props, key)).map(key => [key, row.props[key]]));
  assert.deepEqual(got, expected);
  assert.doesNotMatch(JSON.stringify(row), /SECRET/);
  // Other tools never carry guard fields.
  const other = safeLine({ component: 'mcp', name: 'tool.call', kind: 'perf', props: { tool: 'dia_window_close', phaseMs: { verify: 1 }, ...props } });
  assert.equal(Object.hasOwn(other.props, 'guardMs'), false);
});

const day = '2026-11-24', now = new Date('2026-11-25T12:00:00Z');
function logDir(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-focus-guard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(new URL('./fixtures/focus-guard.ndjson', import.meta.url), join(dir, `${day}.ndjson`));
  return dir;
}

test('rollup and report count guard reads, sources and skips; old lines stay legacy', async t => {
  const dir = logDir(t);
  const result = await summarizeDay(day, dir, { now, origin: 'live' });
  const create = result.windowPhases.dia_window_create;
  assert.equal(create.outcomes.ok.count, 7); assert.equal(create.outcomes.ok.legacy, 1);
  assert.equal(create.outcomes.failed.count, 1);
  assert.deepEqual(create.focusGuard, {
    reads: {
      before: { count: 5, p50: 30, p95: 300, max: 300, sources: { lsappinfo: 3, jxa: 1, failed: 1 } },
      after: { count: 2, p50: 40, p95: 400, max: 400, sources: { lsappinfo: 1, jxa: 1, failed: 0 } }
    },
    afterRead: { ran: 2, dia_frontmost: 1, before_unavailable: 1, create_failed: 1 },
    legacy: 2
  });
  // The old phase rows still report from lines without guard fields.
  assert.deepEqual(create.outcomes.ok.phases.focusGuardAfter, { count: 6, p50: 0, p95: 652, max: 652 });
  const report = formatReport(result);
  assert.match(report, /Window create phases/);
  assert.match(report, /Focus guard reads \(read only; focusGuardAfter holds only what is left of the after settle\)/);
  assert.match(report, /\nbefore  5  30\.0  300\.0  300\.0  3  1  1\n/);
  assert.match(report, /\nafter  2  40\.0  400\.0  400\.0  1  1  0\n/);
  assert.match(report, /Focus guard after-read: ran 2; skipped dia_frontmost 1, before_unavailable 1, create_failed 1; legacy \(no guard fields\) 2/);
  assert.doesNotMatch(report, /SECRET/);
  const filtered = await summarizeDay(day, dir, { now, origin: 'live', tool: 'dia_window_close' });
  assert.deepEqual(filtered.windowPhases.dia_window_create.focusGuard.afterRead, { ran: 0, dia_frontmost: 0, before_unavailable: 0, create_failed: 0 });
  assert.match(formatReport(filtered), /\nbefore  -  -  -  -  0  0  0\n/);
});

test('a version-41 cache without guard rows rebuilds; an old rollup still formats', async t => {
  const dir = logDir(t);
  const old = await rollupDay(day, dir, { now });
  old.version = 41;
  delete old.windowPhases.dia_window_create.focusGuard;
  assert.match(formatReport(old), /Focus guard reads: not in this rollup/);
  fs.writeFileSync(join(dir, `rollup-${day}.json`), JSON.stringify(old));
  assert.ok(ROLLUP_VERSION >= 43, `rollup ${ROLLUP_VERSION} must stay above the version-41 cache`);
  const rebuilt = (await rollupPending(day, dir, { now }))[0];
  assert.equal(rebuilt.version, ROLLUP_VERSION);
  assert.equal(rebuilt.windowPhases.dia_window_create.focusGuard.afterRead.ran, 2);
});
