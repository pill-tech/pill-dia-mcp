import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync, openSync, closeSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import net from 'node:net';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { captureGpu, cpuSeconds, parseCapturePs, psCpuDeltas, sampleFrames } from '../src/gpu-capture.js';
import { collectProcessAttribution } from '../src/process-attribution.js';
import { socketTransport, withBrowserDiagnostics } from '../src/cdp.js';
import { safeLine, logContext } from '../src/toollog.js';

const ps = `1 0 Sat Nov 21 01:00:00 2026 1.0 1:01.20 /Applications/Dia.app/Contents/MacOS/Dia
2 1 Sat Nov 21 01:00:01 2026 20.0 0:30.50 /Dia Helper --type=gpu-process
3 1 Sat Nov 21 01:00:02 2026 80.0 0:20.00 /Dia Helper --type=renderer
4 0 Sat Nov 21 01:00:00 2026 40.0 10:30.50 /System/WindowServer -daemon
5 0 Sat Nov 21 01:00:00 2026 99.0 10:30.50 /Other/Browser --type=gpu-process`;
const inventory = [{ id: 'owned', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: 'tab', url: 'https://canvas.test/private' }] }] }];
const registry = [{ windowId: 'owned', pid: process.pid, seedTargetId: 'main' }];
function fixture(t, mode = 'normal') {
  const dir = mkdtempSync(join(tmpdir(), 'dia-capture-test-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requests = [], events = [], sockets = []; let reads = 0;
  const counts = {};
  const trace = JSON.stringify({ traceEvents: [
    { name: 'TracingStartedInBrowser', args: { data: { frames: [{ frame: 'main', processId: 3, url: 'https://canvas.test/private' }] } } },
    { name: 'Paint', ph: 'X', pid: 3, dur: 1000, args: { data: { frame: 'main' } } }
  ] });
  class Socket extends EventTarget {
    readyState = 1;
    constructor() { super(); sockets.push(this); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    event(message) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }
    send(text) {
      const request = JSON.parse(text), { method, id } = request; requests.push(request);
      counts[method] = (counts[method] || 0) + 1;
      if (mode === 'target-slow-once' && method === 'Target.getTargets' && counts[method] === 1) return;
      const step = method === 'SystemInfo.getProcessInfo' ? counts[method] <= 2 && mode === 'SystemInfo.before' ? 'SystemInfo.before' : counts[method] === 1 ? 'SystemInfo.before' : 'SystemInfo.after' : method;
      if (mode === step) { queueMicrotask(() => this.event({ id, error: { message: 'forced failure https://private.test/secret?token=1 PRIVATE' } })); return; }
      if (mode === 'hang' && method === 'IO.read') return;
      if (mode === 'cleanup-hang' && ['Tracing.end', 'IO.close'].includes(method)) return;
      let result = {};
      if (method === 'Target.getTargets') result = { targetInfos: [{ type: 'page', targetId: 'main', browserContextId: 'ctx', url: 'https://canvas.test/private', title: 'PRIVATE' }] };
      if (method === 'SystemInfo.getProcessInfo') result = { processInfo: [{ id: 3, type: 'renderer', cpuTime: ++reads }] };
      if (method === 'IO.read') result = { data: mode === 'trace.parse' ? '{PRIVATE' : trace, eof: true };
      queueMicrotask(() => {
        this.event({ id, result });
        if (method === 'Tracing.end') this.event({ method: 'Tracing.tracingComplete', params: { stream: mode === 'Tracing.complete' ? undefined : 'trace' } });
      });
    }
    terminate() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  t.mock.method(socketTransport, 'create', url => { assert.match(url, /\/devtools\/browser\//); return new Socket(); });
  t.mock.method(globalThis, 'fetch', async url => {
    assert.match(url, /\/json\/version$/); return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://mock/devtools/browser/capture' }) };
  });
  const options = { dir, out: join(dir, 'captures'), run: async () => ({ stdout: ps }), samples: false,
    snapshot: () => ({ inventory, readAt: Date.now() }), registry: () => registry,
    log: fields => events.push(safeLine({ name: 'resource.gpu_capture', component: 'resources', kind: 'event', ...fields })) };
  return { dir, options, requests, events, sockets };
}
test('full capture sends only browser diagnostics, with no page sessions or unfreeze', async t => {
  const f = fixture(t);
  const lifecycleEvents = [];
  const result = await logContext.run({ write: value => lifecycleEvents.push(value) }, () => captureGpu(f.options));
  assert.equal(lifecycleEvents.some(row => row.name === 'window.unfreeze'), false);
  assert.equal(result.attribution, 'ok'); assert.equal(result.topAttribution.windowId, 'owned');
  assert.equal(result.attributionReason, undefined);
  // Browser.getWindowForTarget is answered from the browser's tab strip, never by a renderer.
  const allowed = new Set(['Target.getTargets', 'SystemInfo.getProcessInfo', 'Browser.getWindowForTarget', 'Tracing.start', 'Tracing.end', 'IO.read', 'IO.close']);
  assert.ok(f.requests.some(row => row.method === 'Browser.getWindowForTarget'));
  for (const request of f.requests) { assert.ok(allowed.has(request.method), request.method); assert.equal(request.sessionId, undefined); }
  assert.ok(f.requests.some(row => row.method === 'Tracing.start'));
  assert.ok(f.sockets.every(socket => socket.readyState === 3));
  assert.equal(f.events.length, 1); assert.equal(f.events.some(row => row.name === 'window.unfreeze'), false);
  assert.doesNotMatch(JSON.stringify(f.events), /PRIVATE|private|https:|\/Dia|\/System/);
  const file = join(f.dir, result.file); assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(file)).perWindow[0].paints, 1);
});
test('capture deadline aborts stream IO, closes stream/socket and logs partial', async t => {
  const f = fixture(t, 'hang');
  const result = await captureGpu({ ...f.options, budgetMs: 3200 });
  assert.equal(result.attribution, 'unavailable'); assert.equal(result.attributionReason, 'cdp_cancelled');
  assert.equal(f.events.length, 1); assert.ok(f.sockets.every(socket => socket.readyState === 3));
  assert.ok(f.requests.some(row => row.method === 'IO.close'));
  assert.equal(f.requests.filter(row => row.method === 'IO.close').length, 1);
});

test('browser cleanup transport timeout runs no port or screen-lock probes beyond its budget', async t => {
  const f = fixture(t, 'cleanup-hang'), probes = { port: 0, native: 0 };
  t.mock.method(net, 'createConnection', () => { probes.port++; throw new Error('forbidden port probe'); });
  t.mock.method(childProcess, 'execFileSync', () => { probes.native++; return ''; });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await withBrowserDiagnostics(async cdp => {
    for (const method of ['Tracing.end', 'IO.close']) {
      const error = await cdp.cleanup(method, { handle: 'stream' }, 5).catch(error => error);
      assert.equal(error.timeoutMs, 5);
      assert.equal(error.cdpStep, undefined);
      assert.deepEqual(probes, { port: 0, native: 0 });
    }
  });
  assert.ok(f.sockets.every(socket => socket.readyState === 3));
});

for (const changed of ['reused PID', 'second ps failure']) test(`capture cannot publish renderer CPU with ${changed}`, async t => {
  const f = fixture(t); let reads = 0;
  const result = await captureGpu({ ...f.options, run: async () => {
    if (++reads === 2) {
      if (changed === 'second ps failure') throw new Error('ps failed');
      return { stdout: ps.replace('01:00:02', '01:00:03') };
    }
    if (changed === 'second ps failure' && reads > 2) throw new Error('ps failed');
    return { stdout: ps };
  } });
  assert.equal(result.topAttribution.windowId, null);
  assert.equal(result.perWindow[0].cpuSecDelta, null);
  const saved = JSON.parse(readFileSync(join(f.dir, result.file)));
  assert.equal(saved.perRenderer[0].cpuSecDelta, null);
});

for (const step of ['Target.getTargets', 'SystemInfo.before', 'Tracing.start', 'Tracing.end', 'Tracing.complete', 'IO.read', 'IO.close', 'trace.parse', 'SystemInfo.after']) {
  test(`failed ${step} names the step in file and log and preserves independent evidence`, async t => {
    const f = fixture(t, step);
    const result = await captureGpu({ ...f.options, reason: 'auto', attribute: options => collectProcessAttribution({ ...options, traceMs: 0 }) });
    assert.equal(result.failedStep, step);
    assert.equal(result.errorClass, step === 'trace.parse' ? 'SyntaxError' : 'Error');
    assert.equal(result.partial, true);
    assert.ok(result.completedSteps.includes('pid_window_map'));
    assert.ok(result.steps.some(row => row.step === step && row.status === 'error' && row.durationMs >= 0));
    assert.equal(f.events[0].ok, false);
    const saved = JSON.parse(readFileSync(join(f.dir, result.file)));
    for (const key of ['failedStep', 'errorClass', 'errorMessage', 'steps', 'completedSteps', 'failures']) assert.deepEqual(saved[key], f.events[0].props[key]);
    assert.equal(saved.psAfter.length, 4);
    assert.ok(saved.perRenderer.length > 0);
    assert.equal(saved.perWindow[0].windowId, 'owned');
    assert.ok(saved.targetProcesses.length > 0 || step === 'Target.getTargets');
    if (['Tracing.start', 'Tracing.end', 'Tracing.complete', 'IO.read', 'trace.parse'].includes(step)) assert.equal(result.topAttribution.windowId, null);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|private|https:|secret|token/);
    assert.ok(f.requests.every(request => !request.sessionId && !/attach|Lifecycle|activate/i.test(request.method)));
  });
}

for (const failedStep of ['ps.before', 'ps.after', 'inventory', 'registry', 'pid_window_map', 'browser.connect']) {
  test(`failed ${failedStep} persists diagnostics and permits other capture work`, async t => {
    const f = fixture(t); let psCalls = 0;
    const fail = () => { throw Object.assign(new Error('PRIVATE /secret https://private.test/token'), { name: 'TypeError' }); };
    const result = await captureGpu({ ...f.options,
      run: async () => { psCalls++; if (failedStep === 'ps.before' && psCalls <= 2 || failedStep === 'ps.after' && psCalls >= 2) fail(); return { stdout: ps }; },
      ...(failedStep === 'inventory' ? { snapshot: fail } : {}), ...(failedStep === 'registry' ? { registry: fail } : {}),
      attribute: options => collectProcessAttribution({ ...options, traceMs: 0,
        ...(failedStep === 'pid_window_map' ? { inventory: [null] } : {}),
        ...(failedStep === 'browser.connect' ? { browser: (_op, { step }) => step('browser.connect', fail, { retry: true }) } : {}) }) });
    assert.equal(result.failedStep, failedStep);
    assert.equal(result.errorClass, 'TypeError');
    assert.equal(f.events[0].props.failedStep, failedStep);
    const saved = JSON.parse(readFileSync(join(f.dir, result.file)));
    assert.equal(saved.failedStep, failedStep);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|private|secret|token/);
    if (['ps.before', 'ps.after'].includes(failedStep)) {
      assert.equal(result.topAttribution.windowId, null);
      assert.equal(saved.perWindow[0].cpuSecDelta, null);
      assert.ok(saved.traceBytes > 0);
    }
    if (failedStep === 'pid_window_map') {
      assert.ok(saved.traceBytes > 0);
      assert.ok(saved.perRenderer.length > 0);
    }
  });
}

test('a slow first ps is retried once and a recovered read does not mark the capture partial', async t => {
  const f = fixture(t); let calls = 0;
  const result = await captureGpu({ ...f.options, attribute: options => collectProcessAttribution({ ...options, traceMs: 0 }), run: async () => {
    if (++calls === 1) throw Object.assign(new Error('Command failed /PRIVATE'), { killed: true, signal: 'SIGKILL' });
    return { stdout: ps };
  } });
  assert.equal(calls, 3);
  assert.equal(result.failedStep, undefined);
  assert.equal(result.partial, undefined);
  assert.equal(result.steps.find(row => row.status === 'error').errorClass, 'TimeoutError');
  assert.equal(result.topAttribution.windowId, 'owned');
});

test('CDP latency retries only the read and does not open or wake frozen pages', async t => {
  const f = fixture(t, 'target-slow-once');
  const result = await captureGpu({ ...f.options, registry: () => [{ ...registry[0], frozen: { targetIds: ['main'] } }],
    snapshot: () => ({ readAt: Date.now(), inventory: [...inventory, { id: 'other-window', profiles: [] }] }),
    attribute: options => collectProcessAttribution({ ...options, traceMs: 0 }) });
  assert.equal(result.steps.find(row => row.status === 'error').step, 'Target.getTargets');
  assert.equal(result.steps.find(row => row.status === 'error').errorClass, 'TimeoutError');
  assert.equal(result.failedStep, undefined);
  assert.equal(result.perWindow[0].frozen, true);
  assert.equal(result.perWindow.length, 2);
  assert.equal(f.requests.filter(row => row.method === 'Target.getTargets').length, 2);
  assert.equal(f.requests.filter(row => row.method === 'Tracing.start').length, 1);
  assert.ok(f.requests.every(row => row.sessionId === undefined && !/attach|activate|Lifecycle/.test(row.method)));
});

test('failed trace wait names Tracing.record and still samples processes after cleanup', async t => {
  const f = fixture(t);
  const result = await captureGpu({ ...f.options, attribute: options => collectProcessAttribution({ ...options,
    wait: () => { throw new TypeError('PRIVATE'); } }) });
  assert.equal(result.failedStep, 'Tracing.record');
  assert.equal(result.errorClass, 'TypeError');
  assert.ok(result.completedSteps.includes('SystemInfo.after'));
  assert.ok(f.requests.some(row => row.method === 'Tracing.end'));
});

test('failed setup still persists a capture; failed persistence still logs a named error', async t => {
  const f = fixture(t);
  const result = await captureGpu({ ...f.options, acquire: () => { throw new TypeError('PRIVATE'); } });
  assert.equal(result.failedStep, 'state');
  assert.equal(JSON.parse(readFileSync(join(f.dir, result.file))).errorClass, 'TypeError');
  const out = join(f.dir, 'not-a-directory'); writeFileSync(out, 'file');
  const failed = await captureGpu({ ...f.options, out, attribute: async () => ({ attribution: 'unavailable' }) });
  assert.equal(failed.failedStep, 'capture.file');
  assert.equal(failed.errorClass, 'SystemError');
  assert.equal(failed.attributionReason, 'capture_file_failed');
  assert.equal(f.events.at(-1).props.failedStep, 'capture.file');
});
test('shared cooldown, capture lock and newest-20 retention', async t => {
  const f = fixture(t); let at = Date.now();
  const options = { ...f.options, now: () => at, attribute: async () => ({ attribution: 'unavailable', attributionReason: 'frame_pid_mapping_missing' }) };
  await captureGpu(options);
  const blocked = await captureGpu({ ...options, reason: 'auto' }); assert.equal(blocked.skipped, 'cooldown');
  assert.equal(f.events.length, 1);
  const busy = await captureGpu({ ...options, acquire: async () => null }); assert.equal(busy.skipped, 'capture_busy');
  for (let i = 0; i < 21; i++) { at++; await captureGpu(options); }
  assert.equal(readdirSync(options.out).length, 20);
});
test('ps snapshot excludes unrelated GPU, detects PID reuse and parses mac CPU formats', () => {
  const rows = parseCapturePs(ps); assert.equal(rows.length, 4); assert.equal(rows[1].cpuTime, 30.5);
  const reused = psCpuDeltas(rows, [{ ...rows[1], startTime: rows[1].startTime + 1, cpuTime: 60 }]);
  assert.equal(reused[0].cpuSecDelta, null);
  for (const [input, expected] of [['0:01.23', 1.23], ['123:45.67', 7425.67], ['1:02:03', 3723], ['1-02:03:04', 93784], ['0:60', null]]) assert.equal(cpuSeconds(input), expected);
});
test('stack summaries retain at most top 30 frames per thread and omit file paths', () => {
  const result = sampleFrames('Call graph:\nThread_123 name\n' + Array.from({ length: 50 }, (_, i) => ` + ${i} PaintFrame (in /private/path/Dia) [0x123]`).join('\n'));
  assert.equal(result[0].frames.length, 30); assert.equal(result[0].frames[0].weight, 49);
  assert.doesNotMatch(JSON.stringify(result), /private|path|0x123/);
});

test('optional sample permission failures preserve capture and retain only bounded diagnostics', async t => {
  const f = fixture(t);
  const result = await captureGpu({ ...f.options, samples: true, attribute: async () => ({ attribution: 'unavailable',
    perRenderer: [{ pid: 3, cpuSecDelta: 1 }] }), run: async file => {
    if (file === '/usr/bin/sample') throw Object.assign(new Error('denied'), { stderr: 'task_for_pid permission denied /private/path\nMORE' });
    return { stdout: ps };
  } });
  assert.deepEqual(result.sample, { gpu: 'unavailable', renderer: 'unavailable' });
  const saved = JSON.parse(readFileSync(join(f.dir, result.file)));
  assert.equal(saved.stacks.gpu.reason, 'sample_permission_denied');
  assert.equal(saved.stacks.renderer.reason, 'sample_permission_denied');
  assert.equal(result.failedStep, 'sample.gpu');
  assert.ok(result.failures.some(row => row.step === 'sample.renderer'));
  assert.equal(result.partial, undefined);
  assert.doesNotMatch(JSON.stringify(saved.stacks), /private|MORE/);
});
