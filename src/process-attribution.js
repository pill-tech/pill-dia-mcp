import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { withBrowserDiagnostics, resolveProfileContexts } from './cdp.js';
import { classifyWindows } from './windows.js';
import { safeHost } from './toollog.js';
import { readFootprints } from './footprint.js';
import { readEvidence, registryEvidence, validEvidence, writeEvidence, RENDERER_BUCKETS } from './renderer-evidence.js';
export { RENDERER_BUCKETS };

export const TRACE_CATEGORIES = 'disabled-by-default-devtools.timeline,devtools.timeline,toplevel,viz,gpu,cc';
export const TRACE_BYTE_CAP = 20 * 1024 * 1024;
const WORKER_TYPES = new Set(['worker', 'service_worker', 'shared_worker']);
const pidOf = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
const freezeTarget = target => ({ targetId: target.targetId, type: target.type,
  urlHash: createHash('sha256').update(target.url || '').digest('hex'), parentId: target.parentId || target.parentFrameId || null });
const sameFreezeTarget = (before, after) => before.targetId === after.targetId && before.type === after.type
  && before.urlHash === after.urlHash && before.parentId === after.parentId;
const windowTargets = (targets, pages) => {
  const own = new Set(pages.map(page => page.targetId));
  for (let n = 0; n < targets.length; n++) for (const target of targets) {
    if (target.type === 'iframe' && own.has(target.parentId || target.parentFrameId)) own.add(target.targetId);
  }
  return targets.filter(target => own.has(target.targetId));
};
const blank = () => ({ paints: 0, rasters: 0, frames: 0, compositorFrames: 0, wallMs: 0 });
const countKey = name => name === 'Paint' ? 'paints' : name === 'RasterTask' ? 'rasters'
  : /^(DrawFrame|BeginFrame)$/.test(name) ? 'frames' : /(?:Submit|Draw|Swap|Activate)CompositorFrame/.test(name) ? 'compositorFrames' : null;
const add = (a, b) => { for (const key of Object.keys(blank())) a[key] += b[key]; };

// CDP supplies no process start identity. The enclosing ps snapshots must
// confirm it before renderer CPU is published as a window's CPU.
const stableRenderer = (before, after) => pid => {
  const a = before.find(row => row.pid === pid), b = after.find(row => row.pid === pid);
  return a?.type === 'renderer' && b?.type === 'renderer' && Number.isFinite(a.startTime)
    && a.startTime === b.startTime;
};
// Window CPU is a difference of cumulative floats, so equal usage can differ in
// the last bits (0.3-0.2 vs 0.2-0.1). CDP cpuTime is finer than 1 ms; 5 ms
// absorbs float error and sampling jitter without merging distinct loads.
const CPU_TIE_SEC = 0.005;
const cpuTied = (a, b) => Math.abs(a - b) < CPU_TIE_SEC;
export function validateRendererIdentities(result, before, after) {
  const stable = stableRenderer(before, after);
  const perRenderer = (result.perRenderer || []).map(row => ({ ...row, cpuSecDelta: stable(row.pid) ? row.cpuSecDelta : null }));
  const perWindow = (result.perWindow || []).map(row => ({ ...row, cpuSecDelta:
    row.rendererPids.every(stable) ? row.cpuSecDelta : null }));
  const ranked = perWindow.filter(row => row.cpuSecDelta > 0).sort((a, b) => b.cpuSecDelta - a.cpuSecDelta);
  const tied = ranked.length > 1 && cpuTied(ranked[0].cpuSecDelta, ranked[1].cpuSecDelta);
  const top = tied ? undefined : ranked[0];
  const totalCpu = perRenderer.reduce((sum, row) => sum + (row.cpuSecDelta || 0), 0);
  const completeCpu = perRenderer.every(row => row.cpuSecDelta !== null);
  // An earlier reason (trace cap, unmapped frames) is the cause. Otherwise only
  // the mapped windows' renderers explain a missing top: renderer churn elsewhere is routine.
  const reason = result.attributionReason ? null : tied ? 'window_cpu_tie' : !top ? windowCpuGap(perWindow, perRenderer, stable) : null;
  return { ...result, perRenderer, perWindow,
    ...(reason ? { attribution: 'unavailable', attributionReason: reason } : {}),
    topAttribution: { windowId: top?.windowId || null, owner: top?.owner || 'unknown', host: top?.hosts[0] || null,
      share: top && completeCpu && totalCpu > 0 ? top.cpuSecDelta / totalCpu : null, basis: 'renderer_cpu' } };
}

// Windows were mapped, yet none could be named: the cause among the mapped
// windows' own renderers. A window's CPU is withheld for three reasons; sharing
// outranks the others because it blocks attribution even with a clean baseline.
function windowCpuGap(perWindow, perRenderer, stable) {
  const mapped = perWindow.filter(row => row.rendererPids?.length);
  if (!mapped.length) return null;
  const byPid = new Map(perRenderer.map(row => [row.pid, row]));
  const cause = window => {
    const rows = window.rendererPids.map(pid => byPid.get(pid));
    if (rows.some(row => !row || row.windowIds?.length > 1 || row.unmappedFrames > 0 || row.subframes > 0)) return 'renderer_shared';
    if (window.rendererPids.some(pid => !stable(pid))) return 'renderer_identity_unavailable';
    return 'window_cpu_unknown';
  };
  const causes = new Set(mapped.filter(row => row.cpuSecDelta === null).map(cause));
  return ['renderer_shared', 'renderer_identity_unavailable', 'window_cpu_unknown'].find(name => causes.has(name)) || 'window_cpu_zero';
}

// Why no window was named: the renderers that could have been and what blocked
// the join. PIDs and CPU only; hosts stay in perWindow.
export function explainAttribution(result, before = [], after = []) {
  const stable = stableRenderer(before, after);
  const renderers = result.perRenderer || [];
  const mapped = (result.perWindow || []).filter(row => row.rendererPids?.length);
  const ranked = mapped.filter(row => row.cpuSecDelta > 0).map(row => row.cpuSecDelta).sort((a, b) => b - a);
  const round = value => Number.isFinite(value) ? Number(value.toFixed(4)) : null;
  const candidates = { renderers: renderers.length, mappedRenderers: renderers.filter(row => row.windowIds?.length).length,
    sharedRenderers: renderers.filter(row => row.windowIds?.length > 1).length,
    withUnmappedFrames: renderers.filter(row => row.unmappedFrames > 0).length,
    unmappedFrames: renderers.reduce((sum, row) => sum + (row.unmappedFrames || 0), 0),
    cpuUnknown: renderers.filter(row => row.cpuSecDelta === null).length,
    identityChanged: renderers.filter(row => !stable(row.pid)).length,
    windowsMapped: mapped.length, windowsCpuUnknown: mapped.filter(row => row.cpuSecDelta === null).length,
    ties: Math.max(0, ranked.filter(value => cpuTied(value, ranked[0])).length - 1),
    top: [...renderers].sort((a, b) => (b.cpuSecDelta ?? -1) - (a.cpuSecDelta ?? -1)).slice(0, 5).map(row => ({ pid: row.pid,
      cpuSecDelta: round(row.cpuSecDelta), windows: row.windowIds?.length || 0, unmappedFrames: row.unmappedFrames || 0,
      identity: stable(row.pid) ? 'stable' : 'changed' })) };
  return { candidates };
}

export function cpuDeltas(before = [], after = []) {
  const baseline = new Map(before.map(row => [row.id, row]));
  return after.map(row => {
    const prior = baseline.get(row.id);
    return { pid: row.id, type: row.type, cpuSecDelta: prior?.type === row.type && Number.isFinite(prior.cpuTime)
      && Number.isFinite(row.cpuTime) && row.cpuTime >= prior.cpuTime ? row.cpuTime - prior.cpuTime : null };
  });
}

// Never resolve a target by a canvas, title, profile alone, or a duplicate URL.
// One bucket per renderer. A renderer mixing a window's frames with frames no
// window claims is shared: its memory cannot be split between them.
function rendererBucket(row, isExtension, unmapped) {
  if (isExtension) return { bucket: 'extension' };
  if (row.windowIds.length > 1 || (row.windowIds.length === 1 && unmapped.length)) return { bucket: 'shared' };
  if (row.windowIds.length === 1) return { bucket: 'window' };
  if (!unmapped.length) return { bucket: row.workers ? 'worker_only' : 'no_frame_evidence' };
  // A page in a Chromium window that two native windows both anchor belongs to
  // a visible, contested window: its memory cannot be split between the owners.
  if (unmapped.some(state => state?.state === 'ambiguous')) return { bucket: 'shared' };
  if (unmapped.every(state => state?.state === 'hidden')) {
    const names = new Set(unmapped.map(state => state.profile));
    return { bucket: 'hidden_window', profile: names.size === 1 ? [...names][0] : null };
  }
  return { bucket: 'no_window_target' };
}

// cdpWindows (targetId -> Browser.getWindowForTarget windowId) is telemetry-only:
// it extends a proven claim to the rest of that Chromium window. Dia keeps one
// Chromium window per native window and profile, and hides inactive profiles'
// tabs in 0x0 windows that the AppleScript inventory never lists. Freeze and
// close ownership proofs never pass it.
// evidence: [{ targetId, pid }] already identity-checked by the caller.
export function attributeProcesses({ traceEvents = [], targets = [], inventory = [], registry = [], before = [], after = [], classify = classifyWindows, includeUnmapped = false,
  cdpWindows = null, evidence = [], extensionPids = [] } = {}) {
  const windows = classify(inventory, registry, { targets });
  const targetWindows = new Map(), windowSources = new Map();
  const claim = (targetId, id, source) => {
    if (!targetId || !windows.some(window => window.id === id)) return;
    if (!targetWindows.has(targetId)) targetWindows.set(targetId, new Set());
    targetWindows.get(targetId).add(id);
    if (!windowSources.has(targetId)) windowSources.set(targetId, source);
  };
  const profiles = resolveProfileContexts(inventory, targets);
  for (const entry of registry.filter(row => !row.pending)) {
    claim(entry.seedTargetId, entry.windowId, 'registry');
    for (const ref of entry.lifecycleTargets || []) claim(ref.targetId, entry.windowId, 'registry');
    for (const targetId of entry.frozen?.targetIds || []) claim(targetId, entry.windowId, 'registry');
  }
  for (const profile of profiles) for (const tab of profile.tabs) {
    if (tab.targetMatches.length === 1) claim(tab.targetMatches[0].targetId, profile.windowId, 'tab');
  }
  const contextNames = new Map();
  for (const row of profiles.filter(row => row.browserContextId)) {
    if (!contextNames.has(row.browserContextId)) contextNames.set(row.browserContextId, new Set());
    contextNames.get(row.browserContextId).add(row.profile);
  }
  const profileOf = target => {
    const names = contextNames.get(target.browserContextId || 'default');
    return names?.size === 1 ? [...names][0] : null;
  };
  // A Chromium window with one proven native owner lends it to its other pages
  // (idle, frozen, pinned or blank). Two owners: ambiguous. None: hidden.
  const unanchored = new Map();
  let cdpSummary = null;
  if (cdpWindows) {
    const groups = new Map();
    for (const target of targets.filter(target => target.type === 'page' && cdpWindows.has(target.targetId))) {
      const id = cdpWindows.get(target.targetId);
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(target);
    }
    cdpSummary = { total: groups.size, anchored: 0, ambiguous: 0, hidden: 0 };
    for (const pages of groups.values()) {
      const anchors = new Set(pages.flatMap(page => targetWindows.get(page.targetId)?.size === 1 ? [...targetWindows.get(page.targetId)] : []));
      if (anchors.size === 1) {
        cdpSummary.anchored++;
        const [id] = anchors;
        for (const page of pages) if (targetWindows.get(page.targetId)?.size !== 1) {
          targetWindows.set(page.targetId, new Set([id])); windowSources.set(page.targetId, 'cdp_window');
        }
      } else {
        const state = anchors.size ? 'ambiguous' : 'hidden';
        cdpSummary[state]++;
        for (const page of pages) unanchored.set(page.targetId, { state, profile: profileOf(page) });
      }
    }
  }
  const workerIds = new Set(targets.filter(target => WORKER_TYPES.has(target.type)).map(target => target.targetId));
  const extension = new Set(extensionPids);
  const rendererPids = new Set([...before, ...after].filter(row => String(row.type).toLowerCase() === 'renderer').map(row => row.id));
  const frames = new Map();
  const note = frame => {
    const id = frame?.frame || frame?.frameId;
    if (typeof id !== 'string') return;
    const previous = frames.get(id) || {};
    frames.set(id, { ...previous, id, pid: pidOf(frame.processId) || previous.pid,
      parent: frame.parent || frame.parentFrameId || previous.parent, host: safeHost(frame.url) || previous.host || safeHost(targets.find(target => target.targetId === id)?.url) });
  };
  for (const target of targets.filter(target => ['page', 'iframe'].includes(target.type))) {
    note({ frame: target.targetId, parent: target.parentId || target.parentFrameId });
  }
  for (const event of traceEvents) {
    const data = event.args?.data || event.args || {};
    if (event.name === 'TracingStartedInBrowser') for (const frame of data.frames || []) note(frame);
    if (event.name === 'FrameCommittedInBrowser' || event.name === 'frame') note(data);
    // Recent Chromium builds omit the browser's initial frame table. A
    // renderer event carrying an explicit frame ID is still direct PID/frame
    // evidence, unlike attributing by page content or process CPU alone.
    if (typeof data.frame === 'string' && rendererPids.has(event.pid)) note({ frame: data.frame, processId: event.pid });
    if (event.name === 'TracingSessionIdForWorker' && typeof data.workerId === 'string') workerIds.add(data.workerId);
    if (event.ph === 'M' && event.name === 'process_name' && event.args?.name === 'Extension Renderer' && pidOf(event.pid)) extension.add(event.pid);
  }
  const pidSources = new Map([...frames.values()].filter(frame => frame.pid).map(frame => [frame.id, 'trace']));
  for (const { targetId, pid } of evidence) {
    if (!frames.has(targetId) || frames.get(targetId).pid || !rendererPids.has(pid)) continue;
    note({ frame: targetId, processId: pid }); pidSources.set(targetId, 'evidence');
  }
  const windowFor = id => {
    const visited = new Set();
    for (let frame = id; frame && !visited.has(frame); frame = frames.get(frame)?.parent) {
      visited.add(frame);
      const ids = targetWindows.get(frame);
      if (ids) return ids.size === 1 ? [...ids][0] : null;
    }
    return null;
  };
  const deltas = cpuDeltas(before, after);
  const unanchoredFor = id => {
    const visited = new Set();
    for (let frame = id; frame && !visited.has(frame); frame = frames.get(frame)?.parent) {
      visited.add(frame);
      if (unanchored.has(frame)) return unanchored.get(frame);
    }
    return null;
  };
  const perRenderer = deltas.filter(row => String(row.type).toLowerCase() === 'renderer').map(row => ({ ...row, ...blank(), windowIds: [], hosts: [], unmappedFrames: 0, workers: 0, subframes: 0 }));
  const targetIds = new Set(targets.map(target => target.targetId));
  const renderers = new Map(perRenderer.map(row => [row.pid, row]));
  const unmappedStates = new Map();
  for (const frame of frames.values()) {
    const row = renderers.get(frame.pid);
    if (!row) continue;
    // A worker is not a document: it neither names a window nor makes its renderer shared.
    if (workerIds.has(frame.id)) { row.workers++; continue; }
    const id = windowFor(frame.id);
    // Chromium makes targets only for main frames and OOPIFs. A frame with no
    // target and no known parent is an in-process subframe: it lives in its
    // parent document's renderer, so it names no other owner.
    if (!id && !targetIds.has(frame.id) && !frame.parent) { row.subframes++; continue; }
    if (!id) {
      if (!unmappedStates.has(row.pid)) unmappedStates.set(row.pid, []);
      unmappedStates.get(row.pid).push(unanchoredFor(frame.id));
    }
    if (!id) row.unmappedFrames++;
    if (id && !row.windowIds.includes(id)) row.windowIds.push(id);
    if (frame.host && !row.hosts.includes(frame.host)) row.hosts.push(frame.host);
  }
  for (const row of perRenderer) Object.assign(row, rendererBucket(row, extension.has(row.pid), unmappedStates.get(row.pid) || []));
  const buckets = Object.fromEntries(RENDERER_BUCKETS.map(name => [name, perRenderer.filter(row => row.bucket === name).length]));
  const perWindow = windows.map(window => {
    const entry = registry.find(row => !row.pending && row.windowId === window.id && row.pid === window.ownerPid);
    return { windowId: window.id, owner: window.owner, keepOpen: window.keepOpen === true,
      profile: window.agentProfile || window.profiles?.[0]?.name || null, hosts: [], frozen: entry ? Boolean(entry.frozen) : null,
      rendererPids: [], cpuSecDelta: 0, ...blank() };
  });
  const byWindow = new Map(perWindow.map(row => [row.windowId, row]));
  for (const renderer of perRenderer) for (const id of renderer.windowIds) {
    const row = byWindow.get(id);
    row.rendererPids.push(renderer.pid);
    row.hosts = [...new Set([...row.hosts, ...[...frames.values()].filter(frame => frame.pid === renderer.pid && windowFor(frame.id) === id).map(frame => frame.host).filter(Boolean)])];
    // A shared renderer's CPU cannot be divided between its windows reliably.
    // An in-process subframe of unknown parent could be drawing for another tab in this process.
    if (renderer.windowIds.length === 1 && renderer.unmappedFrames === 0 && !renderer.subframes && renderer.cpuSecDelta !== null && row.cpuSecDelta !== null) row.cpuSecDelta += renderer.cpuSecDelta;
    else row.cpuSecDelta = null;
  }
  for (const event of traceEvents) {
    const key = countKey(event.name), renderer = renderers.get(event.pid);
    if (!key || !renderer || !['X', 'I', 'i', 'R'].includes(event.ph)) continue;
    const metric = blank(); metric[key] = 1;
    metric.wallMs = Number.isFinite(event.dur) && event.dur >= 0 ? event.dur / 1000 : 0;
    add(renderer, metric);
    const frameId = event.args?.data?.frame || event.args?.frame;
    const id = frameId ? windowFor(frameId) : renderer.windowIds.length === 1 ? renderer.windowIds[0] : null;
    if (id) add(byWindow.get(id), metric);
  }
  const attributed = perWindow.filter(row => row.rendererPids.length);
  const totalCpu = perRenderer.reduce((sum, row) => sum + (row.cpuSecDelta || 0), 0);
  attributed.sort((a, b) => (b.cpuSecDelta || 0) - (a.cpuSecDelta || 0));
  const top = attributed.find(row => row.cpuSecDelta > 0);
  const attribution = attributed.length ? 'ok' : 'unavailable';
  return { attribution, ...(attribution === 'unavailable' ? { attributionReason: [...frames.values()].some(frame => frame.pid) ? 'frame_window_mapping_missing' : 'frame_pid_mapping_missing' } : {}),
    perRenderer, rendererBuckets: buckets, ...(cdpSummary ? { cdpWindows: cdpSummary } : {}), perWindow: (includeUnmapped ? [...attributed, ...perWindow.filter(row => !row.rendererPids.length).map(row => ({ ...row, cpuSecDelta: null }))] : attributed).slice(0, 20),
    targetProcesses: targets.filter(target => ['page', 'iframe'].includes(target.type)).map(target => ({
      ...freezeTarget(target), pid: frames.get(target.targetId)?.pid || null, windowId: windowFor(target.targetId),
      pidSource: pidSources.get(target.targetId) || null,
      windowSource: windowSources.get(target.targetId) || (windowFor(target.targetId) ? 'parent' : null),
      ...(unanchoredFor(target.targetId) ? { cdpWindow: unanchoredFor(target.targetId).state } : {})
    })),
    topAttribution: { windowId: top?.windowId || null, owner: top?.owner || 'unknown', host: top?.hosts[0] || null,
      share: top && totalCpu > 0 ? top.cpuSecDelta / totalCpu : null, basis: 'renderer_cpu' } };
}

const execute = promisify(execFile);
// lstart is a fixed-shape date; the command after it is read only for
// Chromium's --extension-process switch and never kept.
const PS_LINE = /^\s*(\d+)\s+(?:(\d+)\s+)?([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{1,2}:\d{2}:\d{2}\s+\d{4})(?:\s+(.*))?$/;
export function parseRendererPs(stdout) {
  const rows = new Map();
  for (const line of String(stdout).split('\n')) {
    // lstart starts with a weekday name, so an absent rss column is unambiguous.
    const match = PS_LINE.exec(line);
    if (!match || !Number.isFinite(Date.parse(match[3]))) continue;
    rows.set(Number(match[1]), { startTime: Date.parse(match[3]), ...(match[2] !== undefined ? { rssKiB: Number(match[2]) } : {}),
      ...(/(?:^|\s)--extension-process(?:\s|$)/.test(match[4] || '') ? { extension: true } : {}) });
  }
  return rows;
}
const readRendererPs = async (pids, { run, signal, rss = true }) => !pids.length ? new Map() : parseRendererPs((await run('/bin/ps',
  ['-p', pids.join(','), '-o', rss ? 'pid=,rss=,lstart=,command=' : 'pid=,lstart=,command='],
  { signal, timeout: 2000, maxBuffer: 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } })).stdout);

export async function readFreezeProcessSample({ signal, browser = withBrowserDiagnostics, run = execute, now = Date.now } = {}) {
  const sample = await browser(async cdp => ({ at: now(),
    targets: (await cdp.call('Target.getTargets')).targetInfos || [],
    processes: (await cdp.call('SystemInfo.getProcessInfo')).processInfo || [] }), { signal });
  const pids = sample.processes.filter(row => String(row.type).toLowerCase() === 'renderer').map(row => row.id);
  // A recycled PID can have a larger cumulative CPU time. lstart supplies the
  // process identity CDP lacks; no page session is opened during verification.
  const ps = await readRendererPs(pids, { run, signal });
  return { ...sample, processes: sample.processes.map(row => ({ ...row, startTime: ps.get(row.id)?.startTime ?? null,
    ...(ps.get(row.id)?.rssKiB !== undefined ? { rssKiB: ps.get(row.id).rssKiB } : {}), ...(ps.get(row.id)?.extension ? { extension: true } : {}) })) };
}

export async function captureFreezeBaseline({ window, entry, pages, signal, evidenceFile = null,
  attribute = collectProcessAttribution, sample = readFreezeProcessSample } = {}) {
  const proven = new Set([entry.seedTargetId, ...(entry.lifecycleTargets || []).map(ref => ref.targetId)]);
  if (pages.some(page => !proven.has(page.targetId))) return { reason: 'target_ownership_unavailable' };
  // Native Dia profile lists can repeat tabs across windows. Only the registry's
  // proven bindings claim this window; unrelated trace frames remain unmapped.
  const prior = await sample({ signal });
  // The pre-freeze trace is the last time these renderers run, so its pairings
  // are recorded for later telemetry; the proof below never reads them.
  const mapping = await attribute({ signal, inventory: [{ ...window, profiles: [] }], registry: [entry], evidenceFile, evidenceRead: false });
  const current = await sample({ signal });
  const before = windowTargets(prior.targets, pages), targets = windowTargets(current.targets, pages);
  // A surviving old renderer does not prove it still hosts a navigated target.
  // Require the document metadata to agree before, during and after the trace.
  if (before.length !== targets.length || before.some(target => !targets.some(after => sameFreezeTarget(freezeTarget(target), freezeTarget(after))))) return { reason: 'targets_changed' };
  if (targets.some(target => {
    const traced = mapping.targetProcesses?.find(row => row.targetId === target.targetId && row.windowId === window.id);
    return traced && !sameFreezeTarget(traced, freezeTarget(target));
  })) return { reason: 'targets_changed' };
  const mapped = targets.map(target => ({ ...target, pid: mapping.targetProcesses?.find(row => row.targetId === target.targetId && row.windowId === window.id)?.pid }));
  if (pages.some(page => !mapped.some(row => row.targetId === page.targetId)) || mapped.some(row => !row.pid)) return { reason: 'frame_pid_mapping_missing' };
  const pids = [...new Set(mapped.map(row => row.pid))];
  if (!pids.length || pids.some(pid => {
    const row = mapping.perRenderer?.find(row => row.pid === pid);
    return !row || row.unmappedFrames || row.subframes || row.windowIds.length !== 1 || row.windowIds[0] !== window.id;
  })) return { reason: 'shared_renderer' };
  const processes = pids.map(pid => current.processes.find(row => row.id === pid));
  if (processes.some(row => !row || String(row.type).toLowerCase() !== 'renderer' || !Number.isFinite(row.startTime) || !Number.isFinite(row.cpuTime)
    || !prior.processes.some(before => before.id === row.id && before.startTime === row.startTime))) return { reason: 'renderer_identity_unavailable' };
  return { at: current.at, processes: processes.map(({ id, cpuTime, startTime }) => ({ id, cpuTime, startTime })),
    targets: mapped.map(freezeTarget) };
}

export function checkFreezeProcesses(baseline, current, threshold = 2) {
  if (baseline?.reason) return { verify: 'unavailable', reason: baseline.reason };
  if (!baseline?.processes?.length || !baseline.targets?.length) return { verify: 'unavailable', reason: 'baseline_missing' };
  const elapsedSec = (current.at - baseline.at) / 1000;
  if (!(elapsedSec > 0)) return { verify: 'unavailable', reason: 'interval_unavailable' };
  if (baseline.targets.some(before => !current.targets.some(after => sameFreezeTarget(before, freezeTarget(after))))) return { verify: 'unavailable', reason: 'targets_changed' };
  const own = new Set(baseline.targets.map(row => row.targetId));
  if (current.targets.some(row => row.type === 'iframe' && own.has(row.parentId || row.parentFrameId) && !own.has(row.targetId))) return { verify: 'unavailable', reason: 'targets_changed' };
  let cpuSecDelta = 0;
  for (const before of baseline.processes) {
    const after = current.processes.find(row => row.id === before.id && String(row.type).toLowerCase() === 'renderer');
    if (!after || after.startTime !== before.startTime || !Number.isFinite(after.startTime)
      || !Number.isFinite(after.cpuTime) || after.cpuTime < before.cpuTime) return { verify: 'unavailable', reason: 'renderer_identity_unavailable' };
    cpuSecDelta += after.cpuTime - before.cpuTime;
  }
  // Subtracting cumulative doubles must not turn exactly 2% into 2% + epsilon.
  const cpuPct = Number((cpuSecDelta * 100 / elapsedSec).toFixed(9));
  return { verify: 'ok', rendererPids: baseline.processes.map(row => row.id), cpuSecDelta, cpuPct, ineffective: cpuPct > threshold };
}

// Reuse the bounded browser trace for ownership, then sample cumulative CPU.
// A failed trace is one attempt, never a reason to retry or touch a page.
// Memory of a window's renderers, from the same read-only snapshots as its CPU.
// Only renderers that host this window alone are summed; a shared renderer's
// memory cannot be split, so such a window is flagged shared instead.
export function windowMemory({ rendererPids, exclusive, before, after, footprints, targetsStable = true }) {
  if (!rendererPids.length) return { rendererCount: 0, memoryReason: 'frame_pid_mapping_missing' };
  // A target change can mean another window joined a renderer the trace saw as exclusive.
  if (!targetsStable) return { rendererCount: rendererPids.length, memoryReason: 'targets_changed' };
  if (!exclusive.length) return { rendererCount: rendererPids.length, memoryReason: 'shared_renderer' };
  const rows = exclusive.map(pid => {
    const a = before?.processes.find(row => row.id === pid), b = after?.processes.find(row => row.id === pid);
    return a && b && String(b.type).toLowerCase() === 'renderer' && Number.isFinite(b.startTime) && a.startTime === b.startTime ? b : null;
  });
  if (rows.some(row => !row)) return { rendererCount: rendererPids.length, memoryReason: 'renderer_identity_unavailable' };
  const total = values => values.every(value => Number.isSafeInteger(value) && value >= 0) ? values.reduce((sum, value) => sum + value, 0) : null;
  const rssKiB = total(rows.map(row => row.rssKiB)), footprintKiB = footprints ? total(rows.map(row => footprints.get(row.id))) : null;
  return { rendererCount: rendererPids.length, ...(rssKiB !== null ? { rssKiB } : {}), ...(footprintKiB !== null ? { footprintKiB } : {}),
    ...(rssKiB === null && footprintKiB === null ? { memoryReason: 'process_snapshot_unavailable' } : {}) };
}

// Memory of every renderer by bucket, so what no window owns is still counted.
// Only renderers whose identity held across both snapshots are summed.
export function rendererBucketMemory({ perRenderer = [], before, after, footprints }) {
  const rows = new Map(perRenderer.map(row => [row.pid, row]));
  const result = Object.fromEntries(RENDERER_BUCKETS.map(name => [name, { renderers: 0, rssKiB: 0, footprintKiB: 0 }]));
  const hiddenByProfile = {};
  // Like windowMemory: a sum is reported only when every renderer in it was read, never a partial undercount.
  const gaps = new Map();
  const read = (sum, key, value) => {
    if (Number.isSafeInteger(value) && value >= 0) sum[key] += value;
    else { if (!gaps.has(sum)) gaps.set(sum, new Set()); gaps.get(sum).add(key); }
  };
  let unmeasured = 0;
  for (const process of after?.processes || []) {
    if (String(process.type).toLowerCase() !== 'renderer') continue;
    const prior = before?.processes.find(row => row.id === process.id);
    if (!prior || !Number.isFinite(process.startTime) || prior.startTime !== process.startTime) { unmeasured++; continue; }
    const row = rows.get(process.id);
    const bucket = process.extension ? 'extension' : row?.bucket || 'no_frame_evidence';
    const sums = [result[bucket]];
    if (bucket === 'hidden_window') {
      const name = row?.profile || 'unresolved';
      hiddenByProfile[name] ||= { renderers: 0, footprintKiB: 0 };
      sums.push(hiddenByProfile[name]);
    }
    for (const sum of sums) {
      sum.renderers++;
      if ('rssKiB' in sum) read(sum, 'rssKiB', process.rssKiB);
      read(sum, 'footprintKiB', footprints?.get(process.id));
    }
  }
  for (const sum of [...Object.values(result), ...Object.values(hiddenByProfile)]) {
    for (const key of gaps.get(sum) || []) delete sum[key];
    if (!footprints) delete sum.footprintKiB;
  }
  return { ...result, ...(Object.keys(hiddenByProfile).length ? { hiddenByProfile: Object.fromEntries(Object.entries(hiddenByProfile).slice(0, 10)) } : {}),
    ...(unmeasured ? { unmeasured } : {}) };
}

export async function measureWindowCpu({ inventory, registry, windowIds, signal, intervalMs = 10_000, evidenceFile = null,
  sample = readFreezeProcessSample, attribute = collectProcessAttribution, wait = delay, now = Date.now,
  // Real footprints only pair with real ps snapshots; a stubbed sample gets none unless passed.
  footprints = sample === readFreezeProcessSample ? readFootprints : null } = {}) {
  const traceStarted = now();
  let mapping;
  // 1 s: a 250 ms trace caught no frame of any idle candidate (04:46Z, 3 Dec).
  try { mapping = await attribute({ inventory, registry, signal, traceMs: 1000, windowMap: true, evidenceFile }); }
  catch (error) {
    signal?.throwIfAborted();
    return { attribution: 'unavailable', attributionReason: /already.*(started|trac)|trac.*(already|progress)/i.test(String(error?.message || '')) ? 'trace_busy' : 'trace_failed',
      traceMs: Math.max(0, now() - traceStarted), perWindow: [] };
  }
  const traceMs = Math.max(0, now() - traceStarted);
  // No mapped window still leaves every renderer's bucket and memory to report.
  let before, after;
  try {
    before = await sample({ signal });
    await wait(intervalMs, undefined, { signal });
    after = await sample({ signal });
  } catch {
    signal?.throwIfAborted();
    return { traceMs, attribution: 'unavailable', attributionReason: 'process_snapshot_unavailable', perWindow: [] };
  }
  // Another window can join an exclusive renderer while the candidate stays
  // unchanged. Any page/iframe change invalidates the trace's exclusivity.
  const tracedTargets = new Map((mapping.targetProcesses || []).map(row => [row.targetId, row]));
  const targetsStable = [before, after].every(snapshot => {
    const targets = snapshot.targets.filter(row => ['page', 'iframe'].includes(row.type)).map(freezeTarget);
    return new Set(targets.map(row => row.targetId)).size === tracedTargets.size && targets.every(row => {
      const traced = tracedTargets.get(row.targetId);
      return traced && sameFreezeTarget(traced, row);
    });
  });
  // Read right after the last ps snapshot so identity checks cover it; optional.
  let footprintMap = null;
  const rendererPids = after.processes.filter(row => String(row.type).toLowerCase() === 'renderer').map(row => row.id);
  if (footprints && rendererPids.length) {
    try { footprintMap = await footprints(rendererPids, { signal }); } catch { signal?.throwIfAborted(); }
  }
  const perWindow = windowIds.map(windowId => {
    const rendererPids = [...new Set((mapping.perRenderer || []).filter(row => row.windowIds.includes(windowId)).map(row => row.pid))];
    const shared = rendererPids.some(pid => {
      const row = mapping.perRenderer?.find(row => row.pid === pid);
      return !row || row.windowIds.length !== 1 || row.unmappedFrames > 0 || row.subframes > 0;
    });
    const exclusive = rendererPids.filter(pid => {
      const row = mapping.perRenderer?.find(row => row.pid === pid);
      return row?.windowIds.length === 1 && row.windowIds[0] === windowId && row.unmappedFrames === 0;
    });
    const targets = (mapping.targetProcesses || []).filter(row => row.windowId === windowId);
    // Memory counts a renderer whose only stray frames are in-process subframes;
    // CPU stays conservative and leaves such a renderer out, like a shared one.
    const cpuExclusive = exclusive.filter(pid => !mapping.perRenderer?.find(row => row.pid === pid)?.subframes);
    const processes = cpuExclusive.map(pid => before.processes.find(row => row.id === pid));
    let checked = { verify: 'unavailable', reason: !targetsStable ? 'targets_changed' : shared ? 'shared_renderer' : 'frame_pid_mapping_missing' };
    if (targetsStable && processes.length && processes.every(Boolean) && targets.length) {
      const baseline = { at: before.at, processes, targets };
      const stable = checkFreezeProcesses(baseline, { ...before, at: before.at + 1 });
      checked = stable.verify === 'ok' ? checkFreezeProcesses(baseline, after) : stable;
    }
    return { windowId, rendererPids, shared, ...windowMemory({ rendererPids, exclusive, before, after, footprints: footprintMap, targetsStable }),
      ...(checked.verify === 'ok' ? { cpuPct: checked.cpuPct } : { reason: checked.reason }) };
  });
  const unavailable = mapping.attribution !== 'ok' ? { reason: mapping.attributionReason } : perWindow.find(row => !Number.isFinite(row.cpuPct));
  return { perWindow, traceMs, hostsByWindow: Object.fromEntries((mapping.perWindow || []).filter(row => windowIds.includes(row.windowId)).map(row => [row.windowId, row.hosts])),
    rendererBuckets: rendererBucketMemory({ perRenderer: mapping.perRenderer, before, after, footprints: footprintMap }),
    ...(mapping.cdpWindows ? { cdpWindows: mapping.cdpWindows } : {}),
    attribution: unavailable ? 'unavailable' : 'ok',
    ...(unavailable ? { attributionReason: unavailable.reason || 'frame_pid_mapping_missing' } : {}) };
}

export async function readTraceStream(cdp, stream, { byteCap = TRACE_BYTE_CAP, signal,
  close = handle => cdp.cleanup('IO.close', { handle }) } = {}) {
  const chunks = []; let bytes = 0, capped = false, readCalls = 0;
  try {
    while (bytes < byteCap) {
      signal?.throwIfAborted();
      readCalls++;
      const result = await cdp.call('IO.read', { handle: stream, size: Math.min(64 * 1024, byteCap - bytes) });
      const chunk = Buffer.from(result.data || '', result.base64Encoded ? 'base64' : 'utf8');
      chunks.push(chunk.subarray(0, byteCap - bytes)); bytes += Math.min(chunk.length, byteCap - bytes);
      if (result.eof) return { data: Buffer.concat(chunks).toString('utf8'), traceBytes: bytes, capped: chunk.length > chunks.at(-1).length, readCalls };
      if (!chunk.length) throw new Error('Empty trace stream');
    }
    capped = true;
    return { data: Buffer.concat(chunks).toString('utf8'), traceBytes: bytes, capped, readCalls };
  } catch (error) {
    error.traceBytes = bytes; error.readCalls = readCalls;
    throw error;
  } finally { await close(stream).catch(() => {}); }
}

// Spans of each complete event object in a Chromium JSON trace, so a stream cut
// at the byte cap still yields every event before the cut.
export function scanTraceEvents(text) {
  const spans = [], key = text.indexOf('"traceEvents"');
  let i = key < 0 ? -1 : text.indexOf('[', key);
  if (i < 0) return { spans, closed: false };
  for (i++; i < text.length;) {
    const c = text.charCodeAt(i);
    if (c === 0x5d) return { spans, closed: true };
    if (c !== 0x7b) { i++; continue; }
    const start = i; let depth = 0, quoted = false;
    for (; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      if (quoted) { if (ch === 0x5c) i++; else if (ch === 0x22) quoted = false; }
      else if (ch === 0x22) quoted = true;
      else if (ch === 0x7b || ch === 0x5b) depth++;
      else if ((ch === 0x7d || ch === 0x5d) && --depth === 0) break;
    }
    if (i >= text.length) break;
    spans.push([start, ++i]);
  }
  return { spans, closed: false };
}

const traceLabel = (value, pattern) => typeof value === 'string' && pattern.test(value) ? value : 'other';
// Sizes are UTF-16 lengths of each event's JSON, which equal bytes for the
// ASCII Chromium writes. Names and categories are Chromium constants; anything
// else (URLs, page-chosen strings) collapses to "other".
export function traceStats(events, sizes, { capped = false } = {}) {
  const group = (label, limit) => {
    const rows = new Map();
    events.forEach((event, index) => {
      const name = label(event), row = rows.get(name) || { name, bytes: sizes ? 0 : null, events: 0 };
      if (sizes) row.bytes += sizes[index];
      row.events++; rows.set(name, row);
    });
    return [...rows.values()].sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0) || b.events - a.events).slice(0, limit);
  };
  let first = Infinity, last = -Infinity, started = null;
  for (const event of events) if (event?.ph !== 'M' && Number.isFinite(event?.ts) && event.ts > 0) {
    first = Math.min(first, event.ts); last = Math.max(last, event.ts);
    if (event.name === 'TracingStartedInBrowser' && started === null) started = event.ts;
  }
  // Trace time reached before the byte cap cut the stream: how long a window
  // fits under the cap at this load. Trace ts is in microseconds from the
  // browser's clock, so it is measured from the trace's own start marker.
  const origin = started ?? first;
  return { events: events.length, spanMs: last >= first ? Math.round((last - first) / 1000) : null,
    ...(capped ? { capAtMs: last >= origin ? Math.round((last - origin) / 1000) : null } : {}),
    categories: group(event => traceLabel(event?.cat, /^[A-Za-z0-9_.,-]{1,100}$/), 8),
    phases: group(event => traceLabel(event?.ph, /^[A-Za-z]$/), 8),
    names: group(event => traceLabel(event?.name, /^[A-Za-z0-9_:. -]{1,60}$/), 5) };
}

export function parseTrace(data, { capped = false } = {}) {
  if (!capped) {
    const events = JSON.parse(data).traceEvents || [];
    let spans = null;
    try { spans = scanTraceEvents(data).spans; } catch { /* Byte sizes are optional detail. */ }
    return { events, stats: traceStats(events, spans?.length === events.length ? spans.map(([start, end]) => end - start) : null) };
  }
  const events = [], sizes = [];
  for (const [start, end] of scanTraceEvents(data).spans) {
    try { events.push(JSON.parse(data.slice(start, end))); sizes.push(end - start); } catch { /* A malformed event is skipped, not guessed. */ }
  }
  return { events, stats: traceStats(events, sizes, { capped: true }) };
}

// Browser.getWindowForTarget is answered by the browser process from its tab
// strip; it never reaches the page's renderer, so frozen tabs stay frozen.
const CDP_WINDOW_BUDGET_MS = 3000, CDP_WINDOW_MAX_PAGES = 300;
async function readCdpWindows(cdp, targets, { signal, now }) {
  const windows = new Map(), until = now() + CDP_WINDOW_BUDGET_MS;
  for (const target of targets.filter(target => target.type === 'page').slice(0, CDP_WINDOW_MAX_PAGES)) {
    signal?.throwIfAborted();
    if (now() > until) break;
    try {
      const { windowId } = await cdp.call('Browser.getWindowForTarget', { targetId: target.targetId });
      if (Number.isSafeInteger(windowId)) windows.set(target.targetId, windowId);
    } catch { signal?.throwIfAborted(); }
  }
  return windows;
}

// windowMap: read each page's Chromium window (browser process only, bounded)
// for telemetry clustering. evidenceFile: frame -> renderer pairings that
// outlive the trace; evidenceRead false records them without using them.
export async function collectProcessAttribution({ signal, inventory = [], registry = [], browser = withBrowserDiagnostics, diagnostics,
  traceMs = 2000, byteCap = TRACE_BYTE_CAP, wait = delay, now = () => performance.now(),
  cleanupDeadline = now() + 15000, salvageCapped = false, windowMap = false, evidenceFile = null, evidenceRead = true, run = execute } = {}) {
  const step = diagnostics || ((_name, run) => run());
  let targets = [], before = [], after = [], traceEvents = [], traceBytes = 0, traceReason, traceStartedAt = null, cdpWindows = null;
  // Diagnostics mode swallows failed reads; only reads that answered may prune stored evidence.
  let targetsRead = false, processesRead = false;
  const trace = { bytes: 0, capped: false, readCalls: 0, bufferPercentFull: null, bufferFullAtMs: null, dataLoss: null };
  const attempt = async operation => {
    try { return await operation(); } catch (error) { if (!diagnostics) throw error; }
  };
  await attempt(() => browser(async cdp => {
    let stream, tracing = false, endSent = false, finished = false, notify;
    const complete = new Promise(resolve => { notify = resolve; });
    const off = cdp.onMessage(message => {
      if (message.method === 'Tracing.tracingComplete') {
        stream = message.params?.stream; finished = true;
        if (typeof message.params?.dataLossOccurred === 'boolean') trace.dataLoss = message.params.dataLossOccurred;
        notify();
      }
      // record-until-full stops recording when the browser buffer fills; when
      // that happens says how much of the window a hot GPU leaves us.
      const full = message.method === 'Tracing.bufferUsage' ? message.params?.percentFull ?? message.params?.value : null;
      if (Number.isFinite(full) && full >= 0 && full <= 1) {
        trace.bufferPercentFull = Math.max(trace.bufferPercentFull ?? 0, full);
        if (full >= 0.99 && trace.bufferFullAtMs === null && traceStartedAt !== null) trace.bufferFullAtMs = Math.max(0, Math.round(now() - traceStartedAt));
      }
    });
    const waitForCompletion = async (timeoutMs, cancelSignal) => {
      let timer, abort;
      try {
        await Promise.race([complete, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Trace completion timeout')), Math.max(0, timeoutMs)); }),
          ...(cancelSignal ? [new Promise((_, reject) => { abort = () => reject(cancelSignal.reason); if (cancelSignal.aborted) abort(); else cancelSignal.addEventListener('abort', abort, { once: true }); })] : [])]);
      } finally { clearTimeout(timer); cancelSignal?.removeEventListener('abort', abort); }
    };
    const closeStream = handle => {
      const remaining = cleanupDeadline - now();
      return remaining > 0 ? step('IO.close', () => cdp.cleanup('IO.close', { handle }, remaining)) : Promise.resolve();
    };
    try {
      await attempt(async () => { targets = (await step('Target.getTargets', () => cdp.call('Target.getTargets'), { retry: true })).targetInfos || []; targetsRead = true; });
      if (windowMap) await attempt(async () => { cdpWindows = await step('Browser.getWindowForTarget', () => readCdpWindows(cdp, targets, { signal, now })); });
      await attempt(async () => { before = (await step('SystemInfo.before', () => cdp.call('SystemInfo.getProcessInfo'), { retry: true })).processInfo || []; processesRead = true; });
      await attempt(async () => {
        const traceDeadline = now() + Math.min(3000, Math.max(0, traceMs));
        tracing = true; traceStartedAt = now();
        try { await step('Tracing.start', () => cdp.call('Tracing.start', { categories: TRACE_CATEGORIES, transferMode: 'ReturnAsStream', options: 'record-until-full', traceBufferSizeInKb: 20 * 1024, bufferUsageReportingInterval: 250 })); }
        catch (error) { if (!signal?.aborted && !error.timeoutMs) tracing = false; throw error; }
        await step('Tracing.record', () => wait(Math.max(0, traceDeadline - now()), undefined, { signal }));
        endSent = true;
        await step('Tracing.end', () => cdp.call('Tracing.end'));
        await step('Tracing.complete', async () => {
          await waitForCompletion(4000, signal);
          if (!finished || !stream) throw new Error('Trace stream missing');
        });
        const handle = stream; stream = null;
        // readTraceStream owns this handle, including on read failure.
        let read;
        try { read = await step('IO.read', () => readTraceStream(cdp, handle, { byteCap, signal, close: closeStream })); }
        catch (error) { traceBytes = trace.bytes = error.traceBytes || 0; trace.readCalls = error.readCalls || 0; throw error; }
        traceBytes = trace.bytes = read.traceBytes; trace.readCalls = read.readCalls; trace.capped = read.capped;
        if (read.capped) traceReason = 'trace_byte_cap';
        if (read.capped && !salvageCapped) return;
        const parsed = await step('trace.parse', () => parseTrace(read.data, { capped: read.capped }));
        traceEvents = parsed.events; Object.assign(trace, parsed.stats);
      });
    } finally {
      // Leave room for persistence within the capture's overall deadline. A
      // completion event can follow the Tracing.end response on cancellation.
      const until = Math.min(cleanupDeadline, now() + 750);
      const remaining = () => Math.max(0, until - now());
      try {
        if (tracing && !endSent && remaining() > 0) await step('Tracing.end', () => cdp.cleanup('Tracing.end', {}, remaining())).catch(() => {});
        if (tracing && !finished && remaining() > 100) await waitForCompletion(remaining() - 100).catch(() => {});
        if (stream && remaining() > 0) await step('IO.close', () => cdp.cleanup('IO.close', { handle: stream }, remaining())).catch(() => {});
      } finally { off(); }
    }
    await attempt(async () => { after = (await step('SystemInfo.after', () => cdp.call('SystemInfo.getProcessInfo'), { retry: true })).processInfo || []; processesRead = true; });
  }, { signal, step }));
  const available = diagnostics && !after.length ? before.map(row => ({ ...row, cpuTime: null })) : after;
  // ps start times make stored pairings safe against PID reuse; the command
  // line marks extension renderers. Optional: without it nothing is reused.
  // A cancelled capture keeps what it already collected, so the read is skipped, not thrown.
  let ps = null;
  const pids = [...new Set([...before, ...after].filter(row => String(row.type).toLowerCase() === 'renderer').map(row => row.id))];
  if ((windowMap || evidenceFile) && !signal?.aborted) {
    try { ps = await readRendererPs(pids, { run, signal, rss: false }); } catch { /* Optional detail. */ }
  }
  const starts = new Map([...(ps || new Map())].map(([pid, row]) => [pid, row.startTime]));
  const stored = ps && evidenceFile ? readEvidence(evidenceFile) : [];
  const evidence = ps && evidenceRead && evidenceFile ? validEvidence([...registryEvidence(registry), ...stored], { targets, starts }) : [];
  const extensionPids = [...(ps || new Map())].filter(([, row]) => row.extension).map(([pid]) => pid);
  let result;
  await attempt(async () => { result = await step('pid_window_map', () => attributeProcesses({ traceEvents, targets, inventory, registry, before, after: available, includeUnmapped: Boolean(diagnostics), cdpWindows, evidence, extensionPids })); });
  result ||= attributeProcesses({ targets, before, after: available });
  // A failed browser, target or process read leaves empty lists that would prune every stored pairing.
  if (ps && evidenceFile && targetsRead && processesRead && (starts.size > 0 || !pids.length)) {
    const fresh = (result.targetProcesses || []).filter(row => row.pidSource === 'trace' && starts.has(row.pid))
      .map(row => ({ targetId: row.targetId, urlHash: row.urlHash, parentId: row.parentId, pid: row.pid, startTime: starts.get(row.pid) }));
    const ids = new Set(fresh.map(row => row.targetId));
    try { writeEvidence(evidenceFile, [...fresh, ...validEvidence(stored, { targets, starts }).filter(row => !ids.has(row.targetId))]); } catch { /* Evidence is optional. */ }
  }
  // A salvaged capped trace counts only when it names a window: frames past the
  // cut can belong to the renderer doing the work, so a mapped idle window is
  // still the cap's failure. trace.capped says the named result was cut.
  const capFailed = traceReason && !(salvageCapped && result.topAttribution?.windowId);
  return { ...result, traceBytes, trace, ...(capFailed ? { attribution: 'unavailable', attributionReason: traceReason } : {}) };
}
