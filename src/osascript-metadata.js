export const SCRIPT_STEPS = new Set(['other', 'bulk_read', 'inventory_walk', 'find_tab', 'find_window', 'find_profile', 'activate', 'refocus', 'close', 'execute', 'create_seed', 'create_window', 'poll_window_list', 'read_active_profile', 'read_frontmost_app']);
export const SCRIPT_ERROR_CLASSES = new Set(['app_not_running', 'no_such_window', 'apple_event_timeout', 'script_syntax', 'permission_denied', 'other']);
export const SCRIPT_CALLERS = new Set(['tool', 'startup_sweep', 'periodic_sweep', 'resource_sample', 'freeze_tick', 'other']);
const errorClasses = new Map([
  [-600, 'app_not_running'], [-609, 'app_not_running'],
  [-1728, 'no_such_window'], [-1719, 'no_such_window'],
  [-1712, 'apple_event_timeout'],
  [-2700, 'other'],
  [-2740, 'script_syntax'], [-2741, 'script_syntax'], [-2752, 'script_syntax'], [-2753, 'script_syntax'], [-2760, 'script_syntax'],
  [-1743, 'permission_denied'], [-10004, 'permission_denied']
]);
export const isScriptErrorNumber = value => errorClasses.has(value);
export const SCRIPT_STEP_MARKER = 'DIA_SCRIPT_STEP:';
export const JXA_STEP = `function scriptStep(step) { console.log(${JSON.stringify(SCRIPT_STEP_MARKER)} + step); }`;
export const FALLBACK_REASONS = new Set(['identity_changed', 'unsupported_shape', 'native_timeout', 'native_error', 'automation_denied']);
export const BULK_METADATA_MARKER = 'DIA_BULK_METADATA:';
export const isNativeCode = value => Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
export function inventoryFallbackMetadata(value) {
  return { fallbackReason: value?.nativeCode === -1743 ? 'automation_denied' : FALLBACK_REASONS.has(value?.fallbackReason) ? value.fallbackReason : null,
    bulkRetried: value?.bulkRetried === true, nativeCode: isNativeCode(value?.nativeCode) ? value.nativeCode : null,
    bulkFirstMs: Number.isInteger(value?.bulkFirstMs) && value.bulkFirstMs >= 0 && value.bulkFirstMs <= 2147483647 ? value.bulkFirstMs : null,
    bulkRetrySkipped: value?.bulkRetrySkipped === true };
}

// exec_timeout: the timeoutMs deadline (or execFile's own timeout) ended the call.
// backstop: never emitted; reports derive it for lines written before killPath existed.
// abort: the caller's AbortSignal cancelled it.
export const KILL_PATHS = new Set(['exec_timeout', 'backstop', 'abort']);
const int32 = value => Number.isSafeInteger(value) && value >= -2147483648 && value <= 2147483647;
export function killMetadata(value) {
  return { killPath: KILL_PATHS.has(value?.killPath) ? value.killPath : null,
    killLagMs: int32(value?.killLagMs) ? value.killLagMs : null };
}
export const safePostKillMs = value => int32(value) && value >= 0 ? value : null;
// Whole ms past the deadline, from monotonic (performance.now) readings. Node can
// fire a timer up to ~1 ms before a fractional deadline, so the raw difference may
// dip just below zero; such a call was not late, so it clamps to 0.
// Both readings must come from performance.now(); never pass a Date.now() value.
export function deadlineLagMs(dispatchedMono, settledMono, timeoutMs) {
  if (![dispatchedMono, settledMono, timeoutMs].every(Number.isFinite)) return null;
  return Math.max(0, Math.round(settledMono - (dispatchedMono + timeoutMs)));
}

export function scriptFailureMetadata(error, step, timedOut = false) {
  // osascript ends its diagnostic with a parenthesized error number. Never retain
  // diagnostic prose, including numbers embedded in a script or page value.
  const number = typeof error?.stderr === 'string' ? Number(/\((-\d+)\)\s*$/.exec(error.stderr)?.[1]) : NaN;
  const errorNumber = isScriptErrorNumber(error?.errorNumber) ? error.errorNumber : isScriptErrorNumber(number) ? number : null;
  const errorClass = SCRIPT_ERROR_CLASSES.has(error?.errorClass) ? error.errorClass
    : errorNumber === -2700 && /\bSyntaxError\b|\bsyntax error\b/i.test(error.stderr) ? 'script_syntax'
    : errorClasses.get(errorNumber) || 'other';
  return {
    exitCode: Number.isInteger(error?.code) ? error.code : Number.isInteger(error?.exitCode) ? error.exitCode : null,
    signal: ['SIGKILL', 'SIGTERM', 'SIGABRT', 'SIGSEGV', 'SIGINT'].includes(error?.signal) ? error.signal : null,
    errorNumber,
    errorClass: timedOut ? 'apple_event_timeout' : errorClass,
    step: SCRIPT_STEPS.has(step) ? step : 'other'
  };
}

export function wrappedScriptMetadata(error, step) {
  // A cancelled call rethrows its abort reason, which may be a primitive or null.
  const object = error !== null && typeof error === 'object';
  return { ...scriptFailureMetadata(error, error?.step || step),
    ...automationProcessMetadata(error),
    ...(object && Object.hasOwn(error, 'fallbackReason') ? inventoryFallbackMetadata(error) : {}),
    ...(object ? Object.fromEntries(['windowCount', 'tabCount'].filter(key => key in error).map(key => [key, error[key]])) : {}),
    ...(Number.isFinite(error?.osascriptRejectedAt) ? { osascriptRejectedAt: error.osascriptRejectedAt } : {}) };
}

export function automationProcessMetadata(value) {
  if (value?.nativeCode !== -1743 && value?.errorNumber !== -1743) return {};
  return { ...(Number.isSafeInteger(value.ppid) && value.ppid > 0 ? { ppid: value.ppid } : {}),
    ...(typeof value.execPath === 'string' && value.execPath.startsWith('/') && value.execPath.length <= 1024 && !/[\x00-\x1f\x7f]/.test(value.execPath) ? { execPath: value.execPath } : {}) };
}

export function automationDeniedMessage(operation) {
  return `Unable to ${operation} through Dia scripting: macOS Automation permission was refused (-1743) for this process context. Allow the app that runs this MCP server under System Settings > Privacy & Security > Automation > Dia, then retry. Do not reset TCC or change Automation settings without the user's approval.`;
}

let lastInventoryCounts = { windowCount: null, tabCount: null };
export function recordInventoryCounts(inventory) {
  lastInventoryCounts = { windowCount: inventory.length,
    tabCount: inventory.reduce((count, window) => count + new Set(window.profiles.flatMap(profile => profile.tabs.map(tab => tab.id))).size, 0) };
}
export const inventoryCounts = () => ({ ...lastInventoryCounts });
