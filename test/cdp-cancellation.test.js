import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getSystemProcessInfo } from '../src/cdp.js';
import { diagnoseCdpFailure } from '../src/cdp-diagnostics.js';
import { cdpFailure } from '../src/cdp-metadata.js';
import { errorTag, logContext, safeLine } from '../src/toollog.js';
import { sweepFailureMetadata } from '../src/sweep-metadata.js';
import { createResourceSampler } from '../src/resource-sample.js';

function pendingFetch(t) {
  const original = globalThis.fetch;
  let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  globalThis.fetch = async (_url, { signal }) => new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    entered();
  });
  t.after(() => { globalThis.fetch = original; });
  return ready;
}
function capture(fn) {
  const lines = [];
  return logContext.run({ write: row => lines.push(safeLine(row)) }, async () => ({ value: await fn(), lines }));
}
function cancelled(error, row, reason) {
  assert.equal(error, reason);
  assert.equal(error.cdpStep, 'version_fetch');
  assert.equal(error.cdpFailure, 'cancelled');
  assert.equal(errorTag(error), 'cdp_cancelled');
  assert.equal(row.error.tag, 'cdp_cancelled');
  assert.equal(row.props.cdpFailure, 'cancelled');
  assert.equal(row.error.message, 'CDP request cancelled');
  for (const field of ['portListening', 'appleScriptInFlightMachine', 'appleScriptStallActive', 'screenLocked']) {
    assert.equal(error[field], undefined); assert.equal(row.props[field], undefined);
  }
  assert.doesNotMatch(error.message, /Dia is running but busy/);
}

for (const [label, reason] of [
  ['shutdown', Error('Sweep stopped')],
  ['step budget', Object.assign(Error('cdp_timeout'), { sampleCode: 'cdp_timeout' })],
  ['tool deadline', Error('dia_profiles timed out after 90000ms')],
  ['default abort', new DOMException('This operation was aborted', 'AbortError')],
  ['timeout signal', new DOMException('The operation was aborted due to timeout', 'TimeoutError')]
]) test(`caller ${label} during version fetch is cancelled without rewriting its error`, async t => {
  const ready = pendingFetch(t), controller = new AbortController();
  const message = reason.message;
  const running = capture(() => getSystemProcessInfo({ signal: controller.signal }).catch(error => error));
  await ready; controller.abort(reason);
  const { value, lines } = await running;
  cancelled(value, lines[0], reason);
  assert.equal(value.message, message);
});

test('cancelled diagnosis skips port and stall probes even for a deadline-looking reason', async () => {
  const reason = Error('cdp_timeout');
  const forbidden = () => assert.fail('cancelled requests need no diagnostics');
  const error = await diagnoseCdpFailure(reason, 'version_fetch', 'http://invalid.test', 3000,
    { cancelled: true, probe: forbidden, activity: forbidden, locked: forbidden });
  assert.equal(cdpFailure(error), 'cancelled');
  assert.equal(errorTag(error), 'cdp_cancelled');
  assert.equal(sweepFailureMetadata(error, 'read_targets').failureClass, 'cdp_cancelled');
  assert.equal(safeLine({ component: 'windows', name: 'windows.sweep', kind: 'error', ok: false,
    props: { failures: ['cdp_cancelled'] } }).props.failures[0], 'cdp_cancelled');
});

test('sampler step budget cancels its version fetch before the process-info deadline', async t => {
  const ready = pendingFetch(t), timers = [];
  const dir = mkdtempSync(join(tmpdir(), 'dia-cancel-sample-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let fetchDone, reason;
  const fetched = new Promise(resolve => { fetchDone = resolve; });
  const sample = createResourceSampler({ dir, emit: () => {},
    ps: async () => ({ stdout: readFileSync(new URL('./fixtures/resource-ps-1116.txt', import.meta.url), 'utf8') }),
    schedule: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    cancel: timer => { if (timer) timer.cancelled = true; },
    processInfo: async ({ signal }) => {
      try { return await getSystemProcessInfo({ signal }); }
      catch (error) { reason = signal.reason; throw error; }
      finally { fetchDone(); }
    }
  });
  const running = capture(async () => { await sample({ trigger: 'startup', windows: [] }); await fetched; return reason; });
  await ready;
  const budget = timers.find(timer => timer.ms === 3000 && !timer.cancelled);
  assert.ok(budget); budget.fn();
  const { value, lines } = await running;
  cancelled(value, lines.find(row => row.name === 'cdp.version_fetch'), reason);
  assert.equal(reason.sampleCode, 'cdp_timeout');
});

for (const phase of ['headers', 'partial_body']) test(`caller cancellation during version ${phase} stays cancelled`, async t => {
  let received;
  const ready = new Promise(resolve => { received = resolve; });
  const sockets = new Set(), server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' }); response.flushHeaders();
    if (phase === 'partial_body') response.write('{');
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  // Keep cdp.js's configured URL and redirect only this test's fetch.
  const original = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    const response = await original(`http://127.0.0.1:${server.address().port}/json/version`, options);
    const json = response.json.bind(response);
    response.json = () => { const body = json(); received(); return body; };
    return response;
  };
  t.after(() => { globalThis.fetch = original; });
  const controller = new AbortController(), reason = Error('Sweep stopped');
  const running = capture(() => getSystemProcessInfo({ signal: controller.signal }).catch(error => error));
  await ready;
  controller.abort(reason);
  const { value, lines } = await running;
  assert.equal(value.cdpFailure, 'cancelled');
  assert.equal(lines[0].error.tag, 'cdp_cancelled');
  assert.equal(value.portListening, undefined);
  assert.doesNotMatch(value.message, /Dia is running but busy/);
});
