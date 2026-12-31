import test from 'node:test';
import assert from 'node:assert/strict';
import { closeTargetViaBrowser, socketTransport } from '../src/cdp.js';
import { inventoryCall } from '../src/inventory-context.js';
import { recreateTab } from '../src/tab-recreate.js';
import { classifyWindows, assertWindowNotClosing } from '../src/windows.js';
import { logContext } from '../src/toollog.js';

function fixture(t, { immediate = false, refuse = false } = {}) {
  const originalSocket = socketTransport.create, originalFetch = globalThis.fetch;
  let socket, ack;
  const acknowledged = new Promise(resolve => { ack = resolve; });
  const methods = [];
  class Socket extends EventTarget {
    readyState = 0;
    constructor() { super(); queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); }); }
    message(value) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })); }
    send(text) {
      const {id,method} = JSON.parse(text); methods.push(method);
      queueMicrotask(() => {
        this.message({id,result:method === 'Target.closeTarget' ? {success:!refuse} : {}});
        if (method === 'Target.closeTarget') { if(immediate) this.destroyed('AAAA'); ack(); }
      });
    }
    destroyed(targetId) { this.message({method:'Target.targetDestroyed',params:{targetId}}); }
    terminate() { this.readyState=3;this.dispatchEvent(new Event('close')); }
  }
  socketTransport.create = () => (socket=new Socket());
  globalThis.fetch = async () => new Response(JSON.stringify({webSocketDebuggerUrl:'ws://mock.test/browser'}));
  t.after(() => {socketTransport.create=originalSocket;globalThis.fetch=originalFetch;});
  return {acknowledged,methods,get socket(){return socket;}};
}
for (const immediate of [true,false]) test(`browser close waits for the exact destruction event; immediate=${immediate}`, async t => {
  const f=fixture(t,{immediate});let settled=false;
  const pending=closeTargetViaBrowser('AAAA',{waitForDestroyed:true}).then(value=>{settled=true;return value;});
  await f.acknowledged;
  if(!immediate) {
    await Promise.resolve();assert.equal(settled,false);
    f.socket.destroyed('BBBB');await Promise.resolve();assert.equal(settled,false);
    f.socket.destroyed('AAAA');
  }
  assert.equal((await pending).closed,true);
  assert.deepEqual(f.methods,['Target.setDiscoverTargets','Target.closeTarget']);
});
test('cancelled close wait releases its socket without another close request', async t => {
  const f=fixture(t),controller=new AbortController();
  const pending=inventoryCall.run({signal:controller.signal,noAutoHeal:true},()=>closeTargetViaBrowser('AAAA',{waitForDestroyed:true}));
  await f.acknowledged;controller.abort(new Error('test cancelled'));
  await assert.rejects(pending,/test cancelled/);
  assert.equal(f.methods.filter(m=>m==='Target.closeTarget').length,1);
});
test('refused browser close rejects without waiting for destruction', async t => {
  fixture(t,{refuse:true});
  await assert.rejects(closeTargetViaBrowser('AAAA',{waitForDestroyed:true}),/Browser refused/);
});

async function recreateWithTransport(t, boundary, change) {
  const oldId = 'A'.repeat(32), newId = 'B'.repeat(32);
  const entry = { windowId: '1234', pid: 123, createdAt: 'now', profileName: 'Alpha',
    lifecycleTargets: [{ targetId: oldId, tabId: 'abcd' }] };
  const registry = [entry];
  const native = [{ id: '1234', profiles: [{ name: 'Alpha', tabs: [{ id: 'abcd', url: 'https://original.test/' }] }] }];
  const bindings = new Map([['abcd', { windowId: '1234', targetId: oldId, profileName: 'Alpha' }]]);
  let pages = [{ type: 'page', targetId: oldId, url: 'https://original.test/' }];
  const methods = [], controller = new AbortController();
  const mutate = at => {
    if (at !== boundary) return;
    if (change === 'owner') registry[0] = { ...entry, pid: 999 };
    if (change === 'closing') registry[0] = { ...entry, closing: true };
    if (change === 'url') pages[0] = { ...pages[0], url: 'https://new-human-work.test/checkout' };
    if (change === 'outside') bindings.get('abcd').pendingNavigation = { change: { kind: 'outside', entryId: 2 } };
    if (change === 'cancel') controller.abort(new Error('cancelled during browser setup'));
  };
  class Socket extends EventTarget {
    readyState = 0;
    constructor() {
      super();
      queueMicrotask(() => { mutate('socket'); this.readyState = 1; this.dispatchEvent(new Event('open')); });
    }
    message(value) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })); }
    send(text) {
      const { id, method } = JSON.parse(text); methods.push(method);
      queueMicrotask(() => {
        mutate(method);
        if (method === 'Target.setDiscoverTargets') this.message({ id, result: {} });
        else if (method === 'Browser.getWindowForTarget') this.message({ id, result: { windowId: 1 } });
        else if (method === 'Target.getTargets') this.message({ id, result: { targetInfos: structuredClone(pages) } });
        else if (method === 'Target.closeTarget') {
          pages = pages.filter(page => page.targetId !== oldId);
          this.message({ id, result: { success: true } });
          this.message({ method: 'Target.targetDestroyed', params: { targetId: oldId } });
        } else assert.fail(`Unexpected browser/page method: ${method}`);
      });
    }
    terminate() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  const originalSocket = socketTransport.create, originalFetch = globalThis.fetch;
  socketTransport.create = () => new Socket();
  globalThis.fetch = async () => {
    mutate('version');
    return new Response(JSON.stringify({ webSocketDebuggerUrl: 'ws://mock.test/browser' }));
  };
  t.after(() => { socketTransport.create = originalSocket; globalThis.fetch = originalFetch; });
  const result = await inventoryCall.run({ noAutoHeal: true, signal: controller.signal }, () => logContext.run({ write: () => {} }, () => recreateTab({ tabId: 'abcd' }, {
    targets: async () => structuredClone(pages), inventory: async () => ({ inventory: structuredClone(native) }), readRegistry: () => registry,
    classify: (native, registry, options) => classifyWindows(native, registry, { ...options, pid: 123, alive: () => true }), bindings,
    getWindowForTarget: async () => ({ windowId: 1 }),
    assertNotClosing: (id, registry, options) => assertWindowNotClosing(id, registry, { ...options, ownerAlive: () => true }),
    create: async () => {
      pages.push({ type: 'page', targetId: newId, url: 'https://original.test/' });
      return { targetId: newId, tabId: 'def0', windowId: '5678', keepOpen: false };
    },
    check: async () => {}, closeTarget: (id, options) => closeTargetViaBrowser(id, { ...options, waitForDestroyed: true }),
    closeEmptyWindow: async () => ({ closed: false })
  })));
  return { result, methods, pages, oldId, newId };
}

for (const boundary of ['version', 'socket', 'Target.setDiscoverTargets', 'Browser.getWindowForTarget', 'Target.getTargets']) {
  for (const change of ['owner', 'closing', 'url', 'outside', 'cancel']) {
    test(`recreate keeps old target when ${change} changes during browser ${boundary}`, async t => {
      const { result, methods, pages, oldId, newId } = await recreateWithTransport(t, boundary, change);
      assert.equal(methods.includes('Target.closeTarget'), false);
      assert.equal(result.closedOld, false);
      assert.equal(result.cleanupFailed, true);
      assert.equal(result.newTargetId, newId);
      assert.equal(pages.some(page => page.targetId === oldId), true);
      assert.match(result.cleanupError, /ownership changed|closing|navigated|Outside navigation|cancelled/);
    });
  }
}
test('recreate revalidates on the ready browser socket and closes an unchanged target', async t => {
  const { result, methods, pages, oldId } = await recreateWithTransport(t, null, null);
  assert.equal(result.closedOld, true);
  assert.equal(pages.some(page => page.targetId === oldId), false);
  assert.deepEqual(methods, ['Target.setDiscoverTargets', 'Browser.getWindowForTarget', 'Target.getTargets', 'Target.closeTarget']);
});
