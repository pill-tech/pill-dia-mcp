import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFootprints } from './footprint.js';
import { safeCdpMethod } from './tool-telemetry.js';
import { GPU_BURST_ACTIVITY } from './gpu-burst-props.js';
import { acquireKernelGuard } from './window-sweep.js';

// #93: Dia's GPU helper can grow 1.6 GiB in 90 s while an agent drives a page, and
// the 10-min resource sample never sees it. This detector reads only ps and
// proc_pid_rusage: no CDP at all, so no page or frozen tab is ever touched.
const execute = promisify(execFile);
const MIB = 1024;
const finite = value => Number.isFinite(value);
const clamp = (value, min, max, fallback) => finite(value) ? Math.min(max, Math.max(min, value)) : fallback;

export function burstConfig(env = process.env) {
  const number = key => env[key] === undefined || env[key] === '' ? NaN : Number(env[key]);
  return { enabled: env.DIA_GPU_BURST !== '0',
    // The idle GPU sawtooth alone moved +0.54 GiB in #93's experiment; 768 MiB clears it.
    deltaKiB: Math.round(clamp(number('DIA_GPU_BURST_DELTA_MIB'), 128, 16_384, 768) * MIB),
    highKiB: Math.round(clamp(number('DIA_GPU_BURST_HIGH_MIB'), 512, 65_536, 3072) * MIB),
    cooldownMs: clamp(number('DIA_GPU_BURST_COOLDOWN_MS'), 60_000, 6 * 3_600_000, 15 * 60_000),
    checkMs: clamp(number('DIA_GPU_BURST_CHECK_MS'), 5_000, 600_000, 15_000),
    baselineMs: 5 * 60_000,
    // Idle readings come only from the leader's resource sample, so the first page tool
    // after a quiet spell may find nothing in the last 5 min. It then compares against
    // the latest reading up to two sample intervals old.
    baselineFallbackMs: 2 * clamp(number('DIA_SWEEP_INTERVAL_MS'), 60_000, 3_600_000, 600_000),
    delayMs: 2_000, activityMs: 120_000, maxEscalations: 2, maxReadings: 96 };
}

const ACTIVITY_KIND = { dia_window_create: 'windowCreate', dia_window_close: 'windowClose', dia_tab_create: 'tabCreate', dia_tab_recreate: 'tabCreate',
  dia_navigate: 'navigate', dia_screenshot: 'screenshot', dia_cdp: 'cdp', dia_evaluate: 'evaluate', dia_tab_execute: 'evaluate' };
// Tools that can make Dia paint or allocate surfaces schedule a check; listing tools don't.
const CHECK_KINDS = new Set(['windowCreate', 'tabCreate', 'navigate', 'screenshot', 'cdp', 'evaluate']);
export const activityKind = tool => ACTIVITY_KIND[tool] || 'other';

export function createToolActivity({ windowMs = 120_000, max = 512 } = {}) {
  const rows = [];
  const prune = at => { while (rows.length && (rows.length > max || at - rows[0].at > windowMs)) rows.shift(); };
  return {
    record(info, at) {
      rows.push({ at, kind: activityKind(info?.tool), cdpMethod: info?.tool === 'dia_cdp' ? safeCdpMethod(info.cdpMethod, { other: true }) : undefined,
        beyond: info?.tool === 'dia_cdp' && info.captureBeyondViewport === true, capture: info?.tool === 'dia_cdp' && info.captureRoute === 'dia_cdp' });
      prune(at);
    },
    summary(at) {
      prune(at);
      const recent = rows.filter(row => row.at <= at);
      const summary = { windowMs, ...Object.fromEntries(GPU_BURST_ACTIVITY.map(key => [key, 0])) };
      const methods = new Map();
      for (const row of recent) {
        summary[row.kind]++;
        if (row.capture) summary.cdpCapture++;
        if (row.beyond) summary.cdpBeyondViewport++;
        if (row.cdpMethod) methods.set(row.cdpMethod, (methods.get(row.cdpMethod) || 0) + 1);
      }
      summary.topCdpMethods = [...methods].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, 5).map(([method, count]) => ({ method, count }));
      return summary;
    }
  };
}

function cleanState(state) {
  const value = state && typeof state === 'object' ? state : {};
  return { pid: Number.isSafeInteger(value.pid) ? value.pid : null,
    readings: (Array.isArray(value.readings) ? value.readings : []).filter(row => finite(row?.at) && Number.isSafeInteger(row?.kib) && row.kib >= 0),
    lastCheckAt: finite(value.lastCheckAt) ? value.lastCheckAt : null, lastEmitAt: finite(value.lastEmitAt) ? value.lastEmitAt : null,
    lastEmitKiB: Number.isSafeInteger(value.lastEmitKiB) ? value.lastEmitKiB : null, escalations: Number.isSafeInteger(value.escalations) ? value.escalations : 0,
    suppressed: Number.isSafeInteger(value.suppressed) ? value.suppressed : 0, peakKiB: Number.isSafeInteger(value.peakKiB) ? value.peakKiB : null,
    aboveHigh: value.aboveHigh === true };
}

// Pure decision: the reading against the trough of the last 5 min of readings
// (tool checks and resource samples alike), or the latest older reading when there
// is none, and the high-water mark. One event per cooldown, plus at most
// maxEscalations more if the footprint keeps climbing.
export function burstDecision(previous, { pid, kib, browserKiB = null, at, source }, config) {
  let state = cleanState(previous);
  if (state.pid !== pid) state = { ...cleanState({}), lastEmitAt: state.lastEmitAt, pid };
  const fallbackMs = Math.max(config.baselineMs, config.baselineFallbackMs ?? config.baselineMs);
  const kept = state.readings.filter(row => row.at <= at && at - row.at <= fallbackMs);
  const readings = kept.filter(row => at - row.at <= config.baselineMs);
  const baseline = readings.length ? readings.reduce((low, row) => !low || row.kib < low.kib ? row : low, null)
    : kept.reduce((latest, row) => !latest || row.at > latest.at ? row : latest, null);
  const deltaKiB = baseline ? kib - baseline.kib : null;
  const deltaHit = deltaKiB !== null && deltaKiB >= config.deltaKiB;
  const highHit = kib >= config.highKiB && !state.aboveHigh;
  const aboveHigh = kib >= config.highKiB ? true : kib < config.highKiB - 256 * MIB ? false : state.aboveHigh;
  const cooled = state.lastEmitAt === null || Math.abs(at - state.lastEmitAt) >= config.cooldownMs;
  const escalation = !cooled && state.escalations < config.maxEscalations && state.lastEmitKiB !== null && kib >= state.lastEmitKiB + config.deltaKiB;
  const trigger = (deltaHit || highHit) && cooled ? (deltaHit ? 'delta' : 'high_water') : escalation ? 'escalation' : null;
  const next = { ...state, pid, readings: [...kept, { at, kib }].slice(-config.maxReadings), lastCheckAt: at, aboveHigh,
    peakKiB: Math.max(state.peakKiB ?? 0, kib), suppressed: !trigger && (deltaHit || highHit) ? state.suppressed + 1 : state.suppressed };
  if (!trigger) return { next };
  const event = { trigger, checkSource: source, gpuPid: pid, gpuFootprintKiB: kib, browserFootprintKiB: browserKiB, baselineKiB: baseline?.kib ?? null,
    deltaKiB, baselineAgeMs: baseline ? at - baseline.at : null, baselineSource: baseline ? (readings.length ? 'trough' : 'previous') : null, readings: readings.length, highWaterKiB: config.highKiB, deltaThresholdKiB: config.deltaKiB,
    cooldownMs: config.cooldownMs, suppressedSinceLast: state.suppressed, peakSinceLastKiB: state.peakKiB,
    previousEmitAgeMs: state.lastEmitAt === null ? null : Math.max(0, at - state.lastEmitAt), escalations: trigger === 'escalation' ? state.escalations + 1 : 0 };
  Object.assign(next, trigger === 'escalation' ? { lastEmitKiB: kib, escalations: state.escalations + 1 }
    : { lastEmitAt: at, lastEmitKiB: kib, escalations: 0, suppressed: 0, peakKiB: kib });
  return { next, event };
}

// The GPU helper is a direct child of Dia's main process.
export function findGpuProcess(text) {
  const rows = text.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    return match ? [{ pid: +match[1], ppid: +match[2], command: match[3] }] : [];
  });
  const dia = rows.find(row => /^\/Applications\/Dia\.app\/Contents\/MacOS\/Dia(?:\s|$)/.test(row.command));
  const gpu = dia && rows.find(row => row.ppid === dia.pid && /(?:^|\s)--type=gpu-process(?:\s|$)/.test(row.command));
  return gpu ? { gpuPid: gpu.pid, browserPid: dia.pid } : null;
}

export function createGpuBurstDetector({ dir, emit, config = burstConfig(), now = Date.now, schedule = setTimeout, run = execute,
  footprints = readFootprints, acquire = acquireKernelGuard, detach = fn => fn() }) {
  const file = join(dir, 'gpu-burst-state'), guardFile = join(dir, 'gpu-burst.guard');
  const activity = createToolActivity({ windowMs: config.activityMs });
  let timer = null, inFlight = null, lastLocalCheck = null;
  const readState = () => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } };
  const writeState = state => {
    const temp = `${file}.${randomUUID()}.tmp`;
    try { writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx' }); renameSync(temp, file); }
    finally { try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  };
  const recentlyChecked = (state, at) => finite(state?.lastCheckAt) && Math.abs(at - state.lastCheckAt) < config.checkMs;
  const readGpu = async () => {
    const { stdout } = await run('/bin/ps', ['-Ao', 'pid=,ppid=,command='], { timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } });
    const found = findGpuProcess(stdout);
    if (!found) return null;
    const read = await footprints([found.gpuPid, found.browserPid]);
    return read.has(found.gpuPid) ? { pid: found.gpuPid, kib: read.get(found.gpuPid), browserKiB: read.get(found.browserPid) ?? null } : null;
  };
  const check = async ({ source, reading }) => {
    const at = now();
    // Cheap gates first: this process, then the machine-wide stamp, then the lock.
    if (source === 'tool' && (lastLocalCheck !== null && Math.abs(at - lastLocalCheck) < config.checkMs || recentlyChecked(readState(), at))) return { skipped: 'interval' };
    lastLocalCheck = at;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const guard = await acquire(guardFile);
    if (guard === null) return { skipped: 'busy' };
    try {
      const state = readState();
      if (source === 'tool' && recentlyChecked(state, at)) return { skipped: 'interval' };
      const current = reading || await readGpu();
      if (!current) { writeState({ ...cleanState(state), lastCheckAt: at }); return { skipped: 'gpu_unavailable' }; }
      const { next, event } = burstDecision(state, { ...current, at, source }, config);
      writeState(next);
      if (event) emit('resource.gpu_burst', { ok: true, props: { ...event, activity: activity.summary(at) } });
      return { event };
    } finally { closeSync(guard); }
  };
  const runCheck = options => {
    if (inFlight) return inFlight.then(() => ({ skipped: 'in_flight' }));
    inFlight = check(options).catch(() => ({ skipped: 'error' })).finally(() => { inFlight = null; });
    return inFlight;
  };
  return {
    config,
    // Called after every tool call. Never awaited by the tool, and the check
    // runs detached from the call's log context: the burst is not that call's.
    afterTool(info) {
      if (!config.enabled) return;
      try { activity.record(info, now()); } catch { return; }
      if (!CHECK_KINDS.has(activityKind(info?.tool)) || timer) return;
      detach(() => {
        timer = schedule(() => { timer = null; void runCheck({ source: 'tool' }); }, config.delayMs);
        timer?.unref?.();
      });
    },
    // The leader's resource sample already read the GPU footprint; reuse it.
    observeSample({ pid, kib, browserKiB = null }) {
      if (!config.enabled || !Number.isSafeInteger(pid) || !Number.isSafeInteger(kib) || kib < 0) return Promise.resolve({ skipped: 'no_reading' });
      return runCheck({ source: 'sample', reading: { pid, kib, browserKiB: Number.isSafeInteger(browserKiB) ? browserKiB : null } });
    },
    check: () => runCheck({ source: 'tool' }),
    activitySummary: () => activity.summary(now())
  };
}

const shared = new Map();
// One detector per state dir per process: the HTTP daemon's sessions share it,
// so its activity summary covers every session the daemon serves.
export function sharedGpuBurstDetector(options) {
  if (!shared.has(options.dir)) shared.set(options.dir, createGpuBurstDetector(options));
  return shared.get(options.dir);
}
