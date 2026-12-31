import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createBridge } from '../src/server.js';
import { logContext, observed, safeLine } from '../src/toollog.js';
import { runOsascript } from '../src/dia.js';
import * as cdp from '../src/cdp.js';
import { createMappedTab, observeTabTakeovers } from '../src/tabs.js';
import { createMappedStateReader, createInventoryReader } from '../src/inventory.js';
import { createAgentWindowFactory } from '../src/agent-window.js';
import { sweepAgentWindows } from '../src/windows.js';
import { logCreation } from '../src/creation.js';
import { logInventory, inventoryCall } from '../src/inventory-context.js';
import { ownerContext, sessionHash } from '../src/session-owner.js';
const samples = [];
const capture = input => { const line = safeLine(input,new Date('2026-11-13T12:00:00Z')); if(line) samples.push(line); };
const inLog = fn => logContext.run({ write:capture, callId:'123', tool:'dia_evaluate', profile:'Alpha' },fn);
const lines = name => samples.filter(l => l.name === name);
const outcomes = name => { assert.ok(lines(name).some(l => l.ok === true), `${name} success`); assert.ok(lines(name).some(l => l.ok === false), `${name} failure`); };
after(() => { if (process.env.DIA_LOG_SAMPLES) writeFileSync(process.env.DIA_LOG_SAMPLES, samples.map(l => JSON.stringify(l)).join('\n')+'\n', {mode:0o600}); });
const native = () => [{id:'100', profiles:[{name:'Alpha',index:1,tabs:[{id:'101',url:'https://example.com/'}]}]}];
const target = {type:'page',targetId:'abc',browserContextId:'def',url:'https://example.com/?token=COOKIE_SECRET',webSocketDebuggerUrl:'ws://example.test/'};

for (const failedBranch of ['http', 'cdp']) for (const cancellationContext of ['creator', 'peer']) test(`pooled discovery ${failedBranch} failure cannot cancel a later borrower (${cancellationContext} context)`, async t => {
  const endpoint = `ws://lease-${failedBranch}-${cancellationContext}.test/`, sockets = [];
  let peerSent, peerReply; const ready = new Promise(resolve => peerSent = resolve);
  class Socket extends EventTarget {
    readyState = 1;
    constructor() { super(); sockets.push(this); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    terminate() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    send(text) {
      const { id, method } = JSON.parse(text);
      const reply = value => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, ...value }) }));
      if (method === 'Target.getTargets' && failedBranch === 'cdp') queueMicrotask(() => reply({ error: { message: 'discovery failed' } }));
      if (method === 'Target.getBrowserContexts') { peerReply = () => reply({ result: { browserContextIds: ['peer'] } }); peerSent(); }
    }
  }
  t.mock.method(cdp.socketTransport, 'create', () => new Socket());
  t.mock.method(globalThis, 'fetch', async url => String(url).endsWith('/json/version')
    ? new Response(JSON.stringify({ webSocketDebuggerUrl: endpoint }))
    : failedBranch === 'http' ? new Response('discovery failed', { status: 500 }) : new Promise(() => {}));
  t.after(() => sockets.forEach(socket => socket.terminate()));
  const creator = { pid: process.pid, daemonStartedAt: 'lease', sessionId: 'creator' }, peer = { ...creator, sessionId: 'peer' };
  const controller = new AbortController();
  await assert.rejects(ownerContext.run(creator, () => inventoryCall.run({ signal: controller.signal }, cdp.getBrowserTargets)));
  const b = ownerContext.run(peer, () => inventoryCall.run({}, cdp.getBrowserContexts));
  await ready;
  ownerContext.run(cancellationContext === 'creator' ? creator : peer, () => inventoryCall.run({ signal: controller.signal }, () => controller.abort(new Error('cancelled'))));
  peerReply(); assert.deepEqual(await b, { browserContextIds: ['peer'] });
  assert.equal(sockets.length, failedBranch === 'http' ? 2 : 1);
});

for (const closing of ['a', 'b']) test(`closing download observer accessor ${closing} preserves the surviving session's transfer`, async t => {
  const owners = Object.fromEntries(['a', 'b'].map(sessionId => [sessionId, { pid: process.pid, daemonStartedAt: 'download-test', sessionId }]));
  const survivor = closing === 'a' ? 'b' : 'a'; const sockets = [], events = [];
  class Socket extends EventTarget {
    readyState = 1;
    constructor() { super(); sockets.push(this); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    terminate() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    send(text) { const { id, method } = JSON.parse(text); if (method === 'Page.enable') this.observer = true; queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result: {} }) }))); }
  }
  t.mock.method(cdp.socketTransport, 'create', () => new Socket()); t.after(() => cdp.closeDownloadSubscriptions());
  const page = { ...target, targetId: `shared-${closing}`, webSocketDebuggerUrl: `ws://shared-${closing}.test/` };
  const access = name => ownerContext.run(owners[name], () => logContext.run({ write: line => events.push(safeLine(line)), sessionIds: { session: sessionHash(name), transport: 'http' } }, () => cdp.callTarget(page, 'Runtime.evaluate')));
  await access(survivor);
  const observer = sockets.find(socket => socket.observer);
  const event = (method, params) => observer.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) }));
  event('Page.downloadWillBegin', { guid: 'ongoing', url: 'https://private.test/file', suggestedFilename: 'secret.pdf' });
  event('Page.downloadProgress', { guid: 'ongoing', receivedBytes: 42, state: 'inProgress' });
  await access(closing); cdp.releaseDownloadSubscriptions(owners[closing]);
  assert.equal(observer.readyState, 1);
  event('Page.downloadProgress', { guid: 'ongoing', receivedBytes: 84, state: 'completed' });
  const transfer = events.find(row => row.name === 'transfer.download');
  assert.equal(transfer.ok, true); assert.equal(transfer.props.bytes, 84); assert.equal(transfer.ids.session, sessionHash(survivor));
  assert.doesNotMatch(JSON.stringify(transfer), /private|secret/);
  cdp.releaseDownloadSubscriptions(owners[survivor]); assert.equal(observer.readyState, 3);
});

test('cancelling the creator during shared HTTP observer setup leaves its peer ready to run', async t => {
  let entered, enable; const setup = new Promise(resolve => entered = resolve); const sockets = [];
  class Socket extends EventTarget {
    readyState = 1;
    constructor() { super(); sockets.push(this); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    terminate() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    send(text) {
      const { id, method } = JSON.parse(text);
      const reply = () => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result: {} }) }));
      if (method === 'Page.enable') { this.observer = true; enable = reply; entered(); }
      else queueMicrotask(reply);
    }
  }
  t.mock.method(cdp.socketTransport, 'create', () => new Socket()); t.after(() => cdp.closeDownloadSubscriptions());
  const page = { ...target, targetId: 'setup-cancel', webSocketDebuggerUrl: 'ws://setup-cancel.test/' };
  const controller = new AbortController();
  const call = (sessionId, signal) => ownerContext.run({ pid: process.pid, daemonStartedAt: 'setup', sessionId }, () => inventoryCall.run({ signal }, () => cdp.callTarget(page, 'Runtime.evaluate')));
  const a = call('a', controller.signal); const rejected = assert.rejects(a);
  await setup;
  const b = call('b');
  await new Promise(setImmediate);
  controller.abort(new Error('cancelled')); await rejected;
  assert.equal(sockets.find(socket => socket.observer).readyState, 1);
  enable(); assert.deepEqual(await b, {});
});

test('CDP connections, reconnects, navigation, uploads and download events: success and failure with mock socket', async t => inLog(async () => {
  let openFails = false, failMethod, navigationFails = false;
  const sockets = [];
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() { super(); sockets.push(this); queueMicrotask(() => this.dispatchEvent(new Event(openFails ? 'error':'open'))); }
    close() { this.readyState = 3; }
    terminate() { this.close(); this.dispatchEvent(new Event('close')); }
    send(text) {
      const {id,method} = JSON.parse(text);
      let result = method === 'Runtime.evaluate' ? {result:{value:{found:true},objectId:'obj'}} : method === 'Page.navigate' && navigationFails ? {errorText:'Navigation failed SCRIPT_SECRET COOKIE_SECRET'} : {};
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({id,...(method === failMethod ? {error:{message:'COOKIE_SECRET SCRIPT_SECRET'}} : {result})})})));
    }
  }
  t.mock.method(cdp.socketTransport, 'create', () => new Socket()); t.after(() => cdp.closeDownloadSubscriptions());
  const socket = await cdp.openSocket('ws://example.test/','mock'); socket.close(); openFails = true;
  await assert.rejects(cdp.openSocket('ws://example.test/','mock')); openFails = false;
  await cdp.navigateTarget(target,'https://example.com/path?token=COOKIE_SECRET'); navigationFails = true;
  await assert.rejects(cdp.navigateTarget(target,'https://example.com/?token=SCRIPT_SECRET')); navigationFails = false;
  await cdp.callTarget(target,'Page.navigate',{url:'https://example.com/direct?cookie=COOKIE_SECRET'});
  const dir = mkdtempSync(join(tmpdir(),'dia-upload-test-')); t.after(() => rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'COOKIE_SECRET.txt'); writeFileSync(file,'123456789');
  await cdp.uploadFilesTarget(target,'#SCRIPT_SECRET',[file]); failMethod='DOM.setFileInputFiles';
  await assert.rejects(cdp.uploadFilesTarget(target,'#SCRIPT_SECRET',[file])); failMethod=undefined;
  for (const state of ['completed','canceled']) {
    const observer = sockets.find(socket => socket.readyState === 1);
    for (const message of [{method:'Page.downloadWillBegin',params:{guid:'abc',url:'https://example.com/private?token=COOKIE_SECRET',suggestedFilename:'PAGE_TEXT_SECRET'}}, {method:'Page.downloadProgress',params:{guid:'abc',state,receivedBytes:42}}]) {
      observer.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(message)}));
    }
  }
  let count=0; await cdp.withStaleRetry(async () => { if (++count===1) throw Error('Unable to open'); return true; });
  await assert.rejects(cdp.withStaleRetry(async () => { throw Error('Unable to open'); }));
  await cdp.healCdp(async () => ({})); await assert.rejects(cdp.healCdp(async () => {throw Error('COOKIE_SECRET');}));
  const oldFetch = globalThis.fetch; globalThis.fetch = async () => {throw Error('fetch failed');};
  try { await assert.rejects(cdp.getVersion()); } finally { globalThis.fetch = oldFetch; }
  for (const name of ['cdp.connect','cdp.reconnect','cdp.heal','tab.navigate','transfer.upload','transfer.download']) outcomes(name);
  assert.equal(lines('transfer.upload').find(l=>l.ok).props.bytes,9);
  assert.equal(lines('transfer.download').find(l=>l.ok).props.host,'example.com');
  assert.ok(lines('cdp.port_down').some(l => l.ok===false));
  assert.doesNotMatch(JSON.stringify(samples),/COOKIE_SECRET|SCRIPT_SECRET|PAGE_TEXT_SECRET|\?token/);
}));

test('osascript runs log duration/exit, preserve errors, and never include arguments or stdout', async () => inLog(async () => {
  await runOsascript(['-e','SCRIPT_SECRET'],1024,10,'COOKIE_SECRET',async () => ({stdout:'PAGE_TEXT_SECRET',stderr:''}));
  await assert.rejects(runOsascript(['-e','SCRIPT_SECRET'],1024,10,'COOKIE_SECRET',async () => {throw Object.assign(Error('COOKIE_SECRET'),{code:1});}));
  await assert.rejects(runOsascript([],1024,10,'timeout',async () => {throw Object.assign(Error('SCRIPT_SECRET'),{killed:true});}));
  outcomes('osascript.call'); assert.doesNotMatch(JSON.stringify(lines('osascript.call')),/SCRIPT_SECRET|COOKIE_SECRET|PAGE_TEXT_SECRET/);
}));

test('tab create, profile hit/miss, inventory recovery and takeover use mocked inventory/CDP', async () => inLog(async () => {
  let seed; const bindings = new Map();
  await createMappedTab('Alpha','about:blank',{windowId:'100',bindings,checkNavigation:async () => ({}),create:async (_profile,url) => {seed=url;return {tabId:'101'};},targets:async () => [{...target,url:seed}],navigate:async () => ({})});
  await assert.rejects(createMappedTab('Alpha','about:blank',{create:async () => {throw Error('COOKIE_SECRET');}}));
  const reader = createMappedStateReader({ inventory:async () => ({inventory:native()}), targets:async () => [{...target,url:'https://example.com/'}],bindings:new Map(),prune:()=>{} });
  await reader.tabTarget({profileName:'Alpha',tabId:'101'});
  await assert.rejects(reader.tabTarget({profileName:'missing',tabId:'101'}));
  const inventory = createInventoryReader({read:async () => native()}); await inventory();
  await assert.rejects(createInventoryReader({read:async () => {throw Error('osascript failed');}})());
  logInventory({durationMs:1,event:'timeout',recovered:true}); logInventory({durationMs:1,event:'timeout',recovered:false});
  const registry=[{windowId:'100',pid:process.pid}];
  observeTabTakeovers(native(),registry,bindings); assert.equal(lines('tab.takeover').length,0);
  observeTabTakeovers([{...native()[0],id:'200'}],registry,bindings); assert.equal(lines('tab.takeover').length,1);
  observeTabTakeovers([{...native()[0],id:'200'}],registry,bindings); assert.equal(lines('tab.takeover').length,1,'report once');
  for (const name of ['tab.create','profile.lookup','inventory.read','inventory.recovery']) outcomes(name);
}));

test('agent window creation and sweep closes log success/failure without contacting Dia', async () => inLog(async () => {
  let seed, fail=false;
  const create = createAgentWindowFactory({ readInventory:async () => ({inventory: seed ? [{id:'200',profiles:[{name:'Alpha',tabs:[{id:'201',url:seed}]}]},...native()] : native()}),
    readRegistry:()=>[], sweepAgentWindows:async()=>[], closeDiaWindow:async()=>{},
    createWindowTarget:async url=>{if(fail)throw Error('COOKIE_SECRET');seed=url;return {targetId:'abc'};},
    closeTarget:async()=>{},getBrowserTargets:async()=>[],registerWindow:()=>{},registerPendingWindow:()=>({}),unregisterPendingWindow:()=>{},unregisterWindow:()=>{} });
  await create({profileName:'Alpha'}); fail=true; await assert.rejects(create({profileName:'Alpha'})); outcomes('window.create');
  const registry=[{windowId:'100',pid:99999,createdAt:'2026-01-01'}];
  const sweep = close => sweepAgentWindows({windows:native(),registry,close,alive:()=>false,unregister:()=>{}});
  await sweep(async()=>{}); await sweep(async()=>{throw Error('COOKIE_SECRET');}); outcomes('window.close');
  logCreation({event:'creation_cleanup_closed',tabId:'101'}); logCreation({event:'creation_cleanup_failed',tabId:'101'}); logCreation({event:'late_creation_identity',tabId:'101'});
  outcomes('creation.cleanup'); assert.equal(lines('creation.late_identity').at(-1).ids.tabId,'101');
}));

function bridge() {
  const handlers = new Map(); let fail=false;
  const run = async () => { if(fail) throw Error('modal dialog COOKIE_SECRET SCRIPT_SECRET'); return {}; };
  createBridge({logger:capture,toolTimeoutMs:5000,server:{tool:(name,_description,_schema,handler)=>handlers.set(name,handler)},
    readInventory:async()=>({inventory:native()}),windows:{readRegistry:()=>[],resolvePendingWindows:async()=>({registry:[],targets:[]})},
    dia:{focusDiaTab:run,closeDiaTab:run,executeDiaJavascript:run},
    cdp:{getBrowserTargets:async()=>[{...target,url:'https://example.com/'}],activateTarget:run,evaluateTarget:run,screenshotTarget:async()=>{await run();return 'eA==';},getBrowserContexts:async()=>[],getVersion:async()=>({})}});
  return {handlers,fail:()=>{fail=true;}};
}
test('all 17 MCP tools registered once; native focus/close/activation and screenshot download success/failure', async () => {
  const f=bridge(); assert.equal(f.handlers.size,17);
  const args={profileName:'Alpha',tabId:'101',format:'png'};
  for (const tool of ['dia_tab_focus','dia_tab_close','dia_tab_activate','dia_screenshot']) {
    const result=await f.handlers.get(tool)(args); assert.ok(!result.isError,JSON.stringify(result));
    if(tool==='dia_screenshot') {const path=JSON.parse(result.content[0].text).path;rmSync(path);}
  }
  f.fail();
  for (const tool of ['dia_tab_focus','dia_tab_close','dia_tab_activate','dia_screenshot']) assert.equal((await f.handlers.get(tool)(args)).isError,true);
  for(const name of ['tool.call','tab.focus','tab.close','tab.activate','page.screenshot']) outcomes(name);
  assert.ok(lines('tool.call').some(l=>l.error?.tag==='modal_dialog'));
  assert.doesNotMatch(JSON.stringify(samples),/COOKIE_SECRET|SCRIPT_SECRET/);
});
test('tab.focus logs whether the focus took and the front app bundle id, never names, titles or warnings', async () => {
  const focus = async value => {
    const rows = [];
    await logContext.run({ write: input => rows.push(input), callId: '123', tool: 'dia_tab_focus' }, () => observed('tabs', 'tab.focus', async () => value, { ids: { tabId: '101' } }));
    assert.equal(rows.length, 1);
    const line = safeLine(rows[0], new Date('2026-11-13T12:00:00Z'));
    assert.equal(line.ok, true); assert.equal(line.ids.tabId, '101');
    assert.doesNotMatch(JSON.stringify(line), /SECRET|Google Chrome|warning/);
    return line.props;
  };
  const outcome = ({ focused, appFrontmost, windowFrontmost, tabActive, frontmostBundleId }) => ({ focused, appFrontmost, windowFrontmost, tabActive, frontmostBundleId });
  const taken = { focused: true, appFrontmost: true, windowFrontmost: true, tabActive: true };
  assert.deepEqual(outcome(await focus({ tabId: '101', profile: 'Alpha', windowId: '100', ...taken, frontmostApp: { name: 'Dia', bundleId: 'company.thebrowser.dia' } })),
    { ...taken, frontmostBundleId: 'company.thebrowser.dia' });
  const missed = { focused: false, appFrontmost: false, windowFrontmost: false, tabActive: true };
  const behind = await focus({ ...missed, title: 'TITLE_SECRET', url: 'https://example.com/?token=URL_SECRET',
    frontmostApp: { name: 'Google Chrome', bundleId: 'com.google.Chrome', title: 'TITLE_SECRET' }, warning: 'Google Chrome is still the frontmost app WARNING_SECRET' });
  assert.deepEqual(outcome(behind), { ...missed, frontmostBundleId: 'com.google.Chrome' });
  for (const key of ['title', 'url', 'frontmostApp', 'name', 'warning']) assert.equal(key in behind, false, key);
  // No readable front app is null; a value that is not a bundle id is dropped.
  for (const frontmostApp of [null, undefined, { name: 'NAME_SECRET', bundleId: '' }, { name: 'NAME_SECRET', bundleId: 7 }]) assert.equal((await focus({ ...missed, frontmostApp })).frontmostBundleId, null);
  for (const bundleId of ['com.example app SECRET', 'https://example.com/?token=SECRET', 'com.example.app\nSECRET', 'a'.repeat(129)]) assert.equal('frontmostBundleId' in await focus({ ...missed, frontmostApp: { bundleId } }), false);
  // Flags that are not booleans are dropped, and a focus without a result still logs.
  const odd = await focus({ focused: 'SECRET', appFrontmost: 1, windowFrontmost: null });
  for (const key of ['focused', 'appFrontmost', 'windowFrontmost', 'tabActive']) assert.equal(key in odd, false, key);
  assert.equal('frontmostBundleId' in (await focus(undefined) || {}), false);
  // How the activation retry went is one of four fixed values.
  const retried = (retry, name = 'tab.focus') => safeLine({ component: 'tabs', name, kind: 'perf', ok: true, props: { retry } }).props?.retry;
  for (const retry of ['open', 'fallback', 'not_running', 'none']) assert.equal(retried(retry), retry);
  for (const retry of ['OPEN', 'SECRET', true, null, undefined]) assert.equal(retried(retry), undefined, String(retry));
  // Only tab.focus carries these fields.
  assert.equal(retried('open', 'tab.close'), undefined);
  const other = safeLine({ component: 'tabs', name: 'tab.close', kind: 'perf', ok: true, props: { ...taken, frontmostBundleId: 'com.google.Chrome' } });
  for (const key of [...Object.keys(taken), 'frontmostBundleId']) assert.equal(key in (other.props || {}), false, key);
});
test('dia_tab_focus logs its activation retry, also when the focus then fails, and never returns it', async () => {
  for (const fails of [false, true]) for (const retry of ['open', undefined]) {
    const rows = [], handlers = new Map();
    createBridge({ logger: row => rows.push(safeLine(row)), server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, readInventory: async () => ({ inventory: native() }),
      windows: { readRegistry: () => [], resolvePendingWindows: async () => ({ registry: [], targets: [] }) },
      dia: { focusDiaTab: async (tabId, { onRetry }) => { if (retry) onRetry(retry); if (fails) throw new Error('recheck failed'); return { tabId, focused: false }; } } });
    const result = await handlers.get('dia_tab_focus')({ tabId: '101' });
    assert.equal(Boolean(result.isError), fails, result.content[0].text); assert.doesNotMatch(result.content[0].text, /retry/);
    const { props = {} } = rows.find(row => row.name === 'tab.focus'); assert.equal(props.retry, retry);
  }
});
test('90 second default deadline is recorded even when handler is abandoned; sink failure preserves reply', async t => {
  const handlers=new Map();
  createBridge({logger:capture,server:{tool:(name,_d,_s,h)=>handlers.set(name,h)},dia:{executeDiaJavascript:()=>new Promise(()=>{})}});
  t.mock.timers.enable({apis:['setTimeout']}); const running=handlers.get('dia_tab_execute')({tabId:'101',javascript:'SCRIPT_SECRET'});
  await Promise.resolve(); await Promise.resolve(); t.mock.timers.tick(90001);
  assert.equal((await running).isError,true); assert.ok(lines('tool.call').some(l=>l.props?.deadlineHit===true));
  const f=new Map();createBridge({logger:()=>{throw Error('log disk');},server:{tool:(n,_d,_s,h)=>f.set(n,h)},dia:{executeDiaJavascript:async()=>({result:'ok'})}});
  assert.ok(!(await f.get('dia_tab_execute')({tabId:'101',javascript:'SCRIPT_SECRET'})).isError);
});

test('launcher uses the shared logger for healthy/no-op and failed relaunch (mock system CLIs)', async t => {
  const dir=mkdtempSync(join(tmpdir(),'dia-launch-log-test-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const cli=fileURLToPath(new URL('../src/log-launcher.js',import.meta.url));
  for(const args of [['login','0','12','0'],['guard','1','35','1'],['heal','0','40','1']]) await promisify(execFile)(process.execPath,[cli,...args],{env:{...process.env,DIA_TOOL_LOG_DIR:dir}});
  const day=new Date().toISOString().slice(0,10);
  for(const line of readFileSync(join(dir,`${day}.ndjson`),'utf8').trim().split('\n').map(JSON.parse)) capture(line);
  outcomes('launcher.run');outcomes('launcher.relaunch');
  let expectedOrigin = 'unknown';
  expectedOrigin = existsSync(new URL('../.git', import.meta.url)) ? 'dev' : 'live';
  for (const line of samples.filter(line => line.component === 'launcher')) {
    assert.match(line.ids.pid, /^\d+$/); assert.match(line.ids.build, /^[a-f0-9]{8}$/);
    assert.equal(line.ids.origin, expectedOrigin);
  }
});
