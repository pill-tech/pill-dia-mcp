import { test } from 'node:test';
import { appendFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import * as cdp from '../src/cdp.js';
import { PassThrough } from 'node:stream';
import { executeDiaJavascript, runOsascript } from '../src/dia.js';
import { createBridge } from '../src/server.js';
import { logContext, safeLine } from '../src/toollog.js';

// All input shapes in the two review findings, including both terminal outcomes
// and both sides of the command-reply boundary, stay in the regression matrix.
const downloadCases = [
  { begin: 'before', state: 'completed', bytes: 4096, ok: true },
  { begin: 'before', state: 'canceled', bytes: 128, ok: false },
  { begin: 'after', state: 'completed', bytes: 4096, ok: true },
  { begin: 'after', state: 'canceled', bytes: 128, ok: false },
  { begin: 'after', state: 'disconnect', bytes: 128, ok: false },
  { begin: 'after', state: 'shutdown', bytes: 128, ok: false }
];
for (const row of downloadCases) test(`socket download: begin ${row.begin} reply, ${row.state} later`, async t => {
  const sockets = [], lines = [];
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    enabled = false;
    requests = [];
    constructor() { super(); sockets.push(this); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    event(method, params) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) })); }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    terminate() { this.close(); }
    send(text) {
      const { id, method, params } = JSON.parse(text); this.requests.push({ method, params });
      queueMicrotask(() => {
        if (method === 'Page.enable') this.enabled = true;
        else if (row.begin === 'before') {
          for (const socket of sockets.filter(s => s.enabled)) socket.event('Page.downloadWillBegin', { guid: 'abc', url: 'https://example.com/file?cookie=SECRET', suggestedFilename: 'PAGE_TEXT' });
        }
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result: { value: 42 } }) }));
      });
    }
  }
  t.mock.method(cdp.socketTransport, 'create', () => new Socket());
  t.after(() => cdp.closeDownloadSubscriptions());
  await logContext.run({ callId: '123', profile: 'Alpha', tool: 'dia_evaluate', write: value => lines.push(safeLine(value)) }, async () => {
    assert.deepEqual(await cdp.callTarget({ targetId: 'abc', webSocketDebuggerUrl: 'ws://mock.test/' }, 'Runtime.evaluate', { expression: 'SECRET_SCRIPT' }), { value: 42 });
  });
  const active = sockets.find(s => s.enabled && s.readyState === Socket.OPEN);
  assert.ok(active, 'Page.enable subscription must stay open after command reply');
  if (row.begin === 'after') active.event('Page.downloadWillBegin', { guid: 'abc', url: 'https://example.com/file?cookie=SECRET', suggestedFilename: 'PAGE_TEXT' });
  active.event('Page.downloadProgress', { guid: 'abc', state: 'inProgress', receivedBytes: row.bytes });
  if (row.state === 'disconnect') active.close();
  else if (row.state === 'shutdown') cdp.closeDownloadSubscriptions();
  else active.event('Page.downloadProgress', { guid: 'abc', state: row.state, receivedBytes: row.bytes });
  const [download] = lines.filter(line => line.name === 'transfer.download');
  assert.ok(download); assert.equal(download.ok, row.ok); assert.equal(download.props.bytes, row.bytes);
  assert.equal(download.props.host, 'example.com'); assert.equal(download.props.profile, 'Alpha'); assert.equal(download.ids.callId, '123');
  assert.equal(lines.filter(line => line.name === 'transfer.download').length, 1);
  if (process.env.DIA_REVIEW_SAMPLES) appendFileSync(process.env.DIA_REVIEW_SAMPLES, JSON.stringify(download)+'\n', {mode:0o600});
  assert.ok(download.durationMs >= 0); assert.doesNotMatch(JSON.stringify(lines), /SECRET|PAGE_TEXT/);
});

const profileCases = [
  ['dia_tab_execute', 'success'], ['dia_tab_execute', 'failure'],
  ['dia_tab_focus', 'success'], ['dia_tab_focus', 'failure'],
  ['dia_window_close', 'success'], ['dia_window_close', 'failure'], ['dia_window_close', 'refused']
];
for (const [tool, outcome] of profileCases) test(`ID-only profile: ${tool} ${outcome}`, async () => {
  const handlers = new Map(), lines = [];
  const fail = () => { if (outcome === 'failure') throw Error('modal dialog SECRET'); return 'result text'; };
  const tab = { id: () => '101', execute: fail };
  const profile = { name: () => 'Alpha', tabs: () => [tab] };
  const run = async source => JSON.parse(runInNewContext(source, { Application: () => ({ windows: () => [{ profiles: () => [profile] }] }) }));
  const inventory = [{ id: '100', activeProfile: 'Alpha', profiles: [{ name: 'Alpha', tabs: [{ id: '101' }] }] }];
  const registry = outcome === 'refused' ? [] : [{ windowId: '100', profileName: 'Alpha', pid: process.pid }];
  createBridge({ logger: value => lines.push(safeLine(value)), server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    readInventory: async () => ({ inventory }),
    windows: { readRegistry: () => registry, resolvePendingWindows: async () => ({ registry, targets: [] }), unregisterWindow: () => {} },
    dia: { executeDiaJavascript: (id, script) => executeDiaJavascript(id, script, { run }), focusDiaTab: fail, closeDiaWindow: fail }
  });
  const result = await handlers.get(tool)(tool === 'dia_window_close' ? { windowId: '100' } : { tabId: '101', javascript: 'SECRET_SCRIPT' });
  assert.equal(Boolean(result.isError), outcome !== 'success');
  const [call] = lines.filter(line => line.name === 'tool.call');
  if (process.env.DIA_REVIEW_SAMPLES) appendFileSync(process.env.DIA_REVIEW_SAMPLES, JSON.stringify(call)+'\n', {mode:0o600});
  assert.equal(call.props.profile, 'Alpha'); assert.doesNotMatch(JSON.stringify(lines), /SECRET|result text/);
});

for (const mode of ['enabled', 'rejected', 'socket_error']) test(`download observer ${mode}: reuse or fail without failing the command`, async t => {
  const sockets = [], lines = [];
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() { super(); sockets.push(this); queueMicrotask(() => this.dispatchEvent(new Event(mode === 'socket_error' && sockets.length % 2 === 0 ? 'error' : 'open'))); }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    terminate() { this.close(); }
    send(text) {
      const {id, method} = JSON.parse(text);
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {data:JSON.stringify({id, ...(method === 'Page.enable' && mode === 'rejected' ? {error:{message:'SECRET unsupported'}} : {result:{value:42}})})})));
    }
  }
  t.mock.method(cdp.socketTransport, 'create', () => new Socket());
  t.after(() => cdp.closeDownloadSubscriptions());
  await logContext.run({write:value=>lines.push(safeLine(value))},async()=> {
    const target = {targetId:'abc',webSocketDebuggerUrl:'ws://mock.test/'};
    for (let n=0;n<2;n++) assert.deepEqual(await cdp.callTarget(target,'Runtime.evaluate',{expression:'SECRET'}),{value:42});
  });
  assert.equal(sockets.filter(s=>s.readyState===Socket.OPEN).length,mode==='enabled'?1:0);
  assert.equal(sockets.length, mode==='enabled'?3:4);
  const handlers = new Map();
  const {closeOwnWindows} = createBridge({server:{tool:(n,_d,_s,h)=>handlers.set(n,h)},windows:{readRegistry:()=>[]}});
  await closeOwnWindows();
  assert.ok(sockets.every(s=>s.readyState===3));
  assert.doesNotMatch(JSON.stringify(lines),/SECRET/);
});

test('ID-only execute timeout retains profile emitted before a stuck native call', async t => {
  const handlers = new Map(), lines = [], stderr = new PassThrough();
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const execute = () => {
    const running = new Promise(() => {}); running.child = {stderr};
    queueMicrotask(() => {stderr.write('DIA_PROFILE_META'); stderr.write('DATA:"Alpha"\n'); started();});
    return running;
  };
  createBridge({logger:value=>lines.push(safeLine(value)),server:{tool:(name,_d,_s,h)=>handlers.set(name,h)},
    dia:{executeDiaJavascript:(id,script)=>executeDiaJavascript(id,script,{run:async()=>runOsascript([],1024,100,'execute JavaScript',execute)})}});
  t.mock.timers.enable({apis:['setTimeout']});
  const running = handlers.get('dia_tab_execute')({tabId:'101',javascript:'SECRET'});
  await ready; t.mock.timers.tick(1101);
  assert.equal((await running).isError,true);
  const call = lines.find(line=>line.name==='tool.call');
  assert.equal(call.props.profile,'Alpha');assert.equal(call.error.tag,'osascript_timeout');
  assert.doesNotMatch(JSON.stringify(lines),/SECRET|DIA_PROFILE/);
  assert.equal(stderr.listenerCount('data'),0);
});
