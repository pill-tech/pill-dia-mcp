import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { maskReply } from './mask-fixture.js';
process.env.DIA_CDP_CALL_TIMEOUT_MS = '35';
process.env.DIA_AUTO_HEAL = '0';
const { createBridge } = await import('../src/server.js');
const { createInventoryReader } = await import('../src/inventory.js');
const { callTarget, closeDownloadSubscriptions, socketTransport } = await import('../src/cdp.js');
const { createToolLogger, logContext, safeLine } = await import('../src/toollog.js');
const { summarizeDay } = await import('../src/log-rollup.js');
const { formatReport } = await import('../src/log-report.js');
const targetId = 'A074A43C6DC668B9EECF2ED939E365D5';
const target = { type: 'page', targetId, id: targetId, url: 'https://example.test/form?secret=private', webSocketDebuggerUrl: 'ws://mock.test/page' };
const history = { currentIndex: 0, entries: [{ id: 1, url: target.url, transitionType: 'typed' }] };
function fixture(t, { browser = 'up', owner = 'own', nativeFails = true, pending = false, needsAttachedSession = false, cacheInventory = false } = {}) {
  const logs = [], methods = [], handlers = new Map();
  let hung = true, nativeCloses = 0;
  const originalSocket = socketTransport.create, originalFetch = globalThis.fetch;
  class Socket extends EventTarget {
    readyState = 0;
    constructor(url) { super(); this.url = url; queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); }); }
    send(text) {
      const { id, method } = JSON.parse(text); methods.push({ url: this.url, method });
      if (method === 'Runtime.evaluate' && hung || method === 'Page.captureScreenshot') return;
      if (method === 'Runtime.terminateExecution' && needsAttachedSession && !this.attached) return;
      if (method === 'Page.enable') this.attached = true;
      if (method === 'Runtime.terminateExecution') hung = false;
      const result = method === 'Runtime.evaluate' ? { result: { value: 1 } } : method === 'Target.closeTarget' ? { success: true } : maskReply(method) || {};
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) })));
    }
    terminate() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  socketTransport.create = url => new Socket(url);
  globalThis.fetch = async (url, options) => {
    if (browser === 'down') return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
    if (String(url).includes('/json/close/')) throw new Error('Timed out after 5000ms fetching CDP close');
    if (String(url).endsWith('/json/version')) return new Response(JSON.stringify({ webSocketDebuggerUrl: 'ws://mock.test/browser' }));
    assert.match(String(url), /\/json\/list$/);
    return new Response(JSON.stringify(browser === 'missing' ? [] : [target]));
  };
  t.after(() => { closeDownloadSubscriptions(); socketTransport.create = originalSocket; globalThis.fetch = originalFetch; });
  const registry = owner === 'user' ? [] : [{ windowId: 'agent', pid: owner === 'own' ? process.pid : process.ppid, profileName: 'Alpha' }];
  const bindings = new Map([['tab', { tabId: 'tab', targetId, profileName: 'Alpha', browserContextId: 'default', windowId: 'agent', nav: { entryId: 1, index: 0, entryIds: [1] }, ...(pending ? { pendingNavigation: { state: { entryId: 2, index: 0, entryIds: [2] }, change: { kind: 'outside', entryId: 2, to: target.url } } } : {}) }]]);
  let reads = 0;
  const source = async () => { reads++; return [{ id: 'agent', profiles: [{ name: 'Alpha', tabs: [{ id: 'tab', url: target.url }] }] }]; };
  const readInventory = cacheInventory ? createInventoryReader({ file: null, read: source }) : async () => ({ inventory: await source() });
  createBridge({ server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) }, logger: line => logs.push(safeLine(line)), tabs: { tabBindings: bindings },
    readInventory,
    windows: { readRegistry: () => registry },
    cdp: { getBrowserTargets: async () => [target], callTarget: async (page, method, ...args) => method === 'Page.getNavigationHistory' ? history : callTarget(page, method, ...args) },
    dia: { closeDiaTab: async () => { nativeCloses++; if (nativeFails) throw new Error('osascript timed out after 5000ms'); return { closed: true }; } }
  });
  return { logs, methods, get reads() { return reads; }, get nativeCloses() { return nativeCloses; }, run: (tool, args = {}) => handlers.get(tool)({ profileName: 'Alpha', tabId: 'tab', ...args }) };
}
for (const tool of ['dia_evaluate', 'dia_page_state', 'dia_cdp', 'dia_upload', 'dia_screenshot']) test(`${tool} attributes a renderer timeout to the resolved target`, async t => {
  const f = fixture(t);
  const reply = await f.run(tool, { expression: 'while(true){}', method: 'Runtime.evaluate', params: {}, selector: 'input', paths: ['/unused'], format: 'png' });
  assert.equal(reply.isError, true);
  assert.match(reply.content[0].text, /renderer_unresponsive.*Dia is fine.*No restart.*own agent window/);
  const line = f.logs.find(line => line.name === 'tool.call');
  assert.equal(line.error.tag, 'renderer_unresponsive'); assert.equal(line.ids.targetId, targetId); assert.equal(line.props.host, 'example.test');
  assert.equal(line.props.cdpMethod, tool === 'dia_screenshot' ? 'Page.captureScreenshot' : 'Runtime.evaluate'); assert.equal(line.props.timeoutMs, 35);
  assert.ok(f.logs.some(line => line.name === 'cdp.command' && line.ids.targetId === targetId && line.error.tag === 'renderer_unresponsive'));
  assert.equal(f.methods.some(call => call.method === 'Runtime.terminateExecution'), false);
  if (tool === 'dia_screenshot') { assert.ok(f.logs.some(line => line.name === 'page.screenshot' && line.error.tag === 'renderer_unresponsive')); assert.equal(f.logs.some(line => line.name === 'transfer.download'), false); }
});
test('silent page and browser are cdp_unreachable without invoking auto-heal', async t => {
  const f = fixture(t, { browser: 'down' });
  const reply = await f.run('dia_page_state'); assert.equal(reply.isError, true);
  assert.equal(f.logs.find(line => line.name === 'tool.call').error.tag, 'cdp_unreachable'); assert.equal(f.logs.some(line => line.name === 'cdp.heal'), false);
});
test('a target that disappeared is tab_not_found', async t => {
  const f = fixture(t, { browser: 'missing' }); await f.run('dia_page_state'); assert.equal(f.logs.find(line => line.name === 'tool.call').error.tag, 'tab_not_found');
});
test('last successful target response age survives into timeout logs', async t => {
  const f = fixture(t);
  await logContext.run({ write: line => f.logs.push(safeLine(line)) }, async () => { await callTarget(target, 'Runtime.getIsolateId'); await assert.rejects(callTarget(target, 'Runtime.evaluate', {}, 35)); });
  assert.ok(f.logs.find(line => line.name === 'cdp.command').props.lastSuccessAgeMs >= 0);
});
test('explicit breakHang terminates once then probes once without replaying the mutation', async t => {
  const f = fixture(t); const reply = await f.run('dia_page_state', { breakHang: true });
  assert.equal(reply.isError, undefined, reply.content[0].text); assert.equal(JSON.parse(reply.content[0].text).recovered, true);
  assert.deepEqual(f.methods.filter(call => call.method.startsWith('Runtime.')).map(call => call.method), ['Runtime.terminateExecution', 'Runtime.evaluate']);
});
for (const owner of ['user', 'other']) for (const tool of ['dia_page_state', 'dia_tab_close']) test(`${tool} refuses hung-tab recovery for ${owner} windows`, async t => {
  const f = fixture(t, { owner }); const reply = await f.run(tool, { breakHang: true });
  assert.equal(reply.isError, true); assert.match(reply.content[0].text, /own agent window/); assert.equal(f.methods.some(call => ['Runtime.terminateExecution', 'Target.closeTarget'].includes(call.method)), false);
});
test('close fallback uses the browser websocket after a native timeout', async t => {
  const f = fixture(t); const reply = await f.run('dia_tab_close');
  assert.equal(reply.isError, undefined, reply.content[0].text); assert.equal(JSON.parse(reply.content[0].text).route, 'target_close'); assert.equal(f.nativeCloses, 1);
  assert.deepEqual(f.methods.filter(call => call.method === 'Target.closeTarget'), [{ url: 'ws://mock.test/browser', method: 'Target.closeTarget' }]);
  assert.ok(f.logs.some(line => line.name === 'tab.close' && line.ok && line.props.via === 'target_close' && line.ids.targetId === targetId));
});
test('fallback preserves the outside navigation guard', async t => {
  const f = fixture(t, { pending: true }); const reply = await f.run('dia_tab_close'); assert.equal(JSON.parse(reply.content[0].text).actionPerformed, false); assert.equal(f.nativeCloses, 0); assert.equal(f.methods.some(call => call.method === 'Target.closeTarget'), false);
});
test('screenshot event and renderer tag survive report and rollup sanitization', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dia-hang-report-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = createToolLogger({ dir, now: () => new Date('2026-11-15T00:00:00Z') });
  write({ component: 'cdp', name: 'page.screenshot', kind: 'error', ok: false, ids: { targetId }, error: { tag: 'renderer_unresponsive' }, props: { cdpMethod: 'Page.captureScreenshot', timeoutMs: 35, host: 'example.test' } }); write.close();
  const report = await summarizeDay('2026-11-15', dir); assert.equal(report.invalid, 0); assert.equal(report.names['page.screenshot'].count, 1); assert.equal(report.names['transfer.download'], undefined); assert.equal(report.errorTags[0].tag, 'renderer_unresponsive'); assert.match(formatReport(report), /renderer_unresponsive/);
  assert.equal(JSON.parse(readFileSync(join(dir, '2026-11-15.ndjson'), 'utf8')).props.cdpMethod, 'Page.captureScreenshot');
});

for (const [form, args] of [
  ['tabId', {}], ['targetId', { tabId: undefined, targetId }], ['both IDs', { targetId }]
]) for (const tool of ['dia_page_state', 'dia_tab_close']) test(`${tool} recovery accepts ${form} in its own window`, async t => {
  const f = fixture(t);
  const reply = await f.run(tool, { ...args, breakHang: true });
  assert.equal(reply.isError, undefined, reply.content[0].text);
  const value = JSON.parse(reply.content[0].text);
  assert.equal(tool === 'dia_page_state' ? value.recovered : value.closed, true);
});

test('recovery reuses an attached session when a new session cannot dispatch termination', async t => {
  const f = fixture(t, { needsAttachedSession: true });
  assert.equal((await f.run('dia_evaluate', { expression: 'while(true){}' })).isError, true);
  const reply = await f.run('dia_page_state', { breakHang: true });
  assert.equal(reply.isError, undefined, reply.content[0].text);
  assert.equal(JSON.parse(reply.content[0].text).recovered, true);
});

test('a renderer timeout after a failed bridge wake logs frozen_wake_failed at the CDP boundary', async t => {
  const f = fixture(t);
  const { inventoryCall } = await import('../src/inventory-context.js');
  await logContext.run({ write: row => f.logs.push(safeLine(row)) }, () => inventoryCall.run({ frozenWakeFailures: new Map([[targetId, 7 * 3_600_000]]) }, async () => {
    await assert.rejects(callTarget(target, 'Runtime.evaluate', { expression: '1' }, 35), error => error.tag === 'frozen_wake_failed' && /7.0 h.*Dia itself is fine.*rebind/.test(error.message));
  }));
  const line = f.logs.findLast(row => row.name === 'cdp.command');
  assert.equal(line.error.tag, 'frozen_wake_failed'); assert.equal(line.ids.targetId, targetId);
});

for (const owner of ['own', 'other', 'user']) test(`breakHang refreshes hot inventory before ${owner} ownership recovery`, async t => {
  const f = fixture(t, { owner, cacheInventory: true });
  await f.run('dia_page_state'); assert.equal(f.reads, 1);
  const result = await f.run('dia_page_state', { breakHang: true });
  assert.equal(f.reads, 2);
  if (owner === 'own') {
    assert.equal(result.isError, undefined, result.content[0].text);
    assert.equal(JSON.parse(result.content[0].text).recovered, true);
    assert.equal(f.methods.filter(call => call.method === 'Runtime.terminateExecution').length, 1);
  } else {
    assert.equal(result.isError, true); assert.match(result.content[0].text, /own agent window/);
    assert.equal(f.methods.some(call => call.method === 'Runtime.terminateExecution'), false);
  }
});
