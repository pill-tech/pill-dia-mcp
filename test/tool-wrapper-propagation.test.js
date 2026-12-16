import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callTarget, closeDownloadSubscriptions, socketTransport } from '../src/cdp.js';
import { instrumentTools, logContext, safeLine } from '../src/toollog.js';
import { summarizeDay } from '../src/log-rollup.js';

const day = '2026-11-20';
function fixture(t, rows) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-propagation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(join(dir, `${day}.ndjson`), rows.map(row => JSON.stringify({ ...row, ts: row.ts.replace(/^2026-11-19/, day) })).join('\n') + '\n');
  return dir;
}
const recorded = fs.readFileSync(new URL('./fixtures/normalized-target-closed.ndjson', import.meta.url), 'utf8').trim().split('\n').map(JSON.parse);
function assertOnce(result) {
  assert.equal(result.calls.failed, 1);
  assert.deepEqual(result.errorTags.map(row => [row.tag, row.count]), [['navigation_error', 1]]);
  assert.equal(result.errorDetails.length, 1);
  assert.equal(result.errorDetails[0].count, 1);
  assert.equal(result.errorWrappers.length, 1);
  assert.equal(result.errorWrappers[0].tag, 'tab_not_found');
  assert.equal(result.errorWrappers[0].step, 'command');
}

for (const callId of ['normalized-1', 'normalized-2', 'normalized-3']) {
  test(`historical ${callId} target closure is counted once across tag normalization`, async t => {
    const rows = recorded.filter(row => row.ids.callId === callId);
    for (const input of [rows, [...rows].reverse()]) {
      assertOnce(await summarizeDay(day, fixture(t, input)));
    }
  });
}

for (const method of ['Page.getNavigationHistory', 'Page.navigateToHistoryEntry', 'Page.resetNavigationHistory']) for (const outcome of ['close', 'error', 'protocol']) for (const returned of [false, true]) {
  test(`callTarget ${method}/${outcome} propagates one failure (returned=${returned})`, async t => {
    const rows = [], handlers = new Map(), sent = [];
    class Socket extends EventTarget {
      readyState = 1;
      constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
      terminate() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
      send(text) {
        const { id, method: command } = JSON.parse(text); sent.push(command);
        queueMicrotask(() => {
          if (command === method && outcome !== 'protocol') {
            this.dispatchEvent(new Event(outcome));
          } else {
            this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id,
              ...(command === method ? { error: { message: 'Not attached to an active page' } } : { result: {} }) }) }));
          }
        });
      }
    }
    t.mock.method(socketTransport, 'create', () => new Socket());
    t.after(closeDownloadSubscriptions);
    instrumentTools({ tool: (name, _description, _schema, handler) => handlers.set(name, handler) }, {
      write: row => rows.push(safeLine(row, new Date(`${day}T12:00:00Z`)))
    }).tool('dia_page_state', '', {}, async () => {
      try { return await callTarget({ targetId: 'ABCDEF', webSocketDebuggerUrl: 'ws://mock.test/' }, method); }
      catch (error) {
        if (!returned) throw error;
        logContext.getStore().error = error;
        return { isError: true };
      }
    });
    const invoke = () => handlers.get('dia_page_state')({ targetId: 'ABCDEF' });
    if (returned) assert.equal((await invoke()).isError, true);
    else await assert.rejects(invoke(), error => {
      assert.equal(error.errorClass, 'target_closed');
      assert.equal(error.step, 'tab_lookup');
      return true;
    });
    assert.equal(sent.filter(command => command === method).length, 1);
    const failed = rows.filter(row => row.ok === false);
    assert.deepEqual(failed.map(row => [row.name, row.error.tag]), [['cdp.command', 'navigation_error'], ['tool.call', 'tab_not_found']]);
    assertOnce(await summarizeDay(day, fixture(t, rows)));
  });
}

const props = (row, changes) => ({ ...row, props: { ...row.props, ...changes } });
const lower = { ...recorded[0], ts: `${day}T12:00:00Z` }, terminal = { ...recorded[1], ts: `${day}T12:00:02Z` };
const success = { ...lower, ts: `${day}T12:00:01Z`, name: 'profile.lookup', component: 'profiles', ok: true, error: undefined };
const current = props(lower, { errorClass: 'other', step: 'command', cdpMethod: 'Page.getNavigationHistory' });
const normalizationCases = [
  ['historical wait_load to tab_lookup', [props(lower, { step: 'wait_load' }), terminal], 1],
  ['historical terminal includes its matching method', [lower, props(terminal, { cdpMethod: lower.props.cdpMethod })], 1],
  ['different terminal domain class', [lower, props(terminal, { errorClass: 'stale_tab_id' })], 0],
  ['different terminal domain step', [lower, props(terminal, { step: 'navigate' })], 0],
  ['different lower domain class', [props(lower, { errorClass: 'net_dns' }), terminal], 0],
  ['unclassified navigation method lacks closure evidence', [current, terminal], 0],
  ['Page.navigate stays a navigation failure', [props(current, { cdpMethod: 'Page.navigate' }), terminal], 0],
  ['unclassified non-navigation method lacks evidence', [props(current, { cdpMethod: 'Runtime.evaluate' }), terminal], 0],
  ['missing lower method lacks evidence', [props(current, { cdpMethod: undefined }), terminal], 0],
  ['a non-CDP source is not normalized', [{ ...lower, component: 'inventory' }, terminal], 0],
  ['different CDP methods', [lower, props(terminal, { cdpMethod: 'Page.getNavigationHistory' })], 0],
  ['different CDP targets', [{ ...lower, ids: { ...lower.ids, targetId: 'AAA' } }, { ...terminal, ids: { ...terminal.ids, targetId: 'BBB' } }], 0],
  ['different CDP step', [props(lower, { cdpStep: 'ws_open' }), terminal], 0],
  ['different CDP failure class', [props(lower, { cdpFailure: 'refused' }), terminal], 0],
  ['missing terminal CDP metadata', [lower, props(terminal, { cdpStep: undefined, cdpFailure: undefined })], 0],
  ['a different lower tag is not normalized', [{ ...lower, error: { tag: 'operation_failed' } }, terminal], 0],
  ['successful progress blocks normalization', [lower, success, terminal], 0],
  ['successful progress with tied timestamps blocks normalization', [lower, { ...success, ts: lower.ts }, { ...terminal, ts: lower.ts }], 0],
  ['terminal before cause with tied timestamps is not inferred', [{ ...terminal, ts: lower.ts }, lower], 0],
  ['successful CDP retry clears the lower failure', [lower, { ...success, component: 'cdp', name: 'cdp.command' }, terminal], 0],
  ['a later distinct failure blocks matching an older cause', [lower, { ...success, component: 'inventory', name: 'inventory.read', ok: false, error: { tag: 'osascript_timeout' } }, terminal], 0]
];
for (const [name, rows, expected] of normalizationCases) test(`normalization boundary: ${name}`, async t => {
  const result = await summarizeDay(day, fixture(t, rows));
  const failures = rows.filter(row => row.ok === false).length;
  assert.equal(result.errorWrappers.length, expected);
  assert.equal(result.errorTags.reduce((sum, row) => sum + row.count, 0), failures - expected);
  assert.equal(result.errorDetails.reduce((sum, row) => sum + row.count, 0), failures - expected);
});
