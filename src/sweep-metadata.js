import { CDP_UNREACHABLE, cdpErrorTag } from './cdp-metadata.js';
import { scriptFailureMetadata } from './osascript-metadata.js';

export const SWEEP_FAILURE_CLASSES = new Set(['apple_event_timeout', 'automation_denied', 'cdp_cancelled', 'cdp_timeout', 'cdp_unreachable', 'close_failed', 'inventory_unavailable', 'lock_held', 'sweep_stopped', 'unexpected']);
// These failures belong to the bridge process (its own shutdown, or macOS refusing
// its Automation context), not to Dia. They must never set the machine-wide cooldown.
export const PROCESS_LOCAL_SWEEP_FAILURES = new Set(['automation_denied', 'sweep_stopped']);
export const SWEEP_STOPPED = 'SWEEP_STOPPED';
const automationDenied = (error, scriptClass) => scriptClass === 'permission_denied' || error?.fallbackReason === 'automation_denied'
  || [error?.nativeCode, error?.errorNumber].some(code => code === -1743 || code === -10004);
export const SWEEP_STEPS = new Set(['acquire_lock', 'read_schedule', 'read_inventory', 'confirm_inventory', 'read_registry', 'expire_pending',
  'classify_windows', 'sweep_windows', 'read_targets', 'get_target_window', 'close_window', 'close_target', 'assert_leader',
  'register_window', 'retain_window', 'unregister_window', 'unregister_pending', 'idle_freeze', 'resource_sample', 'write_schedule', 'release_lock', 'unexpected']);
const codes = new Set(['EACCES', 'EPERM', 'ENOENT', 'EIO', 'ENOSPC', 'EROFS', 'EISDIR', 'ENOTDIR', 'EMFILE', 'ENFILE', 'ELOCKED', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT',
  'ENOTFOUND', 'EPIPE', 'ABORT_ERR', 'APPLE_EVENT_TIMEOUT', 'LEADERSHIP_EXPIRED', 'LOCK_UNAVAILABLE', 'RESOURCE_SAMPLE_FAILED', 'INVENTORY_STALE', 'INVENTORY_UNAVAILABLE', 'SWEEP_STOPPED', 'AUTOMATION_DENIED']);
export const isSweepErrorCode = value => typeof value === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(value);

export function sweepFailureMetadata(error, step) {
  let failedStep = SWEEP_STEPS.has(step) ? step : 'unexpected';
  const message = typeof error?.message === 'string' ? error.message : '';
  if (message === 'Seed target was not closed') failedStep = 'close_target';
  const scriptClass = scriptFailureMetadata(error).errorClass;
  let failureClass;
  if (error?.code === SWEEP_STOPPED) failureClass = 'sweep_stopped';
  else if (automationDenied(error, scriptClass)) failureClass = 'automation_denied';
  else if (scriptClass === 'apple_event_timeout' || /osascript.*timed out/i.test(message)) failureClass = 'apple_event_timeout';
  else if (error?.code === 'ELOCKED' || /Sweep leadership expired|Sweep lock helper failed|Window lock helper timed out/.test(message)) failureClass = 'lock_held';
  else if (cdpErrorTag(error)) failureClass = cdpErrorTag(error);
  else if (['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ENOTFOUND'].includes(error?.code) || CDP_UNREACHABLE.test(message)) failureClass = 'cdp_unreachable';
  else if (['read_inventory', 'confirm_inventory'].includes(failedStep)) failureClass = 'inventory_unavailable';
  else if (['close_window', 'close_target'].includes(failedStep)) failureClass = 'close_failed';
  else if (['read_targets', 'get_target_window'].includes(failedStep)) failureClass = 'cdp_unreachable';
  else failureClass = 'unexpected';
  let errorCode = failureClass === 'automation_denied' ? 'AUTOMATION_DENIED' : codes.has(error?.code) ? error.code : null;
  if (!errorCode && scriptClass !== 'other') errorCode = scriptClass.toUpperCase();
  if (!errorCode && failureClass === 'apple_event_timeout') errorCode = 'APPLE_EVENT_TIMEOUT';
  if (!errorCode && failureClass === 'lock_held') errorCode = message === 'Sweep leadership expired' ? 'LEADERSHIP_EXPIRED' : 'LOCK_UNAVAILABLE';
  if (!errorCode) {
    // Constructor identity comes from local code, never exception prose or its
    // writable `name`/`code` fields, which may contain native/page values.
    const constructorName = error instanceof Error ? Object.getPrototypeOf(error)?.constructor?.name : 'NonError';
    errorCode = isSweepErrorCode(constructorName) ? constructorName : 'Error';
  }
  return { failureClass, failedStep, errorCode };
}

// acquire_lock failures (#81). sweep_stopped: this bridge's own shutdown aborted the
// acquire; fs_error: the filesystem or process spawn threw (causeCode keeps the raw
// errno); lock_held_live / lock_stale: the sweep.lock holder seen at failure is a
// live pid within the TTL, or a dead pid / expired lock; other: none of these.
export const LOCK_CAUSE_CLASSES = new Set(['sweep_stopped', 'fs_error', 'lock_held_live', 'lock_stale', 'other']);
export const LOCK_STAGES = new Set(['guard', 'check', 'write']);
export const LOCK_TTL_MS = 120_000;
const causeCodeOf = error => typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(error.code) ? error.code : null;
export function acquireLockCause(error, { holder, alive, now, stage } = {}) {
  const causeCode = causeCodeOf(error);
  let holderPid = null, holderAlive = null, lockAgeMs = null;
  try {
    if (Number.isSafeInteger(holder?.pid) && holder.pid > 0) {
      holderPid = holder.pid;
      try { holderAlive = Boolean(alive(holder.pid)); } catch { holderAlive = null; }
    }
    if (Number.isFinite(holder?.startedAt) && Number.isFinite(now)) lockAgeMs = Math.max(0, now - holder.startedAt);
  } catch { /* Diagnostics must never replace the sweep failure. */ }
  const lockClass = causeCode === SWEEP_STOPPED ? 'sweep_stopped'
    : causeCode && causeCode !== 'ELOCKED' && /^E[A-Z0-9]+$/.test(causeCode) ? 'fs_error'
    : holderPid && holderAlive === true && lockAgeMs !== null && lockAgeMs <= LOCK_TTL_MS ? 'lock_held_live'
    : holderPid && (holderAlive === false || (lockAgeMs !== null && lockAgeMs > LOCK_TTL_MS)) ? 'lock_stale'
    : 'other';
  return { class: lockClass, causeCode, stage: LOCK_STAGES.has(stage) ? stage : null, holderPid, holderAlive, lockAgeMs };
}
export function safeLockCause(input) {
  if (!input || typeof input !== 'object' || !LOCK_CAUSE_CLASSES.has(input.class)) return undefined;
  return { class: input.class,
    causeCode: typeof input.causeCode === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(input.causeCode) ? input.causeCode : null,
    stage: LOCK_STAGES.has(input.stage) ? input.stage : null,
    holderPid: Number.isSafeInteger(input.holderPid) && input.holderPid > 0 ? input.holderPid : null,
    holderAlive: typeof input.holderAlive === 'boolean' ? input.holderAlive : null,
    lockAgeMs: Number.isFinite(input.lockAgeMs) && input.lockAgeMs >= 0 ? input.lockAgeMs : null };
}
