import { componentFailureMetadata, createFailureSummary, createWrapperCorrelation } from './log-failures.js';
import { isMainModule } from "./main-module.js";
import { RENDERER_BUCKETS } from './renderer-evidence.js';
import { createEvaluatePhaseSummary, createInventoryReuseSummary } from './evaluate-phases.js';
import { createWindowPhaseSummary, createTabCreatePhaseSummary } from "./window-phases.js";
import { createBusyEpisodes } from './busy-episodes.js';
import { createReadStream } from 'node:fs';
import { mkdir, writeFile, readFile, rename, chmod, stat, readdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { getLogDir, DAY_MS, safeLine } from './toollog.js';
import { SCRIPT_CALLERS, FALLBACK_REASONS, KILL_PATHS } from './osascript-metadata.js';
import { OWNER_CLASSES, DIA_FLAGS, BRIDGE_AGE_BANDS } from './resource-sample.js';
import { createBridgeSummary } from './bridge-summary.js';
import { createDaemonSummary } from './daemon-summary.js';
import { createToolOptionSummary } from './tool-option-summary.js';

export const ROLLUP_VERSION = 56; // 56: inventoryRecovery counts stale answers given during a timeout cooldown.
const kib = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
function rolledBuckets(buckets, ts) {
  const row = value => ({ renderers: kib(value?.renderers) ?? 0, footprintKiB: kib(value?.footprintKiB) });
  return { ts, ...Object.fromEntries(RENDERER_BUCKETS.map(name => [name, row(buckets[name])])),
    hiddenByProfile: Object.fromEntries(Object.entries(buckets.hiddenByProfile || {}).filter(([name]) => /^[A-Za-z0-9 ._-]{1,40}$/.test(name)).slice(0, 10).map(([name, value]) => [name, row(value)])) };
}
export function validateOrigin(origin) {
  if (!['live', 'dev', 'all'].includes(origin)) throw new Error('Expected origin live, dev or all');
  return origin;
}
export function validateDay(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) throw new Error('Expected UTC day YYYY-MM-DD');
  return day;
}
const expectedDownload = line => line.props?.errorClass === 'download_navigation' && line.props?.downloadStarted !== false;
const bucket = () => ({ count: 0, kinds: {}, ok: 0, failed: 0, expectedOk: 0, expectedFailed: 0, durations: [] });
function add(bucket, line) {
  bucket.count++; bucket.kinds[line.kind] = (bucket.kinds[line.kind] || 0) + 1;
  if (line.ok === true) bucket.ok++; if (line.ok === false) bucket.failed++;
  if (expectedDownload(line)) {
    if (line.ok === true) bucket.expectedOk++;
    if (line.ok === false) bucket.expectedFailed++;
  }
  if (line.durationMs !== undefined) bucket.durations.push(line.durationMs);
}
function spread(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const q = p => sorted.length ? sorted[Math.ceil(sorted.length * p) - 1] : null;
  return { count: sorted.length, p50: q(.5), p95: q(.95), max: sorted.at(-1) ?? null };
}
function finish({ durations, ...value }) {
  durations.sort((a,b) => a-b);
  const q = p => durations.length ? durations[Math.ceil(durations.length * p) - 1] : null;
  const measured = value.ok + value.failed - value.expectedOk - value.expectedFailed;
  return { ...value, okRate: measured ? (value.ok - value.expectedOk) / measured : null,
    errorRate: value.count - value.expectedOk - value.expectedFailed ? ((value.kinds.error || 0) - value.expectedFailed) / (value.count - value.expectedOk - value.expectedFailed) : null,
    durationMs: { count: durations.length, p50: q(.5), p95: q(.95), max: durations.at(-1) ?? null } };
}
function addGroup(map, key, line) {
  if (!map.has(key)) map.set(key, bucket());
  add(map.get(key), line);
}
const finishGroups = map => Object.fromEntries([...map].map(([key, value]) => [key, finish(value)]));
const isTest = line => line.test === true || line.props?.test === true || line.ids?.origin === 'test' || line.origin === 'test';
const callKey = line => JSON.stringify([line.ids?.origin || 'unknown', line.ids?.pid || 'unknown', line.ids?.build || 'unknown', line.ids?.callId]);
// Before #87 the create paths logged a navigation-baseline read that hit a just-closed
// page socket as a failure, then retried. A create that returned OK got its baseline,
// so that line was recovered; since #87 it is one tab.navigation_baseline event instead.
const BASELINE_TOOLS = new Set(['dia_window_create', 'dia_tab_create', 'dia_tab_recreate']);
const legacyBaselineFailure = line => line.name === 'cdp.command' && line.ok === false && Boolean(line.ids?.callId)
  && line.props?.cdpMethod === 'Page.getNavigationHistory' && line.props?.errorClass === 'target_closed' && BASELINE_TOOLS.has(line.props?.tool);
function createRecoveredErrors() {
  const rows = new Map();
  const row = (source, line, cdpMethod, causeErrorClass) => {
    const key = JSON.stringify([line.name, source, line.props?.tool || null, cdpMethod || null, causeErrorClass || null]);
    if (!rows.has(key)) rows.set(key, { name: line.name, source, tool: line.props?.tool || null, cdpMethod: cdpMethod || null,
      causeErrorClass: causeErrorClass || null, calls: new Set(), lines: 0, sampleId: null });
    return rows.get(key);
  };
  return {
    event(line) {
      const entry = row('event', line, line.props?.cdpMethod, line.props?.causeErrorClass);
      entry.calls.add(callKey(line)); entry.lines += Number.isInteger(line.props?.count) && line.props.count > 0 ? line.props.count : 1;
      entry.sampleId ||= line.ids?.callId || null;
    },
    legacy(line) {
      const entry = row('legacy', line, line.props.cdpMethod, line.props.errorClass);
      entry.calls.add(callKey(line)); entry.lines++; entry.sampleId ||= line.ids.callId;
    },
    finish: () => [...rows.values()].map(({ calls, ...entry }) => ({ ...entry, calls: calls.size }))
      .sort((a, b) => b.lines - a.lines || JSON.stringify(a).localeCompare(JSON.stringify(b)))
  };
}
const cdpMethods = new Set(['Runtime.evaluate', 'Page.captureScreenshot', 'Page.navigate']);
const inventoryEvents = new Set(['timeout', 'script_error', 'bulk_to_walk', 'slow_read']);
function scriptConcurrency() {
  const values = [], callers = new Map();
  const distribution = input => {
    input.sort((a, b) => a - b);
    return { count: input.length, p50: input[Math.ceil(input.length * .5) - 1] ?? null,
      p95: input[Math.ceil(input.length * .95) - 1] ?? null, max: input.at(-1) ?? null };
  };
  return {
    add(line) {
      if (line.name !== 'osascript.call') return;
      const caller = SCRIPT_CALLERS.has(line.props?.caller) ? line.props.caller : 'unknown';
      if (!callers.has(caller)) callers.set(caller, { values: [], unknown: 0, timeouts: { '1': 0, '2-3': 0, '4-8': 0, '>8': 0, unknown: 0 } });
      const row = callers.get(caller), count = line.props?.inFlightMachine;
      const known = Number.isSafeInteger(count) && count >= 1;
      if (known) { values.push(count); row.values.push(count); } else row.unknown++;
      if (line.ok === false && (line.error?.tag === 'osascript_timeout' || line.props?.errorClass === 'apple_event_timeout')) {
        row.timeouts[!known ? 'unknown' : count === 1 ? '1' : count <= 3 ? '2-3' : count <= 8 ? '4-8' : '>8']++;
      }
    },
    finish() { return { inFlightMachine: distribution(values), callers: Object.fromEntries([...callers].sort(([a], [b]) => a.localeCompare(b))
      .map(([caller, row]) => [caller, { inFlightMachine: distribution(row.values), unknown: row.unknown, timeouts: row.timeouts }])) }; }
  };
}
function errorMetadata(line, siblingClasses) {
  const props = line.props || {};
  const metadata = { tag: line.error?.tag || 'operation_failed', errorClass: props.errorClass || 'unknown', step: props.step || 'unknown',
    ...(props.causeErrorClass ? { causeErrorClass: props.causeErrorClass } : {}), tabSeen: props.tabSeen ?? null, tabAgeBucket: props.tabAgeBucket || 'unknown', ...componentFailureMetadata(line) };
  if (['renderer_unresponsive', 'evaluate_pending'].includes(line.error?.tag)) {
    metadata.errorClass = `cdp:${cdpMethods.has(props.cdpMethod) ? props.cdpMethod : 'other'}`;
    metadata.step = props.tool || 'unknown';
  } else if (line.error?.tag === 'deadline') {
    metadata.errorClass = 'tool_deadline';
    metadata.step = props.tool || 'unknown';
  } else if (line.name === 'inventory.recovery') {
    metadata.errorClass = `inventory_${inventoryEvents.has(props.event) ? props.event : 'other'}`;
    metadata.step = componentFailureMetadata(line)?.step || props.tool || 'unknown';
    metadata.causeErrorClass = (props.errorClass !== 'other' && props.errorClass) || siblingClasses.get(callKey(line)) || 'unknown';
  }
  return metadata;
}
function inventoryStats(samples) {
  samples.sort((a, b) => a.value - b.value);
  const max = samples.at(-1)?.value ?? null;
  return { count: samples.length, max, p95: samples[Math.ceil(samples.length * .95) - 1]?.value ?? null,
    maxCallIds: [...new Set(samples.filter(sample => sample.value === max).map(sample => sample.callId).filter(Boolean))] };
}
function dailyInventory(day) {
  const calls = { windowCount: [], tabCount: [] }, samples = { windowCount: [], tabCount: [] };
  let bridgesMax = null;
  const memoryMax = { diaProcMax: null, diaRssMaxKiB: null, diaFootprintMaxKiB: null };
  return {
    add(line) {
      const props = line.props || {};
      if (line.name === 'inventory.read') {
        for (const key of Object.keys(calls)) if (Number.isInteger(props[key]) && props[key] >= 0) {
          calls[key].push({ value: props[key], callId: line.ids?.callId || null });
        }
      }
      if (line.name !== 'resource.sample' || line.ok !== true) return;
      if (Number.isInteger(props.bridgeCount)) bridgesMax = Math.max(bridgesMax ?? 0, props.bridgeCount);
      for (const [key, field] of [['diaProcMax', 'diaProcCount'], ['diaRssMaxKiB', 'diaRssTotalKiB'], ['diaFootprintMaxKiB', 'diaFootprintTotalKiB']]) {
        if (Number.isSafeInteger(props[field]) && props[field] >= 0) memoryMax[key] = Math.max(memoryMax[key] ?? 0, props[field]);
      }
      if (props.inventoryAvailable !== true) return;
      for (const [key, field] of [['windowCount', 'windowsByOwner'], ['tabCount', 'tabsByOwner']]) {
        const values = OWNER_CLASSES.map(owner => props[field]?.[owner]);
        // Sum within each sample, never across independently timed owner maxima.
        if (values.every(value => Number.isInteger(value) && value >= 0)) samples[key].push({ value: values.reduce((a, b) => a + b, 0) });
      }
    },
    finish() {
      const inventorySize = Object.fromEntries(Object.keys(calls).map(key => [key, inventoryStats(calls[key].length ? calls[key] : samples[key])]));
      return { inventorySize, trend: { day, ...Object.fromEntries(Object.entries(inventorySize).map(([key, { max, p95 }]) => [key, { max, p95 }])), bridgesMax,
        // Days without Dia tree fields keep the older trend shape.
        ...Object.fromEntries(Object.entries(memoryMax).filter(([, value]) => value !== null)) } };
    }
  };
}

// Keep byte offsets exact for CRLF, multibyte text and an unterminated final line.
async function* snapshotLines(stream) {
  let pending = Buffer.alloc(0), start = 0;
  for await (const chunk of stream) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let index;
    while ((index = pending.indexOf(10)) !== -1) {
      const end = start + index + 1;
      yield { text: pending.subarray(0, index).toString('utf8'), start, end };
      start = end; pending = pending.subarray(index + 1);
    }
  }
  if (pending.length) yield { text: pending.toString('utf8'), start, end: start + pending.length };
}
function prefixPid(text) {
  const prefix = text.trimStart().slice(0, 4096), stack = [];
  if (!prefix.startsWith('{')) return null;
  let quoted = false, escaped = false;
  for (let i = 0; i < prefix.length; i++) {
    const char = prefix[i];
    if (quoted) {
      if (escaped) { escaped = false; continue; }
      if (char === '\\') { escaped = true; continue; }
      if (char !== '"') continue;
      quoted = false;
    } else if (char === '"') { quoted = true; continue; }
    else if (char === '{' || char === '[') { stack.push(char === '{' ? '}' : ']'); continue; }
    else if (char === '}' || char === ']') {
      if (stack.pop() !== char) return null;
    } else if (char !== ',' && i !== prefix.length - 1) continue;
    try {
      const parsed = JSON.parse(prefix.slice(0, char === ',' ? i : i + 1) + [...stack].reverse().join(''));
      const pid = parsed.ids?.pid;
      if ((typeof pid === 'string' && /^\d{1,20}$/.test(pid)) || (Number.isSafeInteger(pid) && pid >= 0)) return String(pid);
    } catch { /* Only complete prefix fields can identify a writer. */ }
    if (!stack.length) break; // A concatenated second writer cannot own the prefix.
  }
  return null;
}
function invalidSummary() {
  const groups = new Map();
  return {
    add({ text, start, end }, syntaxError = false) {
      const kind = !text.trim() ? 'empty' : syntaxError ? (/^\s*[{[]/.test(text) ? 'truncated_json' : 'non_json') : 'invalid_record';
      const pid = prefixPid(text), key = JSON.stringify([kind, pid]);
      if (!groups.has(key)) groups.set(key, { class: kind, pid, count: 0, ranges: [] });
      const group = groups.get(key); group.count++;
      group.ranges.push({ start, end });
    },
    finish: () => [...groups.values()]
  };
}
const sameSource = (a, b) => a?.bytes === b?.bytes && a?.mtimeMs === b?.mtimeMs;
function resourceSummary(bridges) {
  const owners = () => Object.fromEntries(OWNER_CLASSES.map(owner => [owner, null]));
  const result = { goneWindows: { count: 0, keepOpen: 0, byCause: {}, labels: [] }, longLived: { passes: 0, flagged: 0, keepOpen: 0, hot: 0, windows: [], memoryWindows: 0, rssKiBMax: null, footprintKiBMax: null, topMemory: [], rendererBuckets: null }, gpuCaptures: { count: 0, auto: 0, manual: 0, captures: [], failedSteps: {}, unavailableAuto: {} }, samples: 0, failedSamples: 0, failuresByStep: {}, skippedStartups: 0, inventorySamples: 0, unavailableInventorySamples: 0,
    rendererCountMax: 0, windowsByOwnerMax: owners(), tabsByOwnerMax: owners(),
    bridgesMax: 0, keepOpenOrphansMax: null, alerts: { high: 0, recovered: 0 }, flagsSeen: [],
    freezes: 0, unfreezes: 0, freezeFailures: 0, unfreezeFailures: 0,
    freezeWake: { buckets: Object.fromEntries(['lt1h', '1to6h', 'gt6h', 'unknown'].map(bucket => [bucket, { ok: 0, failed: 0 }])), workedSteps: {}, staleCleared: 0 },
    freezeVerify: { checked: 0, ineffective: 0, unavailable: 0 },
    windowSweeps: { total: 0, failed: 0, failuresByClass: {}, failuresByStep: {} } };
  const gpu = [], bridgeRss = [], bridgeMedians = [], bridgeMaxima = [], flags = new Set();
  const diaMemory = { procs: [], renderers: [], rss: { total: [], main: [], gpu: [], renderers: [], maxRenderer: [] },
    footprint: { total: [], main: [], gpu: [], renderers: [], maxRenderer: [] }, footprintErrors: {} };
  let bridgeActivity = null, activityAt = '';
  let bridgeAgeBands = null, bridgeYoungestSec = null, bridgeOldestSec = null, agesAt = '';
  const bridgeChurn = { intervals: 0, sinceLastSec: 0, spawned: 0, exited: 0 };
  const ages = [], idle = [];
  let sweepCloses = 0, sweepClosesTruncated = 0;
  const distribution = values => {
    values.sort((a, b) => a - b);
    return { count: values.length, p50: values[Math.ceil(values.length / 2) - 1] ?? null, max: values.at(-1) ?? null };
  };
  const freezeTicks = { count: 0, stockSamples: 0, stockSum: 0, stockMax: null, idleNotFrozen: 0, staleCleared: 0, reasons: {} };
  const ineffectiveHosts = new Map(), unavailableByReason = new Map();
  return {
    add(line) {
      bridges.add(line);
      const props = line.props || {};
      if (line.name === 'window.gone') {
        const summary = result.goneWindows, cause = props.cause || 'unknown';
        summary.count++;
        const bucket = summary.byCause[cause] ||= { count: 0, keepOpen: 0 };
        bucket.count++;
        if (props.keepOpen) {
          summary.keepOpen++; bucket.keepOpen++;
          if (props.label && summary.labels.length < 10) summary.labels.push(props.label);
        }
      }
      if (line.name === 'windows.long_lived') {
        const summary = result.longLived;
        summary.passes++;
        summary.flagged += props.flagged || 0; summary.keepOpen += props.keepOpen || 0; summary.hot += props.hot || 0;
        summary.windows = [...summary.windows, ...(props.windows || [])].sort((a, b) => (b.cpuPct ?? -1) - (a.cpuPct ?? -1) || b.ageMs - a.ageMs).slice(0, 5);
        // Pass totals are per hour, so the day keeps their maxima, not a sum.
        summary.memoryWindows = Math.max(summary.memoryWindows, props.memoryWindows || 0);
        for (const [field, source] of [['rssKiBMax', 'rssKiB'], ['footprintKiBMax', 'footprintKiB']]) {
          if (Number.isFinite(props[source])) summary[field] = Math.max(summary[field] ?? 0, props[source]);
        }
        // One row per window: its largest observation today.
        const memory = row => row.footprintKiB ?? row.rssKiB ?? null;
        const top = new Map(summary.topMemory.map(row => [row.windowId, row]));
        for (const row of props.windows || []) if (memory(row) !== null && (!top.has(row.windowId) || memory(row) > memory(top.get(row.windowId)))) {
          top.set(row.windowId, { windowId: row.windowId, owner: row.owner, keepOpen: row.keepOpen, hosts: (row.hosts || []).slice(0, 3), ageMs: row.ageMs,
            rendererCount: row.rendererCount ?? null, rssKiB: row.rssKiB ?? null, footprintKiB: row.footprintKiB ?? null, cpuPct: row.cpuPct ?? null, ts: line.ts });
        }
        summary.topMemory = [...top.values()].sort((a, b) => memory(b) - memory(a) || a.windowId.localeCompare(b.windowId)).slice(0, 5);
        // Every renderer's owner at the latest pass: a snapshot, so the day keeps the newest, not a sum.
        if (props.rendererBuckets && typeof props.rendererBuckets === 'object') summary.rendererBuckets = rolledBuckets(props.rendererBuckets, line.ts);
      }
      if (line.name === 'window.freeze_verify') {
        if (props.verify === 'ok') {
          result.freezeVerify.checked++;
          if (props.ineffective) {
            result.freezeVerify.ineffective++;
            if (props.host) ineffectiveHosts.set(props.host, (ineffectiveHosts.get(props.host) || 0) + 1);
          }
        } else if (props.verify === 'unavailable') result.freezeVerify.unavailable++;
      }
      if (line.name === 'window.freeze_tick') {
        freezeTicks.count++;
        if (Number.isFinite(props.frozenStock)) {
          freezeTicks.stockSamples++; freezeTicks.stockSum += props.frozenStock;
          freezeTicks.stockMax = Math.max(freezeTicks.stockMax ?? 0, props.frozenStock);
        }
        freezeTicks.idleNotFrozen += props.idleNotFrozen || 0;
        freezeTicks.staleCleared += props.staleCleared || 0;
        for (const [reason, count] of Object.entries(props.idleNotFrozenReasons || {})) freezeTicks.reasons[reason] = (freezeTicks.reasons[reason] || 0) + count;
      }
      if (line.name === 'windows.sweep') {
        sweepCloses += props.closed || 0;
        sweepClosesTruncated += props.closedWindowsTruncated || 0;
        for (const row of props.closedWindows || []) {
          if (Number.isFinite(row.windowAgeMs)) ages.push(row.windowAgeMs);
          if (Number.isFinite(row.ownerIdleMs)) idle.push(row.ownerIdleMs);
        }
        const sweeps = result.windowSweeps;
        sweeps.total++;
        if (line.ok === false) {
          sweeps.failed++;
          const classes = new Set(props.failures?.length ? props.failures.map(value => value === 'other' ? 'legacy_other' : value) : ['unknown']);
          for (const failure of classes) sweeps.failuresByClass[failure] = (sweeps.failuresByClass[failure] || 0) + 1;
          const step = props.failedStep || 'unknown';
          sweeps.failuresByStep[step] = (sweeps.failuresByStep[step] || 0) + 1;
        }
      }
      // Clearing a mark whose targets are all gone woke nothing; keep it out of
      // wake success and frozen-age counts.
      if (line.name === 'window.unfreeze' && line.ok === true && props.staleTargetsGone === true) result.freezeWake.staleCleared++;
      else if (line.name === 'window.freeze' || line.name === 'window.unfreeze') {
        const field = line.name === 'window.freeze' ? 'freeze' : 'unfreeze';
        result[line.ok === true ? `${field}s` : `${field}Failures`]++;
        if (field === 'unfreeze') {
          const age = props.frozenForMs;
          const bucket = !Number.isFinite(age) || age < 0 ? 'unknown' : age < 3_600_000 ? 'lt1h' : age <= 21_600_000 ? '1to6h' : 'gt6h';
          result.freezeWake.buckets[bucket][line.ok === true ? 'ok' : 'failed']++;
          for (const page of props.pages || []) if (['page_session', 'fresh_session', 'activate_nudge', 'terminate_active'].includes(page.workedStep)) {
            result.freezeWake.workedSteps[page.workedStep] = (result.freezeWake.workedSteps[page.workedStep] || 0) + 1;
          }
        }
      }
      if (line.name === 'resource.gpu_capture') {
        const captures = result.gpuCaptures;
        captures.count++; captures[props.reason === 'auto' ? 'auto' : 'manual']++;
        const failures = props.failures?.length ? props.failures : line.ok === false ? [{ step: props.failedStep || 'unknown', errorClass: props.errorClass || 'unknown' }] : [];
        for (const failure of failures) {
          const classes = captures.failedSteps[failure.step] ||= {};
          classes[failure.errorClass] = (classes[failure.errorClass] || 0) + 1;
        }
        if (props.reason === 'auto' && !props.topAttribution?.windowId) {
          const reason = props.attributionReason || 'no_unique_cpu_attribution';
          captures.unavailableAuto[reason] = (captures.unavailableAuto[reason] || 0) + 1;
          const row = unavailableByReason.get(reason) || { count: 0, durations: [], traceBytes: [], capped: 0, capAtMs: [], abortSources: {} };
          row.count++;
          if (Number.isFinite(props.durationMs)) row.durations.push(props.durationMs);
          if (Number.isFinite(props.traceBytes)) row.traceBytes.push(props.traceBytes);
          if (props.trace?.capped === true) row.capped++;
          if (props.trace?.capped === true && Number.isFinite(props.trace.capAtMs)) row.capAtMs.push(props.trace.capAtMs);
          if (props.abort?.source) row.abortSources[props.abort.source] = (row.abortSources[props.abort.source] || 0) + 1;
          unavailableByReason.set(reason, row);
        }
        const longest = (props.abort?.inFlight || []).filter(row => Number.isFinite(row?.elapsedMs)).sort((a, b) => b.elapsedMs - a.elapsedMs)[0];
        captures.captures.push({ ts: line.ts, reason: props.reason, ...props.topAttribution,
          attribution: props.attribution, attributionReason: props.attributionReason,
          failedStep: props.failedStep, errorClass: props.errorClass, file: props.file,
          ...(props.abort?.source ? { abortSource: props.abort.source, abortAtMs: props.abort.atMs ?? null,
            abortStep: longest?.step ?? null, abortStepMs: longest?.elapsedMs ?? null } : {}),
          ...(props.trace?.capped === true ? { traceCapped: true, traceCapAtMs: Number.isFinite(props.trace.capAtMs) ? props.trace.capAtMs : null } : {}) });
        captures.captures.sort((a, b) => b.ts.localeCompare(a.ts));
        captures.captures = captures.captures.slice(0, 100);
      }
      if (line.name === 'resource.alert') {
        if (line.ok === true && ['high', 'recovered'].includes(props.state)) result.alerts[props.state]++;
      } else if (line.name === 'resource.sample') {
        const failedStep = props.failedStep || (line.ok !== true ? 'unknown' : null);
        if (failedStep) result.failuresByStep[failedStep] = (result.failuresByStep[failedStep] || 0) + 1;
        result.skippedStartups += props.skippedStartups || 0;
        if (line.ok !== true) { result.failedSamples++; return; }
        result.samples++;
        if (BRIDGE_AGE_BANDS.every(band => props.bridgeAgeBands?.[band]) && line.ts >= agesAt) {
          agesAt = line.ts;
          bridgeAgeBands = props.bridgeAgeBands;
          bridgeYoungestSec = props.bridgeYoungestSec ?? null; bridgeOldestSec = props.bridgeOldestSec ?? null;
        }
        if (Number.isFinite(props.sinceLastSec) && props.sinceLastSec > 0
          && Number.isFinite(props.bridgeSpawnedSinceLast) && Number.isFinite(props.bridgeExitedSinceLast)) {
          bridgeChurn.intervals++; bridgeChurn.sinceLastSec += props.sinceLastSec;
          bridgeChurn.spawned += props.bridgeSpawnedSinceLast; bridgeChurn.exited += props.bridgeExitedSinceLast;
        }
        for (const [values, field] of [[bridgeRss, 'bridgeRssKiB'], [bridgeMedians, 'bridgeRssP50KiB'], [bridgeMaxima, 'bridgeRssMaxKiB']]) {
          if (Number.isFinite(props[field])) values.push(props[field]);
        }
        if (Number.isFinite(props.bridgeIdleCount) && Number.isFinite(props.bridgeCount) && props.bridgeIdleCount <= props.bridgeCount && line.ts >= activityAt) {
          activityAt = line.ts;
          bridgeActivity = { idle: props.bridgeIdleCount, total: props.bridgeCount, unknown: props.bridgeUnknownCount ?? null };
        }
        if (props.gpuPresent && Number.isFinite(props.gpuPcpu)) gpu.push(props.gpuPcpu);
        if (Number.isFinite(props.diaProcCount)) diaMemory.procs.push(props.diaProcCount);
        if (Number.isFinite(props.diaRendererCount)) diaMemory.renderers.push(props.diaRendererCount);
        for (const [kind, prefix] of [['rss', 'diaRss'], ['footprint', 'diaFootprint']]) {
          for (const [key, suffix] of [['total', 'TotalKiB'], ['main', 'MainKiB'], ['gpu', 'GpuKiB'], ['renderers', 'RenderersKiB'], ['maxRenderer', 'MaxRendererKiB']]) {
            if (Number.isFinite(props[prefix + suffix])) diaMemory[kind][key].push(props[prefix + suffix]);
          }
        }
        if (props.diaFootprintError) diaMemory.footprintErrors[props.diaFootprintError] = (diaMemory.footprintErrors[props.diaFootprintError] || 0) + 1;
        for (const [field, source] of [['rendererCountMax', 'rendererCount'], ['bridgesMax', 'bridgeCount']]) {
          result[field] = Math.max(result[field], props[source] || 0);
        }
        if (props.inventoryAvailable === true) {
          result.inventorySamples++;
          if (Number.isFinite(props.keepOpenOrphans)) result.keepOpenOrphansMax = Math.max(result.keepOpenOrphansMax ?? 0, props.keepOpenOrphans);
          for (const [field, source] of [['windowsByOwnerMax', 'windowsByOwner'], ['tabsByOwnerMax', 'tabsByOwner']]) {
            for (const owner of OWNER_CLASSES) if (Number.isFinite(props[source]?.[owner])) result[field][owner] = Math.max(result[field][owner] ?? 0, props[source][owner]);
          }
        } else result.unavailableInventorySamples++;
        for (const flag of DIA_FLAGS) if (props.flags?.[flag]) flags.add(flag);
      }
    },
    finish() {
      gpu.sort((a, b) => a - b);
      bridgeRss.sort((a, b) => a - b); bridgeMedians.sort((a, b) => a - b); bridgeMaxima.sort((a, b) => a - b);
      return { ...result, flagsSeen: DIA_FLAGS.filter(flag => flags.has(flag)),
        gpuCaptures: { ...result.gpuCaptures, unavailableByReason: Object.fromEntries([...unavailableByReason].sort(([a], [b]) => a.localeCompare(b))
          .map(([reason, row]) => [reason, { count: row.count, durationMsP50: distribution(row.durations).p50, traceBytesP50: distribution(row.traceBytes).p50,
            capped: row.capped, capAtMsP50: distribution(row.capAtMs).p50, abortSources: row.abortSources }])) },
        freezeVerify: { ...result.freezeVerify, topHosts: [...ineffectiveHosts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, 5)
          .map(([host, count]) => ({ host, count })) },
        bridges: bridges.finish(), sweepCloses: { count: sweepCloses, truncated: sweepClosesTruncated,
          windowAgeMs: distribution(ages), ownerIdleMs: distribution(idle) },
        freezeTicks: { ...freezeTicks, stockMean: freezeTicks.stockSamples ? freezeTicks.stockSum / freezeTicks.stockSamples : null },
        bridgeAgeBands, bridgeYoungestSec, bridgeOldestSec,
        bridgeChurn: { ...bridgeChurn, spawnedPerHour: bridgeChurn.intervals ? bridgeChurn.spawned * 3600 / bridgeChurn.sinceLastSec : null,
          exitedPerHour: bridgeChurn.intervals ? bridgeChurn.exited * 3600 / bridgeChurn.sinceLastSec : null },
        bridgeActivity, bridgeRssKiB: { count: bridgeRss.length, p50: bridgeRss[Math.ceil(bridgeRss.length * .5) - 1] ?? null, max: bridgeRss.at(-1) ?? null },
        perBridgeRssKiB: { count: bridgeMedians.length, p50: bridgeMedians[Math.ceil(bridgeMedians.length * .5) - 1] ?? null, max: bridgeMaxima.at(-1) ?? null },
        gpuPcpu: { count: gpu.length, p50: gpu[Math.ceil(gpu.length * .5) - 1] ?? null, p95: gpu[Math.ceil(gpu.length * .95) - 1] ?? null, max: gpu.at(-1) ?? null },
        // Legacy days (before #89) have no Dia tree fields: counts stay 0 and values null.
        diaProcCount: distribution(diaMemory.procs), diaRendererCount: distribution(diaMemory.renderers),
        diaRssKiB: Object.fromEntries(Object.entries(diaMemory.rss).map(([key, values]) => [key, distribution(values)])),
        diaFootprintKiB: Object.fromEntries(Object.entries(diaMemory.footprint).map(([key, values]) => [key, distribution(values)])),
        diaFootprintErrors: diaMemory.footprintErrors };
    }
  };
}
async function sourceInfo(day, dir) {
  try { const info = await stat(join(dir, `${day}.ndjson`)); return { bytes: info.size, mtimeMs: info.mtimeMs }; }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// Read a byte-bounded snapshot so a partial report terminates even while writers append.
export async function summarizeDay(day, dir = getLogDir(), { now = new Date(), tool, profile, slow = 10, origin: selectedOrigin = 'all' } = {}) {
  validateDay(day);
  validateOrigin(selectedOrigin);
  const source = await sourceInfo(day, dir);
  const names = new Map(), kinds = {}, tags = new Map(), tools = new Map(), profiles = new Map(), writers = new Map(), errorDetails = new Map();
  const builds = new Map(), origins = new Map(), pids = new Set(), unmappedByProfile = new Map(), timeouts = new Set();
  const bridgePids = new Set(), launcherPids = new Set();
  const perOrigin = new Map(), siblingClasses = new Map(), failures = [], inventory = dailyInventory(day), invalidLines = invalidSummary();
  let rendererRecoveries = 0;
  const recoveredErrors = createRecoveredErrors(), okCalls = new Set();
  const inventoryRecovery = { memory: 0, shared_file: 0, no_snapshot: 0, too_old: 0 };
  const inventoryFallbacks = Object.fromEntries([...FALLBACK_REASONS].map(reason => [reason, 0]));
  const inventoryFailures = new Map(), bulkFirstReads = bucket();
  // #74: how late timed-out osascript calls reject, and what the inventory read adds.
  // Pre-#74 lines have no killPath; their signal tells execFile's kill (SIGKILL)
  // from the old +1 s backstop (null), without a lag.
  const killPaths = {}, postKill = [], timedOutReads = [];
  const automationParents = new Map();
  const scripts = scriptConcurrency();
  const windowPhases = createWindowPhaseSummary();
  const tabCreatePhases = createTabCreatePhaseSummary();
  const evaluatePhases = createEvaluatePhaseSummary();
  const inventoryReuse = createInventoryReuseSummary();
  const windowCloses = { native: 0, cdp: 0, deferred: 0, unknown: 0, closeRequested: 0 };
  const profileMapping = { lookups: 0, entries: 0, unmapped: 0, remembered: 0 };
  const calls = bucket(), slowestCalls = [];
  const downloadCalls = new Map();
  let downloadLines = 0, downloadLinesWithoutCallId = 0, expectedOk = 0, expectedFailed = 0, expectedErrors = 0;
  const rangeStart = Date.parse(day), rangeEnd = Math.min(now.getTime(), rangeStart + DAY_MS);
  const bridges = createBridgeSummary(rangeStart, rangeEnd);
  // Carry starts across midnight using retained logs. Pre-instrumentation bridges
  // have no known build/start and cannot contribute measured bridge-hours.
  const history = (await readdir(dir).catch(error => { if (error.code === 'ENOENT') return []; throw error; }))
    .filter(name => /^\d{4}-\d{2}-\d{2}\.ndjson$/.test(name) && name.slice(0, 10) < day && Date.parse(name.slice(0, 10)) >= rangeStart - 30 * DAY_MS).sort();
  for (const name of history) {
    const info = await sourceInfo(name.slice(0, 10), dir);
    if (!info?.bytes) continue;
    const stream = createReadStream(join(dir, name), { end: info.bytes - 1 });
    try {
      for await (const { text } of snapshotLines(stream)) {
        let parsed;
        try { parsed = JSON.parse(text); } catch { continue; }
        if (!parsed || typeof parsed !== 'object' || isTest(parsed)) continue;
        if (!['bridge.start', 'bridge.exit', 'resource.sample'].includes(parsed.name)) {
          // A legacy start is capped at its writer's last line (#86).
          if (typeof parsed.ts === 'string' && parsed.ts.slice(0, 10) === name.slice(0, 10)
            && (selectedOrigin === 'all' || parsed.ids?.origin === selectedOrigin)) bridges.seen(parsed);
          continue;
        }
        let line;
        try { line = safeLine(parsed, new Date(parsed.ts), { stamp: false }); } catch { continue; }
        if (!line || line.ts.slice(0, 10) !== name.slice(0, 10) || (selectedOrigin !== 'all' && line.ids?.origin !== selectedOrigin)
          || (tool && line.props?.tool !== tool) || (profile && line.props?.profile !== profile)) continue;
        bridges.add(line);
      }
    } finally { stream.destroy(); }
  }
  const resources = resourceSummary(bridges);
  const toolOptions = createToolOptionSummary();
  const failureSummary = createFailureSummary();
  const wrapperCorrelation = createWrapperCorrelation(callKey);
  const busy = createBusyEpisodes();
  const inventoryShares = { inflight: 0, hot: 0, page: 0, fresh: 0, legacy: 0 };
  const sessions = { opened: 0, closed: 0, closeReasons: {}, hours: {} };
  const daemon = createDaemonSummary();
  let total = 0, ok = 0, failed = 0, errors = 0, invalid = 0, excludedTests = 0;
  let failedCallsWithoutProfile = 0, unresolvedProfileFailures = 0, globalProfileFailures = 0;
  const stream = source?.bytes ? createReadStream(join(dir, `${day}.ndjson`), { end: source.bytes - 1 }) : null;
  const lines = stream ? snapshotLines(stream) : [];
  try {
    for await (const record of lines) {
      const { text } = record;
      let line, parsed;
      try { parsed = JSON.parse(text); }
      catch { invalid++; invalidLines.add(record, true); continue; }
      try {
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid line');
        // Historical records keep their writer; never attribute them to the report process.
        line = safeLine(parsed, new Date(parsed.ts), { stamp: false });
        if (isTest(parsed)) {
          excludedTests++;
          if (line?.ts.slice(0, 10) === day && (!tool || line.props?.tool === tool) && (!profile || line.props?.profile === profile)) {
            if (!perOrigin.has('test')) perOrigin.set('test', { lines: 0, calls: bucket() });
            const stats = perOrigin.get('test'); stats.lines++;
            if (line.name === 'tool.call') add(stats.calls, line);
          }
          continue;
        }
      } catch { invalid++; invalidLines.add(record); continue; }
      if (!line || line.ts.slice(0, 10) !== day) { invalid++; invalidLines.add(record); continue; }
      if (line.error && line.ok === false && line.name !== 'inventory.recovery' && line.ids?.callId && line.props?.errorClass && line.props.errorClass !== 'other') {
        siblingClasses.set(callKey(line), line.props.errorClass);
      }
      if ((tool && line.props?.tool !== tool) || (profile && line.props?.profile !== profile)) continue;
      const origin = line.ids?.origin || 'unknown';
      if (!perOrigin.has(origin)) perOrigin.set(origin, { lines: 0, calls: bucket(), inventory: dailyInventory(day) });
      const originStats = perOrigin.get(origin); originStats.lines++;
      originStats.inventory.add(line);
      if (line.name === 'tool.call') add(originStats.calls, line);
      if (selectedOrigin !== 'all' && origin !== selectedOrigin) continue;
      if (['session.open', 'session.close'].includes(line.name)) {
        const hour = line.ts.slice(0, 13);
        const row = sessions.hours[hour] ||= { opened: 0, closed: 0 };
        const key = line.name === 'session.open' ? 'opened' : 'closed';
        sessions[key]++; row[key]++;
        if (key === 'closed') { const reason = line.props?.reason || 'unknown'; sessions.closeReasons[reason] = (sessions.closeReasons[reason] || 0) + 1; }
      }
      const expected = expectedDownload(line);
      if (!expected) wrapperCorrelation.add(line);
      if (expected && line.ok === true) expectedOk++;
      if (expected && line.ok === false) expectedFailed++;
      if (expected && line.kind === 'error') expectedErrors++;
      if (line.props?.errorClass === 'download_navigation') {
        downloadLines++;
        if (line.ids?.callId) {
          const key = callKey(line), evidence = line.props.downloadStarted === true ? 2 : line.props.downloadStarted === false ? 1 : 0;
          downloadCalls.set(key, Math.max(downloadCalls.get(key) || 0, evidence));
        } else downloadLinesWithoutCallId++;
      }
      busy.add(line, parsed.error?.message);
      resources.add(line);
      toolOptions.add(line);
      daemon.add(line);
      failureSummary.add(line);
      if (line.name === 'window.close') {
        windowCloses[['native', 'cdp', 'deferred'].includes(line.props?.route) ? line.props.route : 'unknown']++;
        if (line.props?.sweepReason === 'close_requested') windowCloses.closeRequested++;
      }
      inventory.add(line);
      // Count native dispatch failures once; inventory.read repeats the same denial.
      if (line.name === 'osascript.call' && line.ok === false && (line.props?.nativeCode === -1743 || line.props?.errorNumber === -1743)) {
        const parent = line.props?.ppid ?? 'unknown';
        automationParents.set(parent, (automationParents.get(parent) || 0) + 1);
      }
      if (line.name === 'osascript.call' && line.ok === false) {
        const props = line.props || {};
        const path = KILL_PATHS.has(props.killPath) ? props.killPath
          : !Object.hasOwn(props, 'killPath') && props.errorClass === 'apple_event_timeout' ? (props.signal === 'SIGKILL' ? 'legacy_exec_timeout' : 'legacy_backstop') : null;
        if (path) (killPaths[path] ||= []).push(Number.isInteger(props.killLagMs) ? props.killLagMs : null);
      }
      if (line.name === 'inventory.read' && line.ok === false) {
        if (Number.isInteger(line.props?.postKillMs)) postKill.push(line.props.postKillMs);
        if (line.props?.errorClass === 'apple_event_timeout' && Number.isFinite(line.durationMs)) timedOutReads.push(line.durationMs);
      }
      if (line.name === 'inventory.read' && FALLBACK_REASONS.has(line.props?.fallbackReason)) inventoryFallbacks[line.props.fallbackReason]++;
      if (line.name === 'inventory.read') {
        const shared = line.props?.shared;
        inventoryShares[shared === null ? 'fresh' : ['inflight', 'hot', 'page'].includes(shared) ? shared : 'legacy']++;
        if (line.ok === true && Number.isInteger(line.props?.bulkFirstMs)) bulkFirstReads.durations.push(line.props.bulkFirstMs);
        if (line.ok === false) {
          const props = line.props || {};
          const row = { step: props.step || 'unknown', fallbackReason: props.fallbackReason ?? null,
            bulkRetried: typeof parsed.props?.bulkRetried === 'boolean' ? props.bulkRetried : null,
            bulkRetrySkipped: typeof parsed.props?.bulkRetrySkipped === 'boolean' ? props.bulkRetrySkipped : null };
          const key = JSON.stringify(row);
          if (!inventoryFailures.has(key)) inventoryFailures.set(key, { ...row, count: 0 });
          inventoryFailures.get(key).count++;
        }
      }
      scripts.add(line);
      windowPhases.add(line);
      tabCreatePhases.add(line);
      evaluatePhases.add(line);
      inventoryReuse.add(line);
      total++; kinds[line.kind] = (kinds[line.kind] || 0) + 1;
      if (line.ok === true) ok++; if (line.ok === false) failed++; if (line.kind === 'error') errors++;
      const buildId = line.ids?.build || 'unknown', pid = line.ids?.pid || 'unknown';
      if (!builds.has(buildId)) builds.set(buildId, { lines: 0, calls: 0, failed: 0 });
      const build = builds.get(buildId); build.lines++;
      origins.set(origin, (origins.get(origin) || 0) + 1); pids.add(pid);
      const launcher = line.component === 'launcher', writerPid = launcher ? 'launcher' : pid;
      (launcher ? launcherPids : bridgePids).add(pid);
      const writerKey = JSON.stringify([origin, writerPid, buildId]);
      if (!writers.has(writerKey)) writers.set(writerKey, { origin, pid: writerPid, build: buildId, lines: 0, calls: bucket(), tools: new Map(), ...(launcher ? { runs: new Set() } : {}) });
      const writer = writers.get(writerKey); writer.lines++;
      writer.runs?.add(pid);
      if (line.name === 'cdp.command' && line.props?.cdpMethod === 'Runtime.terminateExecution' && line.props?.recovered === true) rendererRecoveries++;
      if (line.name === 'tab.navigation_baseline' && line.props?.recovered === true) recoveredErrors.event(line);
      if (line.name === 'tool.call' && line.ok === true && line.ids?.callId) okCalls.add(callKey(line));
      if (line.name === 'inventory.recovery') {
        const key = ['stale', 'stale_cooldown'].includes(line.props?.recovery) && line.props.recovered ? line.props.source :
          line.props?.recovery === 'none' ? line.props.reason : null;
        if (Object.hasOwn(inventoryRecovery, key)) inventoryRecovery[key]++;
      }
      if (line.name === 'tool.call') {
        if (line.ok === false && !line.props?.profile) {
          failedCallsWithoutProfile++;
          if (line.props?.profileSource === 'global') globalProfileFailures++;
          else unresolvedProfileFailures++;
        }
        build.calls++; if (line.ok === false) build.failed++;
        add(calls, line); add(writer.calls, line);
        addGroup(tools, line.props?.tool || 'unknown', line);
        addGroup(writer.tools, line.props?.tool || 'unknown', line);
        addGroup(profiles, line.props?.profile || 'unknown', line);
        if (line.durationMs !== undefined) {
          slowestCalls.push({ ts: line.ts, tool: line.props?.tool || 'unknown', profile: line.props?.profile || 'unknown',
            durationMs: line.durationMs, ok: line.ok ?? null, callId: line.ids?.callId || null,
            origin, pid, build: buildId, ...(line.ids?.windowId ? { windowId: line.ids.windowId } : {}),
            ...(line.error ? { errorTag: line.error.tag } : {}) });
          slowestCalls.sort((a,b) => b.durationMs - a.durationMs || a.ts.localeCompare(b.ts));
          if (slowestCalls.length > slow) slowestCalls.pop();
        }
      }
      if (line.name === 'profile.lookup' && line.props?.entries !== undefined && line.props?.unmapped !== undefined) {
        profileMapping.lookups++; profileMapping.entries += line.props.entries; profileMapping.unmapped += line.props.unmapped;
        profileMapping.remembered += line.props.remembered || 0;
        // Distinct names count affected mapping passes, not individual unmapped entries.
        for (const name of new Set((line.props.unmappedProfiles || '').split(',').filter(Boolean))) unmappedByProfile.set(name, (unmappedByProfile.get(name) || 0) + 1);
      }
      addGroup(names, line.name, line);
      if (!expected && (line.error || componentFailureMetadata(line))) failures.push(line);
    }
  } finally { stream?.destroy(); }
  const wrapperCauses = wrapperCorrelation.finish(), errorWrappers = [];
  for (const line of failures) {
    if (legacyBaselineFailure(line) && okCalls.has(callKey(line))) {
      recoveredErrors.legacy(line);
      continue;
    }
    const inner = wrapperCauses.get(line);
    const metadata = errorMetadata(inner || line, siblingClasses);
    if (inner) {
      errorWrappers.push({ ...metadata, causeErrorClass: metadata.errorClass, tool: line.props?.tool || null,
        sampleId: line.ids.callId, tag: line.error?.tag || metadata.tag });
      continue;
    }
    if (line.error) {
      if (!tags.has(line.error.tag)) tags.set(line.error.tag, { tag: line.error.tag, count: 0, sampleId: null });
      const tag = tags.get(line.error.tag); tag.count++; tag.sampleId ||= line.ids?.callId || null;
      if (line.error.tag === 'osascript_timeout') timeouts.add(line.ids?.callId ? callKey(line) : `line:${timeouts.size}`);
    }
    const detailKey = JSON.stringify(metadata);
    if (!errorDetails.has(detailKey)) errorDetails.set(detailKey, { ...metadata, count: 0, sampleId: null, sampleTool: null, ages: [] });
    const detail = errorDetails.get(detailKey); detail.count++; detail.sampleId ||= line.ids?.callId || null;
    detail.sampleTool ||= line.props?.tool || null;
    if (Number.isFinite(line.props?.lastSuccessAgeMs)) detail.ages.push(line.props.lastSuccessAgeMs);
  }
  // v44 (#81) fields are top-level so every v43 field keeps its exact shape.
  const { sweepLockFailures, ...failureTables } = failureSummary.finish();
  // v54 (#93): dia_cdp methods and screenshot shapes are top-level; GPU bursts sit with resources.
  const { gpuBursts, ...toolOptionTables } = toolOptions.finish();
  return { version: ROLLUP_VERSION, sessions, daemon: daemon.finish(), day, generatedAt: now.toISOString(), partial: day >= now.toISOString().slice(0, 10), source,
    origin: selectedOrigin, resources: { ...resources.finish(), ...failureTables, gpuBursts }, ...toolOptionTables, busyEpisodes: busy.finish(),
    total, invalid, invalidLines: invalidLines.finish(), excludedTests, kinds, ok, failed, expectedOk, expectedFailed,
    okRate: ok + failed - expectedOk - expectedFailed ? (ok - expectedOk) / (ok + failed - expectedOk - expectedFailed) : null,
    errorRate: total - expectedOk - expectedFailed ? (errors - expectedErrors) / (total - expectedOk - expectedFailed) : null, names: finishGroups(names),
    downloadNavigation: { errorClass: 'download_navigation', lines: downloadLines, distinctCallIds: downloadCalls.size,
      started: [...downloadCalls.values()].filter(value => value === 2).length,
      notObserved: [...downloadCalls.values()].filter(value => value === 1).length,
      legacy: [...downloadCalls.values()].filter(value => value === 0).length, linesWithoutCallId: downloadLinesWithoutCallId },
    errorWrappers,
    errorTags: [...tags.values()].sort((a,b) => b.count - a.count || a.tag.localeCompare(b.tag)).slice(0, 20),
    errorDetails: [...errorDetails.values()].sort((a,b) => b.count - a.count || a.errorClass.localeCompare(b.errorClass) || a.step.localeCompare(b.step) || a.tag.localeCompare(b.tag))
      .map(({ ages, ...row }) => {
        ages.sort((a, b) => a - b);
        return { ...row, lastSuccessAgeSamples: ages.length,
          medianLastSuccessAgeMs: ages.length ? (ages[Math.floor((ages.length - 1) / 2)] + ages[Math.floor(ages.length / 2)]) / 2 : null };
      }),
    rendererRecoveries, recoveredErrors: recoveredErrors.finish(), inventoryRecovery, inventoryFallbacks, inventoryShares,
    automationDenied: { count: [...automationParents.values()].reduce((sum, count) => sum + count, 0),
      byParent: [...automationParents].map(([ppid, count]) => ({ ppid, count })).sort((a, b) => b.count - a.count || String(a.ppid).localeCompare(String(b.ppid))) },
    inventoryFailures: [...inventoryFailures.values()].sort((a, b) => b.count - a.count || JSON.stringify(a).localeCompare(JSON.stringify(b))),
    bulkFirstMs: finish(bulkFirstReads).durationMs,
    killLagMs: Object.fromEntries(Object.entries(killPaths).sort().map(([path, lags]) => [path, { calls: lags.length, ...spread(lags.filter(lag => lag !== null)) }])),
    postKillMs: spread(postKill),
    timedOutInventoryReads: { ...spread(timedOutReads), over15200: timedOutReads.filter(ms => ms > 15_200).length },
    scriptConcurrency: scripts.finish(), windowPhases: windowPhases.finish(), tabCreatePhases: tabCreatePhases.finish(), sweepLockFailures, evaluatePhases: evaluatePhases.finish().dia_evaluate, inventoryReuse: inventoryReuse.finish(), windowCloses, ...inventory.finish(),
    failedCallsWithoutProfile, unresolvedProfileFailures, globalProfileFailures,
    builds: Object.fromEntries(builds), origins: Object.fromEntries(origins), pids: pids.size,
    perOrigin: Object.fromEntries([...perOrigin].map(([origin, stats]) => [origin, { lines: stats.lines, calls: finish(stats.calls), ...(stats.inventory ? { trend: stats.inventory.finish().trend } : {}) }])),
    bridgePids: bridgePids.size, launcherRuns: launcherPids.size,
    profileMapping: { ...profileMapping, unmappedByProfile: Object.fromEntries(unmappedByProfile) },
    calls: finish(calls), tools: finishGroups(tools), profiles: finishGroups(profiles), osascriptTimeouts: timeouts.size, slowestCalls,
    writers: [...writers.values()].sort((a,b) => b.calls.count - a.calls.count || b.lines - a.lines)
      .map(({ calls, tools, runs, ...writer }) => ({ ...writer, ...(runs ? { runs: runs.size } : {}), calls: finish(calls), tools: finishGroups(tools) })) };
}
export async function readDailyTrend(day, dir = getLogDir(), options = {}) {
  validateDay(day);
  const origin = validateOrigin(options.origin ?? 'all');
  if (await sourceInfo(day, dir)) return (await summarizeDay(day, dir, options)).trend;
  let previous;
  try { previous = JSON.parse(await readFile(join(dir, `rollup-${day}.json`), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  // Old all-origin rollups cannot answer a live-only inventory question.
  const sameScope = !options.tool && !options.profile && previous?.day === day;
  const aggregate = sameScope && (previous.origin ?? 'all') === origin ? previous : null;
  const row = aggregate?.trend || (sameScope ? previous?.perOrigin?.[origin]?.trend : null);
  const number = value => Number.isFinite(value) && value >= 0 ? value : null;
  const inventory = row || aggregate?.inventorySize;
  return { day, ...Object.fromEntries(['windowCount', 'tabCount'].map(key => [key, {
    max: number(inventory?.[key]?.max), p95: number(inventory?.[key]?.p95)
  }])), bridgesMax: number(row?.bridgesMax ?? aggregate?.resources?.bridgesMax),
    // Rollups before v51 have no Dia memory fields and keep the older shape.
    ...Object.fromEntries([['diaProcMax', row?.diaProcMax ?? aggregate?.resources?.diaProcCount?.max],
      ['diaRssMaxKiB', row?.diaRssMaxKiB ?? aggregate?.resources?.diaRssKiB?.total?.max],
      ['diaFootprintMaxKiB', row?.diaFootprintMaxKiB ?? aggregate?.resources?.diaFootprintKiB?.total?.max]].flatMap(([key, value]) => number(value) === null ? [] : [[key, value]])) };
}
export async function rollupDay(day, dir = getLogDir(), options) {
  const result = await summarizeDay(day, dir, options);
  await mkdir(dir, { recursive: true, mode: 0o700 }); await chmod(dir, 0o700);
  const file = join(dir, `rollup-${day}.json`), temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temp, file);
  } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  return result;
}

export async function rollupPending(through, dir = getLogDir(), options) {
  validateDay(through);
  validateOrigin(options?.origin ?? 'all');
  let files;
  try { files = await readdir(dir); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const results = [];
  for (const file of files.sort()) {
    const day = /^(\d{4}-\d{2}-\d{2})\.ndjson$/.exec(file)?.[1];
    if (!day || day > through) continue;
    const source = await sourceInfo(day, dir);
    let previous;
    try { previous = JSON.parse(await readFile(join(dir, `rollup-${day}.json`), 'utf8')); } catch { /* Missing or damaged summaries are rebuilt. */ }
    if (previous?.version === ROLLUP_VERSION && previous.origin === (options?.origin ?? 'all') && !previous.partial && sameSource(previous.source, source)) continue;
    results.push(await rollupDay(day, dir, options));
  }
  return results;
}
export function rollupOptions(args, now = new Date()) {
  // Scheduled rollups keep historical all-origin totals; the read-only report defaults to live.
  const options = { day: new Date(now.getTime() - DAY_MS).toISOString().slice(0, 10), origin: 'all', through: false };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!['--day', '--through', '--origin'].includes(flag) || seen.has(flag)) throw new Error('Invalid rollup flag');
    if (['--day', '--through'].includes(flag) && (seen.has('--day') || seen.has('--through'))) throw new Error('Conflicting days');
    seen.add(flag);
    if (flag === '--day' && i === args.length - 1) continue;
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new Error('Missing rollup value');
    if (flag === '--origin') options.origin = value;
    else { options.day = value; options.through = flag === '--through'; }
  }
  validateDay(options.day); validateOrigin(options.origin);
  return options;
}
if (isMainModule(import.meta.url, "log-rollup")) {
  try {
    const { day, through, origin } = rollupOptions(process.argv.slice(2));
    const result = through ? await rollupPending(day, undefined, { origin }) : await rollupDay(day, undefined, { origin });
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch { process.stderr.write('Dia log rollup failed (check --day/--through YYYY-MM-DD, --origin live|dev|all and local log directory)\n'); process.exitCode = 1; }
}
