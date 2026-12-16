import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getEventListeners } from 'node:events';
import { performance } from 'node:perf_hooks';
import { inventoryCall } from '../src/inventory-context.js';
import { createWindowLifecycle } from '../src/window-lifecycle.js';

process.env.DIA_AUTO_HEAL = '0';
const cdp = await import('../src/cdp.js');

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-wake-transport-'));
  const target = { type: 'page', targetId: 'wake-target', url: 'https://fixture.test/', webSocketDebuggerUrl: 'ws://fixture.test/page' };
  const calls = [], sockets = [], logs = [];
  let hung = false;
  const originalSocket = cdp.socketTransport.create, originalFetch = globalThis.fetch;
  class Socket extends EventTarget {
    readyState = 0;
    constructor(url) {
      super(); this.url = url; sockets.push(this);
      queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); });
    }
    send(text) {
      const { id, method, params } = JSON.parse(text);
      calls.push({ socket: this, method });
      if (hung && ['Page.enable', 'Page.setWebLifecycleState', 'Runtime.evaluate'].includes(method)) return;
      if (method === 'Page.enable') this.attached = true;
      if (method === 'Runtime.terminateExecution') {
        if (!this.attached) return;
        hung = false;
      }
      const result = method === 'Runtime.evaluate' ? { result: { value: params.expression === 'document.visibilityState' ? 'visible' : 1 } }
        : method === 'Browser.getWindowBounds' ? { bounds: { width: 900, height: 600, left: 0, top: 0, windowState: 'normal' } }
        : method === 'Target.getTargetInfo' ? { targetInfo: { type: 'page', attached: true, url: target.url } } : {};
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) })));
    }
    terminate() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  cdp.socketTransport.create = url => new Socket(url);
  globalThis.fetch = async url => new Response(JSON.stringify(String(url).endsWith('/json/version') ? { webSocketDebuggerUrl: 'ws://fixture.test/browser' } : [target]));
  t.after(() => {
    cdp.closeDownloadSubscriptions();
    cdp.socketTransport.create = originalSocket; globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  });
  await cdp.callTarget(target, 'Runtime.getIsolateId');
  const attached = sockets.find(socket => socket.attached);
  let entry = { windowId: 'agent', pid: process.pid, createdAt: new Date().toISOString(), keepOpen: true,
    frozen: { at: Date.now() - 7 * 3_600_000, windowId: 1, targetIds: [target.targetId] },
    lifecycleTargets: [{ tabId: 'tab', targetId: target.targetId }] };
  const lifecycle = createWindowLifecycle({ dir, read: () => [entry], update: (_, patch) => { entry = { ...entry, ...patch }; return true; },
    classify: windows => windows.map(window => ({ ...window, owner: 'this_session' })), acquire: async () => openSync('/dev/null', 'r'),
    targets: async () => [target], getWindowForTarget: async () => ({ windowId: 1 }),
    callTarget: cdp.callTarget, callBrowser: cdp.callBrowser, breakTargetHang: cdp.breakTargetHang, targetList: cdp.getTargets,
    log: (name, data) => logs.push({ name, ...data }) });
  calls.length = 0; hung = true;
  return { target, attached, calls, logs, get entry() { return entry; }, get hung() { return hung; },
    touch: () => lifecycle.touch({ id: 'agent', owner: 'this_session', activeTabId: 'tab', profiles: [{ name: 'Alpha', tabs: [{ id: 'tab' }] }] }, { tabId: 'tab', targetId: target.targetId }) };
}

test('terminate_active recovers through the attached observer after the real page-session deadline', { timeout: 15_000 }, async t => {
  const f = await fixture(t), started = performance.now();
  await f.touch();
  assert.ok(performance.now() - started <= 15_000);
  const wake = f.logs.at(-1), page = wake.props.pages[0];
  assert.equal(wake.ok, true);
  assert.equal(page.workedStep, 'terminate_active');
  assert.equal(f.hung, false); assert.equal(f.entry.frozen, null);
  assert.equal(f.attached.readyState, 1, 'intermediate cancellation must preserve the recovery session');
  assert.equal(getEventListeners(f.attached, 'message').length, 1, 'expired waiters detach from the observer');
  assert.deepEqual(f.calls.filter(call => call.method === 'Runtime.terminateExecution').map(call => call.socket), [f.attached]);
  const first = page.steps.find(row => row.step === 'page_session');
  assert.equal(first.cdpMethod, 'Page.setWebLifecycleState'); assert.equal(first.ok, false);
  assert.ok(page.steps.some(row => row.step === 'terminate_active' && row.cdpMethod === 'Runtime.evaluate' && row.ok));
  assert.ok(f.calls.every(call => ['Page.enable', 'Page.setWebLifecycleState', 'Runtime.evaluate', 'Runtime.terminateExecution', 'Target.activateTarget', 'Browser.getWindowBounds', 'Browser.setWindowBounds', 'Target.getTargetInfo'].includes(call.method)));
});

test('an already cancelled borrowed-session call sends nothing and retains its observer', async t => {
  const f = await fixture(t), controller = new AbortController(), reason = Error('Tool stopped');
  controller.abort(reason);
  await inventoryCall.run({ signal: controller.signal }, () => assert.rejects(
    cdp.callTarget(f.target, 'Page.setWebLifecycleState', { state: 'active' }, 1000, { reuseSession: true }), error => error === reason));
  assert.equal(f.calls.length, 0); assert.equal(f.attached.readyState, 1);
  assert.equal(getEventListeners(f.attached, 'message').length, 1);
});
