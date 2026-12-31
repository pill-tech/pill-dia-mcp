import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridge } from '../src/server.js';
import { runOsascript } from '../src/dia.js';
import * as cdp from '../src/cdp.js';
import { createMappedTab, TabNavigationError } from '../src/tabs.js';
import { createTabHistory, navigationMetadata } from '../src/error-metadata.js';
import { createToolLogger, logContext, safeLine } from '../src/toollog.js';
import { logReport } from '../src/log-report.js';
import { rollupDay, rollupPending, ROLLUP_VERSION } from '../src/log-rollup.js';
import { writeFileSync } from 'node:fs';
import { maskReply } from './mask-fixture.js';

const secret = 'PRIVATE_SCRIPT_PAGE_COOKIE';
const date = new Date('2026-11-15T00:01:00Z');
const url = `https://user:password@example.com/private/${secret}?token=${secret}#${secret}`;
const navCases = [
  ['net::ERR_NAME_NOT_RESOLVED', 'net_dns'],
  ['net::ERR_NAME_RESOLUTION_FAILED', 'net_dns'],
  ['net::ERR_CONNECTION_REFUSED', 'net_connection'],
  ['net::ERR_INTERNET_DISCONNECTED', 'net_connection'],
  ['net::ERR_ADDRESS_UNREACHABLE', 'net_connection'],
  ['net::ERR_CERT_AUTHORITY_INVALID', 'net_certificate'],
  ['net::ERR_SSL_PROTOCOL_ERROR', 'net_certificate'],
  ['net::ERR_TIMED_OUT', 'net_timeout'],
  ['net::ERR_CONNECTION_TIMED_OUT', 'net_timeout'],
  ['net::ERR_ABORTED', 'net_aborted'],
  ['net::ERR_INVALID_URL', 'invalid_url'],
  ['Cannot navigate to invalid URL', 'invalid_url', { protocolError: true }],
  ['net::ERR_UNRECOGNIZED_PRIVATE', 'net_other'],
  ['Navigation failed', 'navigation_failed'],
  ['Target closed', 'target_closed', { protocolError: true }],
  ['Session closed', 'target_closed'],
  ['Not attached to an active page', 'target_closed'],
  ['net::ERR_ABORTED', 'download_navigation', { isDownload: true }]
];

for (const [message, errorClass, extra] of navCases) test(`Page.navigate class ${message} -> ${errorClass}${extra?.isDownload ? ' (download)' : extra?.protocolError ? ' (protocol error)' : ''}`, async t => {
  const lines = [];
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    terminate() { this.close(); }
    send(text) {
      const { id, method } = JSON.parse(text);
      const result = method === 'Page.navigate' ? { errorText: `${message} ${url} ${secret}`, ...extra } : {};
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, ...(method === 'Page.navigate' && extra?.protocolError ? { error: { message: `${message} ${url} ${secret}` } } : { result }) }) })));
    }
  }
  t.mock.method(cdp.socketTransport, 'create', () => new Socket());
  t.after(() => cdp.closeDownloadSubscriptions());
  await logContext.run({ write: value => lines.push(safeLine(value, date)) }, async () => {
    await assert.rejects(cdp.callTarget({ targetId: 'abc', webSocketDebuggerUrl: 'ws://mock.test' }, 'Page.navigate', { url }), error => {
      assert.equal(error.errorClass, errorClass);
      assert.equal(error.step, 'navigate');
      return true;
    });
  });
  const line = lines.find(line => line.name === 'tab.navigate');
  assert.equal(line.ok, false);
  assert.equal(line.props.errorClass, errorClass);
  assert.equal(line.props.step, 'navigate');
  assert.equal(line.error.tag, 'navigation_error');
  assert.equal(line.props.host, 'example.com');
  assert.doesNotMatch(JSON.stringify(lines), /PRIVATE|password|user:|https:|token=|private\//);
});

for (const [age, tabAgeBucket] of [[0, 'lt_1m'], [59_999, 'lt_1m'], [60_000, '1m_1h'], [3_599_999, '1m_1h'], [3_600_000, '1h_1d'], [86_399_999, '1h_1d'], [86_400_000, 'ge_1d']]) test(`tab age ${age} -> ${tabAgeBucket}`, () => {
  let now = 100;
  const history = createTabHistory({ now: () => now });
  history.record('abc'); now += age; history.record('abc');
  assert.deepEqual(history.details('abc'), { errorClass: 'stale_tab_id', tabSeen: true, tabAgeBucket });
  assert.deepEqual(history.details('def'), { errorClass: 'unknown_tab_id', tabSeen: false, tabAgeBucket: 'never_seen' });
  assert.equal(createTabHistory().details('abc').tabSeen, false, 'a fresh bridge has no shared history');
});

const inventory = () => [{ id: '100', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: '101', url: 'https://one.test/' }, { id: '102', url: 'https://two.test/' }] }] }];
const targets = () => [
  { targetId: 'abc', type: 'page', browserContextId: 'def', url: 'https://one.test/' },
  { targetId: 'abd', type: 'page', browserContextId: 'def', url: 'https://two.test/' }
];
function bridgeFixture(cdpOverrides = {}) {
  const handlers = new Map(), lines = [], bindings = new Map();
  const state = { inventory: inventory(), targets: targets(), nativeFails: true };
  createBridge({ logger: value => lines.push(safeLine(value, date)), server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    readInventory: async () => ({ inventory: state.inventory }), tabs: { tabBindings: bindings },
    windows: { readRegistry: () => [] },
    cdp: { getBrowserTargets: async () => state.targets, evaluateTarget: async () => ({ result: { value: {} } }), callTarget: async () => ({}), ...cdpOverrides },
    dia: { focusDiaTab: async () => { throw Object.assign(new Error(`Unknown Dia tab: ${secret}`), { step: 'bulk_read', errorClass: 'other' }); }, executeDiaJavascript: async () => { if (state.nativeFails) throw new Error(`Unknown Dia tab: ${secret}`); return { profileName: 'Alpha' }; } }
  });
  return { handlers, lines, bindings, state };
}

for (const kind of ['unknown_tab_id', 'stale_tab_id', 'target_closed', 'tab_replaced']) test(`bridge lookup logs ${kind} after pruning`, async () => {
  const f = bridgeFixture();
  if (kind !== 'unknown_tab_id') {
    f.bindings.set('101', { profileName: 'Alpha', targetId: 'abc', browserContextId: 'def' });
    await f.handlers.get('dia_page_state')({ profileName: 'Alpha', tabId: '101' });
    f.state.targets = f.state.targets.filter(target => target.targetId !== 'abc');
    if (kind === 'stale_tab_id') f.state.inventory[0].profiles[0].tabs.shift();
    if (kind === 'tab_replaced') f.state.inventory[0].profiles[0].name = 'Charlie';
  }
  const result = await f.handlers.get('dia_page_state')({ profileName: kind === 'tab_replaced' ? 'Charlie' : 'Alpha', tabId: kind === 'unknown_tab_id' ? secret : '101' });
  assert.equal(result.isError, true);
  const failed = f.lines.filter(line => line.ok === false && ['profile.lookup', 'tool.call'].includes(line.name));
  assert.equal(failed.length, 2);
  for (const line of failed) {
    assert.equal(line.error.tag, 'tab_not_found');
    assert.equal(line.props.errorClass, kind);
    assert.equal(line.props.step, 'tab_lookup');
    assert.equal(line.props.tabSeen, kind !== 'unknown_tab_id');
    assert.equal(line.props.tabAgeBucket, kind === 'unknown_tab_id' ? 'never_seen' : 'lt_1m');
  }
  assert.doesNotMatch(JSON.stringify(f.lines), /PRIVATE|https:/);
});

test('target-only unknown target gets a class and lookup step without inventing tab history', async () => {
  const f = bridgeFixture();
  const result = await f.handlers.get('dia_page_state')({ profileName: 'Alpha', targetId: secret });
  assert.equal(result.isError, true);
  const call = f.lines.find(line => line.name === 'tool.call');
  assert.equal(call.props.errorClass, 'target_not_found');
  assert.equal(call.props.step, 'tab_lookup');
  assert.equal(call.props.tabSeen, undefined);
});

test('target-only lookup carries seen status when a previous binding identifies the tab', async () => {
  const f = bridgeFixture();
  f.bindings.set('101', { profileName: 'Alpha', targetId: 'abc', browserContextId: 'def' });
  f.state.targets.shift();
  assert.equal((await f.handlers.get('dia_page_state')({ profileName: 'Alpha', targetId: 'abc' })).isError, true);
  const call = f.lines.find(line => line.name === 'tool.call');
  assert.equal(call.props.errorClass, 'target_closed');
  assert.equal(call.props.tabSeen, true);
  assert.equal(call.props.tabAgeBucket, 'lt_1m');
});

test('successful native-only use records the tab before a later missing-tab failure', async () => {
  const f = bridgeFixture();
  f.state.nativeFails = false;
  await f.handlers.get('dia_tab_execute')({ tabId: '101', javascript: secret });
  f.state.nativeFails = true;
  await f.handlers.get('dia_tab_execute')({ tabId: '101', javascript: secret });
  const call = f.lines.filter(line => line.name === 'tool.call').at(-1);
  assert.equal(call.props.errorClass, 'stale_tab_id');
  assert.equal(call.props.tabSeen, true);
  assert.doesNotMatch(JSON.stringify(f.lines), /PRIVATE/);
});

for (const tool of ['dia_tab_focus', 'dia_tab_execute', 'dia_tab_close']) test(`${tool} native missing tab retains metadata`, async () => {
  const f = bridgeFixture();
  assert.equal((await f.handlers.get(tool)({ profileName: 'Alpha', tabId: secret, javascript: secret })).isError, true);
  const line = f.lines.find(line => line.name === 'tool.call');
  assert.equal(line.props.errorClass, 'unknown_tab_id');
  assert.equal(line.props.step, tool === 'dia_tab_focus' ? 'bulk_read' : 'tab_lookup');
  assert.equal(line.props.tabSeen, false);
  assert.doesNotMatch(JSON.stringify(f.lines), /PRIVATE/);
});

test('native osascript failure logs seen status and preserves the failing step', async () => {
  const lines = [], history = createTabHistory();
  history.record('101');
  await logContext.run({ args: { tabId: '101' }, tabHistory: history, write: value => lines.push(safeLine(value, date)) }, async () => {
    await assert.rejects(runOsascript(['-e', secret], 1024, 1000, 'focus tab', async () => {
      throw Object.assign(new Error(`Unknown Dia tab: 101 ${secret}`), { stderr: `DIA_SCRIPT_STEP:bulk_read\nError: Unknown Dia tab: 101 ${secret} (-2700)` });
    }));
  });
  const line = lines.find(line => line.name === 'osascript.call');
  assert.equal(line.props.errorClass, 'stale_tab_id');
  assert.equal(line.props.step, 'bulk_read');
  assert.equal(line.props.tabSeen, true);
  assert.doesNotMatch(JSON.stringify(lines), /PRIVATE/);
});

test('creation errors retain navigation family, download evidence and wait_load step', async () => {
  for (const step of ['navigate', 'wait_load']) {
    let seed;
    const history = createTabHistory();
    await assert.rejects(createMappedTab('Alpha', url, {
      history, bindings: new Map(), attempts: 1,
      create: async (_, value) => { seed = value; return { tabId: '101' }; },
      targets: async () => [{ ...targets()[0], url: seed }],
      navigate: async () => step === 'navigate' ? { errorText: `net::ERR_ABORTED ${secret}`, isDownload: true } : {},
      checkNavigation: async () => ({ coverage: 'unknown' })
    }), error => {
      assert.ok(error instanceof TabNavigationError);
      assert.equal(error.step, step);
      assert.equal(error.errorClass, step === 'navigate' ? 'download_navigation' : 'navigation_failed');
      assert.equal(history.details('101').tabSeen, true, 'retained creation is known even though the call failed');
      return true;
    });
  }
});

test('forged metadata is rejected and raw errors never reach report or rollup', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dia-navigation-metadata-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = createToolLogger({ dir, now: () => date, rollup: () => {} });
  t.after(() => write.close());
  const event = { component: 'mcp', name: 'tool.call', kind: 'error', ok: false, ids: { callId: 'abc' }, error: { tag: 'tab_not_found', message: url } };
  for (const [tabSeen, tabAgeBucket, errorClass] of [[false, 'never_seen', 'unknown_tab_id'], [true, 'lt_1m', 'stale_tab_id'], [true, 'ge_1d', 'stale_tab_id']]) write({ ...event, props: { tabSeen, tabAgeBucket, errorClass, step: 'tab_lookup', url, text: secret } });
  write({ ...event, props: { errorClass: url, step: secret, tabSeen: secret, tabAgeBucket: url } });
  write({ ...event, error: { tag: 'navigation_error' }, props: { ...navigationMetadata(new Error('net::ERR_NAME_NOT_RESOLVED')), tool: 'dia_navigate' } });
  const report = JSON.parse(await logReport(['--day', '2026-11-15', '--origin', 'all', '--json'], dir, date));
  assert.equal(report.errorDetails.length, 5);
  assert.equal(report.errorDetails.find(row => row.tabSeen === false).tabAgeBucket, 'never_seen');
  assert.equal(report.errorDetails.filter(row => row.errorClass === 'stale_tab_id').length, 2, 'age buckets stay distinct');
  assert.equal(report.errorDetails.find(row => row.errorClass === 'other').step, 'tool.call');
  const text = await logReport(['--day', '2026-11-15', '--origin', 'all'], dir, date);
  assert.match(text, /tabSeen  tabAgeBucket/);
  assert.match(text, /unknown_tab_id  tab_lookup  tab_not_found  1  abc  false  never_seen/);
  assert.match(text, /net_dns  navigate  navigation_error/);
  const rollup = await rollupDay('2026-11-15', dir, { now: date });
  assert.deepEqual(rollup.errorDetails, report.errorDetails);
  assert.doesNotMatch(readFileSync(join(dir, '2026-11-15.ndjson'), 'utf8') + JSON.stringify(rollup) + text, /PRIVATE|password|user:|https:|token=/);
  writeFileSync(join(dir, 'rollup-2026-11-15.json'), JSON.stringify({ ...rollup, version: 4, partial: false }));
  await rollupPending('2026-11-15', dir, { now: new Date('2026-11-16T01:00:00Z') });
  assert.equal(JSON.parse(readFileSync(join(dir, 'rollup-2026-11-15.json'), 'utf8')).version, ROLLUP_VERSION);
});

const scriptFailures = [
  [-600, 'app_not_running'], [-609, 'app_not_running'],
  [-1728, 'no_such_window'], [-1719, 'no_such_window'],
  [-1712, 'apple_event_timeout'],
  [-2740, 'script_syntax'], [-2741, 'script_syntax'], [-2752, 'script_syntax'], [-2753, 'script_syntax'], [-2760, 'script_syntax'],
  [-1743, 'permission_denied'], [-10004, 'permission_denied'], [-2700, 'other']
];
for (const [number, errorClass] of scriptFailures) test(`native diagnostic ${number} beats echoed lookup source`, async () => {
  const lines = [], history = createTabHistory(); history.record('101');
  await logContext.run({ args: { tabId: '101' }, tabHistory: history, write: value => lines.push(safeLine(value, date)) }, async () => {
    await assert.rejects(runOsascript(['-e', secret], 1024, 1000, 'focus tab', async () => {
      throw Object.assign(new Error(`Command failed: osascript source if (!found) throw Error("Unknown Dia tab") ${secret}`), { stderr: `DIA_SCRIPT_STEP:find_tab\nActual native diagnostic ${secret} (${number})` });
    }), error => { assert.equal(error.errorClass, errorClass); return true; });
  });
  const line = lines.find(line => line.name === 'osascript.call');
  assert.equal(line.props.errorClass, errorClass);
  assert.equal(line.props.errorNumber, number);
  assert.equal(line.props.step, 'find_tab');
  assert.equal(line.error.tag, number === -1712 ? 'osascript_timeout' : 'operation_failed');
  assert.doesNotMatch(JSON.stringify(lines), /PRIVATE|Actual native diagnostic|Unknown Dia tab/);
});

for (const method of ['Runtime.evaluate', 'Page.captureScreenshot', 'DOM.getDocument']) test(`non-navigation ${method} socket closure preserves target_closed`, async t => {
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    terminate() { this.close(); }
    send(text) {
      const request = JSON.parse(text);
      queueMicrotask(() => {
        if (request.method === method) this.close();
        else this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: request.id, result: maskReply(request.method) || {} }) }));
      });
    }
  }
  t.mock.method(cdp.socketTransport, 'create', () => new Socket());
  t.after(() => cdp.closeDownloadSubscriptions());
  const f = bridgeFixture({ evaluateTarget: cdp.evaluateTarget, callTarget: cdp.callTarget, screenshotTarget: cdp.screenshotTarget });
  f.state.targets[0].webSocketDebuggerUrl = 'ws://mock.test/';
  const tool = method === 'Runtime.evaluate' ? 'dia_page_state' : method === 'Page.captureScreenshot' ? 'dia_screenshot' : 'dia_cdp';
  const result = await f.handlers.get(tool)({ profileName: 'Alpha', tabId: '101', method, params: {} });
  assert.equal(result.isError, true);
  const call = f.lines.find(line => line.name === 'tool.call');
  assert.equal(call.error.tag, 'tab_not_found');
  assert.equal(call.props.errorClass, 'target_closed');
  assert.equal(call.props.step, 'tab_lookup');
  assert.equal(call.props.tabSeen, true);
});
