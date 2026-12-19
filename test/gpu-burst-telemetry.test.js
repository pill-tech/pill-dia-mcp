import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeCdpMethod, captureShape, imageSize, base64ImageMeta, toolTelemetry, safeCaptureProps } from '../src/tool-telemetry.js';
import { burstConfig, burstDecision, createGpuBurstDetector, createToolActivity, findGpuProcess } from '../src/gpu-burst.js';
import { instrumentTools, safeLine } from '../src/toollog.js';
import { createResourceSampler } from '../src/resource-sample.js';
import { createBridge } from '../src/server.js';
import { summarizeDay, ROLLUP_VERSION } from '../src/log-rollup.js';
import { logReport } from '../src/log-report.js';

const SECRET = 'PRIVATE_SENTINEL';
const GiB = 1024 * 1024; // KiB
const tempDir = (t, prefix) => { const dir = mkdtempSync(join(tmpdir(), prefix)); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const stamp = input => safeLine(input, new Date('2026-12-03T09:05:36Z'));

test('cdpMethod keeps a real Domain.method and never an arbitrary string', () => {
  for (const [input, strict, loose] of [
    ['Input.dispatchMouseEvent', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent'],
    ['Page.captureScreenshot', 'Page.captureScreenshot', 'Page.captureScreenshot'],
    ['Emulation.setDeviceMetricsOverride', 'Emulation.setDeviceMetricsOverride', 'Emulation.setDeviceMetricsOverride'],
    ['DOM.setFileInputFiles', 'DOM.setFileInputFiles', 'DOM.setFileInputFiles'],
    ['Private.SENTINEL', undefined, 'other'],
    [`Runtime.evaluate?token=${SECRET}`, undefined, 'other'],
    ['Runtime.evaluate(document.cookie)', undefined, 'other'],
    ['Page.navigate https://example.com/?token=x', undefined, 'other'],
    ['Network.getCookies.extra', undefined, 'other'],
    ['Page.', undefined, 'other'],
    ['Page.capture2', undefined, 'other'],
    ['Page.Navigate', undefined, 'other'],
    [`Page.${'a'.repeat(80)}`, undefined, 'other'],
    ['runtime.evaluate', undefined, 'other'],
    ['', undefined, 'other'],
    [42, undefined, undefined], [null, undefined, undefined], [undefined, undefined, undefined]
  ]) {
    assert.equal(safeCdpMethod(input), strict, String(input));
    assert.equal(safeCdpMethod(input, { other: true }), loose, String(input));
  }
});

test('capture shape, image size and base64 metadata read no params beyond the closed fields', () => {
  assert.deepEqual(captureShape(undefined), { format: 'png', captureMode: 'viewport', captureBeyondViewport: false, hasClip: false });
  assert.deepEqual(captureShape({ format: 'jpeg', quality: 50 }), { format: 'jpeg', quality: 50, captureMode: 'viewport', captureBeyondViewport: false, hasClip: false });
  assert.deepEqual(captureShape({ format: 'png', captureBeyondViewport: true, fromSurface: false, clip: { x: 0, y: 0, width: 1469, height: 16000, scale: 1 } }),
    { format: 'png', captureMode: 'beyond_viewport', captureBeyondViewport: true, hasClip: true, fromSurface: false, clipMpx: 23.504 });
  assert.deepEqual(captureShape({ format: `gif${SECRET}`, quality: 101, clip: { width: 100, height: 100, scale: 2 } }),
    { format: 'other', captureMode: 'clip', captureBeyondViewport: false, hasClip: true, clipMpx: 0.04 });
  assert.deepEqual(captureShape([1, 2]), { format: 'png', captureMode: 'viewport', captureBeyondViewport: false, hasClip: false });
  const png = Buffer.alloc(33); png.writeUInt32BE(0x89504e47, 0); png.write('IHDR', 12, 'latin1'); png.writeUInt32BE(2938, 16); png.writeUInt32BE(1894, 20);
  assert.deepEqual(imageSize(png), { imageWidth: 2938, imageHeight: 1894 });
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x07, 0x66, 0x0b, 0x7a, 0x03, 0, 0, 0, 0]);
  assert.deepEqual(imageSize(jpeg), { imageWidth: 2938, imageHeight: 1894 });
  assert.deepEqual(imageSize(Buffer.from(SECRET)), {});
  assert.deepEqual(imageSize(png.subarray(0, 10)), {});
  assert.deepEqual(base64ImageMeta(png.toString('base64')), { bytes: 33, imageWidth: 2938, imageHeight: 1894 });
  assert.deepEqual(base64ImageMeta(undefined), { bytes: 0 });
  assert.deepEqual(toolTelemetry('dia_cdp', { method: 'Input.dispatchMouseEvent', params: { x: 1, text: SECRET } }), { cdpMethod: 'Input.dispatchMouseEvent' });
  assert.deepEqual(toolTelemetry('dia_screenshot', { format: 'png', quality: 50 }), { captureRoute: 'dia_screenshot', format: 'png', captureMode: 'viewport', captureBeyondViewport: false, hasClip: false });
  assert.deepEqual(safeCaptureProps({ format: SECRET, captureMode: SECRET, captureRoute: SECRET, clipMpx: -1, imageWidth: 1.5, hasClip: 'yes' }), {});
});

test('dia_cdp and dia_screenshot tool.call lines carry method and capture shape, never params, URLs or secrets', async () => {
  const handlers = new Map(), lines = [], after = [];
  const tools = instrumentTools({ tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    { write: row => lines.push(stamp(row)), afterCall: info => after.push(info) });
  tools.tool('dia_cdp', '', {}, async () => ({ content: [] }));
  tools.tool('dia_screenshot', '', {}, async () => ({ content: [] }));
  tools.tool('dia_evaluate', '', {}, async () => { throw new Error(`boom ${SECRET}`); });
  const url = `https://example.com/?token=${SECRET}`;
  await handlers.get('dia_cdp')({ profileName: 'Alpha', tabId: 'A', method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 810, y: 725, text: SECRET } });
  await handlers.get('dia_cdp')({ profileName: 'Alpha', tabId: 'A', method: 'Page.captureScreenshot', params: { captureBeyondViewport: true, clip: { x: 0, y: 0, width: 1000, height: 10000, scale: 1 }, url } });
  await handlers.get('dia_cdp')({ profileName: 'Alpha', tabId: 'A', method: `Runtime.evaluate?${SECRET}`, params: { expression: SECRET } });
  await handlers.get('dia_screenshot')({ profileName: 'Alpha', tabId: 'A', format: 'jpeg', quality: 50 });
  await assert.rejects(handlers.get('dia_evaluate')({ profileName: 'Alpha', tabId: 'A', expression: SECRET }));
  const calls = lines.filter(line => line?.name === 'tool.call');
  assert.equal(calls.length, 5);
  assert.equal(calls[0].props.cdpMethod, 'Input.dispatchMouseEvent');
  assert.equal(calls[0].props.captureRoute, undefined);
  assert.deepEqual(['cdpMethod', 'captureRoute', 'captureMode', 'captureBeyondViewport', 'hasClip', 'clipMpx', 'format'].map(key => calls[1].props[key]),
    ['Page.captureScreenshot', 'dia_cdp', 'beyond_viewport', true, true, 10, 'png']);
  assert.equal(calls[2].props.cdpMethod, 'other');
  assert.deepEqual(['captureRoute', 'format', 'quality', 'captureMode'].map(key => calls[3].props[key]), ['dia_screenshot', 'jpeg', 50, 'viewport']);
  assert.equal(calls[4].props.cdpMethod, undefined);
  // The x coordinate 810 must not leak; anchor it so a pid or timing such as 8104 or 1.810 never matches.
  assert.doesNotMatch(JSON.stringify(lines), new RegExp(`${SECRET}|example\\.com|token=|mousePressed|(?<![0-9.])810(?![0-9.])`));
  assert.deepEqual(after.map(info => [info.tool, info.ok, info.cdpMethod ?? null]),
    [['dia_cdp', true, 'Input.dispatchMouseEvent'], ['dia_cdp', true, 'Page.captureScreenshot'], ['dia_cdp', true, 'other'], ['dia_screenshot', true, null], ['dia_evaluate', false, null]]);
});

test('bridge page.screenshot lines carry capture options and image size for both routes, without the page URL over HTTP or image data', async t => {
  const handlers = new Map(), lines = [];
  const png = Buffer.alloc(33); png.writeUInt32BE(0x89504e47, 0); png.write('IHDR', 12, 'latin1'); png.writeUInt32BE(2938, 16); png.writeUInt32BE(1894, 20);
  const data = png.toString('base64');
  const target = { type: 'page', targetId: 'abc', browserContextId: 'def', url: `https://example.com/?token=${SECRET}`, webSocketDebuggerUrl: 'ws://example.test/' };
  const sent = [];
  createBridge({ logger: row => lines.push(stamp(row)), toolTimeoutMs: 5000, gpuBurst: null, server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    readInventory: async () => ({ inventory: [{ id: '100', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: '101', url: 'https://example.com/' }] }] }] }),
    windows: { readRegistry: () => [], resolvePendingWindows: async () => ({ registry: [], targets: [] }) },
    cdp: { getBrowserTargets: async () => [{ ...target, url: 'https://example.com/' }], getBrowserContexts: async () => [], getVersion: async () => ({}),
      screenshotTarget: async () => data, callTarget: async (_target, method, params) => { sent.push([method, params]); return method === 'Page.captureScreenshot' ? { data } : {}; } } });
  const shot = await handlers.get('dia_screenshot')({ profileName: 'Alpha', tabId: '101', format: 'png' });
  assert.ok(!shot.isError, JSON.stringify(shot));
  rmSync(JSON.parse(shot.content[0].text).path);
  const raw = await handlers.get('dia_cdp')({ profileName: 'Alpha', tabId: '101', method: 'Page.captureScreenshot', params: { captureBeyondViewport: true, clip: { x: 0, y: 0, width: 1469, height: 16000, scale: 1 } } });
  assert.ok(!raw.isError, JSON.stringify(raw));
  await handlers.get('dia_cdp')({ profileName: 'Alpha', tabId: '101', method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 1, y: 2 } });
  const shots = lines.filter(line => line?.name === 'page.screenshot');
  assert.equal(shots.length, 2, 'Input events are not screenshots');
  assert.deepEqual(shots.map(line => [line.props.captureRoute, line.props.captureMode, line.props.format, line.props.bytes, line.props.imageWidth, line.props.imageHeight]),
    [['dia_screenshot', 'viewport', 'png', 33, 2938, 1894], ['dia_cdp', 'beyond_viewport', 'png', 33, 2938, 1894]]);
  assert.equal(shots[1].props.clipMpx, 23.504);
  assert.deepEqual(sent.map(([method]) => method).filter(method => method !== 'Page.getNavigationHistory'), ['Page.captureScreenshot', 'Input.dispatchMouseEvent']);
  assert.doesNotMatch(JSON.stringify(lines), new RegExp(`${SECRET}|token=|${data.slice(0, 12).replace(/[+/]/g, '.')}`));
});

const config = { ...burstConfig({}), cooldownMs: 15 * 60_000 };
test('burst defaults and env clamps', () => {
  const defaults = burstConfig({});
  assert.deepEqual([defaults.enabled, defaults.deltaKiB, defaults.highKiB, defaults.cooldownMs, defaults.checkMs], [true, 768 * 1024, 3 * GiB, 900_000, 15_000]);
  const clamped = burstConfig({ DIA_GPU_BURST: '0', DIA_GPU_BURST_DELTA_MIB: '1', DIA_GPU_BURST_HIGH_MIB: '1e9', DIA_GPU_BURST_COOLDOWN_MS: '5', DIA_GPU_BURST_CHECK_MS: 'x' });
  assert.deepEqual([clamped.enabled, clamped.deltaKiB, clamped.highKiB, clamped.cooldownMs, clamped.checkMs], [false, 128 * 1024, 65_536 * 1024, 60_000, 15_000]);
});

// The 2026-12-03 incident on the real reading cadence: the leader's 09:02:12Z resource
// sample (2.775 GiB, from the day's NDJSON), then one check 2 s after each page tool of
// MCP session 70f180ba (tool.call end times from the same log), at most one per 15 s.
// Mac Guard sampled GPU 22122 every ~30 s; a check reads its nearest sample.
const MAC_GUARD_22122 = [['09:00:04.092', 2.395], ['09:00:33.936', 2.799], ['09:01:04.285', 2.829], ['09:01:34.400', 2.829], ['09:02:03.373', 2.822],
  ['09:02:33.701', 2.775], ['09:03:04.205', 2.33], ['09:03:34.839', 2.342], ['09:04:03.288', 2.37], ['09:04:34.059', 3.127], ['09:05:03.184', 3.067], ['09:05:36.179', 4.032]]
  .map(([time, gib]) => [Date.parse(`2026-12-03T${time}Z`), Math.round(gib * GiB)]);
const INCIDENT_TOOLS = [['09:04:29.569', 'dia_window_create'], ['09:04:33.094', 'dia_screenshot'], ['09:04:40.103', 'dia_evaluate'], ['09:04:46.198', 'dia_cdp'],
  ['09:04:46.592', 'dia_cdp'], ['09:04:49.771', 'dia_screenshot'], ['09:04:56.525', 'dia_cdp'], ['09:04:57.060', 'dia_cdp'], ['09:05:01.155', 'dia_screenshot'],
  ['09:05:07.551', 'dia_evaluate'], ['09:05:12.150', 'dia_evaluate'], ['09:05:16.661', 'dia_cdp'], ['09:05:17.056', 'dia_cdp'], ['09:05:21.321', 'dia_evaluate'],
  ['09:05:25.122', 'dia_cdp'], ['09:05:25.490', 'dia_cdp'], ['09:05:30.984', 'dia_screenshot'], ['09:05:38.487', 'dia_cdp'], ['09:05:38.891', 'dia_cdp'],
  ['09:05:40.980', 'dia_evaluate'], ['09:05:45.025', 'dia_cdp'], ['09:05:45.362', 'dia_cdp'], ['09:05:48.945', 'dia_screenshot'], ['09:05:59.920', 'dia_evaluate'],
  ['09:06:10.582', 'dia_evaluate'], ['09:06:14.535', 'dia_cdp'], ['09:06:14.902', 'dia_cdp'], ['09:06:15.775', 'dia_evaluate'], ['09:06:20.036', 'dia_cdp'],
  ['09:06:23.671', 'dia_cdp'], ['09:06:27.614', 'dia_screenshot'], ['09:06:53.461', 'dia_evaluate'], ['09:07:23.063', 'dia_evaluate'], ['09:07:26.982', 'dia_screenshot'],
  ['09:08:02.084', 'dia_evaluate'], ['09:08:04.640', 'dia_window_close']].map(([time, tool]) => [Date.parse(`2026-12-03T${time}Z`), tool]);
const iso = at => new Date(at).toISOString().slice(11, 23);

test('2026-12-03 09:04Z incident replay on the real cadence: high_water at the first check after window create, escalation at 4.03 GiB', async t => {
  const dir = tempDir(t, 'dia-gpu-replay-'), events = [], checks = [];
  let clock = Date.parse('2026-12-03T09:02:12.326Z'), timer = null;
  const nearest = at => MAC_GUARD_22122.reduce((best, row) => Math.abs(row[0] - at) < Math.abs(best[0] - at) ? row : best)[1];
  const detector = createGpuBurstDetector({ dir, config: burstConfig({}), now: () => clock,
    emit: (name, fields) => events.push({ at: clock, ...fields.props }),
    run: async () => ({ stdout: ' 22093 1 /Applications/Dia.app/Contents/MacOS/Dia\n 22122 22093 /Applications/Dia.app/Contents/Frameworks/x/Browser Helper (Aperitif) --type=gpu-process\n' }),
    footprints: async pids => { checks.push(clock); return new Map([[pids[0], nearest(clock)], [pids[1], GiB]]); },
    schedule: (fn, ms) => { timer = { fn, due: clock + ms, unref() {} }; return timer; },
    acquire: async file => openSync(file, 'a+') });
  await detector.observeSample({ pid: 22122, kib: 2_909_986, browserKiB: GiB });
  const fireTimer = async until => {
    while (timer && timer.due <= until) { const due = timer; clock = due.due; due.fn(); await detector.check().catch(() => {}); if (timer === due) timer = null; }
  };
  for (const [at, tool] of INCIDENT_TOOLS) { await fireTimer(at); clock = at; detector.afterTool({ tool, ok: true }); }
  await fireTimer(Infinity);
  assert.deepEqual(events.map(row => [iso(row.at), row.trigger, row.checkSource]),
    [['09:04:31.569', 'high_water', 'tool'], ['09:05:27.122', 'escalation', 'tool']]);
  const [first, second] = events;
  assert.equal(first.baselineKiB, 2_909_986, 'the 09:02:12Z sample, on a sawtooth crest');
  assert.equal(first.baselineSource, 'trough');
  assert.equal(first.gpuFootprintKiB, Math.round(3.127 * GiB));
  assert.ok(first.deltaKiB < first.deltaThresholdKiB, '+0.35 GiB over the crest is below the delta threshold');
  assert.deepEqual([second.gpuFootprintKiB, second.escalations], [Math.round(4.032 * GiB), 1]);
  assert.equal(first.activity.windowCreate, 1);
  assert.deepEqual([second.activity.windowCreate, second.activity.screenshot, second.activity.cdp, second.activity.evaluate], [1, 3, 8, 4]);
  assert.ok(checks.every((at, i) => i === 0 || at - checks[i - 1] >= 15_000), 'checks at least 15 s apart');
});

test('idle GPU sawtooth stays quiet; a beyond-viewport capture fires (#93 experiment)', () => {
  const config = burstConfig({});
  let quiet = {}; const fired = [];
  for (const [at, gib] of [[0, 0.228], [3, 0.77], [6, 0.26], [9, 0.682], [12, 0.33], [15, 1.686]]) {
    const { next, event } = burstDecision(quiet, { pid: 4297, kib: Math.round(gib * GiB), at: at * 1000, source: 'tool' }, config); quiet = next; if (event) fired.push([at, event.trigger]);
  }
  assert.deepEqual(fired, [[15, 'delta']]);
});

test('fresh Dia: the first page-tool check after a quiet spell compares against the last sample, up to two sample intervals old', () => {
  const config = burstConfig({});
  const at = time => Date.parse(`2026-12-03T${time}Z`);
  const run = (rows, cfg = config) => {
    let state = {}; const fired = [];
    for (const [time, gib, source] of rows) {
      const { next, event } = burstDecision(state, { pid: 4297, kib: Math.round(gib * GiB), at: at(time), source }, cfg); state = next; if (event) fired.push([time, event]);
    }
    return fired;
  };
  // Post-reboot Dia at ~0.6 GiB; the window-create check lands 7 min after the last sample.
  const late = run([['10:00:00', 0.6, 'sample'], ['10:07:02', 2.2, 'tool'], ['10:07:20', 2.3, 'tool'], ['10:07:40', 2.25, 'tool']]);
  assert.deepEqual(late.map(([time, event]) => [time, event.trigger, event.baselineSource, event.baselineAgeMs, event.baselineKiB]),
    [['10:07:02', 'delta', 'previous', 422_000, Math.round(0.6 * GiB)]]);
  const early = run([['10:00:00', 0.6, 'sample'], ['10:03:02', 2.2, 'tool']]);
  assert.deepEqual(early.map(([, event]) => [event.trigger, event.baselineSource]), [['delta', 'trough']]);
  // Bounded: a sample older than two intervals (20 min) is not a baseline.
  assert.deepEqual(run([['10:00:00', 0.6, 'sample'], ['10:21:00', 2.2, 'tool']]), []);
  assert.equal(config.baselineFallbackMs, 20 * 60_000);
  assert.equal(burstConfig({ DIA_SWEEP_INTERVAL_MS: '300000' }).baselineFallbackMs, 10 * 60_000);
  // Once a recent reading exists, the 5-min trough rules again: no stale comparison.
  const settled = run([['10:00:00', 0.6, 'sample'], ['10:07:02', 1.2, 'tool'], ['10:07:30', 1.3, 'tool']]);
  assert.deepEqual(settled, []);
});

test('cooldown, escalation cap, high-water hysteresis and a new GPU pid bound how often bursts fire', () => {
  let state = {}; const fire = [];
  const step = (at, gib, pid = 1) => { const { next, event } = burstDecision(state, { pid, kib: Math.round(gib * GiB), at, source: 'tool' }, config); state = next; if (event) fire.push([at, event.trigger, event.suppressedSinceLast]); };
  step(0, 1); step(10_000, 2);                        // delta
  step(20_000, 1); step(30_000, 2);                   // suppressed by cooldown
  step(40_000, 2.8); step(50_000, 3.6); step(60_000, 4.4); step(70_000, 5.2); // escalations capped at 2
  assert.deepEqual(fire.map(row => row[1]), ['delta', 'escalation', 'escalation']);
  step(16 * 60_000, 5.2); assert.equal(fire.length, 3, 'still above high water and no fresh jump: quiet');
  step(17 * 60_000, 2.5); step(18 * 60_000, 3.1);    // dipped below high-256 MiB, crossed again after cooldown
  assert.deepEqual(fire.at(-1).slice(1), ['high_water', 3]);
  const before = fire.length;
  step(19 * 60_000, 9, 2);                            // Dia relaunched: new pid, no baseline from the old process, within cooldown
  assert.equal(fire.length, before);
  assert.equal(state.readings.length, 1);
  step(20 * 60_000, 9.1, 2); assert.equal(fire.length, before);
  // A sustained climb cannot emit more than 1 + maxEscalations events per cooldown.
  let s = {}, count = 0;
  for (let i = 0; i < 200; i++) { const { next, event } = burstDecision(s, { pid: 7, kib: Math.round((1 + i) * GiB), at: i * 1000, source: 'tool' }, config); s = next; if (event) count++; }
  assert.equal(count, 1 + config.maxEscalations);
});

test('tool activity summary counts windows, screenshots and sanitized CDP methods over the last 2 minutes', () => {
  const activity = createToolActivity({ windowMs: 120_000 });
  activity.record({ tool: 'dia_window_create' }, 0);
  for (let i = 0; i < 4; i++) activity.record({ tool: 'dia_screenshot', captureRoute: 'dia_screenshot' }, 1000 + i);
  for (let i = 0; i < 6; i++) activity.record({ tool: 'dia_cdp', cdpMethod: 'Input.dispatchMouseEvent' }, 2000 + i);
  activity.record({ tool: 'dia_cdp', cdpMethod: 'Page.captureScreenshot', captureRoute: 'dia_cdp', captureBeyondViewport: true }, 3000);
  activity.record({ tool: 'dia_cdp', cdpMethod: `Private.${SECRET}` }, 3001);
  activity.record({ tool: 'dia_profiles' }, 3002);
  const summary = activity.summary(4000);
  assert.deepEqual([summary.windowCreate, summary.screenshot, summary.cdp, summary.cdpCapture, summary.cdpBeyondViewport, summary.other], [1, 4, 8, 1, 1, 1]);
  assert.deepEqual(summary.topCdpMethods, [{ method: 'Input.dispatchMouseEvent', count: 6 }, { method: 'other', count: 1 }, { method: 'Page.captureScreenshot', count: 1 }]);
  assert.equal(activity.summary(121_000).windowCreate, 0, 'the window create aged out');
});

const PS = `  1 0 /sbin/launchd
 4170 1 /Applications/Dia.app/Contents/MacOS/Dia --remote-debugging-port=9222
 4297 4170 /Applications/Dia.app/Contents/Frameworks/ArcCore.framework/Helpers/Browser Helper (Aperitif).app/Contents/MacOS/Browser Helper (Aperitif) --type=gpu-process --secret-arg
 4300 4170 /Applications/Dia.app/Contents/Frameworks/ArcCore.framework/Helpers/Browser Helper (Aperitif Renderer).app/Contents/MacOS/Browser Helper (Aperitif Renderer) --type=renderer
 9999 1 /Other/Browser Helper --type=gpu-process`;
test('the GPU helper is found as Dia\'s direct gpu-process child', () => {
  assert.deepEqual(findGpuProcess(PS), { gpuPid: 4297, browserPid: 4170 });
  assert.equal(findGpuProcess(' 9999 1 /Other/Browser Helper --type=gpu-process'), null);
});

function detectorFixture(t, { kib = [], acquire, now } = {}) {
  const dir = tempDir(t, 'dia-gpu-burst-'), events = [], runs = [], timers = [], detached = [];
  let clock = 1_000_000, reads = 0;
  const options = { dir, config: { ...burstConfig({}), checkMs: 15_000 }, now: now || (() => clock),
    emit: (name, fields) => events.push(stamp({ component: 'resources', kind: 'event', name, ...fields })),
    run: async (file, args) => { runs.push([file, ...args]); return { stdout: PS }; },
    footprints: async pids => new Map([[pids[0], kib[Math.min(reads++, kib.length - 1)]], [pids[1], 1 * GiB]]),
    schedule: (fn, ms) => { const timer = { fn, ms, unref() {} }; timers.push(timer); return timer; },
    detach: fn => { detached.push(true); return fn(); },
    acquire: acquire || (async file => openSync(file, 'a+')) };
  return { dir, events, runs, timers, detached, options, tick: ms => { clock += ms; }, make: extra => createGpuBurstDetector({ ...options, ...extra }) };
}

test('detector: tool calls schedule one detached, delayed, read-only check; listing tools schedule none', async t => {
  const f = detectorFixture(t, { kib: [Math.round(2.37 * GiB), Math.round(3.2 * GiB)] });
  const detector = f.make();
  detector.afterTool({ tool: 'dia_profiles', ok: true });
  detector.afterTool({ tool: 'dia_windows', ok: true });
  assert.equal(f.timers.length, 0);
  detector.afterTool({ tool: 'dia_window_create', ok: true });
  detector.afterTool({ tool: 'dia_screenshot', ok: true, captureRoute: 'dia_screenshot' });
  detector.afterTool({ tool: 'dia_cdp', ok: true, cdpMethod: 'Input.dispatchMouseEvent' });
  assert.equal(f.timers.length, 1, 'coalesced while one is pending');
  assert.equal(f.timers[0].ms, 2000);
  assert.equal(f.detached.length, 1);
  f.timers[0].fn(); await detector.check(); // the in-flight check settles first
  assert.deepEqual(f.runs.map(run => run[0]), ['/bin/ps'], 'only ps; footprints are proc_pid_rusage');
  f.tick(16_000);
  detector.afterTool({ tool: 'dia_screenshot', ok: true });
  f.timers[1].fn(); await detector.check();
  assert.equal(f.events.length, 1);
  const [event] = f.events;
  assert.equal(event.name, 'resource.gpu_burst');
  assert.deepEqual([event.props.trigger, event.props.checkSource, event.props.gpuPid, event.props.gpuFootprintKiB, event.props.baselineKiB, event.props.browserFootprintKiB],
    ['delta', 'tool', 4297, Math.round(3.2 * GiB), Math.round(2.37 * GiB), GiB]);
  assert.deepEqual([event.props.activity.scope, event.props.activity.windowCreate, event.props.activity.screenshot, event.props.activity.cdp], ['process', 1, 2, 1]);
  assert.deepEqual(event.props.activity.topCdpMethods, [{ method: 'Input.dispatchMouseEvent', count: 1 }]);
  assert.doesNotMatch(JSON.stringify(f.events), /secret-arg|Aperitif/);
  assert.equal(f.runs.length, 2);
});

test('detector: machine-wide interval, busy lock and disabled config bound the work', async t => {
  const f = detectorFixture(t, { kib: [GiB] });
  const a = f.make(), b = f.make();
  await a.check();
  assert.deepEqual(await b.check(), { skipped: 'interval' }, 'a second bridge sees the shared stamp');
  assert.deepEqual(await a.check(), { skipped: 'interval' });
  assert.equal(f.runs.length, 1);
  f.tick(16_000);
  assert.deepEqual(await f.make({ acquire: async () => null }).check(), { skipped: 'busy' });
  const off = f.make({ config: { ...burstConfig({ DIA_GPU_BURST: '0' }) } });
  off.afterTool({ tool: 'dia_screenshot' });
  assert.equal(f.timers.length, 0);
  assert.deepEqual(await off.observeSample({ pid: 1, kib: 1 }), { skipped: 'no_reading' });
  const state = JSON.parse(readFileSync(join(f.dir, 'gpu-burst-state'), 'utf8'));
  assert.equal(state.pid, 4297);
});

test('detector: resource samples feed the baseline without running ps, and a burst seen by a later tool check names the sample trough', async t => {
  const f = detectorFixture(t, { kib: [Math.round(3.5 * GiB)] });
  const detector = f.make();
  await detector.observeSample({ pid: 4297, kib: Math.round(2.4 * GiB), browserKiB: GiB });
  assert.equal(f.runs.length, 0);
  f.tick(60_000);
  const { event } = await detector.check();
  assert.equal(event.trigger, 'delta');
  assert.equal(event.baselineKiB, Math.round(2.4 * GiB));
  assert.equal(f.events[0].props.baselineAgeMs, 60_000);
});

test('the burst detector source imports no CDP, page or window-control module (zero page wake by construction)', () => {
  const source = readFileSync(new URL('../src/gpu-burst.js', import.meta.url), 'utf8');
  const imports = [...source.matchAll(/from '([^']+)'/g)].map(match => match[1]).sort();
  assert.deepEqual(imports, ['./footprint.js', './gpu-burst-props.js', './tool-telemetry.js', './window-sweep.js', 'node:child_process', 'node:crypto', 'node:fs', 'node:path', 'node:util']);
  assert.doesNotMatch(source, /callTarget|Target\.|Page\.|Runtime\.|unfreeze|attach/);
});

test('resource.gpu_burst lines keep only numbers, closed vocabularies and sanitized methods', () => {
  const line = stamp({ component: 'resources', kind: 'event', name: 'resource.gpu_burst', ok: true, props: {
    trigger: 'delta', checkSource: 'tool', gpuPid: 4297, gpuFootprintKiB: 4_000_000, baselineKiB: 2_400_000, deltaKiB: 1_600_000, url: `https://x.test/?${SECRET}`,
    activity: { windowCreate: 1, screenshot: 4, cdp: 8, note: SECRET, topCdpMethods: [{ method: 'Input.dispatchMouseEvent', count: 8 }, { method: `Evil.${SECRET}`, count: 1 }, { method: 'Page.x', count: -1 }] } } });
  assert.deepEqual(line.props.activity.topCdpMethods, [{ method: 'Input.dispatchMouseEvent', count: 8 }, { method: 'other', count: 1 }]);
  assert.equal(line.props.activity.screenshot, 4);
  assert.doesNotMatch(JSON.stringify(line), new RegExp(`${SECRET}|x\\.test`));
  assert.equal(stamp({ component: 'resources', kind: 'event', name: 'resource.gpu_burst', ok: true, props: { trigger: SECRET, gpuPid: -1 } }).props, undefined);
  const baselines = ['previous', 'trough', SECRET, null].map(baselineSource => stamp({ component: 'resources', kind: 'event', name: 'resource.gpu_burst', ok: true,
    props: { trigger: 'delta', baselineSource, baselineAgeMs: 422_000 } }).props);
  assert.deepEqual(baselines.map(props => props.baselineSource), ['previous', 'trough', undefined, null]);
  assert.equal(baselines[0].baselineAgeMs, 422_000);
});

test('resource sample hands its GPU footprint to the burst detector', async t => {
  const dir = tempDir(t, 'dia-gpu-burst-sample-'), observed = [];
  const snapshot = readFileSync(new URL('./fixtures/resource-ps-1116.txt', import.meta.url), 'utf8');
  const sample = createResourceSampler({ dir, origin: 'live', emit: () => {}, ps: async () => ({ stdout: snapshot }),
    footprints: async pids => new Map(pids.map(pid => [pid, pid])), gpuBurst: { observeSample: async reading => { observed.push(reading); return {}; } } });
  const result = await sample({ trigger: 'timer', windows: [] });
  assert.ok(result.ok);
  assert.equal(observed.length, 1);
  assert.ok(Number.isSafeInteger(observed[0].pid) && observed[0].kib === observed[0].pid, JSON.stringify(observed));
});

test(`rollup v${ROLLUP_VERSION} and log-report show dia_cdp methods, screenshot shapes and GPU bursts on a new day, and plain zeros on a legacy day`, async t => {
  assert.ok(ROLLUP_VERSION >= 54, '#93 fields arrived in rollup 54');
  const dir = tempDir(t, 'dia-gpu-burst-report-');
  const day = '2026-12-03', legacyDay = '2026-12-02', now = new Date('2026-12-04T01:00:00Z');
  const ids = { origin: 'live', pid: '46110', build: '2b8e1388' };
  const call = (ts, tool, props = {}, ok = true) => ({ ts, component: 'mcp', kind: ok ? 'perf' : 'error', name: 'tool.call', ok, durationMs: 50, ids: { ...ids, callId: ts },
    props: { tool, profile: 'other', deadlineHit: false, ...props }, ...(ok ? {} : { error: { tag: 'operation_failed' } }) });
  const shot = (ts, props) => ({ ts, component: 'cdp', kind: 'perf', name: 'page.screenshot', ok: true, durationMs: 60, ids, props });
  const fresh = [
    call(`${day}T09:04:29Z`, 'dia_window_create'),
    shot(`${day}T09:04:33Z`, { bytes: 118103, captureRoute: 'dia_screenshot', captureMode: 'viewport', format: 'jpeg', quality: 50, imageWidth: 2234, imageHeight: 1460 }),
    call(`${day}T09:04:46Z`, 'dia_cdp', { cdpMethod: 'Input.dispatchMouseEvent' }), call(`${day}T09:04:47Z`, 'dia_cdp', { cdpMethod: 'Input.dispatchMouseEvent' }),
    call(`${day}T09:06:20Z`, 'dia_cdp', { cdpMethod: 'DOM.setFileInputFiles' }, false), call(`${day}T09:06:21Z`, 'dia_cdp', { cdpMethod: `Private.${SECRET}` }),
    call(`${day}T09:06:22Z`, 'dia_cdp'),
    shot(`${day}T09:07:00Z`, { bytes: 2_000_000, captureRoute: 'dia_cdp', captureMode: 'beyond_viewport', format: 'png', captureBeyondViewport: true, hasClip: true, clipMpx: 23.5, imageWidth: 1469, imageHeight: 16000 }),
    shot(`${day}T08:00:00Z`, { bytes: 1000 }),
    { ts: `${day}T09:04:31.6Z`, component: 'resources', kind: 'event', name: 'resource.gpu_burst', ok: true, ids,
      props: { trigger: 'high_water', checkSource: 'tool', gpuPid: 22122, gpuFootprintKiB: Math.round(3.127 * GiB), baselineKiB: 2_909_986, baselineSource: 'trough', baselineAgeMs: 139_243,
        deltaKiB: Math.round(3.127 * GiB) - 2_909_986, activity: { windowCreate: 1, screenshot: 0, cdp: 0 }, suppressedSinceLast: 0 } },
    { ts: `${day}T09:05:27.1Z`, component: 'resources', kind: 'event', name: 'resource.gpu_burst', ok: true, ids,
      props: { trigger: 'escalation', checkSource: 'tool', gpuPid: 22122, gpuFootprintKiB: Math.round(4.032 * GiB), baselineKiB: 2_909_986, baselineSource: 'trough', baselineAgeMs: 194_796,
        deltaKiB: Math.round(4.032 * GiB) - 2_909_986, activity: { windowCreate: 1, screenshot: 3, cdp: 8, topCdpMethods: [{ method: 'Input.dispatchMouseEvent', count: 8 }] } } },
    { ts: `${day}T10:07:02Z`, component: 'resources', kind: 'event', name: 'resource.gpu_burst', ok: true, ids,
      props: { trigger: 'delta', checkSource: 'tool', gpuPid: 4297, gpuFootprintKiB: Math.round(2.2 * GiB), baselineKiB: Math.round(0.6 * GiB), baselineSource: 'previous', baselineAgeMs: 422_000,
        deltaKiB: Math.round(1.6 * GiB), activity: { windowCreate: 1 } } }];
  const legacy = [call(`${legacyDay}T10:00:00Z`, 'dia_cdp'), shot(`${legacyDay}T10:00:01Z`, { bytes: 5000 }), call(`${legacyDay}T10:00:02Z`, 'dia_screenshot')];
  writeFileSync(join(dir, `${day}.ndjson`), fresh.map(row => JSON.stringify(row)).join('\n') + '\n');
  writeFileSync(join(dir, `${legacyDay}.ndjson`), legacy.map(row => JSON.stringify(row)).join('\n') + '\n');
  const summary = await summarizeDay(day, dir, { now });
  assert.deepEqual(summary.cdpMethods, { calls: 5, unlogged: 1, methods: [
    { method: 'Input.dispatchMouseEvent', calls: 2, failed: 0 }, { method: 'DOM.setFileInputFiles', calls: 1, failed: 1 }, { method: 'other', calls: 1, failed: 0 }] });
  assert.deepEqual(summary.screenshots.map(row => [row.route, row.mode, row.format, row.count]),
    [['dia_cdp', 'beyond_viewport', 'png', 1], ['dia_screenshot', 'viewport', 'jpeg', 1], ['legacy', 'unknown', 'unknown', 1]]);
  assert.deepEqual([summary.resources.gpuBursts.count, summary.resources.gpuBursts.byTrigger, summary.resources.gpuBursts.peakKiB],
    [3, { delta: 1, high_water: 1, escalation: 1 }, Math.round(4.032 * GiB)]);
  const text = await logReport(['--day', day], dir, now);
  assert.match(text, /GPU footprint bursts: 3 \(delta 1, high_water 1, escalation 1\); peak 4\.03 GiB; largest jump \+1\.60 GiB/);
  assert.match(text, /escalation: GPU 4\.03 GiB \(from 2\.78, \+1\.26\) via tool; window create 1, screenshot 3, dia_cdp 8 \(capture 0, beyond-viewport 0\); top CDP Input\.dispatchMouseEvent 8/);
  assert.match(text, /high_water: GPU 3\.13 GiB \(from 2\.78, \+0\.35\) via tool; window create 1/);
  assert.match(text, /delta: GPU 2\.20 GiB \(from 0\.60 read 7\.0 min before, \+1\.60\) via tool; window create 1/);
  assert.match(text, /dia_cdp methods: 5 calls \(1 without a method: logged before #93\)\n  Input\.dispatchMouseEvent  2  failed 0/);
  assert.match(text, /  dia_cdp  beyond_viewport  png  1  0  2000000\/2000000  23\.5\/23\.5  23\.5/);
  const legacyText = await logReport(['--day', legacyDay], dir, now);
  assert.match(legacyText, /GPU footprint bursts: 0 \(delta 0, high_water 0, escalation 0\); peak - GiB; largest jump - GiB/);
  assert.match(legacyText, /dia_cdp methods: 1 calls \(1 without a method: logged before #93\)/);
  assert.match(legacyText, /  legacy  unknown  unknown  1  0  5000\/5000  -\/-  -/);
  for (const output of [text, legacyText, await logReport(['--day', day, '--json'], dir, now), await logReport(['--day', legacyDay, '--days', '2'], dir, now)]) {
    assert.doesNotMatch(output, /NaN|undefined|PRIVATE|SENTINEL/);
  }
});
