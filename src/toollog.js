import { wakeMetadata } from './wake-metadata.js';
import { CDP_STEPS, CDP_FAILURES, CDP_UNREACHABLE, cdpErrorTag, cdpFailure } from './cdp-metadata.js';
import { createWindowPhases, safeWindowPhases, safeFocusGuard, safeTabCreateExtras, cancelCause } from './window-phases.js';
import { createEvaluatePhases, safeEvaluatePhases, INVENTORY_REUSE } from './evaluate-phases.js';
import { screenLocked } from './screen-lock.js';
import { ownerContext, ownerIds } from "./session-owner.js";
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { defaultLogDir, logProfileName, isLoggedProfile } from './paths.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { isScriptErrorNumber, SCRIPT_ERROR_CLASSES, SCRIPT_CALLERS, inventoryFallbackMetadata, automationProcessMetadata, killMetadata, safePostKillMs } from './osascript-metadata.js';
import { ERROR_CLASSES, ERROR_STEPS, TAB_AGE_BUCKETS, NAVIGATION_CLASSES, TAB_CLASSES, failureMetadata } from './error-metadata.js';
import { resourceProps, SAMPLE_CODES } from './resource-sample.js';
import { gpuCaptureProps } from './gpu-capture-props.js';
import { gpuBurstProps } from './gpu-burst-props.js';
import { safeCdpMethod, safeCaptureProps, toolTelemetry } from './tool-telemetry.js';
import { RENDERER_BUCKETS } from './renderer-evidence.js';
import { SWEEP_FAILURE_CLASSES, SWEEP_STEPS, isSweepErrorCode, safeLockCause } from './sweep-metadata.js';
import { FREEZE_REASONS, FREEZE_VERIFY_REASONS } from './freeze-metadata.js';
import { normalizeTabUrl } from './tab-url.js';

export const logContext = new AsyncLocalStorage();
const explicitLogDir = process.env.DIA_TOOL_LOG_DIR;
let logDir = explicitLogDir === 'off' ? null : explicitLogDir || (process.env.NODE_TEST_CONTEXT ? undefined : defaultLogDir());
export function getLogDir() {
  if (logDir === undefined) {
    try { logDir = fs.mkdtempSync(join(tmpdir(), 'dia-toollog-test-')); }
    catch { logDir = null; } // Never fall back to real logs if test isolation fails.
  }
  return logDir;
}
export const DAY_MS = 86400000;
export const CAP_BYTES = 50 * 1024 * 1024;
export const EVENT_NAMES = new Set(['tool.call', 'cdp.command', 'page.screenshot', 'cdp.connect', 'cdp.version_fetch', 'cdp.target_list', 'cdp.reconnect', 'cdp.port_down', 'cdp.heal',
  'session.open', 'session.close',
  'resource.sample', 'resource.alert', 'resource.gpu_capture', 'resource.gpu_burst', 'bridge.start', 'bridge.exit', 'daemon.start', 'daemon.exit', 'window.freeze_tick', 'window.freeze_verify', 'window.focus_restore',
  'window.gone', 'windows.sweep', 'windows.long_lived', 'windows.pending.expired', 'window.freeze', 'window.unfreeze', 'window.create', 'window.close', 'tab.create', 'tab.recreate', 'tab.navigate', 'tab.close', 'tab.activate', 'tab.focus', 'tab.takeover', 'tab.navigated_outside_session', 'tab.navigation_acknowledged', 'tab.navigation_baseline', 'window.kept_after_outside_navigation',
  'profile.lookup', 'transfer.download', 'transfer.upload', 'osascript.call', 'inventory.read', 'inventory.recovery', 'inventory.snapshot',
  'creation.cleanup', 'creation.late_identity', 'log.cap', 'launcher.run', 'launcher.relaunch']);
// Why a create did not put the user's Dia window back in front: the script's own
// reasons (restoreDiaFrontWindow), then the bridge's.
const FOCUS_RESTORE_REASONS = new Set(['app_not_frontmost', 'agent_not_frontmost', 'previous_missing', 'previous_minimized', 'focus_failed', 'not_raised', 'focus_intent', 'error']);
const components = new Set(['mcp', 'cdp', 'windows', 'tabs', 'profiles', 'transfer', 'osascript', 'inventory', 'creation', 'logger', 'launcher', 'resources']);
export { logProfileName };
// 'dev' for a source checkout (a .git beside the package), 'live' for an installed release.
// DIA_LOG_ORIGIN=live|dev overrides it.
export function writerOrigin(srcDir, env = process.env) {
  if (env.DIA_LOG_ORIGIN === 'live' || env.DIA_LOG_ORIGIN === 'dev') return env.DIA_LOG_ORIGIN;
  return fs.existsSync(join(srcDir, '..', '.git')) ? 'dev' : 'live';
}
export function sourceBuild(srcDir) {
  try {
    const hash = createHash('sha1');
    for (const name of fs.readdirSync(srcDir).filter(name => name.endsWith('.js') || name.endsWith('.mjs')).sort()) {
      hash.update(name).update('\0').update(fs.readFileSync(join(srcDir, name))).update('\0');
    }
    return hash.digest('hex').slice(0, 8);
  } catch { return 'unknown'; }
}
const writerIds = (() => {
  const ids = { pid: String(process.pid), build: 'unknown', origin: 'unknown' };
  try {
    const srcDir = fileURLToPath(new URL('.', import.meta.url));
    ids.build = sourceBuild(srcDir);
    ids.origin = writerOrigin(srcDir);
  } catch { /* Source or live install may be unavailable during startup. */ }
  return ids;
})();
const tools = new Set(['dia_profiles', 'dia_profile_focus', 'dia_tab_focus', 'dia_tab_execute', 'dia_window_create', 'dia_windows', 'dia_window_close', 'dia_tab_create', 'dia_tab_recreate', 'dia_tab_close', 'dia_tab_activate', 'dia_navigate', 'dia_page_state', 'dia_evaluate', 'dia_cdp', 'dia_screenshot', 'dia_upload']);
export const getLogOrigin = () => writerIds.origin;
export const getLogBuild = () => writerIds.build;
const tags = new Set(['evaluate_pending', 'frozen_wake_failed', 'renderer_unresponsive', 'cdp_cancelled', 'cdp_timeout', 'cdp_unreachable', 'cdp_method_refused', 'osascript_timeout', 'modal_dialog', 'navigation_error', 'tab_not_found', 'deadline', 'operation_failed', 'log_cap']);
const messages = { evaluate_pending: 'Page responsive; dispatched script pending; reconcile before retrying', frozen_wake_failed: 'Tab frozen by Dia idle freeze did not wake; Dia is fine. Use dia_tab_recreate and rebind, or breakHang:true for a busy script, then dia_window_close; no restart is needed', cdp_cancelled: 'CDP request cancelled', cdp_timeout: 'Dia is running but busy; wait and retry, do not restart Dia', renderer_unresponsive: 'Page renderer is not responding; use dia_tab_recreate and rebind, or breakHang:true for a busy script, then dia_window_close', cdp_unreachable: 'CDP unavailable', cdp_method_refused: 'CDP method refused', osascript_timeout: 'AppleScript deadline exceeded', modal_dialog: 'Page is showing a JavaScript dialog; answer it with dia_cdp Page.handleJavaScriptDialog', navigation_error: 'Navigation failed', tab_not_found: 'Tab or target unavailable', deadline: 'Tool deadline exceeded', operation_failed: 'Operation failed', log_cap: 'Daily log cap reached' };
export function errorTag(error) {
  // Classify only; raw errors can contain scripts, page text, URLs and credentials.
  let value;
  try { value = String(error?.message || ''); } catch { return 'operation_failed'; }
  if (tags.has(error?.tag)) return error.tag;
  if (SCRIPT_ERROR_CLASSES.has(error?.errorClass) && error.errorClass !== 'other') return error.errorClass === 'apple_event_timeout' ? 'osascript_timeout' : 'operation_failed';
  if (NAVIGATION_CLASSES.has(error?.errorClass) && ['navigate', 'wait_load'].includes(error?.step)) return 'navigation_error';
  if (TAB_CLASSES.has(error?.errorClass)) return 'tab_not_found';
  if (NAVIGATION_CLASSES.has(error?.errorClass)) return 'navigation_error';
  if (/osascript.*timed out/i.test(value)) return 'osascript_timeout';
  if (/modal|dialog is showing|javascript dialog/i.test(value)) return 'modal_dialog';
  if (/navigation|net::ERR_|navigate/i.test(value)) return 'navigation_error';
  if (/unknown.*tab|unknown.*target|target.*(gone|closed|not in)|bound.*gone|tab.*not.*found/i.test(value)) return 'tab_not_found';
  if (cdpErrorTag(error)) return cdpErrorTag(error);
  if (CDP_UNREACHABLE.test(value)) return 'cdp_unreachable';
  if (/timed out after|deadline/i.test(value)) return 'deadline';
  return 'operation_failed';
}
const opaque = value => {
  if (typeof value !== 'string' || !value) return undefined;
  return /^(?:[A-Fa-f0-9-]{1,64}|sha256:[a-f0-9]{24})$/.test(value) ? value : `sha256:${createHash('sha256').update(value).digest('hex').slice(0, 24)}`;
};
export function safeHost(url) {
  try { return new URL(url).hostname; } catch { return undefined; }
}
// A fixed extension vocabulary prevents a filename disguised as an extension
// from becoming a new channel for page content or URL paths in metadata.
const fileExtensions = new Set('zip gz tar tgz bz2 xz 7z rar dmg pkg exe msi deb rpm apk ipa pdf txt csv json xml html png jpg jpeg gif webp svg heic mp3 mp4 webm wav mov doc docx xls xlsx ppt pptx'.split(' '));
export function safeFileExtension(value) {
  if (typeof value !== 'string') return undefined;
  try { value = new URL(value).pathname; } catch {}
  const extension = /\.([a-z0-9]+)$/i.exec(value)?.[1].toLowerCase();
  return fileExtensions.has(extension) ? extension : undefined;
}
// tabSeen/tabAgeBucket normally come from this process's tab history. dia_tab_create
// has no tab yet; it describes the agent window it targets (registry age) instead.
const TAB_AGE_SOURCES = new Set(['agent_window', 'new_window']);
const LONG_LIVED_MEMORY_REASONS = new Set(['frame_pid_mapping_missing', 'frame_window_mapping_missing', 'shared_renderer', 'renderer_identity_unavailable',
  'process_snapshot_unavailable', 'targets_changed', 'trace_byte_cap', 'trace_busy', 'trace_failed']);
const FOCUS_OUTCOMES = ['focused', 'appFrontmost', 'windowFrontmost', 'tabActive'];
const FOCUS_RETRIES = new Set(['open', 'fallback', 'not_running', 'none']);
export function safeLine(input, now = new Date(), { stamp = true } = {}) {
  if (!EVENT_NAMES.has(input.name) || !components.has(input.component) || !['event', 'perf', 'error'].includes(input.kind)) return null;
  const line = { ts: now.toISOString(), tool: 'dia', component: input.component, kind: input.kind, name: input.name };
  if (Number.isFinite(input.durationMs) && input.durationMs >= 0) line.durationMs = Math.round(input.durationMs * 1000) / 1000;
  if (typeof input.ok === 'boolean') line.ok = input.ok;
  const ids = {};
  if (/^[a-f0-9]{24}$/.test(input.ids?.session || '')) ids.session = input.ids.session;
  if (input.ids?.transport === 'http') ids.transport = 'http';
  for (const key of ['window.freeze_tick', 'windows.long_lived'].includes(input.name) ? [] : ['callId', 'windowId', 'tabId', 'targetId', 'sourceWindowId', 'browserContextId']) {
    const value = opaque(input.ids?.[key]); if (value) ids[key] = value;
  }
  for (const [key, valid] of [
    ['pid', value => /^(?:\d{1,20}|unknown)$/.test(value)],
    ['build', value => /^(?:[a-f0-9]{8}|unknown)$/.test(value)],
    ['origin', value => ['live', 'dev', 'unknown'].includes(value)]
  ]) {
    const value = input.ids?.[key];
    if (typeof value === 'string' && valid(value)) ids[key] = value;
    else if (stamp) ids[key] = writerIds[key];
  }
  if (Object.keys(ids).length) line.ids = ids;
  const props = {};
  if (input.name === 'tab.recreate') {
    const p = input.props || {};
    for (const key of ['oldTargetId', 'oldWindowId']) if (opaque(p[key])) props[key] = opaque(p[key]);
    if (['this_session', 'other_agent', 'orphaned_agent', 'user', 'unknown'].includes(p.oldOwner)) props.oldOwner = p.oldOwner;
    for (const key of ['oldFrozen', 'closedOld', 'closedOldWindow']) if (typeof p[key] === 'boolean') props[key] = p[key];
    if (typeof p.host === 'string') props.host = p.host ? safeHost(p.host.includes('://') ? p.host : `https://${p.host}`) : '';
    if (['resolve_failed', 'new_failed', 'close_failed', 'kept_old', 'replaced'].includes(p.outcome)) props.outcome = p.outcome;
    props.phaseMs = {};
    for (const key of ['resolve', 'create', 'check', 'close']) {
      if (Number.isFinite(p.phaseMs?.[key]) && p.phaseMs[key] >= 0) props.phaseMs[key] = p.phaseMs[key];
    }
  }
  if (input.name === 'window.gone') {
    const p = input.props || {};
    if (Number.isSafeInteger(input.ids?.ownerPid) && input.ids.ownerPid > 0) ids.ownerPid = input.ids.ownerPid;
    if (['host_rebooted', 'dia_restarted', 'closed_by_bridge', 'closed_outside_bridge'].includes(p.cause)) props.cause = p.cause;
    props.keepOpen = p.keepOpen === true;
    props.label = typeof p.label === 'string' ? p.label.slice(0, 80) : '';
    props.profile = logProfileName(p.profile);
    for (const key of ['lastSeenAt', 'goneAt', 'bootTime', 'diaStartTime']) props[key] =
      typeof p[key] === 'string' && Number.isFinite(Date.parse(p[key])) ? new Date(p[key]).toISOString() : null;
    line.props = props;
    return line;
  }
  if (input.name === 'window.focus_restore') {
    const p = input.props || {};
    if (typeof p.restored === 'boolean') props.restored = p.restored;
    if (p.reason === null || FOCUS_RESTORE_REASONS.has(p.reason)) props.reason = p.reason;
    if (Object.keys(props).length) line.props = props;
    return line;
  }
  if (input.name === 'windows.long_lived') {
    const p = input.props || {};
    for (const key of ['checked', 'flagged', 'keepOpen', 'hot', 'windowsTruncated', 'userOrUnknown', 'memoryWindows']) {
      if (Number.isSafeInteger(p[key]) && p[key] >= 0) props[key] = p[key];
    }
    for (const key of ['rssKiB', 'footprintKiB']) if (p[key] === null || Number.isSafeInteger(p[key]) && p[key] >= 0) props[key] = p[key];
    props.attribution = p.attribution === 'ok' ? 'ok' : 'unavailable';
    props.traceMs = Number.isFinite(p.traceMs) && p.traceMs >= 0 ? p.traceMs : null;
    // Every renderer's owner bucket and Chromium-window anchoring: closed keys, counts and KiB only.
    const kib = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    const bucket = value => Object.fromEntries(['renderers', 'rssKiB', 'footprintKiB'].flatMap(key => kib(value?.[key]) === undefined ? [] : [[key, value[key]]]));
    if (p.rendererBuckets && typeof p.rendererBuckets === 'object') {
      // Unlisted profile names collapse to "other", so their counts are summed, not overwritten.
      const hidden = [];
      for (const [name, value] of Object.entries(p.rendererBuckets.hiddenByProfile || {}).slice(0, 10)) {
        const label = name === 'unresolved' ? 'unresolved' : logProfileName(name), row = bucket(value), prior = hidden.find(([key]) => key === label);
        if (!prior) hidden.push([label, row]);
        // A KiB total missing on either side stays missing rather than becoming a partial sum.
        else for (const key of ['renderers', 'rssKiB', 'footprintKiB']) {
          if (key in prior[1] && key in row) prior[1][key] += row[key];
          else delete prior[1][key];
        }
      }
      props.rendererBuckets = { ...Object.fromEntries(RENDERER_BUCKETS.map(name => [name, bucket(p.rendererBuckets[name])])),
        ...(hidden.length ? { hiddenByProfile: Object.fromEntries(hidden) } : {}), ...(kib(p.rendererBuckets.unmeasured) ? { unmeasured: p.rendererBuckets.unmeasured } : {}) };
    }
    if (p.cdpWindows && typeof p.cdpWindows === 'object') props.cdpWindows = Object.fromEntries(['total', 'anchored', 'ambiguous', 'hidden'].map(key => [key, kib(p.cdpWindows[key]) ?? 0]));
    const reasons = new Set([...FREEZE_VERIFY_REASONS, 'frame_window_mapping_missing', 'renderer_identity_unavailable', 'trace_byte_cap', 'trace_busy', 'trace_failed']);
    if (props.attribution === 'unavailable') props.attributionReason = reasons.has(p.attributionReason) ? p.attributionReason : 'process_snapshot_unavailable';
    props.windows = (Array.isArray(p.windows) ? p.windows : []).filter(row => ['this_session', 'other_agent', 'orphaned_agent'].includes(row?.owner)).slice(0, 20).map(row => {
      const result = { windowId: opaque(row.windowId), owner: row.owner, keepOpen: row.keepOpen === true,
        profile: row.profile ? logProfileName(row.profile) : null,
        hosts: [...new Set((Array.isArray(row.hosts) ? row.hosts : []).flatMap(host => typeof host === 'string' ? [safeHost(host.includes('://') ? host : `https://${host}`)].filter(Boolean) : []))].slice(0, 100),
        bridgeBuild: /^[a-f0-9]{8}$/.test(row.bridgeBuild || '') ? row.bridgeBuild : null,
        frozen: row.frozen === true, ownerAlive: row.ownerAlive === true, shared: row.shared === true,
        rendererPids: [...new Set((Array.isArray(row.rendererPids) ? row.rendererPids : []).filter(pid => Number.isSafeInteger(pid) && pid > 0))].slice(0, 100) };
      for (const key of ['ageMs', 'idleMs', 'frozenForMs']) result[key] = Number.isFinite(row[key]) && row[key] >= 0 ? row[key] : null;
      if (Number.isFinite(row.cpuPct) && row.cpuPct >= 0) { result.cpuPct = row.cpuPct; result.hot = row.hot === true; }
      for (const key of ['rendererCount', 'rssKiB', 'footprintKiB']) if (Number.isSafeInteger(row[key]) && row[key] >= 0) result[key] = row[key];
      if (LONG_LIVED_MEMORY_REASONS.has(row.memoryReason)) result.memoryReason = row.memoryReason;
      else if (typeof row.memoryReason === 'string') result.memoryReason = 'other';
      const failure = row.lastFreezeFailure;
      result.lastFreezeFailure = Number.isFinite(failure?.at) && failure.at >= 0 && tags.has(failure.tag) ? { at: failure.at, tag: failure.tag } : null;
      return result;
    });
    line.props = props;
    return line;
  }
  if (input.name === 'window.freeze_verify') {
    const p = input.props || {};
    if (opaque(p.windowId)) props.windowId = opaque(p.windowId);
    if (['this_session', 'other_agent', 'orphaned_agent'].includes(p.owner)) props.owner = p.owner;
    if (typeof p.keepOpen === 'boolean') props.keepOpen = p.keepOpen;
    if (typeof p.host === 'string') props.host = safeHost(p.host.includes('://') ? p.host : `https://${p.host}`);
    if (Number.isFinite(p.frozenForSec) && p.frozenForSec >= 0) props.frozenForSec = p.frozenForSec;
    if (p.verify === 'unavailable') {
      props.verify = 'unavailable';
      props.reason = FREEZE_VERIFY_REASONS.has(p.reason) ? p.reason : 'process_snapshot_unavailable';
    } else if (p.verify === 'ok' && Number.isFinite(p.cpuSecDelta) && p.cpuSecDelta >= 0 && Number.isFinite(p.cpuPct) && p.cpuPct >= 0
      && typeof p.ineffective === 'boolean' && Array.isArray(p.rendererPids) && p.rendererPids.length
      && p.rendererPids.every(pid => Number.isSafeInteger(pid) && pid > 0)) {
      Object.assign(props, { verify: 'ok', rendererPids: p.rendererPids.slice(0, 100), cpuSecDelta: p.cpuSecDelta, cpuPct: p.cpuPct,
        ineffective: p.ineffective, freeze_ineffective: p.ineffective });
    }
    line.props = props;
    return line;
  }
  if (input.name === 'window.freeze_tick') {
    for (const key of ['agentWindows', 'notAgent', 'frozenStock', 'froze', 'failed', 'windowsTruncated', 'idleFreezeMs', 'idleNotFrozen', 'staleCleared']) {
      if (Number.isSafeInteger(input.props?.[key]) && input.props[key] >= 0) props[key] = input.props[key];
    }
    for (const key of ['reasons', 'idleNotFrozenReasons']) if (input.props?.[key] && typeof input.props[key] === 'object') {
      props[key] = Object.fromEntries([...FREEZE_REASONS].filter(reason => Number.isSafeInteger(input.props[key][reason]) && input.props[key][reason] >= 0)
        .map(reason => [reason, input.props[key][reason]]));
    }
    if (Array.isArray(input.props?.windows)) props.windows = input.props.windows.slice(0, 30).flatMap(row => {
      const windowId = opaque(row?.windowId);
      if (!windowId || !['this_session', 'other_agent', 'orphaned_agent'].includes(row.owner) || !FREEZE_REASONS.has(row.reason)) return [];
      return [{ windowId, owner: row.owner, keepOpen: Boolean(row.keepOpen), idleSec: Number.isSafeInteger(row.idleSec) && row.idleSec >= 0 ? row.idleSec : null,
        frozen: Boolean(row.frozen), reason: row.reason, ...(row.staleCleared === true ? { staleCleared: true } : {}) }];
    });
    // A machine-wide summary must not inherit the last inspected tab's context.
    if (Object.keys(props).length) line.props = props;
    return line;
  }
  if (['osascript.call', 'inventory.read'].includes(input.name) && Object.hasOwn(input.props || {}, 'fallbackReason')) {
    Object.assign(props, inventoryFallbackMetadata(input.props));
    Object.assign(props, automationProcessMetadata(input.props));
  }
  if (input.name === 'inventory.read') {
    const shared = input.props?.shared;
    if (shared === null || ['inflight', 'hot', 'page'].includes(shared)) props.shared = shared;
    const age = input.props?.sharedAgeMs;
    if (age === null || (Number.isFinite(age) && age >= 0)) props.sharedAgeMs = age;
    if (Object.hasOwn(input.props || {}, 'postKillMs')) props.postKillMs = safePostKillMs(input.props.postKillMs);
  }
  if (input.name === 'tab.focus') {
    for (const key of FOCUS_OUTCOMES) if (typeof input.props?.[key] === 'boolean') props[key] = input.props[key];
    if (FOCUS_RETRIES.has(input.props?.retry)) props.retry = input.props.retry;
    const bundleId = input.props?.frontmostBundleId;
    if (bundleId === null || (typeof bundleId === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(bundleId))) props.frontmostBundleId = bundleId;
  }
  if (input.name === 'bridge.start') {
    const startedAt = input.props?.startedAt;
    if (typeof startedAt === 'string' && Number.isFinite(Date.parse(startedAt))) props.startedAt = new Date(startedAt).toISOString();
    if (Number.isSafeInteger(input.props?.ppid) && input.props.ppid >= 0) props.ppid = input.props.ppid;
    if (/^v\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(input.props?.node || '')) props.node = input.props.node;
  }
  if (input.name === 'daemon.start') {
    const startedAt = input.props?.startedAt;
    if (typeof startedAt === 'string' && Number.isFinite(Date.parse(startedAt))) props.startedAt = new Date(startedAt).toISOString();
    if (/^v\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(input.props?.node || '')) props.node = input.props.node;
  }
  if (input.name === 'daemon.exit') {
    if (['SIGINT', 'SIGTERM', 'SIGHUP', 'shutdown'].includes(input.props?.reason)) props.reason = input.props.reason;
    if (Number.isFinite(input.props?.uptimeMs) && input.props.uptimeMs >= 0) props.uptimeMs = input.props.uptimeMs;
  }
  if (input.name === 'bridge.exit') {
    if (['stdin_end', 'SIGINT', 'SIGTERM', 'SIGHUP'].includes(input.props?.reason)) props.reason = input.props.reason;
    if (Number.isFinite(input.props?.uptimeMs) && input.props.uptimeMs >= 0) props.uptimeMs = input.props.uptimeMs;
    if (input.props?.ownedAgentWindows === null || (Number.isSafeInteger(input.props?.ownedAgentWindows) && input.props.ownedAgentWindows >= 0)) props.ownedAgentWindows = input.props.ownedAgentWindows;
    if (input.props?.ownedWindows === null) props.ownedWindows = null;
    if (Array.isArray(input.props?.ownedWindows)) props.ownedWindows = input.props.ownedWindows.slice(0, 20).flatMap(row => {
      const windowId = opaque(row?.windowId);
      return windowId ? [{ windowId, profile: row.profile === null ? null : logProfileName(row.profile), keepOpen: Boolean(row.keepOpen) }] : [];
    });
    if (Number.isSafeInteger(input.props?.ownedAgentWindowsTruncated) && input.props.ownedAgentWindowsTruncated >= 0) props.ownedAgentWindowsTruncated = input.props.ownedAgentWindowsTruncated;
  }
  if (CDP_STEPS.has(input.props?.cdpStep)) props.cdpStep = input.props.cdpStep;
  if (CDP_FAILURES.has(input.props?.cdpFailure)) props.cdpFailure = input.props.cdpFailure;
  for (const key of ['portListening', 'appleScriptStallActive', 'screenLocked']) {
    if (input.props?.[key] === null || typeof input.props?.[key] === 'boolean') props[key] = input.props[key];
  }
  if (input.props?.appleScriptInFlightMachine === null || (Number.isSafeInteger(input.props?.appleScriptInFlightMachine) && input.props.appleScriptInFlightMachine >= 0)) props.appleScriptInFlightMachine = input.props.appleScriptInFlightMachine;
  if (input.name === 'osascript.call') {
    const dispatchedAt = input.props?.dispatchedAt;
    if (typeof dispatchedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(dispatchedAt) &&
      Number.isFinite(Date.parse(dispatchedAt)) && new Date(dispatchedAt).toISOString() === dispatchedAt) props.dispatchedAt = dispatchedAt;
    for (const key of ['inFlightProcess', 'inFlightMachine']) {
      if (Number.isSafeInteger(input.props?.[key]) && input.props[key] >= 1) props[key] = input.props[key];
    }
    if (input.props?.inFlightMachine === null) props.inFlightMachine = null;
    if (SCRIPT_CALLERS.has(input.props?.caller)) props.caller = input.props.caller;
    if (Object.hasOwn(input.props || {}, 'killPath')) Object.assign(props, killMetadata(input.props));
  }
  if (input.name === 'tool.call') {
    if (input.props?.tool === 'dia_cdp') {
      const cdpMethod = safeCdpMethod(input.props.cdpMethod, { other: true });
      if (cdpMethod) props.cdpMethod = cdpMethod;
    }
    if (['dia_cdp', 'dia_screenshot'].includes(input.props?.tool)) Object.assign(props, safeCaptureProps(input.props));
    const phases = input.props?.tool === 'dia_evaluate' ? safeEvaluatePhases(input.props?.phaseMs) : safeWindowPhases(input.props?.tool, input.props?.phaseMs);
    if (phases) {
      props.phaseMs = phases;
      if (input.props?.tool === 'dia_window_create') {
        if (Number.isSafeInteger(input.props.inventoryReads) && input.props.inventoryReads >= 0) props.inventoryReads = input.props.inventoryReads;
        if (typeof input.props.sweepChanged === 'boolean') props.sweepChanged = input.props.sweepChanged;
        Object.assign(props, safeFocusGuard(input.props));
      }
      if (input.props?.tool === 'dia_tab_create') Object.assign(props, safeFocusGuard(input.props), safeTabCreateExtras(input.props));
      if (input.props?.tool === 'dia_evaluate') {
        if (INVENTORY_REUSE.includes(input.props.inventoryReuse)) props.inventoryReuse = input.props.inventoryReuse;
        if (props.inventoryReuse === 'reused' && Number.isFinite(input.props.inventoryAgeMs) && input.props.inventoryAgeMs >= 0) props.inventoryAgeMs = input.props.inventoryAgeMs;
        if (typeof input.props.awaitPromise === 'boolean') props.awaitPromise = input.props.awaitPromise;
        if (Number.isSafeInteger(input.props.resultBytes) && input.props.resultBytes >= 0) props.resultBytes = input.props.resultBytes;
      }
      const count = input.props?.inFlightMachine;
      if (count === null || (Number.isSafeInteger(count) && count >= 0)) props.inFlightMachine = count;
    }
  }
  if (['window.freeze', 'window.unfreeze', 'window.close'].includes(input.name) && Array.isArray(input.props?.skippedTargets)) {
    props.skippedTargets = input.props.skippedTargets.slice(0, 100).flatMap(row => {
      const targetId = opaque(row?.targetId);
      if (row?.reason !== 'target_unproven' || !targetId || !Number.isInteger(row.windowId) || !Number.isInteger(row.anchorWindowId)) return [];
      return [{ reason: 'target_unproven', targetId, host: safeHost(row.host ? 'https://' + row.host : ''), windowId: row.windowId, anchorWindowId: row.anchorWindowId }];
    });
  }
  if (input.name === 'window.close') {
    if (input.props?.closedBy === 'peer_sweep') props.closedBy = 'peer_sweep';
    if ([true, false, null].includes(input.props?.confirmedAbsent)) props.confirmedAbsent = input.props.confirmedAbsent;
    if (['native', 'cdp', 'deferred'].includes(input.props?.route)) props.route = input.props.route;
    if (['fresh', 'failed'].includes(input.props?.inventory)) props.inventory = input.props.inventory;
    for (const key of ['closedTargets', 'knownTargets', 'selectedTargets', 'remainingTargets']) {
      if (Number.isSafeInteger(input.props?.[key]) && input.props[key] >= 0) props[key] = input.props[key];
    }
    if (['no_known_targets', 'window_unresolved', 'targets_remain', 'cdp_unavailable', 'shutdown'].includes(input.props?.reason)) props.reason = input.props.reason;
    if (['close_requested', 'recovered_blank'].includes(input.props?.sweepReason)) props.sweepReason = input.props.sweepReason;
  }
  if (input.name === 'windows.sweep') {
    if (input.props?.failedSample === true) {
      props.failedSample = true;
      if (SAMPLE_CODES.includes(input.props.failureCode)) props.failureCode = input.props.failureCode;
    }
    if (Array.isArray(input.props?.closedWindows)) props.closedWindows = input.props.closedWindows.slice(0, 20).flatMap(row => {
      const windowId = opaque(row?.windowId);
      if (!windowId || !['this_session', 'other_agent', 'orphaned_agent'].includes(row.owner) || !Number.isSafeInteger(row.ownerPid) || row.ownerPid <= 0) return [];
      const age = value => value === null || (Number.isFinite(value) && value >= 0) ? value : null;
      return [{ windowId, profile: row.profile === null ? null : logProfileName(row.profile), owner: row.owner,
        keepOpen: Boolean(row.keepOpen), ownerPid: row.ownerPid, windowAgeMs: age(row.windowAgeMs), ownerIdleMs: age(row.ownerIdleMs) }];
    });
    if (Number.isSafeInteger(input.props?.closedWindowsTruncated) && input.props.closedWindowsTruncated >= 0) props.closedWindowsTruncated = input.props.closedWindowsTruncated;
    if (input.props?.statePruned && typeof input.props.statePruned === 'object') props.statePruned = Object.fromEntries(['guards', 'bridges', 'sessions', 'creations']
      .map(key => [key, Number.isSafeInteger(input.props.statePruned[key]) && input.props.statePruned[key] >= 0 ? input.props.statePruned[key] : 0]));
    if (input.props?.statePruneFailed === true) props.statePruneFailed = true;
    for (const key of ['failStreak', 'cooldownMs', 'cooldownSkips', 'contentionSkips']) {
      if (Number.isSafeInteger(input.props?.[key]) && input.props[key] >= 0) props[key] = input.props[key];
    }
    if (SWEEP_STEPS.has(input.props?.failedStep)) props.failedStep = input.props.failedStep;
    if (isSweepErrorCode(input.props?.errorCode)) props.errorCode = input.props.errorCode;
    const lockCause = safeLockCause(input.props?.lockCause);
    if (lockCause) props.lockCause = lockCause;
  }
  for (const key of ['toolCalls', 'liveSessions']) if (Number.isInteger(input.props?.[key]) && input.props[key] >= 0) props[key] = input.props[key];
  if (['session.open', 'session.close'].includes(input.name) && ['delete', 'idle', 'shutdown', 'crash-recovery'].includes(input.props?.reason)) props.reason = input.props.reason;
  if (['window.freeze', 'window.unfreeze'].includes(input.name)) {
    for (const key of ['idleMs', 'targetCount']) if (Number.isFinite(input.props?.[key]) && input.props[key] >= 0) props[key] = input.props[key];
    if (['idle', 'tool', 'front', 'freeze_failed'].includes(input.props?.reason)) props.reason = input.props.reason;
  }
  for (const key of ['exitCode', 'signal', 'errorNumber', 'windowCount', 'tabCount']) if (input.props?.[key] === null) props[key] = null;
  if (isScriptErrorNumber(input.props?.errorNumber)) props.errorNumber = input.props.errorNumber;
  for (const key of ['errorName', 'errorCode']) {
    const value = input.props?.[key];
    if (value === null || (key === 'errorName' ? /^(?:Error|TypeError|RangeError|ReferenceError|SyntaxError|URIError|EvalError|AggregateError|AbortError|TimeoutError)$/.test(value || '') : Number.isSafeInteger(value) || /^E[A-Z0-9_]{1,40}$/.test(value || ''))) props[key] = value;
  }
  if (ERROR_CLASSES.has(input.props?.causeErrorClass) || CDP_FAILURES.has(input.props?.causeErrorClass) || tags.has(input.props?.causeErrorClass)) props.causeErrorClass = input.props.causeErrorClass;
  if (ERROR_CLASSES.has(input.props?.errorClass) || CDP_FAILURES.has(input.props?.errorClass) || tags.has(input.props?.errorClass)) props.errorClass = input.props.errorClass;
  if (ERROR_STEPS.has(input.props?.step) || CDP_STEPS.has(input.props?.step) || EVENT_NAMES.has(input.props?.step) || input.props?.step === 'read_inventory' || tools.has(input.props?.step)) props.step = input.props.step;
  if (typeof input.props?.tabSeen === 'boolean') props.tabSeen = input.props.tabSeen;
  if (TAB_AGE_SOURCES.has(input.props?.tabAgeSource)) props.tabAgeSource = input.props.tabAgeSource;
  if (input.props?.screenLockedAtStart === null || typeof input.props?.screenLockedAtStart === 'boolean') props.screenLockedAtStart = input.props.screenLockedAtStart;
  if (TAB_AGE_BUCKETS.has(input.props?.tabAgeBucket)) props.tabAgeBucket = input.props.tabAgeBucket;
  for (const key of ['downloadStarted', 'tabClosedAfter']) if (typeof input.props?.[key] === 'boolean') props[key] = input.props[key];
  if (['ok', 'error'].includes(input.props?.resultToCaller)) props.resultToCaller = input.props.resultToCaller;
  if (fileExtensions.has(input.props?.fileExtension)) props.fileExtension = input.props.fileExtension;
  if (['SIGKILL', 'SIGTERM', 'SIGABRT', 'SIGSEGV', 'SIGINT'].includes(input.props?.signal)) props.signal = input.props.signal;
  if (Number.isInteger(input.props?.windowCount) && input.props.windowCount >= 0) props.windowCount = input.props.windowCount;
  if (!props.cdpMethod && safeCdpMethod(input.props?.cdpMethod)) props.cdpMethod = input.props.cdpMethod;
  if (input.name === 'page.screenshot') Object.assign(props, safeCaptureProps(input.props));
  if (input.props?.via === 'target_close') props.via = 'target_close';
  for (const key of ['timeoutMs', 'lastSuccessAgeMs']) if (Number.isFinite(input.props?.[key]) && input.props[key] >= 0) props[key] = input.props[key];
  if (typeof input.props?.scriptDispatched === 'boolean') props.scriptDispatched = input.props.scriptDispatched;
  const probe = input.props?.livenessProbe;
  if (probe && typeof probe.ok === 'boolean' && Number.isFinite(probe.ms) && probe.ms >= 0 && ['answered', 'timeout', 'unreachable', 'skipped'].includes(probe.outcome)) {
    props.livenessProbe = { ok: probe.ok, ms: probe.ms, outcome: probe.outcome };
  }
  if (input.props?.lastSuccessAgeMs === null) props.lastSuccessAgeMs = null;
  for (const key of ['bytes', 'count', 'exitCode', 'port', 'entryId', 'tabCount']) if (Number.isFinite(input.props?.[key])) props[key] = input.props[key];
  for (const key of ['entries', 'mapped', 'unmapped', 'remembered']) {
    const value = input.props?.[key];
    if (Number.isInteger(value) && value >= 0 && value <= 1e6) props[key] = value;
  }
  for (const key of ['mappedProfiles', 'unmappedProfiles', 'rememberedProfiles']) {
    const value = input.props?.[key];
    if (typeof value === 'string' && value.length <= 100 && (value === '' || value.split(',').every(name => isLoggedProfile(name) || name === 'other'))) props[key] = value;
  }
  for (const key of ['deadlineHit', 'hit', 'recovered', 'stale', 'test', 'urlMatchesRequested']) if (typeof input.props?.[key] === 'boolean') props[key] = input.props[key];
  if (tools.has(input.props?.tool)) props.tool = input.props.tool;
  if (typeof input.props?.profile === 'string') props.profile = isLoggedProfile(input.props.profile) ? input.props.profile : opaque(input.props.profile);
  if (input.props?.profile === null) props.profile = null;
  if (['argument', 'registry', 'inventory', 'binding', 'native', 'global', 'unresolved'].includes(input.props?.profileSource)) props.profileSource = input.props.profileSource;
  if (['timeout', 'script_error', 'bulk_to_walk', 'slow_read'].includes(input.props?.event)) props.event = input.props.event;
  if (input.name === 'inventory.recovery') {
    if (['stale', 'stale_cooldown', 'none', 'retry', 'cancelled'].includes(input.props?.recovery)) props.recovery = input.props.recovery;
    if (['memory', 'shared_file'].includes(input.props?.source)) props.source = input.props.source;
    if (['no_snapshot', 'too_old'].includes(input.props?.reason)) props.reason = input.props.reason;
  }
  if (input.name === 'inventory.snapshot' && ['missing_file', 'invalid_snapshot', 'unsafe_file', 'read_failed', 'writer_busy', 'write_failed'].includes(input.props?.outcome)) props.outcome = input.props.outcome;
  if (['hit', 'miss', 'remembered'].includes(input.props?.outcome)) props.outcome = input.props.outcome;
  if (input.name === 'tab.navigation_baseline' && input.props?.outcome === 'recovered') props.outcome = 'recovered';
  if (['heal', 'login', 'guard'].includes(input.props?.mode)) props.mode = input.props.mode;
  if (['port_down', 'not_running', 'stale_socket', 'manual', 'debug_flag_missing'].includes(input.props?.reason)) props.reason = input.props.reason;
  if (['launcher.run', 'launcher.relaunch'].includes(input.name)) {
    const causes = ['timeout', 'refused', 'bad_response', 'other'];
    for (const key of ['probeCause', 'waitCause']) if (causes.includes(input.props?.[key])) props[key] = input.props[key];
    if (['answered', 'unreachable'].includes(input.props?.waitOutcome)) props.waitOutcome = input.props.waitOutcome;
    for (const key of ['probeMs', 'waitMs']) if (Number.isFinite(input.props?.[key]) && input.props[key] >= 0) props[key] = input.props[key];
  }
  if (['typed', 'generated', 'auto_bookmark', 'keyword', 'keyword_generated', 'link', 'form_submit', 'reload', 'auto_toplevel', 'auto_subframe', 'manual_subframe'].includes(input.props?.transitionType)) props.transitionType = input.props.transitionType;
  const validHost = host => typeof host === 'string' && host.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(host);
  if (input.name === 'window.unfreeze') Object.assign(props, wakeMetadata(input.props || {}, { opaque, tags, host: validHost }));
  for (const key of ['host', 'fromHost', 'toHost', 'finalHost']) if (typeof input.props?.[key] === 'string') {
    // Even a hostname can contain arbitrary user input. Keep registrable-looking
    // DNS names only; never userinfo, path, query, fragment or a long label.
    const host = input.props[key];
    if (validHost(host)) props[key] = host.toLowerCase();
  }
  if (Array.isArray(input.props?.toHosts)) props.toHosts = input.props.toHosts.filter(validHost).map(host => host.toLowerCase());
  for (const key of ['attempts', 'pollMs', 'inventoryReadMinMs', 'inventoryReadMaxMs', 'narrowReadMs', 'beforeWindows', 'beforeTabs', 'afterWindows', 'afterTabs']) {
    if (Number.isFinite(input.props?.[key]) && input.props[key] >= 0) props[key] = input.props[key];
  }
  if (['exact_seed', 'cdp_window_id', 'adopted', 'none'].includes(input.props?.matchMethod)) props.matchMethod = input.props.matchMethod;
  if (['narrow', 'full'].includes(input.props?.nativeLookup)) props.nativeLookup = input.props.nativeLookup;
  if (['not_needed', 'closed', 'failed', 'pending_preserved', 'recovered_preserved'].includes(input.props?.cleanup)) props.cleanup = input.props.cleanup;
  if (['seed_in_preexisting_window', 'target_without_native_window', 'ambiguous_native_windows', 'unresolved_seed_identity'].includes(input.props?.diagnosis)) props.diagnosis = input.props.diagnosis;
  if (['unknown', 'empty', 'about:blank', 'missing value', 'other'].includes(input.props?.seedSeenAs)) props.seedSeenAs = input.props.seedSeenAs;
  if (['seed', 'navigated', 'gone'].includes(input.props?.seedState)) props.seedState = input.props.seedState;
  if (typeof input.props?.seedUrl === 'string') props.seedUrl = /^about:blank#dia-agent-window-[a-f0-9-]+$/.test(input.props.seedUrl) ? 'about:blank#dia-agent-window' : input.props.seedUrl === 'about:blank' ? 'about:blank' : opaque(input.props.seedUrl);
  if (input.props?.seedBrowserContextId) props.seedBrowserContextId = opaque(input.props.seedBrowserContextId);
  if (input.name === 'window.create') {
    const url = value => {
      if (typeof value !== 'string') return undefined;
      if (/^about:blank(?:#dia-agent-window-.*)?$/.test(value)) return value === 'about:blank' ? value : 'about:blank#dia-agent-window';
      try { const parsed = new URL(value); parsed.search = ''; parsed.hash = ''; return opaque(parsed.href); }
      catch { return opaque(value); }
    };
    if (typeof input.props?.targetEventsUnavailable === 'boolean') props.targetEventsUnavailable = input.props.targetEventsUnavailable;
    if (Array.isArray(input.props?.targetEvents)) props.targetEvents = input.props.targetEvents.slice(0, 128).filter(event => ['created', 'destroyed', 'changed', 'crashed'].includes(event?.event)).map(event => ({ event: event.event, targetId: opaque(event.targetId), url: url(event.url), browserContextId: opaque(event.browserContextId), openerId: opaque(event.openerId), type: ['page', 'iframe', 'other'].includes(event.type) ? event.type : 'other' }));
    if (Array.isArray(input.props?.newNativeWindows)) props.newNativeWindows = input.props.newNativeWindows.slice(0, 16).map(window => ({ windowId: opaque(window.windowId), profiles: (window.profiles || []).slice(0, 16).map(profile => ({ profile: opaque(profile.profile), tabs: (profile.tabs || []).slice(0, 32).map(tab => ({ tabId: opaque(tab.tabId), url: url(tab.url) })) })) }));
  }
  if (Array.isArray(input.props?.polls)) props.polls = input.props.polls.slice(0, 128).map(poll => Object.fromEntries(['readMs', 'windows', 'tabs'].filter(key => Number.isFinite(poll?.[key]) && poll[key] >= 0).map(key => [key, poll[key]])));
  if (['startup', 'timer', 'create'].includes(input.props?.trigger)) props.trigger = input.props.trigger;
  for (const key of ['closed', 'keepOpenOrphans', 'otherAgent', 'user', 'unknown', 'pendingPruned', 'ageMs', 'candidateCount']) {
    if (Number.isFinite(input.props?.[key]) && input.props[key] >= 0) props[key] = input.props[key];
  }
  if (/^[a-f0-9]{12}$/.test(input.props?.seedHash || '')) props.seedHash = input.props.seedHash;
  if (Array.isArray(input.props?.failures)) props.failures = input.props.failures.filter(value => ERROR_CLASSES.has(value) ||
    (input.name === 'windows.sweep' && SWEEP_FAILURE_CLASSES.has(value)) ||
    (['window.freeze', 'window.unfreeze'].includes(input.name) && (tags.has(value) || ['still_hidden', 'inventory_stale'].includes(value)))).slice(0, 100);
  const projected = input.name === 'resource.gpu_capture' ? gpuCaptureProps(input.props) : input.name === 'resource.gpu_burst' ? gpuBurstProps(input.props) : input.name.startsWith('resource.') ? resourceProps(input.props) : props;
  if (ids.transport === 'http') for (const key of ['host', 'fromHost', 'toHost', 'toHosts', 'seedUrl', 'finalHost']) delete projected[key];
  if (Object.keys(projected).length) line.props = projected;
  if (input.error) {
    const tag = tags.has(input.error.tag) ? input.error.tag : errorTag(input.error);
    line.error = { tag, message: input.name === 'windows.sweep' && props.failedStep ? `Window sweep failed at ${props.failedStep}` : messages[tag] };
  }
  return line;
}

const activeRollups = new Map();
export function startRollup(day, dir) {
  if (activeRollups.has(dir)) return activeRollups.get(dir);
  const child = spawn(process.execPath, [fileURLToPath(new URL(import.meta.url.endsWith('.mjs') ? './log-rollup.mjs' : './log-rollup.js', import.meta.url)), '--through', day], {
    env: { ...process.env, DIA_TOOL_LOG_DIR: dir }, stdio: 'ignore'
  });
  activeRollups.set(dir, child);
  const clear = () => { if (activeRollups.get(dir) === child) activeRollups.delete(dir); };
  child.once('error', clear); child.once('exit', clear); child.unref();
  return child;
}
export function createToolLogger({ dir, now = () => new Date(), io = fs, capBytes = CAP_BYTES, rollup = startRollup,
  schedule = setTimeout, cancel = clearTimeout } = {}) {
  let currentDay, rollupDay, timer, retryAfter = 0;
  const trigger = date => {
    const day = date.toISOString().slice(0, 10);
    if (rollupDay === day || date.getTime() < retryAfter) return;
    const previous = new Date(Date.parse(day) - DAY_MS).toISOString().slice(0, 10);
    try {
      const child = rollup(previous, dir);
      rollupDay = day;
      const failed = () => { rollupDay = undefined; retryAfter = now().getTime() + 60000; };
      child?.once('error', failed);
      child?.once('exit', code => { if (code !== 0) failed(); });
    } catch { retryAfter = date.getTime() + 60000; }
  };
  const arm = date => {
    if (timer) return;
    // The timer works even if an otherwise idle bridge receives no calls after midnight.
    let next = Date.parse(date.toISOString().slice(0, 10)) + 5 * 60000;
    if (next <= date.getTime()) next += DAY_MS;
    timer = schedule(() => {
      timer = undefined;
      try { const date = now(); rollupDay = undefined; trigger(date); arm(date); } catch { /* Best effort. */ }
    }, next - date.getTime());
    timer?.unref?.();
  };
  const maintain = date => {
    for (const file of io.readdirSync(dir)) {
      const match = /^(?:rollup-)?(\d{4}-\d{2}-\d{2})(?:\.ndjson|\.json|\.cap)$/.exec(file);
      if (match && Date.parse(match[1]) < date.getTime() - 30 * DAY_MS) {
        try { io.unlinkSync(join(dir, file)); } catch { /* Retention is best effort. */ }
      }
    }
  };
  function write(input) {
    try {
      const date = input.heldAt instanceof Date ? input.heldAt : now(), day = date.toISOString().slice(0, 10);
      const line = safeLine(input, date); if (!line) return;
      if (dir === undefined) dir = getLogDir();
      if (dir === null) return;
      io.mkdirSync(dir, { recursive: true, mode: 0o700 });
      io.chmodSync(dir, 0o700);
      if (currentDay !== day) { maintain(new Date(`${day}T00:00:00.000Z`)); currentDay = day; }
      arm(date);
      if (date.getUTCHours() * 60 + date.getUTCMinutes() >= 5) trigger(date);
      const file = join(dir, `${day}.ndjson`);
      const fd = io.openSync(file, 'a', 0o600);
      try {
        io.fchmodSync(fd, 0o600);
        if (io.fstatSync(fd).size >= capBytes) {
          let marker;
          try { marker = io.openSync(join(dir, `${day}.cap`), 'wx', 0o600); }
          catch (error) { if (error.code !== 'EEXIST') return; }
          if (marker !== undefined) {
            try { io.writeSync(fd, JSON.stringify(safeLine({ component: 'logger', kind: 'error', name: 'log.cap', error: { tag: 'log_cap' } }, date)) + '\n'); }
            finally { io.closeSync(marker); }
          }
          if (line.kind !== 'error') return;
        }
        io.writeSync(fd, JSON.stringify(line) + '\n');
      } finally { io.closeSync(fd); }
    } catch { /* Logging must never affect a browser operation. */ }
  }
  write.close = () => { if (timer) cancel(timer); timer = undefined; };
  return write;
}
export const log = createToolLogger();
const heldFailures = new AsyncLocalStorage();
export function emit(component, name, fields = {}) {
  try {
    const context = logContext.getStore();
    if (fields.ok === false) {
      const props = { ...fields.props };
      props.errorClass ||= props.cdpFailure || 'other';
      props.step ||= props.cdpStep || (name === 'cdp.connect' ? 'ws_open' : name === 'cdp.command' ? 'command'
        : name === 'inventory.read' ? 'read_inventory' : name === 'tool.call' ? context?.tool : name) || 'tool.call';
      if (props.errorClass === 'other') { props.errorName ??= null; props.errorCode ??= null; }
      fields = { ...fields, props };
    }
    if (fields.ok === false && (name === 'tool.call' || fields.props?.cdpFailure === 'timeout' || fields.props?.errorClass === 'apple_event_timeout' || fields.error?.tag === 'osascript_timeout')) {
      fields = { ...fields, props: { ...fields.props, screenLocked: fields.props?.screenLocked ?? screenLocked() } };
    }
    const phases = context?.windowPhases;
    if (name === 'cdp.version_fetch') phases?.versionFetch?.(fields.durationMs, fields.ok === true, fields.props?.cdpFailure);
    if (fields.ok === false && name !== 'tool.call' && context?.windowStart) {
      // Failure lines inside a phased call carry the call's starting conditions.
      const tab = phases?.tabRefValue?.();
      fields = { ...fields, props: { screenLockedAtStart: context.windowStart.screenLocked ?? null,
        ...(tab && fields.props?.tabSeen === undefined ? tab : {}), ...fields.props } };
    }
    const line = { component, name, kind: fields.ok === false ? 'error' : 'event', ...fields,
      ids: { ...writerIds, ...context?.sessionIds, ...ownerIds(ownerContext.getStore()), callId: context?.callId, ...context?.ids, ...Object.fromEntries(Object.entries(fields.ids || {}).filter(([, value]) => value !== undefined)) }, props: { host: context?.host, tool: context?.tool, profile: context?.profile, profileSource: context?.profileSource, ...fields.props } };
    const write = context?.write || log, hold = heldFailures.getStore();
    // Freeze what write() would read later: the time and the error's tag (the
    // caller may still amend the Error object, e.g. to step tab_lookup).
    if (hold && line.ok === false && hold.accept(line)) hold.lines.push({ write, line: { ...line, heldAt: new Date(),
      ...(line.error ? { error: { tag: tags.has(line.error.tag) ? line.error.tag : errorTag(line.error) } } : {}) } });
    else write(line);
  } catch { /* Includes injected sinks and malformed instrumentation fields. */ }
}
// A step its caller retries can fail on the way to succeeding. Hold the failure
// lines it accepts until the step settles: the caller drops them for one recovered
// event, or flushes them unchanged (ids and props as emitted) when it really failed.
export function createFailureHold(accept) {
  const lines = [];
  return {
    get lines() { return lines.map(entry => entry.line); },
    run: fn => heldFailures.run({ accept, lines }, fn),
    drop() { return lines.splice(0).length; },
    flush() { for (const { write, line } of lines.splice(0)) try { write(line); } catch { /* Logging only. */ } }
  };
}
// Host only and a match flag: the requested and final URLs can carry tokens.
export function recordNavigationOutcome(requestedUrl, finalUrl) {
  try {
    const context = logContext.getStore();
    if (!context || typeof finalUrl !== 'string') return;
    context.navigationOutcome = { finalHost: safeHost(finalUrl), urlMatchesRequested: normalizeTabUrl(finalUrl) === normalizeTabUrl(requestedUrl) };
  } catch { /* Logging only. */ }
}
export function recordCdpCancel(step, reason) {
  try { logContext.getStore()?.windowPhases?.cdpCancel?.(step, cancelCause(reason)); } catch { /* Logging only. */ }
}
export function setLogTabRef(value) {
  try { logContext.getStore()?.windowPhases?.tabRef?.(value); } catch { /* Logging only. */ }
}
export function startWindowPhase(name) { return logContext.getStore()?.windowPhases?.start(name) || (() => {}); }
export function countWindowPoll() { logContext.getStore()?.windowPhases?.poll(); }
export function countWindowInventoryRead() { logContext.getStore()?.windowPhases?.inventoryRead?.(); }
export function markWindowSweepChanged() { logContext.getStore()?.windowPhases?.sweepChanged?.(); }
export function recordFocusGuardRead(read, ms, source) { logContext.getStore()?.windowPhases?.focusGuardRead?.(read, ms, source); }
export function markFocusGuardSkipped(reason) { logContext.getStore()?.windowPhases?.focusGuardSkipped?.(reason); }
export function windowPhase(name, fn) {
  return runPhase(logContext.getStore()?.windowPhases, name, fn);
}
export function startEvaluatePhase(name) { return logContext.getStore()?.evaluatePhases?.start(name) || (() => {}); }
export function evaluatePhase(name, fn) {
  return runPhase(logContext.getStore()?.evaluatePhases, name, fn);
}
export function recordEvaluateInventoryReuse(reason, inventoryAgeMs) {
  const context = logContext.getStore();
  if (!context?.evaluatePhases) return;
  // Retries belong to one tool call. Once any attempt needs native inventory,
  // retain its first fresh reason rather than counting a later reuse as a hit.
  if (context.inventoryReuse && context.inventoryReuse.inventoryReuse !== 'reused') return;
  context.inventoryReuse = { inventoryReuse: reason, ...(reason === 'reused' ? { inventoryAgeMs } : {}) };
}
export function recordEvaluateResult(result) {
  const context = logContext.getStore();
  if (context?.evaluatePhases) {
    try { context.resultBytes = Buffer.byteLength(JSON.stringify(result)); } catch {}
  }
}
function runPhase(phases, name, fn) {
  if (!phases) return fn();
  const end = phases.start(name);
  try {
    const result = fn();
    if (result && typeof result.then === 'function') return Promise.resolve(result).finally(end);
    end(); return result;
  } catch (error) { end(); throw error; }
}
export function setLogTarget(target) {
  const context = logContext.getStore();
  if (context) { context.ids = { ...context.ids, targetId: target.targetId }; context.host = safeHost(target.url); }
}
export function setLogProfile(profile, source = 'native') {
  try { const context = logContext.getStore(); if (context && typeof profile === 'string' && profile) { context.profile = profile; context.profileSource = source; } } catch {}
}
export function errorProps(error) {
  const context = logContext.getStore();
  const cause = error?.cause || error;
  const raw = (!error?.errorClass || error.errorClass === 'other') && (!error?.cdpFailure || error.cdpFailure === 'other')
    ? { errorName: cause?.name ?? null, errorCode: cause?.code ?? null } : {};
  return { ...raw, ...(error?.cause ? { causeErrorClass: error.cause.errorClass || error.cause.cdpFailure || cdpFailure(error.cause) } : {}), ...Object.fromEntries(['livenessProbe', 'scriptDispatched', 'cdpStep', 'cdpFailure', 'portListening', 'appleScriptInFlightMachine', 'appleScriptStallActive', 'screenLocked'].filter(key => error?.[key] !== undefined).map(key => [key, error[key]])), cdpMethod: error?.cdpMethod, timeoutMs: error?.timeoutMs, lastSuccessAgeMs: error?.lastSuccessAgeMs, ...failureMetadata(error, { tag: errorTag(error), tabId: context?.args?.tabId || error?.tabId, history: context?.tabHistory }) };
}
function toolErrorProps(error) {
  const props = errorProps(error);
  return { ...props, causeErrorClass: props.causeErrorClass || props.cdpFailure || props.errorClass || 'other' };
}
// A focus that ran but did not take still returns normally, so its outcome is
// logged: flags and the front app's bundle id, never its name, a title or the warning.
function focusOutcome(value) {
  if (!value || typeof value !== 'object') return {};
  const bundleId = value.frontmostApp?.bundleId;
  return { ...Object.fromEntries(FOCUS_OUTCOMES.filter(key => typeof value[key] === 'boolean').map(key => [key, value[key]])),
    frontmostBundleId: typeof bundleId === 'string' && bundleId ? bundleId : null };
}
export async function observed(component, name, fn, fields = {}) {
  const started = performance.now();
  try { const value = await fn(); emit(component, name, { kind: 'perf', ...fields,
    ...(name === 'inventory.read' ? { props: { ...fields.props, ...inventoryFallbackMetadata(value) } } : {}),
    ...(name === 'tab.focus' ? { props: { ...fields.props, ...focusOutcome(value) } } : {}),
    // null: the close succeeded, but Dia never said whether it still lists the window.
    ...(name === 'window.close' && value?.confirmedAbsent !== undefined ? { props: { ...fields.props, confirmedAbsent: value.confirmedAbsent } } : {}),
    ...(name === 'profile.lookup' ? { props: { ...fields.props, hit: true } } : {}), durationMs: performance.now() - started, ok: true }); return value; }
  catch (error) { emit(component, name, { ...fields, props: { ...fields.props, ...errorProps(error),
    ...(name === 'inventory.read' ? { ...inventoryFallbackMetadata(error), ...automationProcessMetadata(error) } : {}),
    ...(name === 'profile.lookup' ? { hit: false } : {}) }, durationMs: performance.now() - started, ok: false, error: { tag: errorTag(error) } }); throw error; }
}
export function recordDownloadNavigation(fields) {
  const context = logContext.getStore();
  if (context?.downloadNavigations) context.downloadNavigations.push(fields);
  else emit('tabs', 'tab.navigate', fields);
}
function finishDownloadNavigations(context, ok) {
  for (const fields of context.downloadNavigations.splice(0)) {
    const tab = context.creations?.find(resource => resource.kind === 'tab' && resource.identity.targetId === fields.ids.targetId);
    const closed = tab?.status === 'closed' || context.creations?.some(resource => resource.kind === 'agent window' && resource.identity.windowId === tab?.identity.windowId && resource.status === 'closed');
    context.downloadOutcome = { downloadStarted: fields.props.downloadStarted, fileExtension: fields.props.fileExtension,
      resultToCaller: ok ? 'ok' : 'error', tabClosedAfter: Boolean(closed) };
    emit('tabs', 'tab.navigate', { ...fields, props: { ...fields.props, ...context.downloadOutcome } });
  }
}
export function instrumentTools(server, { write = log, beforeCall = () => {}, afterCall = () => {}, resolveProfile = () => null, scriptActivity = () => ({}), owner, runTool = fn => fn() } = {}) {
  const identity = (name, args) => {
    if (typeof args?.profileName === 'string' && args.profileName) return { profile: args.profileName, profileSource: 'argument' };
    try { const resolved = resolveProfile(name, args); if (resolved?.profile) return resolved; } catch { /* Logging cannot fail a tool. */ }
    return { profile: null, profileSource: ['dia_profiles', 'dia_windows', 'dia_cdp'].includes(name) ? 'global' : 'unresolved' };
  };
  return { tool(name, description, schema, handler) {
    return server.tool(name, description, schema, (args, ...rest) => ownerContext.run(owner, () => logContext.run({ sessionIds: ownerIds(owner), signal: rest[0]?.signal, write, callId: randomUUID(), tool: name, args, downloadNavigations: [], ...identity(name, args) }, async () => {
      const started = performance.now(), context = logContext.getStore();
      let telemetry = {};
      try { telemetry = toolTelemetry(name, args); } catch { /* Metadata must not affect tools. */ }
      let ok = false;
      context.windowPhases = createWindowPhases(name);
      context.evaluatePhases = name === 'dia_evaluate' ? createEvaluatePhases() : null;
      const callPhases = context.windowPhases || context.evaluatePhases;
      const endDiagnostics = startWindowPhase('callDiagnostics');
      if (callPhases) {
        let inFlightMachine = null;
        try { inFlightMachine = scriptActivity().appleScriptInFlightMachine ?? null; } catch {}
        context.windowStart = { inFlightMachine, screenLocked: screenLocked() };
      }
      const phases = () => callPhases ? { ...context.windowStart, ...callPhases.snapshot(),
        ...(context.evaluatePhases ? { awaitPromise: args?.awaitPromise !== false, resultBytes: context.resultBytes, inventoryReuse: 'fresh', ...context.inventoryReuse } : {}) } : {};
      try { beforeCall(); } catch { /* Activity metadata must not affect tools. */ }
      endDiagnostics();
      try {
        const result = await runTool(() => handler(args, ...rest), rest[0]?.signal);
        ok = !result?.isError;
        finishDownloadNavigations(context, ok);
        if (!context.profile) Object.assign(context, identity(name, args));
        const phaseProps = phases();
        emit('mcp', 'tool.call', { kind: ok ? 'perf' : 'error', durationMs: performance.now() - started, ok,
          ids: { tabId: args?.tabId, targetId: args?.targetId, windowId: args?.windowId }, props: { deadlineHit: Boolean(context.deadlineHit),
            ...(!ok ? toolErrorProps(context.error) : context.downloadOutcome ? { errorClass: 'download_navigation', step: 'navigate' } : {}), ...context.downloadOutcome, ...context.navigationOutcome, ...phaseProps, ...telemetry },
          ...(ok ? {} : { error: { tag: errorTag(context.error) } }) });
        return result;
      } catch (error) {
        finishDownloadNavigations(context, false);
        if (!context.profile) Object.assign(context, identity(name, args));
        const phaseProps = phases();
        emit('mcp', 'tool.call', { ok: false, durationMs: performance.now() - started,
          ids: { tabId: args?.tabId, targetId: args?.targetId, windowId: args?.windowId },
          props: { deadlineHit: Boolean(context.deadlineHit), ...toolErrorProps(error), ...context.downloadOutcome, ...context.navigationOutcome, ...phaseProps, ...telemetry }, error: { tag: errorTag(error) } }); throw error;
      } finally { try { afterCall({ tool: name, ok, ...telemetry }); } catch {} }
    })));
  } };
}
