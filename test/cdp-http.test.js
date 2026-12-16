import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { errorTag, logContext, safeLine } from '../src/toollog.js';
import { createBusyEpisodes } from '../src/busy-episodes.js';

let mode, status, requests;
const sockets = new Set();
const server = createServer((request, response) => {
  requests.push(request.url);
  if (mode === 'no_headers') return;
  response.writeHead(status, { 'content-type': 'application/json' }); response.flushHeaders();
  if (mode === 'headers_only') return;
  if (mode === 'partial_body') { response.write('['); return; }
  response.end(request.url === '/json/list' ? '[]' : request.url === '/json/version' ? '{}' : 'Target updated');
});
server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
server.listen(0, '127.0.0.1'); await once(server, 'listening');
after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
const endpoint = `http://127.0.0.1:${server.address().port}`, timeoutMs = 1000;
// Node timers can fire about 1 ms early against performance.now().
const TIMER_SLACK_MS = 5;
process.env.DIA_CDP_ENDPOINT = endpoint; process.env.DIA_CDP_HTTP_TIMEOUT_MS = String(timeoutMs); process.env.DIA_AUTO_HEAL = '0';
const { getVersion, getTargets, activateTarget, closeTarget } = await import('../src/cdp.js');

const endpoints = [
  { name: 'version', path: '/json/version', step: 'version_fetch', event: 'cdp.version_fetch', run: () => getVersion(), value: {} },
  { name: 'targets', path: '/json/list', step: 'target_list', event: 'cdp.target_list', run: () => getTargets(), value: [] },
  { name: 'activate', path: '/json/activate/test-target', step: 'command', event: 'cdp.command', run: () => activateTarget('test-target'), value: { targetId: 'test-target', result: 'Target updated' } },
  { name: 'close', path: '/json/close/test-target', step: 'command', event: 'cdp.command', run: () => closeTarget('test-target'), value: { targetId: 'test-target', result: 'Target updated' } }
];

for (const entry of endpoints) for (const phase of ['no_headers', 'headers_only', 'partial_body', 'complete']) {
  test(`${entry.name} observes the entire HTTP response: ${phase}`, async () => {
    mode = phase; status = 200; requests = [];
    const lines = [];
    const result = await logContext.run({ write: row => lines.push(safeLine(row)), callId: '123' }, () => entry.run().catch(error => error));
    assert.deepEqual(requests, [entry.path]);
    assert.equal(lines.length, 1); const row = lines[0];
    assert.equal(row.name, entry.event);
    if (phase === 'complete') {
      assert.deepEqual(result, entry.value); assert.equal(row.ok, true);
      assert.equal(row.props?.portListening, undefined); assert.equal(row.props?.screenLocked, undefined);
      return;
    }
    assert.ok(result instanceof Error);
    assert.match(result.message, new RegExp(`^Timed out after ${timeoutMs}ms fetching ${endpoint}${entry.path}`));
    assert.match(result.message, /Dia is running but busy .*wait and retry, do not restart Dia\./);
    assert.equal(errorTag(result), 'cdp_timeout');
    assert.equal(row.ok, false); assert.equal(row.error.tag, 'cdp_timeout');
    assert.equal(row.props.cdpStep, entry.step); assert.equal(row.props.cdpFailure, 'timeout');
    assert.equal(row.props.portListening, true);
    assert.equal(typeof row.props.appleScriptInFlightMachine, 'number');
    assert.equal(typeof row.props.appleScriptStallActive, 'boolean');
    assert.ok(row.props.screenLocked === null || typeof row.props.screenLocked === 'boolean');
    assert.ok(row.durationMs >= timeoutMs - TIMER_SLACK_MS);
    const busy = createBusyEpisodes(); busy.add(row);
    assert.deepEqual(busy.finish()[0].cdpTimeoutsByStep, { [entry.step]: 1 });
  });
}

for (const entry of endpoints.filter(entry => entry.step === 'command')) {
  test(`${entry.name} records an HTTP error after consuming its body`, async () => {
    mode = 'complete'; status = 500; requests = [];
    const lines = [];
    const result = await logContext.run({ write: row => lines.push(safeLine(row)) }, () => entry.run().catch(error => error));
    assert.match(result.message, new RegExp(`^Unable to ${entry.name} Dia tab: CDP HTTP 500: Target updated`));
    assert.deepEqual(requests, [entry.path]);
    assert.equal(lines.length, 1); assert.equal(lines[0].ok, false); assert.equal(lines[0].name, 'cdp.command');
    assert.equal(lines[0].props.cdpStep, 'command'); assert.equal(lines[0].props.cdpFailure, 'other');
    assert.equal(lines[0].props.portListening, undefined); assert.doesNotMatch(result.message, /do not restart Dia/);
  });
}

for (const entry of endpoints.filter(entry => entry.step !== 'command')) for (const phase of ['no_headers', 'partial_body']) {
  test(`wake cancellation closes the actual ${entry.name} HTTP request during ${phase}`, { timeout: 5000 }, async t => {
    const { inventoryCall } = await import('../src/inventory-context.js');
    mode = phase; status = 200; requests = [];
    let entered;
    const ready = new Promise(resolve => { entered = resolve; });
    let closed;
    const requestClosed = new Promise(resolve => { closed = resolve; });
    server.once('request', (_request, response) => {
      response.once('close', closed);
      if (phase === 'no_headers') entered();
    });
    if (phase === 'partial_body') {
      const fetch = globalThis.fetch;
      t.mock.method(globalThis, 'fetch', async (...args) => {
        const response = await fetch(...args), text = response.text.bind(response);
        response.text = () => { const body = text(); entered(); return body; };
        return response;
      });
    }
    const controller = new AbortController(), reason = Error('Wake deadline exceeded');
    const lines = [];
    const result = logContext.run({ write: row => lines.push(safeLine(row)) }, () => inventoryCall.run({ signal: controller.signal, noAutoHeal: true }, () => entry.run().catch(error => error)));
    await ready; controller.abort(reason);
    assert.equal(await result, reason);
    await requestClosed;
    assert.equal(lines.at(-1).error.tag, 'cdp_cancelled');
    assert.deepEqual(requests, [entry.path]);
  });
}
