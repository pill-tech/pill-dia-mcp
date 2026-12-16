import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { summarizeDay } from '../src/log-rollup.js';
import { formatReport } from '../src/log-report.js';
import { componentFailureMetadata } from '../src/log-failures.js';
import { observed, logContext, safeLine, instrumentTools } from '../src/toollog.js';
import { logInventory } from '../src/inventory-context.js';
import { openSocket } from '../src/cdp.js';

const recorded = fs.readFileSync(new URL('./fixtures/non-sweep-failures.ndjson', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse);
function fixture(t, rows) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-nonsweep-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(join(dir, '2026-11-20.ndjson'), rows.map(row => JSON.stringify({ ...row, ts: row.ts ? row.ts.replace(/^2026-11-19/, '2026-11-20') : '2026-11-20T12:00:00Z' })).join('\n') + '\n');
  return dir;
}
const summary = dir => summarizeDay('2026-11-20', dir);
for (const [name, step] of [['cdp.command', 'command'], ['cdp.connect', 'ws_open'], ['osascript.call', 'bulk_read'], ['inventory.read', 'bulk_read'], ['tool.call', 'dia_page_state']]) {
  test(`historical ${name} operation_failed retains its source class and step`, async t => {
    const line = recorded.find(row => row.name === name && (name !== 'tool.call' || row.props.tool === 'dia_page_state'));
    const result = await summary(fixture(t, [line]));
    assert.equal(result.errorDetails[0].errorClass, 'other');
    assert.equal(result.errorDetails[0].step, step);
    assert.equal(result.errorDetails[0].count, 1);
    assert.equal(result.errorDetails[0].sampleTool, line.props?.tool || null);
  });
}

test('a tool.call wrapper is shown with its cause but counted once regardless of input order', async t => {
  for (const rows of [recorded.slice(0, 2), recorded.slice(0, 2).reverse()]) {
    const result = await summary(fixture(t, rows));
    assert.equal(result.errorTags[0].count, 1);
    assert.equal(result.errorDetails.length, 1);
    assert.equal(result.errorDetails[0].count, 1);
    assert.equal(result.errorWrappers.length, 1);
    assert.deepEqual([result.errorWrappers[0].errorClass, result.errorWrappers[0].step, result.errorWrappers[0].causeErrorClass], ['other', 'command', 'other']);
    assert.match(formatReport(result), /other  command  other  dia_cdp  sha256:/);
    assert.equal(result.calls.failed, 1);
  }
});

const recoveredCalls = fs.readFileSync(new URL('./fixtures/recovered-page-state.ndjson', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse);
for (const callId of ['recovered-1', 'recovered-2']) {
  test(`historical ${callId} keeps its terminal failure after stale recovery and successful lookups`, async t => {
    const rows = recoveredCalls.filter(row => row.ids.callId === callId);
    for (const input of [rows, [...rows].reverse()]) {
      const result = await summary(fixture(t, input));
      assert.equal(result.calls.failed, 1);
      assert.deepEqual(Object.fromEntries(result.errorTags.map(row => [row.tag, row.count])), { osascript_timeout: 2, operation_failed: 1 });
      assert.equal(result.errorDetails.find(row => row.errorClass === 'other' && row.step === 'dia_page_state').count, 1);
      assert.equal(result.errorDetails.reduce((sum, row) => sum + row.count, 0), 3);
      assert.equal(result.errorWrappers.length, 0);
    }
  });
}

const timed = (row, second) => ({ ...row, ts: `2026-11-20T12:00:${String(second).padStart(2, '0')}.000Z` });
const inner = timed(recorded[0], 1), wrapper = timed(recorded[1], 4);
const recovery = { ...inner, component: 'inventory', name: 'inventory.recovery', kind: 'event', ok: true, error: undefined,
  props: { ...inner.props, recovered: true, recovery: 'stale' } };
const success = { ...inner, kind: 'perf', ok: true, error: undefined };
const scriptError = { ...inner, component: 'inventory', name: 'inventory.read', props: { tool: 'dia_page_state', errorClass: 'other', step: 'bulk_read' } };
const genericWrapper = { ...wrapper, props: { tool: 'dia_page_state' } };
const knownInner = { ...inner, props: { tool: 'dia_cdp', cdpStep: 'command', cdpFailure: 'reset' } };
const knownWrapper = { ...wrapper, props: { ...knownInner.props } };
const correlationCases = [
  ['a generic immediate wrapper', [inner, genericWrapper], 1, 'command'],
  ['an emitted fallback step describes the tool, not a conflicting cause', [scriptError, { ...genericWrapper, props: { ...genericWrapper.props, errorClass: 'other', step: 'dia_page_state' } }], 1, 'bulk_read'],
  ['different propagated tags', [inner, { ...wrapper, error: { tag: 'deadline' } }], 0],
  ['different propagated classes', [knownInner, { ...knownWrapper, props: { ...knownWrapper.props, cdpFailure: 'refused' } }], 0],
  ['different propagated steps', [inner, { ...wrapper, props: { ...wrapper.props, cdpStep: 'ws_open' } }], 0],
  ['different propagated methods', [inner, { ...wrapper, props: { ...wrapper.props, cdpMethod: 'Runtime.evaluate' } }], 0],
  ['successful retry of the failed operation', [inner, timed(success, 2), wrapper], 0],
  ['inventory recovery even with the same terminal tag', [scriptError, timed(recovery, 2), genericWrapper], 0],
  ['successful fresh inventory read', [scriptError, timed({ ...success, component: 'inventory', name: 'inventory.read' }, 2), genericWrapper], 0],
  ['successful progress without cause metadata', [inner, timed({ ...success, name: 'profile.lookup', component: 'profiles' }, 2), genericWrapper], 0],
  ['successful diagnostics with an explicitly propagated cause', [knownInner, timed({ ...success, name: 'profile.lookup', component: 'profiles' }, 2), knownWrapper], 1, 'command'],
  ['a later error cannot cause an earlier terminal failure', [timed(inner, 5), wrapper], 0],
  ['latest matching cause rather than the first failed attempt', [inner, timed({ ...inner, props: { ...inner.props, cdpStep: 'target_list' } }, 3), genericWrapper], 1, 'target_list'],
  ['an intervening distinct failure prevents a tag-only match to an older attempt', [inner, timed({ ...inner, error: { tag: 'deadline' } }, 3), genericWrapper], 0],
  ['an intervening failure with a conflicting step prevents matching an older attempt', [inner, timed({ ...inner, props: { ...inner.props, cdpStep: 'target_list' } }, 3), wrapper], 0],
  ['a new failure after recovery can still propagate', [scriptError, timed(recovery, 2), timed(knownInner, 3), knownWrapper], 1, 'command']
];
for (const [name, rows, wrappers, causeStep] of correlationCases) {
  test(`wrapper correlation: ${name}`, async t => {
    const result = await summary(fixture(t, rows));
    const failures = rows.filter(row => row.ok === false).length;
    assert.equal(result.errorWrappers.length, wrappers);
    assert.equal(result.errorTags.reduce((sum, row) => sum + row.count, 0), failures - wrappers);
    assert.equal(result.errorDetails.reduce((sum, row) => sum + row.count, 0), failures - wrappers);
    if (wrappers) assert.equal(result.errorWrappers[0].step, causeStep);
  });
}

for (const returned of [false, true]) test(`the terminal emitter uses the actual error after recovery (returned=${returned})`, async () => {
  const rows = [], handlers = new Map();
  instrumentTools({ tool: (name, _description, _schema, handler) => handlers.set(name, handler) }, { write: row => rows.push(safeLine(row)) })
    .tool('dia_page_state', '', {}, async () => {
      try {
        await observed('inventory', 'inventory.read', async () => {
          throw Object.assign(Error('osascript timed out'), { errorClass: 'apple_event_timeout', step: 'bulk_read' });
        });
      } catch {}
      logInventory({ recovered: true, event: 'timeout', recovery: 'stale' });
      await observed('profiles', 'profile.lookup', async () => ({}));
      const error = new TypeError('private terminal error');
      if (!returned) throw error;
      logContext.getStore().error = error;
      return { isError: true };
    });
  if (returned) assert.equal((await handlers.get('dia_page_state')({})).isError, true);
  else await assert.rejects(handlers.get('dia_page_state')({}));
  const terminal = rows.at(-1);
  assert.equal(terminal.props.errorClass, 'other');
  assert.equal(terminal.props.step, 'dia_page_state');
  assert.equal(terminal.props.causeErrorClass, 'other');
  assert.equal(terminal.props.errorName, 'TypeError');
  assert.doesNotMatch(JSON.stringify(terminal), /apple_event_timeout|private terminal error/);
});

test('writer identity, missing call ids and filtered causes cannot hide unrelated wrappers', async t => {
  const [inner, wrapper] = recorded;
  for (const ids of [{ pid: '999' }, { build: 'abcdef09' }, { origin: 'dev' }, { callId: undefined }]) {
    const result = await summary(fixture(t, [inner, { ...wrapper, ids: { ...wrapper.ids, ...ids } }]));
    assert.equal(result.errorWrappers.length, 0);
  }
  const dir = fixture(t, [inner, { ...wrapper, props: { ...wrapper.props, tool: 'dia_page_state' } }]);
  const result = await summarizeDay('2026-11-20', dir, { tool: 'dia_page_state' });
  assert.equal(result.errorTags[0].count, 1);
  assert.equal(result.errorWrappers.length, 0);
});

test('an unclassified component remains visible as unknown, without broad source guesses', () => {
  assert.equal(componentFailureMetadata({ name: 'resource.sample', component: 'cdp', ok: false }), null);
});

test('generic emitters and wrappers record step, class, cause and safe raw error identity', async () => {
  const rows = [], handlers = new Map();
  instrumentTools({ tool: (name, _description, _schema, handler) => handlers.set(name, handler) }, { write: row => rows.push(safeLine(row)) })
    .tool('dia_page_state', '', {}, () => observed('inventory', 'inventory.read', async () => { throw Object.assign(new TypeError('private page data'), { code: 'ECONNRESET' }); }));
  await assert.rejects(handlers.get('dia_page_state')({}));
  for (const row of rows) {
    assert.equal(row.props.errorClass, 'other'); assert.ok(row.props.step);
    assert.equal(row.props.errorName, 'TypeError'); assert.equal(row.props.errorCode, 'ECONNRESET');
    assert.doesNotMatch(JSON.stringify(row), /private page data/);
  }
  assert.equal(rows.at(-1).props.causeErrorClass, 'other');
  const bad = safeLine({ ...rows[0], props: { errorName: 'PRIVATE', errorCode: 'PRIVATE', causeErrorClass: 'PRIVATE' } });
  assert.doesNotMatch(JSON.stringify(bad), /PRIVATE/);
});

test('a socket failure without diagnosis still logs ws_open and a classified cause', async () => {
  const rows = [];
  await logContext.run({ write: row => rows.push(safeLine(row)) }, () => assert.rejects(openSocket(null, 'fixture', 100, { diagnoseFailure: false })));
  assert.equal(rows[0].props.step, 'ws_open');
  assert.equal(rows[0].props.errorClass, 'no_ws_url');
});

test('historical recovery=retry identifies read_inventory; an operation-less timeout stays unknown', async t => {
  const rows = fs.readFileSync(new URL('./fixtures/inventory-timeout-recovery.ndjson', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse);
  const result = await summary(fixture(t, rows));
  assert.equal(result.errorDetails.find(row => row.step === 'read_inventory').count, 2);
  assert.equal(result.errorDetails.find(row => row.step === 'unknown').count, 1);
  assert.ok(result.errorDetails.every(row => row.errorClass === 'inventory_timeout'));
});

test('native inventory retry failures retain their actual step in recovery events', async () => {
  const { createInventoryReader } = await import('../src/inventory.js');
  const rows = [];
  const read = createInventoryReader({ file: null, wait: async () => {}, read: async () => {
    throw Object.assign(Error('osascript timed out'), { step: 'bulk_read', errorClass: 'apple_event_timeout' });
  } });
  await logContext.run({ write: row => rows.push(safeLine(row)) }, () => assert.rejects(read({ retry: true })));
  const recoveries = rows.filter(row => row.name === 'inventory.recovery');
  assert.equal(recoveries.length, 2);
  for (const row of recoveries) {
    assert.equal(row.props.step, 'bulk_read');
    assert.equal(row.props.errorClass, 'apple_event_timeout');
    assert.equal(row.props.causeErrorClass, 'apple_event_timeout');
  }
});
