import { SCRIPT_ERROR_CLASSES, SCRIPT_STEPS } from './osascript-metadata.js';

export const NAVIGATION_CLASSES = new Set(['net_dns', 'net_connection', 'net_certificate', 'net_timeout', 'net_aborted', 'invalid_url', 'net_other', 'download_navigation', 'target_closed', 'navigation_failed']);
export const TAB_CLASSES = new Set(['unknown_tab_id', 'stale_tab_id', 'target_closed', 'tab_replaced', 'target_not_found']);
export const ERROR_CLASSES = new Set([...SCRIPT_ERROR_CLASSES, ...NAVIGATION_CLASSES, ...TAB_CLASSES]);
export const ERROR_STEPS = new Set([...SCRIPT_STEPS, 'navigate', 'wait_load', 'tab_lookup']);
export const TAB_AGE_BUCKETS = new Set(['never_seen', 'lt_1m', '1m_1h', '1h_1d', 'ge_1d']);
export const tabAgeBucket = age => age < 60_000 ? 'lt_1m' : age < 3_600_000 ? '1m_1h' : age < 86_400_000 ? '1h_1d' : 'ge_1d';
// dia_tab_create's target is an agent window, not a known tab id: its registry
// age stands in for how long-lived the tab's renderer may be. User windows stay unknown.
export function agentWindowAge(entry, now = Date.now()) {
  const created = Date.parse(entry?.createdAt);
  return Number.isFinite(created) ? { tabSeen: true, tabAgeBucket: tabAgeBucket(Math.max(0, now - created)), tabAgeSource: 'agent_window' } : undefined;
}

export function navigationMetadata(error, step = 'navigate', result = {}) {
  const message = String(error?.message || '');
  const code = /\bnet::(ERR_[A-Z_]+)\b/.exec(message)?.[1];
  const errorClass = result.isDownload === true ? 'download_navigation'
    : /target.*closed|session.*closed|not attached to an active page/i.test(message) ? 'target_closed'
    : code === 'ERR_NAME_NOT_RESOLVED' || code === 'ERR_NAME_RESOLUTION_FAILED' ? 'net_dns'
    : code?.startsWith('ERR_CERT_') || code?.startsWith('ERR_SSL_') ? 'net_certificate'
    : code === 'ERR_TIMED_OUT' || code === 'ERR_CONNECTION_TIMED_OUT' ? 'net_timeout'
    : code === 'ERR_ABORTED' ? 'net_aborted'
    : code === 'ERR_INVALID_URL' || /cannot navigate to invalid URL/i.test(message) ? 'invalid_url'
    : code?.startsWith('ERR_CONNECTION_') || code === 'ERR_INTERNET_DISCONNECTED' || code === 'ERR_ADDRESS_UNREACHABLE' ? 'net_connection'
    : code ? 'net_other' : 'navigation_failed';
  return { errorClass, step: step === 'wait_load' ? 'wait_load' : 'navigate' };
}

export function tabLookupError(message, errorClass = 'target_not_found', tabId) {
  return Object.assign(new Error(message), { errorClass, step: 'tab_lookup', ...(tabId ? { tabId } : {}) });
}

// Keep only identity and first-seen time for this process, including after bindings
// are pruned. A closed tab must remain distinguishable from an invented id.
export function createTabHistory({ now = Date.now } = {}) {
  const seen = new Map();
  // tabId -> the binding it had when its CDP target closed. Its page is gone, so a
  // later lookup must not match the tab to another page by URL.
  const closed = new Map();
  function record(tabId) {
    if (typeof tabId === 'string' && tabId && !seen.has(tabId)) seen.set(tabId, { at: now() });
  }
  return {
    record,
    inventory(inventory) {
      for (const window of inventory) for (const profile of window.profiles) for (const tab of profile.tabs) record(tab.id);
    },
    invalidate(tabId, errorClass) {
      record(tabId);
      const entry = seen.get(tabId);
      if (entry && TAB_CLASSES.has(errorClass)) entry.errorClass = errorClass;
    },
    close(tabId, { profileName, targetId }) { closed.set(tabId, { profileName, targetId }); },
    closedBinding(tabId) { return closed.get(tabId); },
    closedTab(profileName, targetId) {
      return targetId ? [...closed].find(([, binding]) => binding.profileName === profileName && binding.targetId === targetId)?.[0] : undefined;
    },
    failureClass(tabId) { return seen.get(tabId)?.errorClass; },
    details(tabId) {
      const entry = seen.get(tabId);
      if (!entry) return { tabSeen: false, tabAgeBucket: 'never_seen', errorClass: 'unknown_tab_id' };
      const age = Math.max(0, now() - entry.at);
      return { tabSeen: true, tabAgeBucket: tabAgeBucket(age), errorClass: entry.errorClass || 'stale_tab_id' };
    }
  };
}

export function failureMetadata(error, { tag, tabId, history } = {}) {
  const props = Object.fromEntries(['errorClass', 'errorNumber', 'step', 'windowCount', 'tabCount', 'exitCode', 'signal'].filter(key => error?.[key] !== undefined).map(key => [key, error[key]]));
  if (tag === 'navigation_error' && !NAVIGATION_CLASSES.has(props.errorClass) && !SCRIPT_ERROR_CLASSES.has(props.errorClass)) Object.assign(props, navigationMetadata(error));
  if (tag === 'tab_not_found') {
    const details = tabId && history ? history.details(tabId) : null;
    if (details) Object.assign(props, { tabSeen: details.tabSeen, tabAgeBucket: details.tabAgeBucket });
    if (!TAB_CLASSES.has(props.errorClass) || props.errorClass === 'unknown_tab_id') props.errorClass = details?.errorClass || 'unknown_tab_id';
    if (!ERROR_STEPS.has(props.step) || props.step === 'other') props.step = 'tab_lookup';
  }
  return props;
}
