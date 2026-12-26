import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBridge } from '../src/server.js';
import { getBrowserTargets, socketTransport } from '../src/cdp.js';

const favicon = `data:image/png;base64,${'A'.repeat(24 * 1024)}`;
const info = { targetId: 'T1', type: 'page', title: 'Example', url: 'https://example.test/', attached: false, canAccessOpener: false, browserContextId: 'ctx' };
const listed = { id: 'T1', type: 'page', title: 'Listed title', url: 'https://listed.test/', description: 'listed description', faviconUrl: favicon,
  devtoolsFrontendUrl: '/devtools/inspector.html?ws=mock.test/devtools/page/T1', webSocketDebuggerUrl: 'ws://mock.test/devtools/page/T1' };

test('getBrowserTargets takes only the socket URL from /json/list', async t => {
  const unlisted = { ...info, targetId: 'T2', title: 'Unlisted' };
  class Socket extends EventTarget {
    readyState = 0;
    constructor() { super(); queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); }); }
    send(text) {
      const { id, method } = JSON.parse(text);
      assert.equal(method, 'Target.getTargets');
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result: { targetInfos: [info, unlisted] } }) })));
    }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new Event('close')); }
    terminate() { this.close(); }
  }
  t.mock.method(socketTransport, 'create', () => new Socket());
  t.mock.method(globalThis, 'fetch', async url => new Response(JSON.stringify(/\/json\/version$/.test(url)
    ? { webSocketDebuggerUrl: 'ws://mock.test/devtools/browser/b' } : [listed])));

  const targets = await getBrowserTargets();
  assert.deepEqual(targets, [
    { ...info, webSocketDebuggerUrl: listed.webSocketDebuggerUrl },
    { ...unlisted, webSocketDebuggerUrl: undefined }
  ]);
  for (const key of ['faviconUrl', 'devtoolsFrontendUrl', 'description', 'id']) assert.ok(targets.every(target => !(key in target)), key);
});

function bridge(target) {
  const handlers = new Map();
  createBridge({ logger: () => {}, toolTimeoutMs: 5000, gpuBurst: null, server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    readInventory: async () => ({ inventory: [{ id: '100', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: '101', url: info.url }] }] }] }),
    windows: { readRegistry: () => [], resolvePendingWindows: async () => ({ registry: [], targets: [] }) },
    cdp: { getBrowserTargets: async () => [target], getBrowserContexts: async () => [], getVersion: async () => ({}),
      evaluateTarget: async () => ({ result: { value: { url: info.url, title: info.title, readyState: 'complete', text: '' } } }),
      callTarget: async (_target, method) => method === 'Page.captureScreenshot' ? { data: 'iVBORw0KGgo=' } : {} } });
  return async (tool, args) => {
    const reply = await handlers.get(tool)({ profileName: 'Alpha', tabId: '101', ...args });
    assert.ok(!reply.isError, JSON.stringify(reply));
    return reply.content[0].text;
  };
}

const calls = [
  ['dia_page_state', {}],
  ['dia_evaluate', { expression: '1', awaitPromise: true, returnByValue: true }],
  ['dia_cdp', { method: 'Page.getLayoutMetrics', params: {} }],
  ['dia_cdp', { method: 'Page.captureScreenshot', params: {} }]
];
for (const [tool, args] of calls) test(`${tool}${args.method ? ` ${args.method}` : ''} replies with compact target metadata only`, async () => {
  const text = await bridge({ ...listed, ...info })(tool, args);
  assert.deepEqual(JSON.parse(text).target, info, 'undefined optional fields are left out too');
  assert.ok(text.length < 2048, `reply is ${text.length} characters`);

  const opened = { ...info, openerId: 'T0', openerFrameId: 'F0', subtype: 'prerender' };
  assert.deepEqual(JSON.parse(await bridge({ ...listed, ...opened })(tool, args)).target, opened);
});
