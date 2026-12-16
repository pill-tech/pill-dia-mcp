import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as cdp from '../src/cdp.js';
import { createMappedTab, TabNavigationError } from '../src/tabs.js';
import { createFailureHold, createToolLogger, emit, instrumentTools, logContext, recordNavigationOutcome, safeLine } from '../src/toollog.js';
import { summarizeDay } from '../src/log-rollup.js';
import { formatReport } from '../src/log-report.js';

const date = new Date('2026-11-29T10:00:00Z');
const secret = 'PRIVATE_TOKEN_87';
const landing = `https://www.example.test/landing?token=${secret}#${secret}`;

// historyReplies: per Page.getNavigationHistory request, 'close' drops the page
// socket before answering (what Dia does to the pre-navigation session),
// 'protocol' answers a CDP error, anything else answers the history.
function mockSockets(t, historyReplies) {
  const replies = [...historyReplies];
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new Event('close')); }
    terminate() { this.close(); }
    send(text) {
      const { id, method } = JSON.parse(text);
      if (method === 'Page.getNavigationHistory') {
        const reply = replies.length > 1 ? replies.shift() : replies[0];
        if (reply === 'close') { queueMicrotask(() => this.close()); return; }
        if (reply === 'protocol') { queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, error: { message: 'Internal error' } }) }))); return; }
        const result = { currentIndex: 1, entries: [{ id: 1, url: 'about:blank', transitionType: 'typed' }, { id: 2, url: landing, transitionType: 'typed' }] };
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) })));
        return;
      }
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result: {} }) })));
    }
  }
  t.mock.method(cdp.socketTransport, 'create', () => new Socket());
  t.after(() => cdp.closeDownloadSubscriptions());
}

// The real create path: the profile tab's seed target, navigate stubbed, the
// baseline read through callTarget over the mocked page sockets.
async function createThroughTool(t, historyReplies, { attempts = 20, tool = 'dia_window_create', requested = 'https://example.test/', owner } = {}) {
  mockSockets(t, historyReplies);
  const lines = [], handlers = new Map();
  instrumentTools({ tool: (name, _d, _s, handler) => handlers.set(name, handler) }, { write: row => lines.push(safeLine(row, date)), owner })
    .tool(tool, '', {}, async () => {
      let seed;
      const tab = await createMappedTab('Alpha', requested, {
        create: async (_profile, url) => { seed = url; return { tabId: 'T1' }; },
        targets: async () => [{ type: 'page', targetId: 'TARGET1', url: seed, webSocketDebuggerUrl: 'ws://mock.test/page/TARGET1' }],
        navigate: async () => ({}), wait: async () => {}, bindings: new Map(), attempts
      });
      return { content: [{ type: 'text', text: tab.tabId }] };
    });
  let error;
  try { await handlers.get(tool)({}); } catch (failure) { error = failure; }
  return { lines, error, toolCall: lines.find(line => line.name === 'tool.call') };
}

test('a baseline read that hits a just-closed page socket and then succeeds logs one recovered event, no error line', async t => {
  const { lines, error, toolCall } = await createThroughTool(t, ['close', 'ok']);
  assert.equal(error, undefined);
  assert.deepEqual(lines.filter(line => line.kind === 'error'), []);
  const recovered = lines.filter(line => line.name === 'tab.navigation_baseline');
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].kind, 'event');
  assert.equal(recovered[0].ok, true);
  assert.deepEqual(recovered[0].props.recovered, true);
  assert.equal(recovered[0].props.outcome, 'recovered');
  assert.equal(recovered[0].props.attempts, 2);
  assert.equal(recovered[0].props.count, 1);
  assert.equal(recovered[0].props.cdpMethod, 'Page.getNavigationHistory');
  assert.equal(recovered[0].props.causeErrorClass, 'target_closed');
  assert.equal(recovered[0].props.tool, 'dia_window_create');
  assert.equal(recovered[0].ids.callId, toolCall.ids.callId);
  assert.equal(toolCall.ok, true);
  assert.equal(toolCall.props.finalHost, 'www.example.test');
  assert.equal(toolCall.props.urlMatchesRequested, false);
  assert.ok(!JSON.stringify(lines).includes(secret));
});

test('over the shared HTTP bridge the recovered create logs the URL match and no host', async t => {
  const owner = { pid: process.pid, sessionId: 'dia87-http', daemonStartedAt: 'dia87-test' };
  const { lines, error, toolCall } = await createThroughTool(t, ['close', 'ok'], { owner });
  assert.equal(error, undefined);
  assert.deepEqual(lines.filter(line => line.kind === 'error'), []);
  assert.equal(lines.filter(line => line.name === 'tab.navigation_baseline' && line.ids.transport === 'http').length, 1);
  assert.equal(toolCall.ids.transport, 'http');
  assert.equal(toolCall.props.urlMatchesRequested, false);
  assert.equal(toolCall.props.finalHost, undefined);
  assert.ok(!JSON.stringify(lines).includes('example.test'));
});

test('a first-read baseline logs no recovered event and records an exact URL match', async t => {
  const { lines, toolCall } = await createThroughTool(t, ['ok'], { requested: `https://www.example.test/landing?token=${secret}` });
  assert.deepEqual(lines.filter(line => line.kind === 'error' || line.name === 'tab.navigation_baseline'), []);
  assert.equal(toolCall.props.finalHost, 'www.example.test');
  // Fragments do not count; the query string has to match.
  assert.equal(toolCall.props.urlMatchesRequested, true);
  assert.ok(!JSON.stringify(lines).includes(secret));
});

test('a baseline that never lands writes every held failure line unchanged and fails the call', async t => {
  const { lines, error, toolCall } = await createThroughTool(t, ['close'], { attempts: 3 });
  assert.ok(error instanceof TabNavigationError);
  const failures = lines.filter(line => line.name === 'cdp.command' && line.kind === 'error');
  assert.equal(failures.length, 3);
  for (const line of failures) {
    assert.equal(line.props.errorClass, 'target_closed');
    assert.equal(line.props.cdpMethod, 'Page.getNavigationHistory');
    assert.equal(line.error.tag, 'navigation_error');
    assert.equal(line.ids.callId, toolCall.ids.callId);
  }
  assert.deepEqual(lines.filter(line => line.name === 'tab.navigation_baseline'), []);
  assert.equal(toolCall.ok, false);
  assert.equal(toolCall.props.finalHost, undefined);
  assert.equal(toolCall.props.errorClass, 'navigation_failed');
  assert.equal(toolCall.props.step, 'wait_load');
});

test('other baseline read failures are not held: they log at once even when a retry succeeds', async t => {
  const { lines, error } = await createThroughTool(t, ['protocol', 'ok'], { tool: 'dia_tab_create' });
  assert.equal(error, undefined);
  const failures = lines.filter(line => line.kind === 'error');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].name, 'cdp.command');
  assert.notEqual(failures[0].props.errorClass, 'target_closed');
  assert.deepEqual(lines.filter(line => line.name === 'tab.navigation_baseline'), []);
});

test('a failure hold keeps the lines it accepts exactly as emitted and passes the rest through', async () => {
  const lines = [];
  const hold = createFailureHold(line => line.props?.errorClass === 'target_closed');
  await logContext.run({ write: row => lines.push(row), callId: 'C1', ids: { targetId: 'T-held' } }, async () => {
    await hold.run(async () => {
      emit('cdp', 'cdp.command', { ok: false, props: { errorClass: 'target_closed', cdpMethod: 'Page.getNavigationHistory' } });
      emit('cdp', 'cdp.command', { ok: false, props: { errorClass: 'navigation_failed' } });
      emit('cdp', 'cdp.command', { ok: true, props: { errorClass: 'target_closed' } });
    });
    assert.deepEqual(lines.map(line => [line.ok, line.props.errorClass]), [[false, 'navigation_failed'], [true, 'target_closed']]);
    // Emitted after the hold: its context ids must not leak into the held line.
    logContext.getStore().ids = { targetId: 'T-later' };
    assert.equal(hold.lines.length, 1);
    hold.flush();
  });
  assert.equal(lines.length, 3);
  assert.equal(lines[2].props.errorClass, 'target_closed');
  assert.equal(lines[2].ids.targetId, 'T-held');
  assert.equal(lines[2].ids.callId, 'C1');
  assert.ok(lines[2].heldAt instanceof Date);
  assert.equal(lines[2].kind, 'error');
  assert.equal(hold.lines.length, 0);
  assert.equal(hold.drop(), 0);
});

test('HTTP-transport lines keep the URL match but drop finalHost, like every other host field', () => {
  const props = { tool: 'dia_window_create', finalHost: 'private.test', urlMatchesRequested: true, host: 'private.test' };
  const http = safeLine({ component: 'mcp', kind: 'perf', name: 'tool.call', ok: true, ids: { transport: 'http' }, props }, date);
  assert.equal(http.props.urlMatchesRequested, true);
  assert.ok(!JSON.stringify(http).includes('private.test'));
  const stdio = safeLine({ component: 'mcp', kind: 'perf', name: 'tool.call', ok: true, props }, date);
  assert.equal(stdio.props.finalHost, 'private.test');
});

test('recordNavigationOutcome keeps the host only, outside any tool call too', () => {
  recordNavigationOutcome('https://a.example.test/', landing);
  const context = {};
  logContext.run(context, () => recordNavigationOutcome('https://www.example.test/landing', `https://www.example.test/landing#${secret}`));
  assert.deepEqual(context.navigationOutcome, { finalHost: 'www.example.test', urlMatchesRequested: true });
  logContext.run(context, () => recordNavigationOutcome('https://example.test/', 'about:blank'));
  assert.equal(safeLine({ component: 'mcp', kind: 'perf', name: 'tool.call', ok: true, props: { tool: 'dia_window_create', ...context.navigationOutcome } }, date).props.finalHost, undefined);
});

const day = '2026-11-28', now = new Date('2026-11-29T00:06:00Z');
const row = (ts, name, fields = {}) => ({ ts: `${day}T${ts}Z`, tool: 'dia', component: name === 'tool.call' ? 'mcp' : name.startsWith('cdp.') ? 'cdp' : 'tabs', name,
  kind: fields.ok === false ? 'error' : 'perf', ok: true, ...fields, ids: { pid: '952', build: '08fd3558', origin: 'live', ...fields.ids } });
const legacyLine = (ts, callId, tool) => row(ts, 'cdp.command', { ok: false, kind: 'error', ids: { callId, targetId: 'B448A2DF' },
  props: { cdpStep: 'command', cdpFailure: 'other', errorClass: 'target_closed', step: 'navigate', cdpMethod: 'Page.getNavigationHistory', tool, profile: 'Alpha' },
  error: { tag: 'navigation_error', message: 'Navigation failed' } });
const call = (ts, callId, tool, ok = true, extra = {}) => row(ts, 'tool.call', { ok, kind: ok ? 'perf' : 'error', durationMs: 3000, ids: { callId },
  props: { tool, profile: 'Alpha', ...extra }, ...(ok ? {} : { error: { tag: 'navigation_error', message: 'Navigation failed' } }) });

test('report: recovered baseline errors get their own line; real failures stay in the error tables', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-baseline-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rows = [
    // Legacy (pre-#87) recovered: the create returned OK.
    legacyLine('12:13:26.738', 'aa01', 'dia_window_create'), call('12:13:27.169', 'aa01', 'dia_window_create'),
    legacyLine('12:20:00.000', 'aa02', 'dia_tab_create'), call('12:20:01.000', 'aa02', 'dia_tab_create'),
    // New shape: one event, no error line.
    row('18:21:10.700', 'tab.navigation_baseline', { kind: 'event', ids: { callId: 'bb01', targetId: '507C' },
      props: { recovered: true, outcome: 'recovered', attempts: 2, count: 1, cdpMethod: 'Page.getNavigationHistory', causeErrorClass: 'target_closed', tool: 'dia_window_create', profile: 'Alpha' } }),
    call('18:21:11.044', 'bb01', 'dia_window_create', true, { finalHost: 'www.example.test', urlMatchesRequested: false }),
    // Real failure: every baseline read failed and so did the create.
    legacyLine('07:29:10.570', 'cc01', 'dia_window_create'), legacyLine('07:29:10.700', 'cc01', 'dia_window_create'),
    call('07:29:32.600', 'cc01', 'dia_window_create', false, { errorClass: 'navigation_failed', step: 'wait_load' }),
    // Same shape outside a create path: not provably recovered, stays a failure.
    legacyLine('09:00:00.000', 'dd01', 'dia_evaluate'), call('09:00:01.000', 'dd01', 'dia_evaluate'),
    // Same callId from another writer: the OK call belongs to a different process.
    legacyLine('10:00:00.000', 'aa01', 'dia_window_create')
  ];
  rows.at(-1).ids.pid = '67996';
  fs.writeFileSync(join(dir, `${day}.ndjson`), rows.map(value => JSON.stringify(value)).join('\n') + '\n');
  const result = await summarizeDay(day, dir, { now, origin: 'live' });
  assert.deepEqual(result.recoveredErrors.map(({ sampleId, ...entry }) => entry), [
    { name: 'cdp.command', source: 'legacy', tool: 'dia_tab_create', cdpMethod: 'Page.getNavigationHistory', causeErrorClass: 'target_closed', lines: 1, calls: 1 },
    { name: 'cdp.command', source: 'legacy', tool: 'dia_window_create', cdpMethod: 'Page.getNavigationHistory', causeErrorClass: 'target_closed', lines: 1, calls: 1 },
    { name: 'tab.navigation_baseline', source: 'event', tool: 'dia_window_create', cdpMethod: 'Page.getNavigationHistory', causeErrorClass: 'target_closed', lines: 1, calls: 1 }
  ]);
  // Inner lines: fatal x2 + evaluate + other writer = 4; plus the fatal call's own
  // tool.call line, which does not correlate (navigation_failed vs target_closed).
  assert.equal(result.errorTags.find(tag => tag.tag === 'navigation_error').count, 5);
  assert.deepEqual(result.errorDetails.map(detail => [detail.errorClass, detail.step, detail.tag, detail.count]),
    [['other', 'command', 'navigation_error', 4], ['navigation_failed', 'wait_load', 'navigation_error', 1]]);
  const text = formatReport(result);
  assert.match(text, /Recovered internal errors \(the step retried/);
  assert.match(text, /tab\.navigation_baseline {2}event {2}dia_window_create {2}Page\.getNavigationHistory {2}target_closed {2}1 {2}1 {2}bb01/);
  assert.match(text, /cdp\.command {2}legacy {2}dia_window_create {2}Page\.getNavigationHistory {2}target_closed {2}1 {2}1 {2}aa01/);
  assert.match(text, /Recovered internal errors total: 3 lines in 3 calls/);
  assert.match(text, /Error tags[^\n]*\nnavigation_error {2}5 /);
});

test('the logger writes a flushed held line at the time it was held, in that day\'s file', t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-held-ts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const held = new Date('2026-11-28T23:59:59.900Z'), later = new Date('2026-11-29T00:00:02.000Z');
  const write = createToolLogger({ dir, now: () => later, rollup: () => null, schedule: () => null });
  t.after(() => write.close());
  write({ component: 'cdp', kind: 'error', name: 'cdp.command', ok: false, heldAt: held,
    props: { errorClass: 'target_closed', cdpMethod: 'Page.getNavigationHistory' }, error: { tag: 'navigation_error' } });
  const [line] = fs.readFileSync(join(dir, '2026-11-28.ndjson'), 'utf8').trim().split('\n').map(text => JSON.parse(text));
  assert.equal(line.ts, held.toISOString());
  assert.equal(line.error.tag, 'navigation_error');
  assert.equal(Object.hasOwn(line, 'heldAt'), false);
  assert.equal(fs.existsSync(join(dir, '2026-11-29.ndjson')), false);
});
