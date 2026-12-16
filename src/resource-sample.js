import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { basename, join } from 'node:path';
import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { readBridgeActivity, readBridgeCountAtFailure } from './bridge-activity.js';
import { withInventoryCaller } from './inventory-context.js';
import { readFootprints, footprintError, FOOTPRINT_ERRORS } from './footprint.js';

export const OWNER_CLASSES = ['user', 'other_agent', 'orphaned_agent', 'unknown', 'this_session'];
export const DIA_FLAGS = ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'];
const PARENTS = ['claude', 'codex', 'pill-node', 'other'];
const PROCESS_TYPES = ['browser', 'gpu', 'renderer', 'utility', 'other'];
const SAMPLE_TYPES = ['browser', 'renderer', 'gpu', 'other'];
export const BRIDGE_AGE_BANDS = ['lt10m', 'lt1h', 'lt6h', 'ge6h'];
export const SAMPLE_STEPS = ['ps', 'parse', 'footprint', 'cdp', 'inventory', 'classification', 'state'];
export const SAMPLE_CODES = ['ps_timeout', 'ps_exit', 'parse_error', 'footprint_timeout', 'footprint_error', 'cdp_timeout', 'cdp_error', 'inventory_timeout', 'inventory_error', 'classification_error', 'state_error', 'sample_timeout', 'sample_error'];
const execute = promisify(execFile);
const nonnegative = value => Number.isFinite(value) && value >= 0;
const counts = keys => Object.fromEntries(keys.map(key => [key, 0]));
function isBridgeProcess(command) {
  const [executable, ...args] = command.split(/\s+/);
  if (basename(executable) !== 'node') return false;
  let index = 0;
  while (args[index]?.startsWith('-')) {
    const argument = args[index++], option = argument.split('=')[0];
    if (option === '--') break;
    if (/^-[ep]/.test(option) || ['-', '--eval', '--print', '-c', '--check', '--test', '--help', '-h', '--version', '-v'].includes(option)) return false;
    if (!argument.includes('=') && ['-r', '--require', '--import', '--loader', '--experimental-loader', '--conditions', '-C'].includes(option)) index++;
  }
  // Source checkout (src/server.js), release bundle (dist/server.mjs) or the bin entry.
  return /(?:^|\/)(?:pill-dia-mcp\/(?:src\/server\.js|dist\/server\.mjs)|bin\/pill-dia-mcp)$/.test(args[index] || '');
}

export function elapsedSeconds(text) {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text);
  if (!match || +match[3] > 59 || +match[4] > 59 || (match[1] && (!match[2] || +match[2] > 23))) return null;
  const seconds = +(match[1] || 0) * 86400 + +(match[2] || 0) * 3600 + +match[3] * 60 + +match[4];
  return Number.isSafeInteger(seconds) ? seconds : null;
}

export function parseProcessSample(text, { onBridges = () => {}, onDiaTree = () => {} } = {}) {
  const rows = text.split('\n').flatMap(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+([+-]?\d+)\s+(\d+(?:\.\d+)?)\s+(\d+)\s+([\d:-]+)\s+(.+)$/.exec(line);
    if (!m) return [];
    // lstart is stable across samples; deriving start time from rounded etime
    // would make surviving pids look new whenever sampling crosses a second.
    const start = /^(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(m[7]);
    const startTime = start ? Date.parse(start[1]) / 1000 : NaN;
    return [{ pid: +m[1], ppid: +m[2], nice: +m[3], pcpu: +m[4], rss: +m[5], elapsed: elapsedSeconds(m[6]),
      startTime: nonnegative(startTime) ? startTime : null, command: start ? start[2] : m[7] }];
  });
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const dia = rows.find(row => /^\/Applications\/Dia\.app\/Contents\/MacOS\/Dia(?:\s|$)/.test(row.command));
  const underDia = row => {
    const visited = new Set();
    for (let pid = row.ppid; pid && !visited.has(pid); pid = byPid.get(pid)?.ppid) {
      if (pid === dia?.pid) return true;
      visited.add(pid);
    }
    return false;
  };
  // Mac Guard counts Dia's whole process tree; so do these totals. RSS counts
  // shared pages once per process, so the sum is an upper bound like ps/Activity Monitor.
  const tree = dia ? [dia, ...rows.filter(row => row !== dia && underDia(row))] : [];
  const treeRenderers = tree.filter(row => /(?:^|\s)--type=renderer(?:\s|$)/.test(row.command));
  const sumRss = list => list.reduce((sum, row) => sum + row.rss, 0);
  const role = row => row === dia ? 'main' : /(?:^|\s)--type=gpu-process(?:\s|$)/.test(row.command) ? 'gpu'
    : /(?:^|\s)--type=renderer(?:\s|$)/.test(row.command) ? 'renderer' : 'other';
  onDiaTree(tree.map(row => ({ pid: row.pid, role: role(row) })));
  const diaTree = dia ? { diaProcCount: tree.length, diaRendererCount: treeRenderers.length, diaRssTotalKiB: sumRss(tree), diaRssMainKiB: dia.rss,
    diaRssGpuKiB: sumRss(tree.filter(row => role(row) === 'gpu')), diaRssRenderersKiB: sumRss(treeRenderers),
    ...(treeRenderers.length ? { diaRssMaxRendererKiB: Math.max(...treeRenderers.map(row => row.rss)) } : {}) } : {};
  const windowServer = rows.find(row => /^(?:\S*\/)?WindowServer(?:\s|$)/.test(row.command));
  const gpu = rows.filter(row => underDia(row) && /(?:^|\s)--type=gpu-process(?:\s|$)/.test(row.command)).sort((a, b) => b.pcpu - a.pcpu)[0];
  const renderers = rows.filter(row => underDia(row) && /Aperitif Renderer/.test(row.command) && /(?:^|\s)--type=renderer(?:\s|$)/.test(row.command));
  // A shell or an agent prompt can mention the script; only a Node executable
  // running that script counts as a bridge.
  const bridges = rows.filter(row => isBridgeProcess(row.command));
  const bridgeRss = bridges.map(row => row.rss).sort((a, b) => a - b);
  onBridges(bridges.map(({ pid, rss, elapsed, startTime }) => ({ pid, rss, elapsed, startTime })));
  const ages = bridges.map(row => row.elapsed).filter(nonnegative);
  const bridgeAgeBands = Object.fromEntries(BRIDGE_AGE_BANDS.map((band, i) => {
    const rss = bridges.filter(row => row.elapsed !== null && row.elapsed >= [0, 600, 3600, 21600][i]
      && row.elapsed < [600, 3600, 21600, Infinity][i]).map(row => row.rss).sort((a, b) => a - b);
    return [band, { count: rss.length, rssP50KiB: rss[Math.ceil(rss.length / 2) - 1] ?? null, rssMaxKiB: rss.at(-1) ?? null }];
  }));
  const bridgeParents = counts(PARENTS);
  for (const bridge of bridges) {
    const parent = basename(byPid.get(bridge.ppid)?.command.split(/\s/)[0] || '');
    bridgeParents[PARENTS.includes(parent) ? parent : 'other']++;
  }
  return { diaPresent: Boolean(dia), gpuPresent: Boolean(gpu),
    ...(windowServer ? { windowServerPcpu: windowServer.pcpu } : {}),
    ...(dia ? { diaPid: dia.pid, ...(dia.elapsed !== null ? { diaElapsedSeconds: dia.elapsed } : {}),
      flags: Object.fromEntries(DIA_FLAGS.map(flag => [flag, dia.command.split(/\s+/).includes(flag)])) } : {}),
    ...diaTree,
    ...(gpu ? { gpuPid: gpu.pid, gpuPcpu: gpu.pcpu, gpuRssKiB: gpu.rss, gpuNice: gpu.nice } : {}),
    rendererCount: renderers.length, rendererPcpu: renderers.reduce((sum, row) => sum + row.pcpu, 0),
    rendererRssKiB: renderers.reduce((sum, row) => sum + row.rss, 0), rendererTopPcpu: renderers.map(row => row.pcpu).sort((a, b) => b - a).slice(0, 3),
    bridgeCount: bridges.length, bridgeRssKiB: bridges.reduce((sum, row) => sum + row.rss, 0),
    bridgeAgeBands, bridgeYoungestSec: ages.length ? Math.min(...ages) : null, bridgeOldestSec: ages.length ? Math.max(...ages) : null,
    ...(bridges.length ? { bridgeRssP50KiB: bridgeRss[Math.ceil(bridgeRss.length / 2) - 1], bridgeRssMaxKiB: bridgeRss.at(-1) } : {}), bridgeParents };
}

// This closed projection is also used when reading historical logs. Neither ps
// commands nor browser inventory/CDP payloads may cross the logging boundary.
export function resourceProps(input = {}) {
  if (!input || typeof input !== 'object') input = {};
  const result = {};
  if (input.bridgeCountAtFailure === null || Number.isSafeInteger(input.bridgeCountAtFailure) && input.bridgeCountAtFailure >= 0) result.bridgeCountAtFailure = input.bridgeCountAtFailure;
  if (input.bridgeCountAtFailureSource === 'activity_registry_pid_probe') result.bridgeCountAtFailureSource = input.bridgeCountAtFailureSource;
  if (nonnegative(input.bridgeCountAtFailureAt)) result.bridgeCountAtFailureAt = input.bridgeCountAtFailureAt;
  if (Number.isInteger(input.liveSessions) && input.liveSessions >= 0) result.liveSessions = input.liveSessions;
  for (const key of ['bridgeYoungestSec', 'bridgeOldestSec', 'bridgeSpawnedSinceLast', 'bridgeExitedSinceLast', 'sinceLastSec']) {
    if (input[key] === null || nonnegative(input[key])) result[key] = input[key];
  }
  for (const key of ['bridgeSpawned', 'bridgeExited']) {
    if (input[key] === null) result[key] = null;
    if (Array.isArray(input[key])) result[key] = input[key].filter(row => Number.isSafeInteger(row?.pid) && row.pid > 0 && nonnegative(row.startTime))
      .slice(0, 50).map(({ pid, startTime }) => ({ pid, startTime }));
    const truncated = `${key}Truncated`;
    if (Number.isSafeInteger(input[truncated]) && input[truncated] >= 0) result[truncated] = input[truncated];
  }
  if (input.bridgeAgeBands && typeof input.bridgeAgeBands === 'object') {
    result.bridgeAgeBands = Object.fromEntries(BRIDGE_AGE_BANDS.flatMap(band => {
      const row = input.bridgeAgeBands[band];
      if (!Number.isInteger(row?.count) || row.count < 0) return [];
      if (row.count === 0) return [[band, { count: 0, rssP50KiB: null, rssMaxKiB: null }]];
      return nonnegative(row.rssP50KiB) && nonnegative(row.rssMaxKiB)
        ? [[band, { count: row.count, rssP50KiB: row.rssP50KiB, rssMaxKiB: row.rssMaxKiB }]] : [];
    }));
  }
  for (const key of ['windowServerPcpu', 'diaPid', 'diaElapsedSeconds', 'gpuPid', 'gpuPcpu', 'gpuRssKiB', 'rendererCount', 'rendererPcpu', 'rendererRssKiB', 'bridgeCount', 'bridgeRssKiB', 'bridgeRssP50KiB', 'bridgeRssMaxKiB', 'bridgeIdleCount', 'bridgeUnknownCount', 'keepOpenOrphans', 'streak', 'skippedStartups', 'daemonRssKiB', 'daemonUptimeSec',
    'diaProcCount', 'diaRendererCount', 'diaRssTotalKiB', 'diaRssMainKiB', 'diaRssGpuKiB', 'diaRssRenderersKiB', 'diaRssMaxRendererKiB',
    'diaFootprintPids', 'diaFootprintTotalKiB', 'diaFootprintMainKiB', 'diaFootprintGpuKiB', 'diaFootprintRenderersKiB', 'diaFootprintMaxRendererKiB']) {
    if (nonnegative(input[key])) result[key] = input[key];
  }
  if (Number.isInteger(input.gpuNice) && input.gpuNice >= -20 && input.gpuNice <= 20) result.gpuNice = input.gpuNice;
  for (const key of ['diaPresent', 'gpuPresent', 'cdpProcessInfo', 'inventoryAvailable']) if (typeof input[key] === 'boolean') result[key] = input[key];
  if (['startup', 'timer'].includes(input.trigger)) result.trigger = input.trigger;
  if (['high', 'recovered'].includes(input.state)) result.state = input.state;
  for (const [key, keys] of [['windowsByOwner', OWNER_CLASSES], ['tabsByOwner', OWNER_CLASSES], ['bridgeParents', PARENTS]]) {
    if (input[key] && typeof input[key] === 'object') result[key] = Object.fromEntries(keys.filter(name => nonnegative(input[key][name])).map(name => [name, input[key][name]]));
  }
  if (input.flags) result.flags = Object.fromEntries(DIA_FLAGS.filter(flag => typeof input.flags[flag] === 'boolean').map(flag => [flag, input.flags[flag]]));
  if (Array.isArray(input.rendererTopPcpu)) result.rendererTopPcpu = input.rendererTopPcpu.filter(nonnegative).slice(0, 3);
  if (FOOTPRINT_ERRORS.includes(input.diaFootprintError)) result.diaFootprintError = input.diaFootprintError;
  if (SAMPLE_STEPS.includes(input.failedStep)) result.failedStep = input.failedStep;
  if (SAMPLE_CODES.includes(input.failureCode)) result.failureCode = input.failureCode;
  if (input.stepMs && typeof input.stepMs === 'object') result.stepMs = Object.fromEntries(SAMPLE_STEPS.filter(step => nonnegative(input.stepMs[step])).map(step => [step, input.stepMs[step]]));
  if (input.cdpByType && typeof input.cdpByType === 'object') result.cdpByType = Object.fromEntries(SAMPLE_TYPES.flatMap(type => {
    const row = input.cdpByType[type];
    return row && nonnegative(row.count) && nonnegative(row.cpuTime) ? [[type, { count: row.count, cpuTime: row.cpuTime }]] : [];
  }));
  if (Array.isArray(input.rendererTopCpuTime)) result.rendererTopCpuTime = input.rendererTopCpuTime.filter(nonnegative).slice(0, 3);
  // Historical lines remain readable; new samples only emit aggregates.
  if (Array.isArray(input.cdpProcesses)) result.cdpProcesses = input.cdpProcesses.slice(0, 512).flatMap(row =>
    row && nonnegative(row.pid) && nonnegative(row.cpuTime) && PROCESS_TYPES.includes(row.type) ? [{ pid: row.pid, type: row.type, cpuTime: row.cpuTime }] : []);
  return result;
}

// Footprint is read after ps; a pid that exited in between is just missing,
// which diaFootprintPids (vs diaProcCount) makes visible.
// A role with no pid read gets no field: a logged 0 would read as zero memory.
// Nothing read at all (python answered {} for every pid) is a failed read.
export function footprintTotals(tree, footprints) {
  const read = tree.filter(row => footprints.has(row.pid));
  if (!read.length) return tree.length ? { diaFootprintPids: 0, diaFootprintError: 'error' } : { diaFootprintPids: 0 };
  const values = role => read.filter(row => row.role === role).map(row => footprints.get(row.pid));
  const sum = list => list.reduce((total, value) => total + value, 0);
  const field = (name, list) => list.length ? { [name]: sum(list) } : {};
  const renderers = values('renderer');
  return { diaFootprintPids: read.length, diaFootprintTotalKiB: sum(read.map(row => footprints.get(row.pid))),
    ...field('diaFootprintMainKiB', values('main')), ...field('diaFootprintGpuKiB', values('gpu')), ...field('diaFootprintRenderersKiB', renderers),
    ...(renderers.length ? { diaFootprintMaxRendererKiB: Math.max(...renderers) } : {}) };
}

export function aggregateProcessInfo(rows) {
  const cdpByType = Object.fromEntries(SAMPLE_TYPES.map(type => [type, { count: 0, cpuTime: 0 }])), renderer = [];
  for (const row of rows) {
    if (!nonnegative(row?.cpuTime)) continue;
    const name = String(row.type).toLowerCase(), type = SAMPLE_TYPES.includes(name) ? name : 'other';
    cdpByType[type].count++;
    cdpByType[type].cpuTime += row.cpuTime;
    if (type === 'renderer') renderer.push(row.cpuTime);
  }
  return { cdpByType, rendererTopCpuTime: renderer.sort((a, b) => b - a).slice(0, 3) };
}

export function ownerResources(windows) {
  if (!windows) return { inventoryAvailable: false };
  const windowsByOwner = counts(OWNER_CLASSES), tabsByOwner = counts(OWNER_CLASSES);
  let keepOpenOrphans = 0;
  for (const window of windows) {
    const owner = OWNER_CLASSES.includes(window.owner) ? window.owner : 'unknown';
    windowsByOwner[owner]++;
    tabsByOwner[owner] += new Set((window.profiles || []).flatMap(profile => profile.tabs || []).map(tab => tab.id)).size;
    if (owner === 'orphaned_agent' && window.keepOpen) keepOpenOrphans++;
  }
  return { inventoryAvailable: true, windowsByOwner, tabsByOwner, keepOpenOrphans };
}

export function alertTransition(previous, gpuPcpu) {
  const state = { streak: Number.isInteger(previous?.streak) && previous.streak >= 0 ? previous.streak : 0, active: previous?.active === true };
  let alert;
  if (!nonnegative(gpuPcpu)) state.streak = 0;
  else if (gpuPcpu > 50) {
    state.streak = Math.min(3, state.streak + 1);
    if (state.streak === 3 && !state.active) { state.active = true; alert = 'high'; }
  } else {
    state.streak = 0;
    if (state.active) { state.active = false; alert = 'recovered'; }
  }
  return { ...state, alert };
}

export function captureTransition(previous = {}, metrics = {}, at = Date.now(), {
  gpuPct = Number(process.env.DIA_GPU_CAPTURE_GPU_PCT ?? 15),
  wsPct = Number(process.env.DIA_GPU_CAPTURE_WS_PCT ?? 30)
} = {}) {
  if (!previous || typeof previous !== 'object') previous = {};
  const lastCaptureAt = nonnegative(previous.lastCaptureAt) ? previous.lastCaptureAt : null;
  const hot = nonnegative(metrics.gpuPcpu) && metrics.gpuPcpu > (nonnegative(gpuPct) ? gpuPct : 15)
    || nonnegative(metrics.windowServerPcpu) && metrics.windowServerPcpu > (nonnegative(wsPct) ? wsPct : 30);
  const continuous = Number.isInteger(previous.captureStreak) && previous.captureStreak > 0
    && nonnegative(previous.captureFirstHotAt) && nonnegative(previous.captureLastHotAt)
    && at >= previous.captureLastHotAt && at - previous.captureLastHotAt <= 20 * 60_000;
  const captureStreak = hot ? (continuous ? Math.min(1000, previous.captureStreak + 1) : 1) : 0;
  const captureFirstHotAt = hot ? continuous ? previous.captureFirstHotAt : at : null;
  const due = captureStreak >= 2 && nonnegative(captureFirstHotAt) && at - captureFirstHotAt >= 8 * 60_000
    && (lastCaptureAt === null || at - lastCaptureAt >= 60 * 60_000);
  return { captureStreak, captureFirstHotAt, captureLastHotAt: hot ? at : null,
    lastCaptureAt: due ? at : lastCaptureAt, due };
}

// Only the shared HTTP daemon passes liveSessions; its own cost is what #43 is judged by.
function daemonMetrics(liveSessions, runtime) {
  return { liveSessions: liveSessions(), daemonRssKiB: Math.round(runtime.memoryUsage.rss() / 1024), daemonUptimeSec: Math.floor(runtime.uptime()) };
}

export function createResourceSampler({ dir, emit, origin = 'unknown', ps = execute,
  // Footprints only mean something for the pids the real ps saw; a stubbed ps gets none unless one is passed.
  footprints = ps === execute ? readFootprints : null, processInfo, capture, gpuBurst, now = Date.now, schedule = setTimeout, cancel = clearTimeout, liveSessions, runtime = process,
  intervalMs = Number(process.env.DIA_SWEEP_INTERVAL_MS) || 600_000,
  deadlineMs = Number(process.env.DIA_RESOURCE_SAMPLE_TIMEOUT_MS) || 10_000 }) {
  const file = join(dir, `resource-state-${['live', 'dev'].includes(origin) ? origin : 'unknown'}`);
  const captureFile = join(dir, 'resource-capture-state');
  const bridgesFile = join(dir, `resource-bridges-${['live', 'dev'].includes(origin) ? origin : 'unknown'}`);
  const sampleChurn = (bridges, at) => {
    const unknown = { bridgeSpawnedSinceLast: null, bridgeExitedSinceLast: null, sinceLastSec: null,
      bridgeSpawned: null, bridgeExited: null, bridgeSpawnedTruncated: 0, bridgeExitedTruncated: 0 };
    let previous;
    try { previous = JSON.parse(readFileSync(bridgesFile, 'utf8')); } catch { /* First or unreadable sample has no baseline. */ }
    const valid = rows => Array.isArray(rows) && rows.every(row => Number.isSafeInteger(row?.pid) && row.pid > 0 && nonnegative(row.startTime))
      && new Set(rows.map(row => row.pid)).size === rows.length;
    const current = bridges.map(({ pid, startTime }) => ({ pid, startTime }));
    const temp = `${bridgesFile}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ at, bridges: valid(current) ? current : null }), { mode: 0o600, flag: 'wx' });
      renameSync(temp, bridgesFile);
    } finally { try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
    if (!valid(current) || !valid(previous?.bridges) || !nonnegative(previous.at) || at <= previous.at || at - previous.at > 2 * intervalMs) return unknown;
    const identity = row => `${row.pid}:${row.startTime}`;
    const before = new Set(previous.bridges.map(identity)), after = new Set(current.map(identity));
    const spawned = current.filter(row => !before.has(identity(row))), exited = previous.bridges.filter(row => !after.has(identity(row)));
    return { bridgeSpawnedSinceLast: spawned.length, bridgeExitedSinceLast: exited.length, sinceLastSec: (at - previous.at) / 1000,
      bridgeSpawned: spawned.slice(0, 50), bridgeExited: exited.slice(0, 50),
      bridgeSpawnedTruncated: Math.max(0, spawned.length - 50), bridgeExitedTruncated: Math.max(0, exited.length - 50) };
  };
  const saveState = state => {
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ streak: state.streak, active: state.active }), { mode: 0o600, flag: 'wx' });
      renameSync(temp, file);
    } finally { try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  };
  return ({ trigger, windows, readInventory, readRegistry, classify, skippedStartups = 0, signal }) => withInventoryCaller('resource_sample', async () => {
    const started = now();
    const controller = new AbortController(), stepMs = {};
    const diagnostic = { trigger, skippedStartups, stepMs };
    const coded = code => Object.assign(new Error(code), { sampleCode: code });
    const abort = () => controller.abort(signal.reason);
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort, { once: true });
    let currentStep, previous = {}, captureState = {};
    try { captureState = JSON.parse(readFileSync(captureFile, 'utf8')); } catch { /* First capture has no baseline. */ }
    const overall = schedule(() => controller.abort(coded(currentStep === 'inventory' ? 'inventory_timeout' : 'sample_timeout')), deadlineMs);
    const step = async (name, operation, timeoutMs = deadlineMs) => {
      currentStep = name;
      const at = now(), child = new AbortController();
      let timer, onAbort;
      try {
        controller.signal.throwIfAborted();
        const value = await Promise.race([
          Promise.resolve().then(() => operation(child.signal)),
          new Promise((_, reject) => {
            onAbort = () => { reject(controller.signal.reason); child.abort(controller.signal.reason); };
            controller.signal.addEventListener('abort', onAbort, { once: true });
            timer = schedule(() => {
              const error = coded(`${name}_timeout`);
              reject(error); child.abort(error);
            }, Math.min(timeoutMs, Math.max(0, deadlineMs - (now() - started))));
          })
        ]);
        controller.signal.throwIfAborted();
        if (now() - started >= deadlineMs) throw coded('sample_timeout');
        return value;
      } catch (error) {
        diagnostic.failedStep = name;
        diagnostic.failureCode = SAMPLE_CODES.includes(error?.sampleCode) ? error.sampleCode
          : name === 'ps' ? (error?.killed || error?.code === 'ETIMEDOUT' ? 'ps_timeout' : 'ps_exit') : `${name}_error`;
        throw error;
      } finally {
        stepMs[name] = (stepMs[name] || 0) + Math.max(0, Math.round(now() - at));
        cancel(timer); controller.signal.removeEventListener('abort', onAbort);
      }
    };
    try {
      await step('state', () => { try { previous = JSON.parse(readFileSync(file, 'utf8')); } catch { previous = {}; } });
      const { stdout } = await step('ps', signal => ps('/bin/ps', ['-Ao', 'pid,ppid,ni,pcpu,rss,etime,lstart,command'], {
        timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' }, signal }), 5000);
      const processSampleAt = now();
      let bridges, diaTree = [];
      const metrics = { ...await step('parse', () => parseProcessSample(stdout, { onBridges: rows => { bridges = rows; }, onDiaTree: rows => { diaTree = rows; } })), cdpProcessInfo: false };
      if (diaTree.length && footprints) {
        try {
          Object.assign(metrics, await step('footprint', async signal => {
            try { return footprintTotals(diaTree, await footprints(diaTree.map(row => row.pid), { signal })); }
            catch (error) { if (signal.aborted) throw error; return { diaFootprintError: footprintError(error) }; }
          }, 2500));
        } catch { controller.signal.throwIfAborted(); metrics.diaFootprintError = 'timeout'; /* Optional, like CDP. */ }
      }
      if (processInfo) {
        try {
          const result = await step('cdp', async signal => {
            const result = await processInfo({ signal });
            if (!Array.isArray(result?.processInfo)) throw coded('cdp_error');
            return aggregateProcessInfo(result.processInfo);
          }, 3000);
          if (result) {
            metrics.cdpProcessInfo = true;
            Object.assign(metrics, result);
          }
        } catch { controller.signal.throwIfAborted(); /* Optional CDP failure preserves the ps sample. */ }
      }
      let inventory, registry;
      const activity = await step('inventory', async signal => {
        if (readInventory) [inventory, registry] = await Promise.all([readInventory({ signal }), readRegistry?.()]);
        return readBridgeActivity(bridges, { dir, now: processSampleAt });
      });
      Object.assign(metrics, activity);
      Object.assign(metrics, await step('classification', () => ownerResources(readInventory ? inventory && classify(inventory, registry) : windows)));
      const state = alertTransition(previous, metrics.gpuPcpu);
      const captureNext = captureTransition(captureState, metrics, processSampleAt);
      if (captureNext.due && !capture) captureNext.lastCaptureAt = captureState.lastCaptureAt ?? null;
      // The sweeper calls the sampler only while holding its existing leader
      // guard. Keep churn in a new file that older bridges cannot overwrite.
      await step('state', () => { saveState(state);
        const temp = `${captureFile}.${randomUUID()}.tmp`;
        try { writeFileSync(temp, JSON.stringify(captureNext), { mode: 0o600, flag: 'wx' }); renameSync(temp, captureFile); }
        finally { try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
        Object.assign(metrics, sampleChurn(bridges, processSampleAt)); });
      emit('resource.sample', { ok: true, durationMs: Math.max(0, now() - started), props: resourceProps({ ...metrics, ...diagnostic, ...(liveSessions ? daemonMetrics(liveSessions, runtime) : {}) }) });
      if (state.alert) emit('resource.alert', { ok: true, props: { state: state.alert, gpuPcpu: metrics.gpuPcpu, streak: state.streak } });
      // #93: the sample's GPU footprint also feeds the burst detector's baseline.
      if (gpuBurst && metrics.gpuPid && Number.isSafeInteger(metrics.diaFootprintGpuKiB)) {
        void gpuBurst.observeSample({ pid: metrics.gpuPid, kib: metrics.diaFootprintGpuKiB, browserKiB: metrics.diaFootprintMainKiB }).catch(() => {});
      }
      // Capture owns a separate 15 s budget while the sweep still holds leadership.
      cancel(overall);
      if (captureNext.due && capture) await capture({ reason: 'auto', signal,
        trigger: { gpuPcpu: metrics.gpuPcpu, windowServerPcpu: metrics.windowServerPcpu, streak: captureNext.captureStreak } }).catch(() => {});
      return { ok: true, emitted: true };
    } catch {
      if (!signal?.aborted) {
        try {
          saveState(alertTransition(previous));
          const temp = `${captureFile}.${randomUUID()}.tmp`;
          try { writeFileSync(temp, JSON.stringify(captureTransition(captureState, {}, now())), { mode: 0o600, flag: 'wx' }); renameSync(temp, captureFile); }
          finally { try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
        } catch { /* A later leader can still sample if persistence failed. */ }
        diagnostic.failedStep ||= currentStep;
        Object.assign(diagnostic, readBridgeCountAtFailure({ dir, now: now() }));
        emit('resource.sample', { ok: false, durationMs: Math.max(0, now() - started), props: resourceProps(diagnostic), error: { tag: 'operation_failed' } });
        return { ok: false, emitted: true, failureCode: diagnostic.failureCode };
      }
      return { ok: false, emitted: false };
    } finally {
      cancel(overall); signal?.removeEventListener('abort', abort);
    }
  });
}
