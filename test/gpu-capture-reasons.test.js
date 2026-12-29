import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { captureGpu } from '../src/gpu-capture.js';
import { collectProcessAttribution, validateRendererIdentities, explainAttribution, scanTraceEvents, parseTrace } from '../src/process-attribution.js';
import { abortSource } from '../src/gpu-capture-steps.js';
import { socketTransport } from '../src/cdp.js';
import { safeLine } from '../src/toollog.js';
import { summarizeDay } from '../src/log-rollup.js';
import { formatReport } from '../src/log-report.js';

const ps = `1 0 Sat Nov 21 01:00:00 2026 1.0 1:01.20 /Applications/Dia.app/Contents/MacOS/Dia
2 1 Sat Nov 21 01:00:01 2026 20.0 0:30.50 /Dia Helper --type=gpu-process
3 1 Sat Nov 21 01:00:02 2026 80.0 0:20.00 /Dia Helper --type=renderer
4 0 Sat Nov 21 01:00:00 2026 40.0 10:30.50 /System/WindowServer -daemon`;
const inventory = [{ id: 'owned', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: 'tab', url: 'https://canvas.test/private' }] }] }];
const registry = [{ windowId: 'owned', pid: process.pid, seedTargetId: 'main' }];
const mapping = [
  { name: 'TracingStartedInBrowser', cat: 'disabled-by-default-devtools.timeline', ph: 'I', ts: 1000, args: { data: { frames: [{ frame: 'main', processId: 3, url: 'https://canvas.test/private' }] } } },
  { name: 'Paint', cat: 'devtools.timeline', ph: 'X', pid: 3, ts: 1100, dur: 1000, args: { data: { frame: 'main' } } }
];
// A hot GPU fills the trace with compositor/scheduler events, most of them in toplevel/viz.
const filler = count => Array.from({ length: count }, (_, i) => ({ name: i % 3 ? 'ThreadControllerImpl::RunTask' : 'Graphics.Pipeline',
  cat: i % 3 ? 'toplevel' : 'viz', ph: 'X', pid: 2, tid: 7, ts: 2000 + i * 1000, dur: 50, args: { src_file: 'PRIVATE https://private.test/x' } }));

function fixture(t, { mode = 'normal', events = mapping, dataLoss = false, extraRenderers = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-capture-reasons-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requests = [], logged = [], sockets = []; let reads = 0;
  const trace = JSON.stringify({ traceEvents: events, metadata: { 'trace-config': 'x' } });
  class Socket extends EventTarget {
    readyState = 1;
    constructor() { super(); sockets.push(this); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    event(message) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }
    send(text) {
      const request = JSON.parse(text), { method, id } = request; requests.push(request);
      if (mode === 'hang' && method === 'IO.read') return;
      if (mode === 'peer-close' && method === 'IO.read') { queueMicrotask(() => this.terminate()); return; }
      let result = {};
      if (method === 'Target.getTargets') result = { targetInfos: [{ type: 'page', targetId: 'main', browserContextId: 'ctx', url: 'https://canvas.test/private' }] };
      if (method === 'SystemInfo.getProcessInfo') result = { processInfo: [{ id: 3, type: 'renderer', cpuTime: ++reads }, ...extraRenderers.map(id => ({ id, type: 'renderer', cpuTime: reads }))] };
      if (method === 'IO.read') result = { data: trace, eof: true };
      queueMicrotask(() => {
        this.event({ id, result });
        if (method === 'Tracing.start') for (const percentFull of [0.4, 1]) this.event({ method: 'Tracing.bufferUsage', params: { percentFull, eventCount: 10 } });
        if (method === 'Tracing.end') this.event({ method: 'Tracing.tracingComplete', params: { stream: 'trace', dataLossOccurred: dataLoss } });
      });
    }
    terminate() { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  t.mock.method(socketTransport, 'create', () => new Socket());
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://mock/devtools/browser/capture' }) }));
  const options = { dir, out: join(dir, 'captures'), run: async () => ({ stdout: ps }), samples: false, reason: 'auto',
    snapshot: () => ({ inventory, readAt: Date.now() }), registry: () => registry,
    log: fields => logged.push(safeLine({ name: 'resource.gpu_capture', component: 'resources', kind: 'event', ...fields })) };
  return { dir, options, requests, logged, sockets, trace };
}
const saved = (f, result) => JSON.parse(readFileSync(join(f.dir, result.file)));

test('cdp_cancelled mid-trace: the capture deadline names the in-flight IO.read and its elapsed time', async t => {
  const f = fixture(t, { mode: 'hang' });
  // The deadline (budget - 1 s) must land in IO.read, after the 2 s trace and the
  // kernel-guard spawn; 1.2 s of headroom keeps it there on a loaded box.
  const result = await captureGpu({ ...f.options, budgetMs: 4200 });
  assert.equal(result.attributionReason, 'cdp_cancelled');
  assert.equal(result.abort.source, 'capture_deadline');
  assert.ok(result.abort.atMs >= 3100 && result.abort.atMs < 4200, `atMs ${result.abort.atMs}`);
  const read = result.abort.inFlight.find(row => row.step === 'IO.read');
  // The read starts after the 2 s trace, so it holds at most the deadline's remainder (+1 for rounding).
  assert.ok(read && read.elapsedMs >= 0 && read.elapsedMs <= result.abort.atMs - 2000 + 1, `IO.read ${read?.elapsedMs} ms at ${result.abort.atMs}`);
  assert.equal(result.trace.readCalls, 1); assert.equal(result.trace.bytes, 0);
  assert.equal(result.trace.bufferFullAtMs !== null, true); assert.equal(result.trace.bufferPercentFull, 1);
  assert.deepEqual(saved(f, result).abort, result.abort);
  assert.deepEqual(f.logged[0].props.abort, result.abort);
  assert.ok(f.logged[0].props.steps.some(row => row.step === 'Tracing.record'));
  assert.ok(f.requests.every(row => !row.sessionId));
});

for (const [message, source] of [['Sweep stopped', 'shutdown'], ['Sweep deadline exceeded', 'sweep_deadline'], ['Mutation failed', 'caller']]) {
  test(`caller abort "${message}" is recorded as ${source} with the trace wait in flight`, async t => {
    const f = fixture(t), controller = new AbortController();
    // Abort from inside the trace wait itself: a fixed delay can land in an earlier step on a loaded box.
    const wait = (...args) => { const waiting = delay(...args); controller.abort(new Error(message)); return waiting; };
    const result = await captureGpu({ ...f.options, signal: controller.signal, attribute: options => collectProcessAttribution({ ...options, wait }) });
    assert.equal(result.attributionReason, 'cdp_cancelled');
    assert.equal(result.abort.source, source);
    assert.deepEqual(result.abort.inFlight.map(row => row.step), ['Tracing.record']);
    assert.equal(f.logged[0].props.abort.source, source);
  });
}

test('peer closed mid-read is named as the abort source and the step error', async t => {
  const f = fixture(t, { mode: 'peer-close' });
  const result = await captureGpu(f.options);
  // The read's own stream close fails first on the dead socket; the abort detail
  // shows the read it interrupted.
  assert.equal(result.failedStep, 'IO.close');
  assert.equal(result.errorMessage, 'Browser connection closed');
  assert.ok(result.failures.some(row => row.step === 'IO.read' && row.errorMessage === 'Browser connection closed'));
  assert.equal(result.abort.source, 'peer_closed');
  assert.deepEqual(result.abort.inFlight.map(row => row.step).sort(), ['IO.close', 'IO.read']);
  assert.equal(f.logged[0].props.errorMessage, 'Browser connection closed');
});

test('byte cap reached after the frame table: the salvaged events still name the window, with cap stats', async t => {
  const f = fixture(t, { events: [...mapping, ...filler(400)], dataLoss: true });
  const cap = Math.floor(f.trace.length / 2);
  const result = await captureGpu({ ...f.options, attribute: options => collectProcessAttribution({ ...options, traceMs: 0, byteCap: cap }) });
  assert.equal(result.attribution, 'ok'); assert.equal(result.attributionReason, undefined);
  assert.equal(result.topAttribution.windowId, 'owned');
  assert.equal(result.traceBytes, cap);
  assert.equal(result.trace.capped, true); assert.equal(result.trace.dataLoss, true);
  assert.ok(result.trace.events > 2 && result.trace.events < 402);
  assert.equal(result.trace.categories[0].name, 'toplevel');
  assert.ok(result.trace.categories[0].bytes > result.trace.categories[1].bytes);
  assert.ok(result.trace.categories.reduce((sum, row) => sum + row.bytes, 0) <= cap);
  assert.equal(result.trace.phases[0].name, 'X');
  assert.ok(result.trace.spanMs > 0);
  // Time covered before the cut, measured from TracingStartedInBrowser (ts 1000 µs).
  const cut = parseTrace(f.trace.slice(0, cap), { capped: true }).events;
  assert.equal(result.trace.capAtMs, Math.round((Math.max(...cut.map(row => row.ts)) - 1000) / 1000));
  assert.ok(result.trace.capAtMs > 0 && result.trace.capAtMs < 400, String(result.trace.capAtMs));
  const props = f.logged[0].props;
  assert.equal(props.trace.capped, true); assert.equal(props.trace.categories.length <= 5, true);
  assert.equal(props.trace.capAtMs, result.trace.capAtMs);
  assert.doesNotMatch(JSON.stringify(props), /PRIVATE|private|https:|canvas.test\/private/);
});

test('byte cap reached before any frame mapping stays trace_byte_cap and lists the candidates', async t => {
  const f = fixture(t, { events: [...filler(400), ...mapping] });
  const result = await captureGpu({ ...f.options, attribute: options => collectProcessAttribution({ ...options, traceMs: 0, byteCap: Math.floor(f.trace.length / 2) }) });
  assert.equal(result.attribution, 'unavailable'); assert.equal(result.attributionReason, 'trace_byte_cap');
  assert.equal(result.topAttribution.windowId, null);
  assert.equal(result.trace.capped, true);
  assert.equal(result.candidates.renderers, 1); assert.equal(result.candidates.mappedRenderers, 0);
  assert.deepEqual(f.logged[0].props.candidates.top.map(row => row.pid), [3]);
});

test('freeze and long-lived callers keep the cap as unavailable (no salvage unless asked)', async () => {
  const trace = JSON.stringify({ traceEvents: [...mapping, ...filler(50)] });
  let listener;
  const cdp = { onMessage: fn => { listener = fn; return () => {}; }, cleanup: async () => {},
    async call(method) {
      if (method === 'Tracing.end') queueMicrotask(() => listener({ method: 'Tracing.tracingComplete', params: { stream: 's' } }));
      if (method === 'Target.getTargets') return { targetInfos: [{ type: 'page', targetId: 'main' }] };
      if (method === 'SystemInfo.getProcessInfo') return { processInfo: [{ id: 3, type: 'renderer', cpuTime: 1 }] };
      return method === 'IO.read' ? { data: trace, eof: true } : {};
    } };
  const result = await collectProcessAttribution({ browser: operation => operation(cdp), inventory, registry, traceMs: 0, byteCap: 1000 });
  assert.equal(result.attribution, 'unavailable'); assert.equal(result.attributionReason, 'trace_byte_cap');
});

test('byte cap keeps trace_byte_cap when salvage maps only an idle window and the hot renderer is past the cut', async () => {
  // Round-3 repro: window "owned" (renderer 3, 0 s CPU) maps before the cap; renderer 20
  // (2.6 s CPU, its own window) only appears after it.
  const hot = { id: 'hot', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: 'tab2', url: 'https://hot.test/' }] }] };
  const events = [...mapping, ...filler(400), { name: 'Paint', cat: 'devtools.timeline', ph: 'X', pid: 20, ts: 500000, dur: 10, args: { data: { frame: 'hotframe' } } }];
  const trace = JSON.stringify({ traceEvents: events });
  let listener, processReads = 0;
  const cdp = { onMessage: fn => { listener = fn; return () => {}; }, cleanup: async () => {},
    async call(method) {
      if (method === 'Tracing.end') queueMicrotask(() => listener({ method: 'Tracing.tracingComplete', params: { stream: 's' } }));
      if (method === 'Target.getTargets') return { targetInfos: [{ type: 'page', targetId: 'main' }, { type: 'page', targetId: 'hotframe' }] };
      if (method === 'SystemInfo.getProcessInfo') {
        const after = ++processReads > 1;
        return { processInfo: [{ id: 3, type: 'renderer', cpuTime: 5 }, { id: 20, type: 'renderer', cpuTime: after ? 12.6 : 10 }] };
      }
      return method === 'IO.read' ? { data: trace, eof: true } : {};
    } };
  const ps = [3, 20].map(pid => ({ pid, type: 'renderer', startTime: 1 }));
  const options = { browser: operation => operation(cdp), inventory: [...inventory, hot],
    registry: [...registry, { windowId: 'hot', pid: process.pid, seedTargetId: 'hotframe' }], traceMs: 0, byteCap: Math.floor(trace.length / 2) };
  const result = await collectProcessAttribution({ ...options, salvageCapped: true, diagnostics: (_name, run) => run() });
  assert.equal(result.trace.capped, true);
  assert.equal(result.topAttribution.windowId, null);
  assert.equal(result.attributionReason, 'trace_byte_cap');
  const validated = validateRendererIdentities(result, ps, ps);
  assert.equal(validated.attributionReason, 'trace_byte_cap');
  const { candidates } = explainAttribution(validated, ps, ps);
  assert.deepEqual(candidates.top[0], { pid: 20, cpuSecDelta: 2.6, windows: 0, unmappedFrames: 0, identity: 'stable' });
  // With the whole trace the hot window is named, so the cap really was the cause.
  processReads = 0;
  const full = await collectProcessAttribution({ ...options, byteCap: trace.length * 2, salvageCapped: true, diagnostics: (_name, run) => run() });
  assert.equal(full.topAttribution.windowId, 'hot');
});

// A capped capture through captureGpu, its log line and the day rollup. Window "owned"
// (renderer 3) maps first; ps lines are a function of the ps call (0 = before, 1 = after).
async function cappedCapture(t, { events, targets, extraWindows = [], cpu, psRows, cap = true }) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-capture-cap-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const trace = JSON.stringify({ traceEvents: events }), logged = [];
  let listener, reads = 0, psCalls = 0;
  const cdp = { onMessage: fn => { listener = fn; return () => {}; }, cleanup: async () => {},
    async call(method) {
      if (method === 'Tracing.end') queueMicrotask(() => listener({ method: 'Tracing.tracingComplete', params: { stream: 's' } }));
      if (method === 'Target.getTargets') return { targetInfos: targets };
      if (method === 'SystemInfo.getProcessInfo') return { processInfo: cpu(reads++) };
      return method === 'IO.read' ? { data: trace, eof: true } : {};
    } };
  const windows = [...inventory, ...extraWindows.map(row => row.inventory)];
  const entries = [...registry, ...extraWindows.map(row => row.registry)];
  const result = await captureGpu({ dir, out: join(dir, 'captures'), samples: false, reason: 'auto',
    run: async () => ({ stdout: psRows(psCalls++) }), snapshot: () => ({ inventory: windows, readAt: Date.now() }), registry: () => entries,
    log: fields => logged.push(safeLine({ name: 'resource.gpu_capture', component: 'resources', kind: 'event', ...fields })),
    attribute: options => collectProcessAttribution({ ...options, browser: operation => operation(cdp), traceMs: 0,
      byteCap: cap ? Math.floor(trace.length / 2) : trace.length * 2 }) });
  const day = '2026-11-22', logs = join(dir, 'logs'); mkdirSync(logs);
  writeFileSync(join(logs, `${day}.ndjson`), JSON.stringify({ ...logged[0], ids: { origin: 'live', pid: '101', build: 'abcdef01' }, ts: `${day}T02:57:23Z` }) + '\n');
  const summary = await summarizeDay(day, logs, { now: new Date('2026-11-23T01:00:00Z'), origin: 'live' });
  return { result, props: logged[0].props, rollup: summary.resources.gpuCaptures.unavailableByReason };
}
const psLine = (pid, start = '01:00:02') => `${pid} 1 Sat Nov 21 ${start} 2026 80.0 0:20.00 /Dia Helper --type=renderer`;
const psText = (...renderers) => [ps.split('\n')[0], ps.split('\n')[1], ...renderers, ps.split('\n')[3]].join('\n');

test('captureGpu: idle window mapped before the cap, hot renderer after it, is logged and rolled up as trace_byte_cap', async t => {
  // The 02:57Z 22 Nov shape: renderer 3 idle (0 s), renderer 20 (2.6 s) only past the cut.
  const hotFrame = { name: 'Paint', cat: 'devtools.timeline', ph: 'X', pid: 20, ts: 500000, dur: 10, args: { data: { frame: 'hotframe' } } };
  const run = cap => cappedCapture(t, { cap, events: [...mapping, ...filler(400), hotFrame],
    targets: [{ type: 'page', targetId: 'main' }, { type: 'page', targetId: 'hotframe' }],
    extraWindows: [{ inventory: { id: 'hot', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: 'tab2', url: 'https://hot.test/' }] }] },
      registry: { windowId: 'hot', pid: process.pid, seedTargetId: 'hotframe' } }],
    cpu: read => [{ id: 3, type: 'renderer', cpuTime: 5 }, { id: 20, type: 'renderer', cpuTime: read ? 12.6 : 10 }],
    psRows: () => psText(psLine(3), psLine(20)) });
  const { result, props, rollup } = await run(true);
  assert.equal(result.trace.capped, true);
  assert.equal(result.topAttribution.windowId, null);
  assert.equal(result.attribution, 'unavailable'); assert.equal(result.attributionReason, 'trace_byte_cap');
  assert.equal(props.attributionReason, 'trace_byte_cap');
  assert.deepEqual(Object.keys(rollup), ['trace_byte_cap']);
  assert.equal(rollup.trace_byte_cap.count, 1); assert.equal(rollup.trace_byte_cap.capped, 1);
  assert.equal(result.candidates.top[0].pid, 20);
  // The whole trace names the hot window, so the cap was the cause.
  assert.equal((await run(false)).result.topAttribution.windowId, 'hot');
});

test('captureGpu: a capped trace whose salvaged winner fails the final ps identity check stays trace_byte_cap', async t => {
  // Salvage names "owned" from CDP CPU; ps.after shows renderer 3 restarted, so the
  // final check drops it. Uncapped, the same capture is renderer_identity_unavailable.
  const run = cap => cappedCapture(t, { cap, events: [...mapping, ...filler(400)], targets: [{ type: 'page', targetId: 'main' }],
    cpu: read => [{ id: 3, type: 'renderer', cpuTime: read ? 3 : 1 }],
    psRows: call => psText(psLine(3, call ? '01:00:09' : '01:00:02')) });
  const capped = await run(true);
  assert.equal(capped.result.trace.capped, true);
  assert.equal(capped.result.topAttribution.windowId, null);
  assert.equal(capped.result.attribution, 'unavailable'); assert.equal(capped.result.attributionReason, 'trace_byte_cap');
  assert.deepEqual(Object.keys(capped.rollup), ['trace_byte_cap']);
  assert.equal(capped.result.candidates.top[0].identity, 'changed');
  const full = await run(false);
  assert.equal(full.result.trace.capped, false);
  assert.equal(full.result.attributionReason, 'renderer_identity_unavailable');
  assert.deepEqual(Object.keys(full.rollup), ['renderer_identity_unavailable']);
});

test('a truncated trace salvages only complete events, including escaped braces in strings', () => {
  const events = [{ name: 'A', cat: 'x', args: { s: 'a "quoted} { [' } }, { name: 'B', cat: 'y', args: {} }, { name: 'C', cat: 'z' }];
  const full = JSON.stringify({ traceEvents: events });
  assert.equal(scanTraceEvents(full).closed, true);
  assert.equal(scanTraceEvents(full).spans.length, 3);
  const cut = full.slice(0, full.indexOf('"C"'));
  assert.deepEqual(parseTrace(cut, { capped: true }).events.map(row => row.name), ['A', 'B']);
  assert.deepEqual(scanTraceEvents('{"other":1}'), { spans: [], closed: false });
  assert.throws(() => parseTrace('{PRIVATE'), SyntaxError);
  const stats = parseTrace(full).stats;
  assert.equal(stats.events, 3); assert.equal(stats.categories.reduce((sum, row) => sum + row.bytes, 0), full.length - '{"traceEvents":[]}'.length - 2);
});

const recorded = JSON.parse(readFileSync(new URL('./fixtures/gpu-capture-reasons-1122.json', import.meta.url)));
test('recorded 01:56Z capture: a changed renderer identity no longer hides the byte cap that caused it', () => {
  const sample = recorded.identity_after_byte_cap;
  assert.equal(sample.loggedReason, 'renderer_identity_unavailable');
  assert.equal(sample.traceBytes, 20971520);
  const result = validateRendererIdentities(sample.attribution, sample.psBefore, sample.psAfter);
  assert.equal(result.attributionReason, 'trace_byte_cap');
  const { candidates } = explainAttribution(result, sample.psBefore, sample.psAfter);
  assert.equal(candidates.identityChanged, 1); assert.equal(candidates.cpuUnknown, 1);
  assert.equal(candidates.mappedRenderers, 0);
  assert.equal(candidates.top[0].pid, 33145); assert.equal(candidates.top[0].cpuSecDelta, 2.615);
  assert.equal(candidates.top[0].identity, 'stable');
  assert.equal(candidates.top.at(-1).cpuSecDelta === null || candidates.top.length === 5, true);
});

test('recorded 15:37Z capture: "no unique CPU" is named renderer_shared with the shared candidate', () => {
  const sample = recorded.shared_renderer;
  assert.equal(sample.loggedReason, null);
  const result = validateRendererIdentities(sample.attribution, sample.psBefore, sample.psAfter);
  assert.equal(result.topAttribution.windowId, null); assert.equal(result.attributionReason, 'renderer_shared');
  const { candidates } = explainAttribution(result, sample.psBefore, sample.psAfter);
  assert.equal(candidates.windowsMapped, 1); assert.equal(candidates.windowsCpuUnknown, 1);
  assert.equal(candidates.mappedRenderers, 3); assert.ok(candidates.withUnmappedFrames > 0);
  assert.equal(candidates.renderers, 30); assert.equal(candidates.identityChanged, 0);
  assert.deepEqual(candidates.top[0], { pid: 47615, cpuSecDelta: 0.7033, windows: 1, unmappedFrames: 1, identity: 'stable' });
});

test('equal top window CPU is a tie, not a pick; all-zero window CPU is window_cpu_zero', () => {
  const ps = [3, 4].map(pid => ({ pid, type: 'renderer', startTime: 1 }));
  const window = (windowId, pid, cpuSecDelta) => ({ windowId, owner: 'user', hosts: [], rendererPids: [pid], cpuSecDelta });
  const renderer = (pid, cpuSecDelta, windowId) => ({ pid, type: 'renderer', cpuSecDelta, windowIds: [windowId], unmappedFrames: 0 });
  const tie = validateRendererIdentities({ attribution: 'ok', perRenderer: [renderer(3, 0.01, 'a'), renderer(4, 0.01, 'b')],
    perWindow: [window('a', 3, 0.01), window('b', 4, 0.01)] }, ps, ps);
  assert.equal(tie.topAttribution.windowId, null); assert.equal(tie.attributionReason, 'window_cpu_tie');
  assert.equal(explainAttribution(tie, ps, ps).candidates.ties, 1);
  const zero = validateRendererIdentities({ attribution: 'ok', perRenderer: [renderer(3, 0, 'a')], perWindow: [window('a', 3, 0)] }, ps, ps);
  assert.equal(zero.attributionReason, 'window_cpu_zero');
  const clear = validateRendererIdentities({ attribution: 'ok', perRenderer: [renderer(3, 0.02, 'a'), renderer(4, 0.01, 'b')],
    perWindow: [window('a', 3, 0.02), window('b', 4, 0.01)] }, ps, ps);
  assert.equal(clear.topAttribution.windowId, 'a');
});

for (const [shape, a, b, tied] of [
  ['float error on equal usage (0.3-0.2 vs 0.2-0.1)', 0.3 - 0.2, 0.2 - 0.1, true],
  ['within 5 ms', 0.104, 0.1, true],
  ['live idle pair 14.2 vs 5.6 ms (24 Nov forced capture)', 0.014193, 0.005642, false],
  ['clearly apart', 0.7, 0.2, false]
]) test(`window CPU tie: ${shape}`, () => {
  const ps = [3, 4].map(pid => ({ pid, type: 'renderer', startTime: 1 }));
  const result = validateRendererIdentities({ attribution: 'ok',
    perRenderer: [{ pid: 3, cpuSecDelta: a, windowIds: ['a'], unmappedFrames: 0 }, { pid: 4, cpuSecDelta: b, windowIds: ['b'], unmappedFrames: 0 }],
    perWindow: [{ windowId: 'a', owner: 'user', hosts: [], rendererPids: [3], cpuSecDelta: a }, { windowId: 'b', owner: 'user', hosts: [], rendererPids: [4], cpuSecDelta: b }] }, ps, ps);
  assert.equal(result.topAttribution.windowId, tied ? null : 'a');
  assert.equal(result.attributionReason, tied ? 'window_cpu_tie' : undefined);
  assert.equal(explainAttribution(result, ps, ps).candidates.ties, tied ? 1 : 0);
});

test('a null window CPU is named by its cause: shared renderer, identity, or unknown CPU baseline', () => {
  const ps = [3, 20].map(pid => ({ pid, type: 'renderer', startTime: 1 }));
  const window = { windowId: 'a', owner: 'user', hosts: [], rendererPids: [3], cpuSecDelta: null };
  // Renderer 20 hosts no window; it is there to exit or restart during the capture.
  const name = (renderer, before = ps, after = ps) => {
    const validated = validateRendererIdentities({ attribution: 'ok',
      perRenderer: [{ pid: 3, cpuSecDelta: null, windowIds: ['a'], unmappedFrames: 0, ...renderer }, { pid: 20, cpuSecDelta: 0.01, windowIds: [], unmappedFrames: 0 }],
      perWindow: [window] }, before, after);
    return { attributionReason: validated.attributionReason, ...explainAttribution(validated, before, after) };
  };
  const unrelatedExited = [ps[0]], unrelatedRestarted = [ps[0], { ...ps[1], startTime: 2 }];
  // Stable renderer, one window, no unmapped frames, but no CDP CPU baseline (SystemInfo failed or cpuTime went backwards).
  assert.equal(name({}).attributionReason, 'window_cpu_unknown');
  assert.equal(name({}).candidates.cpuUnknown, 1);
  assert.equal(name({ unmappedFrames: 1 }).attributionReason, 'renderer_shared');
  assert.equal(name({ windowIds: ['a', 'b'] }).attributionReason, 'renderer_shared');
  assert.equal(name({}, ps, [{ ...ps[0], startTime: 2 }, ps[1]]).attributionReason, 'renderer_identity_unavailable');
  // Routine churn of an unrelated renderer must not relabel the mapped window's cause.
  for (const after of [unrelatedExited, unrelatedRestarted]) {
    assert.equal(name({ unmappedFrames: 1 }, ps, after).attributionReason, 'renderer_shared');
    assert.equal(name({}, ps, after).attributionReason, 'window_cpu_unknown');
    assert.equal(name({}, ps, after).candidates.identityChanged, 1);
  }
  // A shared renderer outranks its own identity change.
  assert.equal(name({ unmappedFrames: 1 }, ps, [{ ...ps[0], startTime: 2 }, ps[1]]).attributionReason, 'renderer_shared');
});

test('hot window with a withheld CPU and an unrelated renderer exit stays renderer_shared through captureGpu', async t => {
  // Round-2 repro: W1's renderer 3 has one unmapped frame; unrelated renderer 20 exits before ps.after.
  const f = fixture(t, { events: [...mapping, { name: 'Paint', ph: 'X', pid: 3, ts: 1200, args: { data: { frame: 'stray' } } }], extraRenderers: [20] });
  const withExtra = `${ps}\n20 1 Sat Nov 21 01:00:05 2026 1.0 0:01.00 /Dia Helper --type=renderer`;
  let calls = 0;
  const result = await captureGpu({ ...f.options, attribute: options => collectProcessAttribution({ ...options, traceMs: 0 }),
    run: async () => ({ stdout: ++calls === 1 ? withExtra : ps }) });
  assert.equal(result.topAttribution.windowId, null);
  assert.equal(result.attributionReason, 'renderer_shared');
  assert.equal(f.logged[0].props.attributionReason, 'renderer_shared');
});

test('renderer identity change through captureGpu records the reason and candidate detail', async t => {
  const f = fixture(t); let calls = 0;
  const result = await captureGpu({ ...f.options, attribute: options => collectProcessAttribution({ ...options, traceMs: 0 }),
    run: async () => ({ stdout: ++calls === 2 ? ps.replace('01:00:02', '01:00:03') : ps }) });
  assert.equal(result.attributionReason, 'renderer_identity_unavailable');
  assert.equal(result.candidates.identityChanged, 1);
  assert.deepEqual(f.logged[0].props.candidates.top, [{ pid: 3, cpuSecDelta: null, windows: 1, unmappedFrames: 0, identity: 'changed' }]);
});

test('abort sources come only from known reasons', () => {
  assert.equal(abortSource(Object.assign(new Error('GPU capture deadline'), { tag: 'cdp_cancelled' })), 'capture_deadline');
  assert.equal(abortSource(new Error('Sweep stopped')), 'shutdown');
  assert.equal(abortSource(new Error('Sweep deadline exceeded')), 'sweep_deadline');
  assert.equal(abortSource(undefined), 'caller');
  const line = safeLine({ name: 'resource.gpu_capture', component: 'resources', kind: 'event', props: { reason: 'auto',
    abort: { source: 'PRIVATE', atMs: 'x', inFlight: [{ step: 'PRIVATE', elapsedMs: 1 }, { step: 'IO.read', elapsedMs: -1 }] },
    trace: { bytes: 5, categories: [{ name: 'https://private.test', bytes: 1, events: 1 }], names: [{ name: 'PRIVATE/path', events: 2 }] },
    candidates: { renderers: 'PRIVATE', top: [{ pid: 'x' }, { pid: 3, identity: 'PRIVATE', cpuSecDelta: 1 }] } } });
  assert.deepEqual(line.props.abort, { source: 'caller', atMs: null, inFlight: [{ step: 'IO.read', elapsedMs: null }] });
  assert.deepEqual(line.props.trace.categories, [{ name: 'other', bytes: 1, events: 1 }]);
  assert.equal(line.props.candidates.renderers, 0);
  assert.deepEqual(line.props.candidates.top, [{ pid: 3, cpuSecDelta: 1, windows: 0, unmappedFrames: 0, identity: 'changed' }]);
  assert.doesNotMatch(JSON.stringify(line), /PRIVATE|private/);
});

test('log-report groups automatic unavailable reasons with count, median duration and trace bytes', async t => {
  const day = '2026-11-22', dir = mkdtempSync(join(tmpdir(), 'dia-capture-rollup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const line = (time, props, ok = false) => ({ ...safeLine({ component: 'resources', kind: 'event', name: 'resource.gpu_capture', ok,
    ids: { origin: 'live', pid: '101', build: 'abcdef01' }, props: { reason: 'auto', attribution: 'unavailable', ...props } }), ts: `${day}T${time}Z` });
  const rows = [
    line('02:57:23', { attributionReason: 'trace_byte_cap', durationMs: 14006, traceBytes: 20971520, trace: { bytes: 20971520, capped: true, capAtMs: 640 } }),
    line('01:55:59', { attributionReason: 'trace_byte_cap', durationMs: 14002, traceBytes: 20971520, trace: { bytes: 20971520, capped: true, capAtMs: 910 } }),
    line('03:00:00', { attributionReason: 'trace_byte_cap', durationMs: 9000, traceBytes: 10485760, trace: { bytes: 10485760, capped: true, capAtMs: 1200 } }),
    line('18:43:38', { attributionReason: 'cdp_cancelled', durationMs: 14031, traceBytes: 0,
      abort: { source: 'capture_deadline', atMs: 14000, inFlight: [{ step: 'IO.read', elapsedMs: 3200 }, { step: 'IO.close', elapsedMs: 5 }] } }),
    line('15:37:41', { attribution: 'ok', attributionReason: 'renderer_shared', durationMs: 12849, traceBytes: 12006970 }, true),
    line('11:21:06', { attribution: 'ok', durationMs: 7000, traceBytes: 3000000, topAttribution: { windowId: 'owned', owner: 'user', host: 'code.storage', share: 0.84 } }, true)
  ];
  writeFileSync(join(dir, `${day}.ndjson`), rows.map(JSON.stringify).join('\n') + '\n');
  const summary = await summarizeDay(day, dir, { now: new Date('2026-11-23T01:00:00Z'), origin: 'live' });
  assert.deepEqual(summary.resources.gpuCaptures.unavailableByReason, {
    cdp_cancelled: { count: 1, durationMsP50: 14031, traceBytesP50: 0, capped: 0, capAtMsP50: null, abortSources: { capture_deadline: 1 } },
    renderer_shared: { count: 1, durationMsP50: 12849, traceBytesP50: 12006970, capped: 0, capAtMsP50: null, abortSources: {} },
    trace_byte_cap: { count: 3, durationMsP50: 14002, traceBytesP50: 20971520, capped: 3, capAtMsP50: 910, abortSources: {} } });
  const text = formatReport(summary);
  assert.match(text, /GPU auto unavailable rollup: reason  count  p50 ms  p50 trace MB  trace capped \(p50 trace ms before cap\)  abort sources/);
  assert.match(text, /  trace_byte_cap  3  14002.0  20.0  3 \(910.0\)  -/);
  assert.match(text, /  cdp_cancelled  1  14031.0  0.0  0  capture_deadline 1/);
  assert.match(text, /18:43:38.*abort capture_deadline at 14000.0 ms in IO.read 3200.0 ms/);
  assert.match(text, /02:57:23.*unavailable \(trace_byte_cap\); trace capped after 640.0 ms of trace/);
});
