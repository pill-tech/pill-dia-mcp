import { normalizeTabUrl } from "./tab-url.js";
import { emit, safeHost } from "./toollog.js";
import { throwIfCancelled, withinCall } from "./inventory-context.js";
import { currentOwner } from "./session-owner.js";

export const BROWSER_INITIATED = new Set(["typed", "generated", "auto_bookmark", "keyword", "keyword_generated"]);
export const navIntents = new Map();
const sessionNavIntents = new Map();
// Closing contexts copy the owner, so object identity cannot identify its intents.
const ownerKey = owner => JSON.stringify([owner.pid, owner.daemonStartedAt, owner.sessionId]);

function ownerNavigationIntents(create = false) {
  const owner = currentOwner();
  if (!owner.sessionId) return navIntents;
  const key = ownerKey(owner);
  if (create && !sessionNavIntents.has(key)) sessionNavIntents.set(key, new Map());
  return sessionNavIntents.get(key);
}

export function clearOwnerNavigationIntents(owner = currentOwner()) {
  if (owner.sessionId) sessionNavIntents.delete(ownerKey(owner));
}

export function recordNavigationIntent(targetId, url) {
  const byTarget = ownerNavigationIntents(true);
  const intents = byTarget.get(targetId) || [];
  intents.push({ url: normalizeTabUrl(url), at: Date.now() });
  if (intents.length > 8) intents.shift();
  byTarget.delete(targetId);
  byTarget.set(targetId, intents);
  if (byTarget.size > 200) byTarget.delete(byTarget.keys().next().value);
}

function consumeIntent(entry, intents) {
  const index = intents.findIndex(intent => intent.url === normalizeTabUrl(entry.userTypedURL || entry.url));
  if (index < 0) return false;
  intents.splice(index, 1);
  return true;
}

export function classifyNavigation(history, state, intents = []) {
  const { entries, currentIndex: index } = history;
  const current = entries?.[index];
  if (!current || !Number.isInteger(current.id)) throw new Error("No current navigation entry");
  // Remember forward entries too: returning to one is history traversal, even
  // when its id is larger than the entry we most recently observed.
  const newState = { entryId: current.id, index, entryIds: entries.map(entry => entry.id) };
  if (!state) {
    // The first baseline accepts the completed creation flow, including redirects
    // that replaced its typed root. None of its intents may excuse a later entry.
    intents.length = 0;
    return { state: newState, change: null, coverage: "baseline" };
  }
  if (current.id === state.entryId) return { state: newState, change: null, coverage: "known" };
  const change = {
    from: entries.find(entry => entry.id === state.entryId)?.url,
    to: current.url, entryId: current.id, transitionType: current.transitionType
  };
  if (current.id < state.entryId || state.entryIds?.includes(current.id)) {
    return { state: newState, change: { kind: "history", ...change }, coverage: "known" };
  }
  let outside;
  for (const entry of entries.slice(0, index + 1)) {
    if (entry.id <= state.entryId || state.entryIds?.includes(entry.id) || !BROWSER_INITIATED.has(entry.transitionType)) continue;
    if (!consumeIntent(entry, intents)) outside = entry;
  }
  return { state: newState, change: { kind: outside ? "outside" : "page", ...change,
    ...(outside ? { transitionType: outside.transitionType } : {}) }, coverage: "known" };
}

// Resolve lazily so cdp.js can record intents without a module cycle.
const readHistory = async target => (await import("./cdp.js")).callTarget(target, "Page.getNavigationHistory", {}, undefined, { reuseSession: true });

export async function checkTargetNavigation(target, binding, read = readHistory) {
  let result, history;
  try {
    history = await withinCall(read(target));
    throwIfCancelled();
    result = classifyNavigation(history, binding.pendingNavigation?.state || binding.nav, ownerNavigationIntents()?.get(target.targetId));
  } catch (_) {
    throwIfCancelled();
    // An unknown read must not authorize a stale acknowledgement.
    binding.navigationCoverage = "unknown";
    return { coverage: "unknown" };
  }
  binding.navigationCoverage = result.coverage;
  if (binding.pendingNavigation) {
    const previous = binding.pendingNavigation;
    result.change = { ...previous.change, to: history.entries[history.currentIndex].url,
      entryId: result.state.entryId,
      ...(result.change?.kind === "outside" ? { transitionType: result.change.transitionType } : {}) };
  }
  if (result.change?.kind === "outside") {
    if (binding.pendingNavigation?.change.entryId !== result.change.entryId) {
      emit("tabs", "tab.navigated_outside_session", { ok: true,
        ids: { targetId: target.targetId, tabId: binding.tabId }, props: {
          fromHost: safeHost(result.change.from), toHost: safeHost(result.change.to),
          transitionType: result.change.transitionType, entryId: result.change.entryId
        } });
    }
    // Keep a separate observation cursor so repeated reads don't consume the
    // same own-navigation intent twice while the acknowledgement is pending.
    binding.pendingNavigation = result;
  } else {
    binding.nav = result.state;
  }
  // The stored cursor stays URL-free; only this caller sees where the tab is.
  return { ...result, currentUrl: history.entries[history.currentIndex].url };
}

// True when this call accepted a pending outside navigation, false when the caller
// named the entry the tab is on and nothing was pending.
export function acknowledge(binding, entryId) {
  const pending = binding.pendingNavigation;
  const currentId = binding.navigationCoverage === "unknown" ? undefined : pending?.state.entryId ?? binding.nav?.entryId;
  if (currentId === undefined || entryId !== currentId) {
    throw new Error(`acknowledgeNavigation ${entryId} doesn't match the current entry ${currentId ?? "unknown"}; read the page again`);
  }
  if (!pending) return false;
  binding.nav = pending.state;
  delete binding.pendingNavigation;
  emit("tabs", "tab.navigation_acknowledged", { ok: true,
    ids: { targetId: binding.targetId, tabId: binding.tabId }, props: { entryId } });
  return true;
}
