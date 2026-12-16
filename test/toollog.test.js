import { test } from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createToolLogger, safeLine, errorTag, logContext, emit, observed, CAP_BYTES, startRollup } from '../src/toollog.js';
import { rollupDay } from '../src/log-rollup.js';

const date = new Date('2026-11-13T00:06:00.000Z');
const event = { component: 'mcp', kind: 'perf', name: 'tool.call', durationMs: 12, ok: true };
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-log-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  return { dir, calls, write: createToolLogger({ dir, now: () => date, rollup: (...args) => calls.push(args), ...options }),
    lines: () => fs.readFileSync(join(dir, '2026-11-13.ndjson'), 'utf8').trim().split('\n').map(JSON.parse) };
}
test('shared format, private modes, scalar allowlist excludes scripts, results, cookies and raw errors', t => {
  const f = fixture(t);
  f.write({ ...event, expression: 'SCRIPT_SECRET', cookies: 'COOKIE_SECRET', result: 'PAGE_TEXT_SECRET',
    ids: { tabId: 'id-script=SCRIPT_SECRET', cookie: 'COOKIE_SECRET' },
    props: { profile: 'Alpha', tool: 'dia_evaluate', expression: 'SCRIPT_SECRET', cookies: 'COOKIE_SECRET', text: 'PAGE_TEXT_SECRET', url: 'https://example.com/?token=SECRET', host: 'example.com', bytes: 42 },
    error: { tag: 'navigation_error', message: 'COOKIE_SECRET SCRIPT_SECRET PAGE_TEXT_SECRET password=SECRET' } });
  const [line] = f.lines(); assert.equal(line.ts, date.toISOString()); assert.equal(line.tool, 'dia');
  assert.deepEqual(line.props, { bytes: 42, tool: 'dia_evaluate', profile: 'Alpha', host: 'example.com' });
  assert.match(line.ids.tabId, /^sha256:/);
  assert.doesNotMatch(JSON.stringify(line), /SCRIPT_SECRET|COOKIE_SECRET|PAGE_TEXT_SECRET|password|\?token/);
  assert.equal(fs.statSync(f.dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(join(f.dir, '2026-11-13.ndjson')).mode & 0o777, 0o600);
  assert.ok(line.error.message.length <= 300);
});
test('retention deletes only expired day files and rollups on first write of a UTC day', t => {
  let time = new Date('2026-11-13T00:00:00Z'); const f = fixture(t, { now: () => time });
  for (const name of ['2026-10-13.ndjson', 'rollup-2026-10-13.json', '2026-10-13.cap', '2026-10-14.ndjson', 'keep.txt']) fs.writeFileSync(join(f.dir,name), '');
  f.write(event); assert.equal(fs.existsSync(join(f.dir,'2026-10-13.ndjson')), false);
  assert.equal(fs.existsSync(join(f.dir,'rollup-2026-10-13.json')), false);
  assert.equal(fs.existsSync(join(f.dir,'2026-10-13.cap')), false);
  assert.equal(fs.existsSync(join(f.dir,'2026-10-14.ndjson')), true); assert.equal(fs.existsSync(join(f.dir,'keep.txt')), true);
  assert.equal(f.calls.length, 0); time = date; f.write(event); f.write(event); assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0][0], '2026-11-12');
  time = new Date('2026-11-14T00:06:00Z'); f.write(event); assert.equal(f.calls[1][0], '2026-11-13');
});
test('50 MB cap drops event/perf, writes one marker across logger instances and keeps errors', t => {
  const f = fixture(t); const file = join(f.dir,'2026-11-13.ndjson');
  fs.writeFileSync(file, ''); fs.truncateSync(file, CAP_BYTES);
  f.write(event); f.write(event);
  createToolLogger({ dir: f.dir, now: () => date, rollup: () => {} })(event);
  f.write({ ...event, kind: 'error', ok: false, error: { tag: 'deadline' } });
  const fd = fs.openSync(file, 'r'), tail = Buffer.alloc(4096);
  const size = fs.readSync(fd, tail, 0, tail.length, CAP_BYTES); fs.closeSync(fd);
  const lines = tail.subarray(0,size).toString().trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines.map(l => l.name), ['log.cap','tool.call']);
  if (process.env.DIA_LOG_SAMPLES) fs.writeFileSync(process.env.DIA_LOG_SAMPLES + '.cap', JSON.stringify(lines[0]) + '\n', { mode: 0o600 });
});
test('all I/O failures, hostile fields and injected sinks are swallowed', async t => {
  for (const op of ['mkdirSync','chmodSync','readdirSync','openSync','fchmodSync','fstatSync','writeSync','closeSync']) {
    const f = fixture(t, { io: { ...fs, [op]: () => { throw new Error('disk'); } } }); assert.doesNotThrow(() => f.write(event));
  }
  assert.equal(errorTag(new Proxy({}, { get: () => { throw Error('getter'); } })), 'operation_failed');
  const f = fixture(t); assert.doesNotThrow(() => f.write(new Proxy({}, { get: () => { throw Error('getter'); } })));
  await logContext.run({ write: () => { throw Error('sink'); } }, async () => {
    assert.doesNotThrow(() => emit('mcp','tool.call',event));
    assert.equal(await observed('mcp','tool.call',async () => 42),42);
    await assert.rejects(observed('mcp','tool.call',async () => { throw Error('original'); }), /original/);
  });
});
test('rollup fixture has name/kind counts, outcome rates, nearest-rank quantiles and safe sample ids', async t => {
  const f = fixture(t);
  for (let durationMs=1; durationMs<=20; durationMs++) f.write({ ...event, durationMs });
  f.write({ ...event, kind:'error', ok:false, durationMs:100, ids:{ callId:'123' }, error:{ tag:'cdp_unreachable', message:'COOKIE_SECRET' } });
  fs.appendFileSync(join(f.dir,'2026-11-13.ndjson'),'broken\n');
  const result = await rollupDay('2026-11-13',f.dir);
  assert.equal(result.total,21); assert.equal(result.invalid,1); assert.equal(result.okRate,20/21);
  assert.equal(result.errorRate,1/21); assert.deepEqual(result.names['tool.call'].durationMs,{ count:21,p50:11,p95:20,max:100 });
  assert.deepEqual(result.errorTags,[{ tag:'cdp_unreachable', count:1, sampleId:'123' }]);
  assert.equal(fs.statSync(join(f.dir,'rollup-2026-11-13.json')).mode & 0o777,0o600);
  assert.doesNotMatch(fs.readFileSync(join(f.dir,'rollup-2026-11-13.json'),'utf8'),/COOKIE_SECRET/);
  await assert.rejects(rollupDay('../invalid',f.dir));
});
test('error taxonomy classifies without including any source error text', () => {
  for (const [text,tag] of [['fetch failed','cdp_unreachable'],['osascript timed out (modal dialog)','osascript_timeout'],['javascript dialog is showing','modal_dialog'],['Navigation failed: net::ERR_ABORTED','navigation_error'],['Unknown Dia tab: 123','tab_not_found'],['dia_evaluate timed out after 90000ms','deadline']]) {
    assert.equal(errorTag(Error(text)),tag); assert.equal(safeLine({ ...event, error:Error(text) },date).error.tag,tag);
  }
});

test('automatic rollup refreshes stale summaries and reuses complete unchanged source', async t => {
  const f = fixture(t);
  fs.writeFileSync(join(f.dir, '2026-11-12.ndjson'), JSON.stringify({ ...event, ts: '2026-11-12T12:00:00Z' }) + '\n');
  const run = async () => {
    const child = startRollup('2026-11-12', f.dir);
    child.ref(); // startRollup unrefs it; keep the test's event loop alive until it exits
    assert.equal(startRollup('2026-11-12', f.dir), child, 'one child per directory at a time');
    assert.equal((await once(child, 'exit'))[0], 0);
    return fs.readFileSync(join(f.dir, 'rollup-2026-11-12.json'), 'utf8');
  };
  const first = await run();
  assert.equal(JSON.parse(first).total, 1);
  assert.equal(await run(), first, 'complete unchanged source does not get rewritten');
  fs.appendFileSync(join(f.dir, '2026-11-12.ndjson'), JSON.stringify({ ...event, ts: '2026-11-12T13:00:00Z' }) + '\n');
  assert.equal(JSON.parse(await run()).total, 2);
});

test('navigation events retain only hosts, known transition types and entry ids through rollup', async t => {
  const f = fixture(t);
  f.write({ component: 'tabs', kind: 'event', name: 'tab.navigated_outside_session', ok: true,
    ids: { tabId: 'abc', targetId: 'def' },
    props: { fromHost: 'example.com', toHost: 'other.example.com', entryId: 42, transitionType: 'typed', from: 'https://example.com/private?secret=SECRET', to: 'SECRET' } });
  f.write({ component: 'tabs', kind: 'event', name: 'tab.navigation_acknowledged', ok: true,
    props: { entryId: 42, fromHost: 'https://example.com/SECRET', toHost: 'bad/SECRET', transitionType: 'SECRET' } });
  const lines = f.lines();
  assert.deepEqual(lines[0].props, { entryId: 42, transitionType: 'typed', fromHost: 'example.com', toHost: 'other.example.com' });
  assert.deepEqual(lines[1].props, { entryId: 42 });
  assert.doesNotMatch(JSON.stringify(lines), /SECRET|https:/);
  const result = await rollupDay('2026-11-13', f.dir);
  assert.equal(result.invalid, 0);
  assert.equal(result.names['tab.navigated_outside_session'].count, 1);
  assert.equal(result.names['tab.navigation_acknowledged'].count, 1);
});

test('kept-window events retain counts and only valid hostnames through rollup', async t => {
  const f = fixture(t);
  f.write({ component: 'windows', kind: 'event', name: 'window.kept_after_outside_navigation', ok: true,
    ids: { windowId: 'abc' }, props: { tabCount: 3,
      toHosts: ['Example.com', 'other.example.com', 'https://example.com/SECRET', 'bad/SECRET', 'user@host.test', 42, null],
      url: 'https://example.com/SECRET', text: 'SECRET' } });
  const [line] = f.lines();
  assert.deepEqual(line.props, { tabCount: 3, toHosts: ['example.com', 'other.example.com'] });
  assert.doesNotMatch(JSON.stringify(line), /SECRET|https:/);
  const result = await rollupDay('2026-11-13', f.dir);
  assert.equal(result.invalid, 0);
  assert.equal(result.names['window.kept_after_outside_navigation'].count, 1);
});
