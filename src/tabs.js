import { checkTargetNavigation } from "./navguard.js";
import { navigationMetadata, failureMetadata } from './error-metadata.js';
import { observed, emit, windowPhase, startWindowPhase, createFailureHold, recordNavigationOutcome } from "./toollog.js";
import { trackCreation } from "./creation.js";
import { inventoryEpoch, markInventoryChanged, throwIfCancelled, withinCall } from "./inventory-context.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { closeDiaTab, createDiaTab } from "./dia.js";
import { getBrowserTargets, navigateTarget } from "./cdp.js";

// Only tabs created by this process have identity bindings. Never persist guesses
// about existing tabs; remove bindings when native inventory or CDP no longer agrees.
export const tabBindings = new Map();

export class TabNavigationError extends Error {
  constructor({ tabId, targetId, profileName, url, errorText }, options) {
    errorText = errorText.replace(/^Navigation failed:\s*/, "");
    const hint = errorText === "net::ERR_ABORTED" ? " this usually means the URL is a file download (Dia doesn't render it); open the page that links or embeds it instead, or fetch it with dia_evaluate from a tab on that site." : "";
    super(`Created Dia tab ${tabId} (target ${targetId}) in profile ${profileName}, but navigation failed: ${errorText}. The tab remains open; inspect it before retrying.${hint}`, options);
    this.name = "TabNavigationError";
    Object.assign(this, { tabId, targetId, profileName, url, errorText });
    Object.assign(this, navigationMetadata(options?.cause || new Error(errorText)), failureMetadata(options?.cause));
  }
}

export function pruneTabBindings(inventory, targets, bindings = tabBindings, history) {
  const nativeProfiles = new Map(inventory.flatMap(window => window.profiles.flatMap(profile => profile.tabs.map(tab => [tab.id, profile.name]))));
  for (const [tabId, binding] of bindings) {
    const target = targets.find(target => target.type === 'page' && target.targetId === binding.targetId);
    if (nativeProfiles.get(tabId) !== binding.profileName || !target || (target.browserContextId || 'default') !== binding.browserContextId) {
      history?.invalidate(tabId, !nativeProfiles.has(tabId) ? 'stale_tab_id' : nativeProfiles.get(tabId) !== binding.profileName || target ? 'tab_replaced' : 'target_closed');
      if (!target) history?.close(tabId, binding);
      bindings.delete(tabId);
    }
  }
}

export async function createMappedTab(profileName, url, {
  create = createDiaTab, targets = getBrowserTargets, navigate = navigateTarget,
  wait = delay, bindings = tabBindings, attempts = 20, close = closeDiaTab, windowId, checkNavigation = checkTargetNavigation, history, onNativeCreated,
  newWindow = false, now = Date.now
} = {}) {
  // Native and CDP IDs are unrelated. A unique blank seed gives exact identity,
  // even when the requested URL already exists in another tab or profile.
  const seed = `about:blank#dia-bridge-${randomUUID()}`;
  throwIfCancelled();
  const endProfile = startWindowPhase('profileTab');
  let created, createdEpoch, createdAt, target, browserContextId;
  try {
    const creation = trackCreation(() => observed("tabs", "tab.create", () => create(profileName, seed), { props: { profile: profileName }, ids: { windowId } }), {
      kind: "tab", identity: windowId ? { windowId } : {},
      identify: result => ({ tabId: result.tabId }),
      cleanup: async identity => { await observed("tabs", "tab.close", () => close(identity.tabId), { ids: { tabId: identity.tabId } }); bindings.delete(identity.tabId); }
    });
    created = await creation.result;
    // Dated here, not when the target resolves below: a native read that begins in
    // between already sees this tab, so its snapshot must not count as older.
    markInventoryChanged();
    createdEpoch = inventoryEpoch();
    createdAt = now();
    // The native create is the only step here that can bring Dia forward.
    onNativeCreated?.();
    history?.record(created.tabId);
    throwIfCancelled();
    for (let attempt = 0; attempt < attempts; attempt++) {
      const matches = (await withinCall(targets())).filter(candidate => candidate.type === "page" && candidate.url === seed);
      if (matches.length === 1) { target = matches[0]; break; }
      if (matches.length > 1) break;
      if (attempt + 1 < attempts) await withinCall(wait(100));
    }
    if (!target) throw new Error(`Created Dia tab ${created.tabId} in profile ${profileName}, but its CDP target did not become unique. The blank tab remains open; do not repeat tab creation blindly.`);
    Object.assign(creation.resource.identity, { targetId: target.targetId });
    browserContextId = target.browserContextId || "default";
    bindings.set(created.tabId, { profileName, targetId: target.targetId, browserContextId, windowId, tabId: created.tabId, createdEpoch, createdAt,
      // The window was made for this tab, so no snapshot older than the tab lists it.
      ...(newWindow ? { newWindow: true } : {}) });
  } finally { endProfile(); }
  let downloadStarted = false;
  try {
    throwIfCancelled();
    const result = await windowPhase('firstNavigate', () => withinCall(navigate(target, url)));
    throwIfCancelled();
    if (result.errorText) throw Object.assign(new Error(result.errorText), navigationMetadata(new Error(result.errorText), 'navigate', result));
    downloadStarted = result.downloadStarted === true;
    // Dia can expose the target before Page history is attached. Returning with
    // no baseline would let the next outside navigation become the baseline.
    let navigation, reads = 0;
    const endBaseline = startWindowPhase('navigationBaseline');
    // The first read after a cross-process navigation can hit the page socket
    // Dia just closed (target_closed) while the target lives on; the next read
    // reconnects. Only a baseline that never lands is a failure worth a line.
    const hold = createFailureHold(line => line.name === 'cdp.command' && line.props?.errorClass === 'target_closed');
    try {
      for (let attempt = 0; attempt < attempts; attempt++) {
        reads++;
        navigation = await hold.run(() => checkNavigation(target, bindings.get(created.tabId)));
        throwIfCancelled();
        if (navigation?.coverage !== "unknown") break;
        if (attempt + 1 < attempts) await withinCall(wait(100));
      }
      if (navigation?.coverage === "unknown") throw new Error("Unable to establish a navigation history baseline");
      const [first] = hold.lines;
      if (first) emit('tabs', 'tab.navigation_baseline', { kind: 'event', ok: true, ids: { targetId: target.targetId, tabId: created.tabId },
        props: { recovered: true, outcome: 'recovered', attempts: reads, count: hold.drop(), cdpMethod: first.props?.cdpMethod, causeErrorClass: first.props?.errorClass } });
      recordNavigationOutcome(url, navigation?.currentUrl);
    } catch (error) {
      hold.flush();
      throwIfCancelled();
      if (!error.errorClass) Object.assign(error, navigationMetadata(error, 'wait_load'));
      throw error;
    } finally { endBaseline(); }
    throwIfCancelled();
  } catch (error) {
    throwIfCancelled();
    throw new TabNavigationError({ tabId: created.tabId, targetId: target.targetId, profileName, url, errorText: error.message }, { cause: error });
  }
  return { ...created, url, title: "", targetId: target.targetId, browserContextId, ...(downloadStarted ? { downloadStarted: true } : {}) };
}

export function observeTabTakeovers(inventory, registry, bindings = tabBindings) {
  const agentWindows = new Set(registry.filter(entry => !entry.pending).map(entry => entry.windowId));
  if (registry.some(entry => entry.pending)) return;
  for (const [tabId, binding] of bindings) {
    if (!binding.windowId || !agentWindows.has(binding.windowId)) continue;
    const contains = window => window.profiles.some(profile => profile.tabs.some(tab => tab.id === tabId));
    if (inventory.some(window => window.id === binding.windowId && contains(window))) continue;
    const destination = inventory.find(window => !agentWindows.has(window.id) && contains(window));
    if (!destination) continue;
    emit('tabs', 'tab.takeover', { ok: true, ids: { tabId, sourceWindowId: binding.windowId, windowId: destination.id, targetId: binding.targetId }, props: { profile: binding.profileName } });
    binding.windowId = undefined;
  }
}
