import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getSystemProcessInfo, socketTransport, withBrowserDiagnostics } from '../src/cdp.js';
import { inventoryCall } from '../src/inventory-context.js';

function fixture(t, mode = 'success') {
  const originalFetch = globalThis.fetch, originalSocket = socketTransport.create;
  const methods = [], sockets = [];
  class Socket extends EventTarget {
    readyState = 0;
    constructor() {
      super(); sockets.push(this);
      if (mode !== 'socket-hang') queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); });
    }
    send(text) {
      const { id, method } = JSON.parse(text); methods.push(method);
      if (mode === 'command-hang') return;
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id,
        ...(mode === 'unsupported' ? { error: { code: -32601, message: 'Not supported' } } : { result: { processInfo: [{ id: 1, type: 'browser', cpuTime: 2 }] } }) }) })));
    }
    terminate() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  socketTransport.create = () => new Socket();
  globalThis.fetch = async (_url, options) => {
    assert.equal(inventoryCall.getStore().noAutoHeal, true);
    if (mode === 'down') throw new TypeError('fetch failed');
    return { ok: true, json: async () => {
      if (mode === 'body-hang') return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
      return { webSocketDebuggerUrl: 'ws://mock.test/browser' };
    } };
  };
  t.after(() => { globalThis.fetch = originalFetch; socketTransport.create = originalSocket; });
  return { methods, sockets };
}

test('optional process info reads the browser target and closes its socket', async t => {
  const f = fixture(t), result = await getSystemProcessInfo();
  assert.deepEqual(result, { processInfo: [{ id: 1, type: 'browser', cpuTime: 2 }] });
  assert.deepEqual(f.methods, ['SystemInfo.getProcessInfo']); assert.equal(f.sockets[0].readyState, 3);
});
for (const mode of ['unsupported', 'down']) test(`optional process info ${mode} rejects without browser recovery`, async t => {
  const f = fixture(t, mode); await assert.rejects(getSystemProcessInfo());
  assert.ok(f.sockets.every(socket => socket.readyState === 3));
});
for (const mode of ['body-hang', 'socket-hang', 'command-hang']) test(`one deadline bounds ${mode} and closes optional diagnostics`, async t => {
  const f = fixture(t, mode); t.mock.timers.enable({ apis: ['setTimeout'] });
  const work = getSystemProcessInfo();
  const rejected = assert.rejects(work, /Process info deadline/);
  // Flush the fetch/json/socket setup microtasks before advancing the clock.
  for (let i = 0; i < 10; i++) await Promise.resolve();
  t.mock.timers.tick(3000); await rejected;
  assert.ok(f.sockets.every(socket => socket.readyState === 3));
});
test('already aborted diagnostics never open a socket', async t => {
  const f = fixture(t), controller = new AbortController(); controller.abort(new Error('stopped'));
  await assert.rejects(getSystemProcessInfo({ signal: controller.signal }), /stopped/); assert.equal(f.sockets.length, 0);
});
test('a version answer that is no JSON is never quoted by a diagnostic read', async t => {
  const f = fixture(t); let body = 'S3CR3T:x@h';
  globalThis.fetch = async () => new Response(body);
  for (const read of [() => getSystemProcessInfo(), () => withBrowserDiagnostics(async () => {})]) {
    await assert.rejects(read(), error => { assert.match(error.message, /^CDP returned invalid JSON from http:\/\/[^ ]+\/json\/version$/); return true; });
  }
  assert.equal(f.sockets.length, 0);
  // Any other failure of the body is passed on as it is.
  const broken = new TypeError('terminated');
  globalThis.fetch = async () => ({ ok: true, json: async () => { throw broken; } });
  await assert.rejects(getSystemProcessInfo(), error => error === broken);
});
