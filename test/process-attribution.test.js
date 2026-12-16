import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readTraceStream, attributeProcesses, cpuDeltas, collectProcessAttribution, validateRendererIdentities } from '../src/process-attribution.js';
const inventory = [{ id: 'owned', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: 'native', url: 'https://canvas.test/private?secret=1' }] }] }];
const registry = [{ windowId: 'owned', pid: process.pid, keepOpen: true, profileName: 'Alpha', frozen: { targetIds: ['main'] } }];
const targets = [{ type: 'page', targetId: 'main', browserContextId: 'ctx', url: 'https://canvas.test/private?secret=1' },
  { type: 'iframe', targetId: 'child', url: 'https://iframe.test/secret' }];
const before = [{ id: 10, type: 'renderer', cpuTime: 1 }], after = [{ id: 10, type: 'renderer', cpuTime: 3 }];
const traceEvents = [
  { name: 'TracingStartedInBrowser', args: { data: { frames: [{ frame: 'main', processId: 10, url: targets[0].url }] } } },
  { name: 'FrameCommittedInBrowser', args: { data: { frame: 'child', parent: 'main', processId: 10, url: targets[1].url } } },
  { name: 'Paint', pid: 10, ph: 'X', dur: 1500, args: { data: { frame: 'child' } } },
  { name: 'RasterTask', pid: 10, ph: 'X', dur: 2000 }, { name: 'DrawFrame', pid: 10, ph: 'I' }
];
test('frame metadata joins iframe, renderer CPU and frozen native ownership; hosts only', () => {
  const result = attributeProcesses({ traceEvents, inventory, registry, targets, before, after });
  assert.equal(result.attribution, 'ok');
  assert.deepEqual(result.perWindow[0], { windowId: 'owned', owner: 'this_session', keepOpen: true, profile: 'Alpha',
    hosts: ['canvas.test', 'iframe.test'], frozen: true, rendererPids: [10], cpuSecDelta: 2,
    paints: 1, rasters: 1, frames: 1, compositorFrames: 0, wallMs: 3.5 });
  assert.equal(result.topAttribution.share, 1);
  assert.doesNotMatch(JSON.stringify(result), /private|secret|https:|title/);
});
test('missing frame PID is unavailable even when renderer CPU is high', () => {
  const result = attributeProcesses({ inventory, registry, targets, before, after });
  assert.equal(result.attribution, 'unavailable'); assert.equal(result.attributionReason, 'frame_pid_mapping_missing');
  assert.equal(result.topAttribution.windowId, null);
});
test('shared renderer CPU is not counted twice or claimed by either window', () => {
  const result = attributeProcesses({ inventory: [...inventory, { id: 'second', profiles: [] }], registry: [...registry,
    { windowId: 'second', pid: process.pid, lifecycleTargets: [{ targetId: 'other' }] }], targets, before, after,
    traceEvents: [...traceEvents, { name: 'frame', args: { frame: 'other', processId: 10 } }] });
  assert.deepEqual(result.perWindow.map(row => row.cpuSecDelta), [null, null]);
  assert.equal(result.topAttribution.windowId, null);
});
test('new or reset processes have unknown CPU delta', () => {
  assert.equal(cpuDeltas(before, [{ ...after[0], cpuTime: 0 }])[0].cpuSecDelta, null);
  assert.equal(cpuDeltas([], after)[0].cpuSecDelta, null);
});
test('trace stream enforces byte cap, decodes base64 and always closes', async () => {
  const calls = [];
  const cdp = { call: async (name, params) => { calls.push([name, params]); return { data: Buffer.from('123456').toString('base64'), base64Encoded: true }; },
    cleanup: async name => { calls.push([name]); } };
  assert.deepEqual(await readTraceStream(cdp, 's', { byteCap: 5 }), { data: '12345', traceBytes: 5, capped: true, readCalls: 1 });
  assert.deepEqual(calls.map(row => row[0]), ['IO.read', 'IO.close']);
  cdp.call = async () => { throw new Error('read failed'); };
  await assert.rejects(readTraceStream(cdp, 's'), /read failed/); assert.equal(calls.at(-1)[0], 'IO.close');
});

test('recorded quiet browser-only capture does not invent a historical culprit', () => {
  const recorded = JSON.parse(readFileSync(new URL('./fixtures/browser-only-1121.json', import.meta.url)));
  const result = attributeProcesses(recorded);
  assert.equal(result.attribution, 'unavailable');
  assert.equal(result.attributionReason, 'frame_pid_mapping_missing');
  assert.ok(result.perRenderer.length > 10);
});

test('recorded local canvas renderer events carry direct frame/PID evidence when browser frame table is empty', () => {
  const recorded = JSON.parse(readFileSync(new URL('./fixtures/canvas-browser-1121.json', import.meta.url)));
  const result = attributeProcesses(recorded);
  assert.equal(result.attribution, 'ok');
  assert.equal(result.topAttribution.windowId, recorded.inventory[0].id);
  assert.deepEqual(result.perWindow[0].hosts, ['127.0.0.1']);
  assert.ok(result.perWindow[0].cpuSecDelta > 0);
});

const identity = { pid: 10, type: 'renderer', startTime: 1000 };
for (const [shape, prior, current, expected] of [
  ['stable', [identity], [identity], 2],
  ['PID reused with increasing CPU', [identity], [{ ...identity, startTime: 2000 }], null],
  ['new process', [], [identity], null],
  ['exited process', [identity], [], null],
  ['missing start time', [{ ...identity, startTime: null }], [identity], null],
  ['invalid start time', [{ ...identity, startTime: NaN }], [identity], null],
  ['changed process type', [identity], [{ ...identity, type: 'gpu' }], null]
]) test(`renderer CPU identity: ${shape}`, () => {
  const result = validateRendererIdentities(attributeProcesses({ traceEvents, inventory, registry, targets, before, after }), prior, current);
  assert.equal(result.perRenderer[0].cpuSecDelta, expected);
  assert.equal(result.perWindow[0].cpuSecDelta, expected);
  assert.equal(result.topAttribution.windowId, expected === null ? null : 'owned');
  assert.equal(result.topAttribution.share, expected === null ? null : 1);
  if (expected === null) assert.equal(result.attributionReason, 'renderer_identity_unavailable');
});

function diagnosticFixture({ startLatency = 0, readError, cancelDuringWait = false, lateCompletion = false, cleanupCost = 0 } = {}) {
  let clock = 0, receive;
  const controller = new AbortController(), requests = [], waits = [];
  const complete = () => receive({ method: 'Tracing.tracingComplete', params: { stream: 'stream' } });
  const cdp = {
    onMessage(listener) { receive = listener; return () => { receive = null; }; },
    async call(method) {
      requests.push({ method, at: clock });
      if (method === 'Tracing.start') clock += startLatency;
      if (method === 'Tracing.end') complete();
      if (method === 'IO.read') { if (readError) throw readError; return { data: '{"traceEvents":[]}', eof: true }; }
      return {};
    },
    async cleanup(method, params, budget) {
      requests.push({ method, at: clock, budget });
      clock += Math.min(cleanupCost, budget);
      if (method === 'Tracing.end') { if (lateCompletion) setImmediate(complete); else complete(); }
    }
  };
  return { requests, waits, controller, clock: () => clock, options: { browser: operation => operation(cdp), now: () => clock,
    signal: controller.signal, cleanupDeadline: 14800,
    wait: async ms => { waits.push(ms); clock += ms; if (cancelDuringWait) { clock = 14000; controller.abort(new Error('cancelled')); throw controller.signal.reason; } } } };
}
for (const latency of [0, 1500, 2500]) test(`trace duration includes start acknowledgement latency ${latency}ms`, async () => {
  const f = diagnosticFixture({ startLatency: latency });
  await collectProcessAttribution(f.options);
  const start = f.requests.find(row => row.method === 'Tracing.start'), end = f.requests.find(row => row.method === 'Tracing.end');
  assert.ok(end.at - start.at <= 3000);
  assert.equal(f.waits[0], Math.max(0, 2000 - latency));
});
test('failed trace read closes its stream exactly once', async () => {
  const f = diagnosticFixture({ readError: new Error('failed read') });
  await assert.rejects(collectProcessAttribution(f.options), /failed read/);
  assert.equal(f.requests.filter(row => row.method === 'IO.close').length, 1);
});
test('cancellation retains completion listener for a late stream and closes it within shared finalization budget', async () => {
  const f = diagnosticFixture({ cancelDuringWait: true, lateCompletion: true, cleanupCost: 500 });
  await assert.rejects(collectProcessAttribution(f.options), /cancelled/);
  const cleanup = f.requests.filter(row => ['Tracing.end', 'IO.close'].includes(row.method));
  assert.deepEqual(cleanup.map(row => row.method), ['Tracing.end', 'IO.close']);
  assert.equal(cleanup[0].budget, 750);
  assert.equal(cleanup[1].budget, 250);
  assert.ok(f.clock() <= 14750);
});
