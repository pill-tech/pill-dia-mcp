import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attributeProcesses, collectProcessAttribution, measureWindowCpu, parseRendererPs, rendererBucketMemory } from '../src/process-attribution.js';
import { validEvidence, registryEvidence, urlHash, readEvidence, EVIDENCE_FILE } from '../src/renderer-evidence.js';
import { gpuCaptureProps } from '../src/gpu-capture-props.js';
import { reportLongLivedWindows } from '../src/long-lived-windows.js';

const temp = t => { const dir = mkdtempSync(join(tmpdir(), 'dia-renderer-attr-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const renderer = (id, extra = {}) => ({ id, type: 'renderer', cpuTime: 1, ...extra });
const frame = (target, pid) => ({ name: 'TimerFire', ph: 'I', pid, args: { data: { frame: target } } });
const window = (id, tabs, name = 'Alpha') => ({ id, profiles: [{ name, index: 1, tabs }] });
const tab = (id, url) => ({ id, url });

// Live shape, 3 Dec 05:44Z: native windows list only the active profile's tabs
// plus pinned tabs repeated everywhere; other profiles' pages sit in hidden
// Chromium windows; keepOpen windows lost their registry targets at a reboot.
function liveShape() {
  const pinned = tab('pin', 'https://pinned.test/');
  const kilo = [tab('j1', 'https://mail.kilo.test/inbox'), tab('j2', 'https://docs.kilo.test/')];
  const inventory = [
    { id: 'ORPHAN', profiles: [{ name: 'Alpha', index: 1, tabs: [pinned, tab('o1', 'https://agent.test/a'), tab('o2', 'https://agent.test/b')] }, { name: 'Kilo', index: 2, tabs: kilo }] },
    { id: 'USER', profiles: [{ name: 'Alpha', index: 1, tabs: [pinned, tab('u1', 'https://user.test/')] }, { name: 'Kilo', index: 2, tabs: kilo }] },
    { id: 'BLANK', profiles: [{ name: 'Alpha', index: 1, tabs: [pinned, tab('b1', '')] }, { name: 'Kilo', index: 2, tabs: kilo }] }
  ];
  const registry = [{ windowId: 'ORPHAN', pid: 999999, keepOpen: true, profileName: 'Alpha', createdAt: '2026-11-25T00:00:00Z',
    seedTargetId: 'GONE-1', lifecycleTargets: [{ targetId: 'GONE-2' }], frozen: { at: 1, targetIds: ['GONE-2'] } }];
  const targets = [
    { targetId: 'O1', type: 'page', browserContextId: 'P', url: 'https://agent.test/a' },
    { targetId: 'O2', type: 'page', browserContextId: 'P', url: 'https://agent.test/b' },
    { targetId: 'O3', type: 'page', browserContextId: 'P', url: 'chrome://start-page/' },
    { targetId: 'O2F', type: 'iframe', parentId: 'O2', browserContextId: 'P', url: 'https://embed.test/' },
    { targetId: 'PIN', type: 'page', browserContextId: 'P', url: 'https://pinned.test/' },
    { targetId: 'U1', type: 'page', browserContextId: 'P', url: 'https://user.test/' },
    { targetId: 'B1', type: 'page', browserContextId: 'P', url: 'chrome://start-page/' },
    // Kilo: hidden 0x0 windows; one URL equals an ORPHAN Alpha tab but lives in another context.
    { targetId: 'J1', type: 'page', browserContextId: 'J', url: 'https://mail.kilo.test/inbox' },
    { targetId: 'J2', type: 'page', browserContextId: 'J', url: 'https://agent.test/a' },
    { targetId: 'J1F', type: 'iframe', parentId: 'J1', browserContextId: 'J', url: 'https://oopif.kilo.test/' },
    { targetId: 'J3', type: 'page', browserContextId: 'J', url: 'https://docs.kilo.test/' },
    { targetId: 'SW', type: 'service_worker', browserContextId: 'J', url: 'https://mail.kilo.test/sw.js' },
    { targetId: 'EXT', type: 'background_page', browserContextId: 'J', url: 'chrome-extension://abc/bg.html' }
  ];
  const cdpWindows = new Map([['O1', 100], ['O2', 100], ['O3', 100], ['PIN', 100], ['U1', 200], ['B1', 300], ['J1', 400], ['J2', 400], ['J3', 401]]);
  const processes = [10, 11, 12, 20, 40, 41, 42, 50, 60, 70].map(id => renderer(id));
  const traceEvents = [frame('O1', 10), frame('O2F', 11), frame('U1', 20), frame('J1F', 40), frame('J2', 41),
    frame('J3', 42), { name: 'TracingSessionIdForWorker', ph: 'I', pid: 42, args: { data: { frame: 'SW', workerId: 'SW' } } },
    { name: 'process_name', ph: 'M', pid: 50, args: { name: 'Extension Renderer' } },
    { name: 'TracingSessionIdForWorker', ph: 'I', pid: 60, args: { data: { frame: 'SW2', workerId: 'SW2' } } }];
  return { inventory, registry, targets, cdpWindows, processes, traceEvents };
}
const bucketOf = (result, pid) => result.perRenderer.find(row => row.pid === pid).bucket;

test('simulation: CDP-window clustering maps idle, blank and pinned pages of a keepOpen window whose registry targets died', () => {
  const s = liveShape();
  const result = attributeProcesses({ ...s, before: s.processes, after: s.processes });
  const owner = id => result.targetProcesses.find(row => row.targetId === id);
  for (const id of ['O1', 'O2', 'O3', 'PIN']) assert.equal(owner(id).windowId, 'ORPHAN', id);
  assert.equal(owner('O1').windowSource, 'tab');
  assert.equal(owner('O3').windowSource, 'cdp_window');
  assert.equal(owner('PIN').windowSource, 'cdp_window', 'pinned tab listed in every window takes the window it physically sits in');
  // OOPIF inherits through parentId even though its parent page ran no frame event.
  assert.equal(owner('O2F').windowId, 'ORPHAN'); assert.equal(owner('O2F').windowSource, 'parent');
  assert.equal(bucketOf(result, 11), 'window');
  assert.deepEqual(result.perWindow.find(row => row.windowId === 'ORPHAN').rendererPids.sort(), [10, 11]);
  assert.deepEqual(result.cdpWindows, { total: 5, anchored: 2, ambiguous: 0, hidden: 3 });
});

test('simulation: another profile context never anchors to a native window by URL alone', () => {
  const s = liveShape();
  const result = attributeProcesses({ ...s, before: s.processes, after: s.processes });
  const j2 = result.targetProcesses.find(row => row.targetId === 'J2');
  assert.equal(j2.windowId, null, 'agent.test/a in the Kilo context is not the ORPHAN Alpha tab');
  assert.equal(j2.cdpWindow, 'hidden');
  assert.equal(bucketOf(result, 41), 'hidden_window');
  assert.equal(result.perRenderer.find(row => row.pid === 41).profile, 'Kilo', 'context named by its profile when URL evidence is exclusive');
  assert.equal(bucketOf(result, 40), 'hidden_window', 'hidden OOPIF follows its parent page');
  assert.equal(result.targetProcesses.find(row => row.targetId === 'B1').windowId, null, 'a blank-only window has no anchor');
});

test('simulation: extension, worker-only, idle and page+worker renderers each get one bucket', () => {
  const s = liveShape();
  const result = attributeProcesses({ ...s, before: s.processes, after: s.processes, extensionPids: [70] });
  assert.equal(bucketOf(result, 50), 'extension', 'trace process_name metadata');
  assert.equal(bucketOf(result, 70), 'extension', 'ps --extension-process');
  assert.equal(bucketOf(result, 60), 'worker_only');
  assert.equal(bucketOf(result, 12), 'no_frame_evidence');
  const pageAndWorker = result.perRenderer.find(row => row.pid === 42);
  assert.equal(pageAndWorker.bucket, 'hidden_window'); assert.equal(pageAndWorker.workers, 1); assert.equal(pageAndWorker.unmappedFrames, 1);
  assert.equal(Object.values(result.rendererBuckets).reduce((a, b) => a + b, 0), s.processes.length);
  assert.doesNotMatch(JSON.stringify(result), /https?:|chrome-extension:|inbox|sw\.js/);
});

test('page plus its worker stays exclusive to its window (a worker is not an unmapped frame)', () => {
  const s = liveShape();
  s.traceEvents.push({ name: 'TracingSessionIdForWorker', ph: 'I', pid: 10, args: { data: { frame: 'W10', workerId: 'W10' } } });
  const result = attributeProcesses({ ...s, before: s.processes, after: s.processes });
  const row = result.perRenderer.find(row => row.pid === 10);
  assert.equal(row.bucket, 'window'); assert.equal(row.unmappedFrames, 0); assert.equal(row.workers, 1);
});

test('shared buckets: two native windows, or a window plus frames no window claims', () => {
  const s = liveShape();
  const twoWindows = attributeProcesses({ ...s, traceEvents: [...s.traceEvents, frame('U1', 10)], before: s.processes, after: s.processes });
  assert.equal(bucketOf(twoWindows, 10), 'shared');
  const withHidden = attributeProcesses({ ...s, traceEvents: [...s.traceEvents, frame('J1', 10)], before: s.processes, after: s.processes });
  assert.equal(bucketOf(withHidden, 10), 'shared');
});

test('a Chromium window anchored to two native windows is ambiguous and claims nothing new', () => {
  const s = liveShape();
  s.cdpWindows.set('U1', 100);
  const result = attributeProcesses({ ...s, before: s.processes, after: s.processes });
  assert.equal(result.cdpWindows.ambiguous, 1);
  assert.equal(result.targetProcesses.find(row => row.targetId === 'O3').windowId, null);
  assert.equal(result.targetProcesses.find(row => row.targetId === 'O1').windowId, 'ORPHAN', 'direct claims survive');
  // A renderer whose only page sits in that contested window is shared, never hidden-profile memory.
  const traced = attributeProcesses({ ...s, traceEvents: [...s.traceEvents, frame('O3', 12)], before: s.processes, after: s.processes });
  assert.equal(traced.targetProcesses.find(row => row.targetId === 'O3').cdpWindow, 'ambiguous');
  assert.equal(bucketOf(traced, 12), 'shared');
  const memory = rendererBucketMemory({ perRenderer: traced.perRenderer, footprints: new Map([[12, 500]]),
    before: { processes: [renderer(12, { startTime: 7 })] }, after: { processes: [renderer(12, { startTime: 7 })] } });
  assert.equal(memory.shared.footprintKiB, 500);
  assert.equal(memory.hidden_window.footprintKiB, 0);
  assert.equal(memory.hiddenByProfile?.Alpha, undefined);
});

test('without cdpWindows (freeze and close proofs) nothing is clustered', () => {
  const s = liveShape();
  const result = attributeProcesses({ ...s, cdpWindows: null, before: s.processes, after: s.processes });
  assert.equal(result.cdpWindows, undefined);
  assert.equal(result.targetProcesses.find(row => row.targetId === 'O3').windowId, null);
  assert.equal(result.targetProcesses.find(row => row.targetId === 'PIN').windowId, null);
});

test('evidence gives frozen pages a PID without any trace event; the trace still wins', () => {
  const s = liveShape();
  const result = attributeProcesses({ ...s, traceEvents: [], evidence: [{ targetId: 'O2', pid: 12 }, { targetId: 'U1', pid: 99 }],
    before: s.processes, after: s.processes });
  const o2 = result.targetProcesses.find(row => row.targetId === 'O2');
  assert.equal(o2.pid, 12); assert.equal(o2.pidSource, 'evidence'); assert.equal(o2.windowId, 'ORPHAN');
  assert.equal(result.targetProcesses.find(row => row.targetId === 'U1').pid, null, 'evidence for a PID that is not a live renderer is ignored');
  assert.equal(bucketOf(result, 12), 'window');
  const traced = attributeProcesses({ ...s, evidence: [{ targetId: 'O1', pid: 12 }], before: s.processes, after: s.processes });
  assert.equal(traced.targetProcesses.find(row => row.targetId === 'O1').pid, 10);
});

const base = { targetId: 'T', urlHash: urlHash('https://a.test/'), parentId: null, pid: 10, startTime: 5000 };
const live = [{ targetId: 'T', type: 'page', url: 'https://a.test/' }];
for (const [name, entry, targets, starts, valid] of [
  ['unchanged', base, live, new Map([[10, 5000]]), true],
  ['PID reused (new start time)', base, live, new Map([[10, 6000]]), false],
  ['process gone', base, live, new Map(), false],
  ['page navigated', base, [{ ...live[0], url: 'https://a.test/next' }], new Map([[10, 5000]]), false],
  ['iframe re-parented', { ...base, parentId: 'P1' }, [{ ...live[0], type: 'iframe', parentId: 'P2' }], new Map([[10, 5000]]), false],
  ['iframe parentFrameId form', { ...base, parentId: 'P1' }, [{ ...live[0], type: 'iframe', parentFrameId: 'P1' }], new Map([[10, 5000]]), true],
  ['target gone', base, [], new Map([[10, 5000]]), false],
  ['worker target', base, [{ ...live[0], type: 'service_worker' }], new Map([[10, 5000]]), false],
  ['missing start time', { ...base, startTime: null }, live, new Map([[10, null]]), false],
  ['non-integer pid', { ...base, pid: '10' }, live, new Map([[10, 5000]]), false]
]) test(`evidence validity: ${name}`, () => {
  assert.equal(validEvidence([entry], { targets, starts }).length, valid ? 1 : 0);
});

test('registry evidence comes only from single-renderer freeze baselines', () => {
  const baseline = (processes, targets = [{ targetId: 'T', urlHash: 'h', parentId: null }]) => ({ windowId: 'W', pid: 1, frozen: { verification: { processes, targets } } });
  assert.deepEqual(registryEvidence([baseline([{ id: 10, startTime: 5 }])]), [{ targetId: 'T', urlHash: 'h', parentId: null, pid: 10, startTime: 5 }]);
  assert.deepEqual(registryEvidence([baseline([{ id: 10, startTime: 5 }, { id: 11, startTime: 6 }])]), [], 'two renderers cannot be paired to targets');
  assert.deepEqual(registryEvidence([{ windowId: 'W', pid: 1, frozen: { verification: { reason: 'frame_pid_mapping_missing' } } }]), []);
  assert.deepEqual(registryEvidence([{ pending: true, frozen: { verification: { processes: [{ id: 1 }], targets: [{ targetId: 'T', urlHash: 'h' }] } } }]), []);
});

test('ps parser: start time, optional rss, extension switch; command text is never kept', () => {
  const rows = parseRendererPs([
    '  10  2048 Sat Nov 28 12:37:41 2026 /Applications/Dia.app/Helper --type=renderer --extension-process --user-data-dir=/Users/x/private',
    '11 Thu Dec  3 01:12:07 2026 /Helper --type=renderer --lang=en',
    '12 Thu Dec  3 01:12:07 2026', 'garbage line', '13 4096 not a date'].join('\n'));
  assert.deepEqual(rows.get(10), { startTime: Date.parse('Sat Nov 28 12:37:41 2026'), rssKiB: 2048, extension: true });
  assert.deepEqual(rows.get(11), { startTime: Date.parse('Thu Dec 3 01:12:07 2026') });
  assert.ok(rows.has(12)); assert.equal(rows.has(13), false);
  assert.doesNotMatch(JSON.stringify([...rows]), /private|Helper|user-data/);
});

// A browser-target fake: anything outside the diagnostic allowlist fails the test.
function fakeBrowser(s, { slowWindowMs = 0, clock, fail = [] } = {}) {
  const methods = [];
  const allowed = new Set(['Target.getTargets', 'SystemInfo.getProcessInfo', 'Browser.getWindowForTarget', 'Tracing.start', 'Tracing.end', 'IO.read']);
  let receive;
  const browser = async fn => fn({
    onMessage: cb => { receive = cb; return () => {}; },
    cleanup: async method => { methods.push(method); assert.equal(method, 'IO.close'); },
    call: async (method, params) => {
      assert.ok(allowed.has(method), `forbidden ${method}`); assert.equal(params?.sessionId, undefined); methods.push(method);
      if (fail.includes(method)) throw new Error(`${method} failed`);
      if (method === 'Target.getTargets') return { targetInfos: s.targets };
      if (method === 'SystemInfo.getProcessInfo') return { processInfo: s.processes };
      if (method === 'Browser.getWindowForTarget') { if (clock) clock.now += slowWindowMs; if (!s.cdpWindows.has(params.targetId)) throw new Error('Browser window not found'); return { windowId: s.cdpWindows.get(params.targetId) }; }
      if (method === 'Tracing.end') receive({ method: 'Tracing.tracingComplete', params: { stream: 's' } });
      if (method === 'IO.read') return { eof: true, data: JSON.stringify({ traceEvents: s.traceEvents }) };
      return {};
    } });
  return { browser, methods };
}
const psFor = (pids, start = 'Sat Nov 28 12:37:41 2026', extension = []) => async () => ({ stdout: pids.map(pid => `${pid} ${start} /Helper --type=renderer${extension.includes(pid) ? ' --extension-process' : ''}`).join('\n') });

test('collector: window map, ps extension flag and evidence round-trip use the browser target only (no page session)', async t => {
  const dir = temp(t), file = join(dir, EVIDENCE_FILE), s = liveShape();
  const pids = s.processes.map(row => row.id);
  const first = fakeBrowser(s);
  const result = await collectProcessAttribution({ ...s, browser: first.browser, wait: async () => {}, windowMap: true, evidenceFile: file, run: psFor(pids, undefined, [70]) });
  assert.ok(first.methods.includes('Browser.getWindowForTarget'));
  assert.ok(first.methods.every(method => !/Page|Runtime|DOM|attach|activate|setWebLifecycleState/i.test(method)));
  assert.equal(result.targetProcesses.find(row => row.targetId === 'O3').windowId, 'ORPHAN');
  assert.equal(bucketOf(result, 70), 'extension');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /https?:|agent\.test|kilo/);
  assert.ok(readEvidence(file).some(row => row.targetId === 'O1' && row.pid === 10));
  // Next run: the renderer is frozen and emits nothing, yet its page keeps its PID.
  const quiet = { ...s, traceEvents: [] };
  const second = await collectProcessAttribution({ ...quiet, browser: fakeBrowser(quiet).browser, wait: async () => {}, windowMap: true, evidenceFile: file, run: psFor(pids) });
  const o1 = second.targetProcesses.find(row => row.targetId === 'O1');
  assert.equal(o1.pid, 10); assert.equal(o1.pidSource, 'evidence');
  assert.ok(readEvidence(file).some(row => row.targetId === 'O1'), 'still-valid evidence is kept on rewrite');
  // A restarted renderer (new start time) invalidates it.
  const restarted = await collectProcessAttribution({ ...quiet, browser: fakeBrowser(quiet).browser, wait: async () => {}, windowMap: true, evidenceFile: file, run: psFor(pids, 'Thu Dec  3 09:00:00 2026') });
  assert.equal(restarted.targetProcesses.find(row => row.targetId === 'O1').pid, null);
});

test('collector: in diagnostics mode a failed browser, target or process read leaves stored evidence intact', async t => {
  const dir = temp(t), file = join(dir, EVIDENCE_FILE), s = liveShape(), pids = s.processes.map(row => row.id);
  await collectProcessAttribution({ ...s, browser: fakeBrowser(s).browser, wait: async () => {}, windowMap: true, evidenceFile: file, run: psFor(pids) });
  const seeded = readFileSync(file, 'utf8');
  assert.ok(readEvidence(file).some(row => row.targetId === 'O1' && row.pid === 10));
  const diagnostics = (_name, run) => run();
  const cases = {
    'browser.connect': async () => { throw new Error('connect ECONNREFUSED'); },
    'Target.getTargets': fakeBrowser(s, { fail: ['Target.getTargets'] }).browser,
    'SystemInfo.getProcessInfo': fakeBrowser(s, { fail: ['SystemInfo.getProcessInfo'] }).browser
  };
  for (const [name, browser] of Object.entries(cases)) {
    await collectProcessAttribution({ ...s, browser, diagnostics, wait: async () => {}, windowMap: true, evidenceFile: file, run: psFor(pids) });
    assert.equal(readFileSync(file, 'utf8'), seeded, name);
  }
  // ps answering for none of the live renderers is a failed read too, not a reason to prune.
  await collectProcessAttribution({ ...s, browser: fakeBrowser(s).browser, diagnostics, wait: async () => {}, windowMap: true, evidenceFile: file, run: async () => ({ stdout: '' }) });
  assert.equal(readFileSync(file, 'utf8'), seeded, 'empty ps');
  // Both reads answering still prunes: a vanished target drops its stored pairing.
  const gone = { ...s, targets: s.targets.filter(row => row.targetId !== 'O1'), traceEvents: [] };
  await collectProcessAttribution({ ...gone, browser: fakeBrowser(gone).browser, diagnostics, wait: async () => {}, windowMap: true, evidenceFile: file, run: psFor(pids) });
  assert.equal(readEvidence(file).some(row => row.targetId === 'O1'), false);
});

test('collector: freeze baselines record evidence but never read it', async t => {
  const dir = temp(t), file = join(dir, EVIDENCE_FILE), s = liveShape(), pids = s.processes.map(row => row.id);
  writeFileSync(file, JSON.stringify({ version: 1, entries: [{ targetId: 'U1', urlHash: urlHash('https://user.test/'), parentId: null, pid: 12, startTime: Date.parse('Sat Nov 28 12:37:41 2026') }] }));
  const quiet = { ...s, traceEvents: [frame('O1', 10)] };
  const result = await collectProcessAttribution({ ...quiet, browser: fakeBrowser(quiet).browser, wait: async () => {}, evidenceFile: file, evidenceRead: false, run: psFor(pids) });
  assert.equal(result.targetProcesses.find(row => row.targetId === 'U1').pid, null);
  assert.equal(result.cdpWindows, undefined, 'no window clustering on the proof path');
  const stored = readEvidence(file);
  assert.ok(stored.some(row => row.targetId === 'O1' && row.pid === 10)); assert.ok(stored.some(row => row.targetId === 'U1'));
});

test('collector: Browser.getWindowForTarget reads stay inside a 3 s budget', async () => {
  const s = liveShape(), clock = { now: 0 };
  const fake = fakeBrowser(s, { slowWindowMs: 1000, clock });
  await collectProcessAttribution({ ...s, browser: fake.browser, wait: async () => {}, now: () => clock.now, windowMap: true, run: psFor([]) });
  assert.equal(fake.methods.filter(method => method === 'Browser.getWindowForTarget').length, 4);
});

test('collector: a failed ps keeps clustering and skips evidence', async t => {
  const dir = temp(t), file = join(dir, EVIDENCE_FILE), s = liveShape();
  const result = await collectProcessAttribution({ ...s, browser: fakeBrowser(s).browser, wait: async () => {}, windowMap: true, evidenceFile: file, run: async () => { throw new Error('ps'); } });
  assert.equal(result.targetProcesses.find(row => row.targetId === 'O3').windowId, 'ORPHAN');
  assert.deepEqual(readEvidence(file), []);
});

test('measureWindowCpu reports frozen keepOpen memory and every bucket when no renderer ran (trace-free)', async () => {
  const s = liveShape();
  const processes = s.processes.map(row => ({ ...row, startTime: 7, rssKiB: row.id * 10, ...(row.id === 70 ? { extension: true } : {}) }));
  let clock = 0;
  const measured = await measureWindowCpu({ inventory: s.inventory, registry: s.registry, windowIds: ['ORPHAN'], now: () => clock, wait: async ms => { clock += ms; },
    sample: async () => ({ at: clock, targets: structuredClone(s.targets), processes: structuredClone(processes) }),
    attribute: async input => { assert.equal(input.windowMap, true); assert.equal(input.traceMs, 1000);
      return attributeProcesses({ ...s, traceEvents: [], evidence: [{ targetId: 'O1', pid: 10 }, { targetId: 'O2F', pid: 11 }], before: processes, after: processes }); },
    footprints: async pids => new Map(pids.map(pid => [pid, pid * 100])) });
  const row = measured.perWindow[0];
  assert.deepEqual([row.rendererCount, row.footprintKiB, row.rssKiB], [2, 2100, 210]);
  assert.equal(measured.rendererBuckets.window.footprintKiB, 2100);
  assert.equal(measured.rendererBuckets.extension.renderers, 1);
  assert.equal(measured.rendererBuckets.no_frame_evidence.renderers, 7);
  assert.equal(Object.values(measured.rendererBuckets).filter(value => Number.isInteger(value?.renderers)).reduce((sum, value) => sum + value.renderers, 0), processes.length);
});

test('measureWindowCpu with no mapped window still samples and buckets memory', async () => {
  const s = liveShape(); s.registry = []; s.inventory = [];
  const processes = s.processes.map(row => ({ ...row, startTime: 7, rssKiB: 1 }));
  const measured = await measureWindowCpu({ inventory: [], registry: [], windowIds: ['ORPHAN'], now: () => 0, wait: async () => {},
    sample: async () => ({ at: 0, targets: structuredClone(s.targets), processes: structuredClone(processes) }),
    attribute: async () => attributeProcesses({ ...s, traceEvents: [], before: processes, after: processes }), footprints: async pids => new Map(pids.map(pid => [pid, 1])) });
  assert.equal(measured.attribution, 'unavailable'); assert.equal(measured.attributionReason, 'frame_pid_mapping_missing');
  assert.equal(measured.perWindow[0].memoryReason, 'frame_pid_mapping_missing');
  assert.equal(measured.rendererBuckets.no_frame_evidence.renderers, processes.length);
});

test('bucket memory skips renderers whose identity changed between snapshots and names hidden profiles', () => {
  const before = { processes: [renderer(1, { startTime: 1, rssKiB: 5 }), renderer(2, { startTime: 1, rssKiB: 5 })] };
  const after = { processes: [renderer(1, { startTime: 1, rssKiB: 5 }), renderer(2, { startTime: 2, rssKiB: 5 }), renderer(3, { startTime: 1, rssKiB: 5 })] };
  const memory = rendererBucketMemory({ perRenderer: [{ pid: 1, bucket: 'hidden_window', profile: 'Kilo' }], before, after, footprints: new Map([[1, 9]]) });
  assert.deepEqual(memory.hidden_window, { renderers: 1, rssKiB: 5, footprintKiB: 9 });
  assert.deepEqual(memory.hiddenByProfile, { Kilo: { renderers: 1, footprintKiB: 9 } });
  assert.equal(memory.unmeasured, 2);
  assert.equal(rendererBucketMemory({ before, after, footprints: null }).window.footprintKiB, undefined);
});

test('bucket memory omits footprint (buckets and hidden profiles) when footprints failed, were empty or were partial', () => {
  const procs = [renderer(1, { startTime: 1, rssKiB: 5 }), renderer(2, { startTime: 1, rssKiB: 6 }), renderer(3, { startTime: 1, rssKiB: 7 })];
  const perRenderer = [{ pid: 1, bucket: 'hidden_window', profile: 'Kilo' }, { pid: 2, bucket: 'hidden_window', profile: 'Kilo' }, { pid: 3, bucket: 'window' }];
  const run = footprints => rendererBucketMemory({ perRenderer, before: { processes: procs }, after: { processes: procs }, footprints });
  // readFootprints timed out: no bucket and no hidden profile claims a 0 KiB footprint.
  const failed = run(null);
  assert.deepEqual(failed.hidden_window, { renderers: 2, rssKiB: 11 });
  assert.deepEqual(failed.hiddenByProfile, { Kilo: { renderers: 2 } });
  assert.equal('footprintKiB' in failed.shared, false);
  // An empty Map read nothing: populated buckets omit footprint; an empty bucket's 0 is a true total.
  const empty = run(new Map());
  assert.deepEqual([empty.hidden_window, empty.hiddenByProfile.Kilo, empty.window], [{ renderers: 2, rssKiB: 11 }, { renderers: 2 }, { renderers: 1, rssKiB: 7 }]);
  assert.equal(empty.shared.footprintKiB, 0);
  // Partial reads never become an undercount; fully read buckets keep their sum.
  const partial = run(new Map([[1, 100], [3, 300]]));
  assert.deepEqual([partial.hidden_window, partial.hiddenByProfile.Kilo, partial.window], [{ renderers: 2, rssKiB: 11 }, { renderers: 2 }, { renderers: 1, rssKiB: 7, footprintKiB: 300 }]);
  assert.deepEqual(run(new Map([[1, 100], [2, 200], [3, 300]])).hiddenByProfile, { Kilo: { renderers: 2, footprintKiB: 300 } });
});

test('a pass without footprints logs and reports hidden profiles as unmeasured, never 0.0 MiB', async t => {
  const { safeLine } = await import('../src/toollog.js');
  const { summarizeDay } = await import('../src/log-rollup.js');
  const { formatReport } = await import('../src/log-report.js');
  const dir = temp(t), day = '2026-12-03', at = Date.parse('2026-12-03T06:00:00Z');
  const procs = [renderer(1, { startTime: 1, rssKiB: 5 }), renderer(2, { startTime: 1, rssKiB: 6 })];
  const buckets = rendererBucketMemory({ perRenderer: [{ pid: 1, bucket: 'hidden_window', profile: 'Kilo' }, { pid: 2, bucket: 'hidden_window', profile: 'Kilo' }],
    before: { processes: procs }, after: { processes: procs }, footprints: null });
  // Two unlisted profiles collapse to "other"; one lacking a footprint keeps the merged row unmeasured.
  buckets.hiddenByProfile['Zeta Lab'] = { renderers: 1, footprintKiB: 50 };
  buckets.hiddenByProfile['Omega Lab'] = { renderers: 1 };
  const line = safeLine({ component: 'windows', kind: 'event', name: 'windows.long_lived', ids: { origin: 'dev' },
    props: { checked: 1, flagged: 1, keepOpen: 1, hot: 0, attribution: 'ok', windows: [], rendererBuckets: buckets } }, new Date(at));
  assert.deepEqual(line.props.rendererBuckets.hiddenByProfile, { Kilo: { renderers: 2 }, other: { renderers: 2 } });
  writeFileSync(join(dir, `${day}.ndjson`), JSON.stringify(line) + '\n');
  const report = formatReport(await summarizeDay(day, dir, { origin: 'dev', now: new Date(at + 3_600_000 * 3) }));
  assert.match(report, /hidden_window - \(2\) \[Kilo - \(2\), other - \(2\)\]/);
  assert.doesNotMatch(report, /0\.0 MiB/);
});

test('windows.long_lived and resource.gpu_capture log bucket counts additively, closed keys only', async () => {
  const at = Date.parse('2026-12-03T06:00:00Z');
  const buckets = { window: { renderers: 2, rssKiB: 1, footprintKiB: 2 }, hiddenByProfile: { Kilo: { renderers: 1, footprintKiB: 3 } } };
  const result = await reportLongLivedWindows({ now: () => at, pid: 50, alive: () => false, assertLeader() {},
    inventory: [window('ORPHAN', [tab('t', 'https://agent.test/a')])], registry: [{ windowId: 'ORPHAN', pid: 99, createdAt: '2026-11-25T00:00:00Z', keepOpen: true }],
    measure: async input => { assert.match(input.evidenceFile, /renderer-evidence\.state$/); return { attribution: 'ok', perWindow: [], rendererBuckets: buckets, cdpWindows: { total: 3, anchored: 1, ambiguous: 0, hidden: 2 } }; } });
  assert.deepEqual(result.props.rendererBuckets, buckets); assert.equal(result.props.cdpWindows.hidden, 2);
  const props = gpuCaptureProps({ rendererBuckets: { window: 3, hidden_window: 4, bogus: 9 }, cdpWindows: { total: 2, anchored: 1, hidden: 1, url: 'https://x' } });
  assert.deepEqual(props.rendererBuckets, { window: 3, shared: 0, hidden_window: 4, extension: 0, worker_only: 0, no_window_target: 0, no_frame_evidence: 0 });
  assert.deepEqual(props.cdpWindows, { total: 2, anchored: 1, ambiguous: 0, hidden: 1 });
  assert.equal(gpuCaptureProps({}).rendererBuckets, undefined);
});

test('rollup keeps the latest pass of renderer owners and the report prints it; legacy days print nothing', async t => {
  const { safeLine } = await import('../src/toollog.js');
  const { summarizeDay } = await import('../src/log-rollup.js');
  const { formatReport } = await import('../src/log-report.js');
  const dir = temp(t), day = '2026-12-03', at = Date.parse('2026-12-03T06:00:00Z');
  const pass = (minute, buckets) => safeLine({ component: 'windows', kind: 'event', name: 'windows.long_lived', ids: { origin: 'dev' },
    props: { checked: 1, flagged: 1, keepOpen: 1, hot: 0, attribution: 'ok', windows: [], ...(buckets ? { rendererBuckets: buckets } : {}) } }, new Date(at + minute * 60_000));
  const latest = { window: { renderers: 2, rssKiB: 1, footprintKiB: 2048 }, hidden_window: { renderers: 11, footprintKiB: 4_600_000 },
    extension: { renderers: 10, footprintKiB: 1_090_000 }, no_frame_evidence: { renderers: 24, footprintKiB: 1_610_000 },
    hiddenByProfile: { Kilo: { renderers: 11, footprintKiB: 4_600_000 }, 'https://x/y': { renderers: 1, footprintKiB: 1 } } };
  writeFileSync(join(dir, `${day}.ndjson`), [pass(0, { window: { renderers: 9, footprintKiB: 9 } }), pass(60, latest)].map(line => JSON.stringify(line)).join('\n') + '\n');
  const result = await summarizeDay(day, dir, { origin: 'dev', now: new Date(at + 3_600_000 * 3) });
  const rolled = result.resources.longLived.rendererBuckets;
  assert.equal(rolled.window.renderers, 2); assert.deepEqual(Object.keys(rolled.hiddenByProfile), ['Kilo', 'other'], 'unlisted profile names are logged as other');
  assert.match(formatReport(result), /Renderer memory by owner at 07:00Z: window 2\.0 MiB \(2\), hidden_window 4492\.2 MiB \(11\) \[Kilo 4492\.2 MiB \(11\), other 0\.0 MiB \(1\)\], extension 1064\.5 MiB \(10\), no_frame_evidence 1572\.3 MiB \(24\)/);
  writeFileSync(join(dir, `${day}.ndjson`), JSON.stringify(pass(0)) + '\n');
  const legacy = await summarizeDay(day, dir, { origin: 'dev', now: new Date(at + 3_600_000 * 3) });
  assert.equal(legacy.resources.longLived.rendererBuckets, null);
  assert.doesNotMatch(formatReport(legacy), /Renderer memory by owner/);
});

test('in-process subframes (frame ids with no target and no parent) neither unmap nor share their renderer', () => {
  const s = liveShape();
  // Live 05:44Z: Kilo renderers 33817/88712/88786 carried 4 such frame ids each and fell out of every bucket.
  const subframes = ['A1', 'A2'].map(id => frame(id, 10)).concat(['B1x', 'B2x'].map(id => frame(id, 41)));
  const result = attributeProcesses({ ...s, traceEvents: [...s.traceEvents, ...subframes], before: s.processes, after: s.processes });
  const window = result.perRenderer.find(row => row.pid === 10), hidden = result.perRenderer.find(row => row.pid === 41);
  assert.deepEqual([window.bucket, window.unmappedFrames, window.subframes], ['window', 0, 2]);
  assert.deepEqual([hidden.bucket, hidden.subframes], ['hidden_window', 2]);
  // CPU stays conservative: the window's CPU is withheld while its memory bucket is kept.
  assert.equal(result.perWindow.find(row => row.windowId === 'ORPHAN').cpuSecDelta, null);
  // A committed frame with a known parent still follows that parent.
  const committed = attributeProcesses({ ...s, traceEvents: [...s.traceEvents, { name: 'FrameCommittedInBrowser', args: { data: { frame: 'SUB3', parent: 'J1', processId: 10 } } }],
    before: s.processes, after: s.processes });
  assert.equal(committed.perRenderer.find(row => row.pid === 10).bucket, 'shared');
});

test('measureWindowCpu: in-process subframes keep per-window memory but withhold CPU as shared', async () => {
  const s = liveShape();
  const processes = s.processes.map(row => ({ ...row, startTime: 7, rssKiB: 10 }));
  let clock = 0;
  const measured = await measureWindowCpu({ inventory: s.inventory, registry: s.registry, windowIds: ['ORPHAN'], now: () => clock, wait: async ms => { clock += ms; },
    sample: async () => ({ at: clock, targets: structuredClone(s.targets), processes: structuredClone(processes) }),
    attribute: async () => attributeProcesses({ ...s, traceEvents: [frame('O1', 10), frame('INPROC', 10)], before: processes, after: processes }),
    footprints: async pids => new Map(pids.map(pid => [pid, 100])) });
  const row = measured.perWindow[0];
  assert.deepEqual([row.rendererCount, row.footprintKiB, row.shared, row.cpuPct, row.reason], [1, 100, true, undefined, 'shared_renderer']);
});
