import { withinCall, throwIfCancelled } from './inventory-context.js';
import { SCRIPT_ERROR_CLASSES, isScriptErrorNumber } from './osascript-metadata.js';
import { provenWindowTargets, unprovenTarget } from './window-targets.js';
import { errorTag } from './toollog.js';
import { LOOKUP_CONCURRENCY, mapLimit } from './map-limit.js';

export function emptyAfterTargetClose(window, inventory, entry, old) {
  const closedTabs = new Set((entry.lifecycleTargets || []).filter(ref => ref.targetId === old.targetId).map(ref => ref.tabId));
  // Dia leaves unloaded, empty-URL profile placeholders after the last target
  // closes, and exposes some tabs in several windows. Neither keeps this
  // window alive; unique siblings with a URL (even about:blank) do.
  return window.profiles.every(profile => profile.tabs.every(tab =>
    (tab.url === '' && !tab.loading) ||
    (closedTabs.has(tab.id) && tab.url === old.url) || inventory.some(other => other.id !== window.id &&
      other.profiles.some(row => row.tabs.some(peer => peer.id === tab.id)))));
}

export function assertMayCloseWindow(owner, windowId, ownerPid, { force = false } = {}) {
  if (owner === 'this_session' || owner === 'orphaned_agent' || (owner === 'other_agent' && force)) return;
  if (owner === 'other_agent') throw new Error(`Window ${windowId} belongs to another agent session (still running, or kept for that conversation's next turn; opened by pid ${ownerPid}); it was not closed.`);
  if (owner === 'user') throw new Error(`Window ${windowId} is the user's own Dia window, not an agent window; it was not closed.`);
  throw new Error(`Window ${windowId} has unresolved pending agent ownership; it was not closed.`);
}

export const isScriptFailure = error => isScriptErrorNumber(error?.errorNumber) || errorTag(error) === 'osascript_timeout' ||
  (SCRIPT_ERROR_CLASSES.has(error?.errorClass) && (error.errorClass !== 'other' || ['bulk_read', 'inventory_walk', 'close'].includes(error.step)));

const validAnchor = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export async function closeWindowTargets(entry, { bindings, targets, getWindowForTarget, closeTarget, assertOwner, window, inventory, onUnproven = () => {}, onClosed = () => {} }) {
  const pages = await withinCall(targets());
  const known = provenWindowTargets(entry, { pages, bindings, window, inventory });
  const seed = pages.find(page => page.targetId === entry.seedTargetId);
  // Only three sources can name the original CDP window: the ID recorded at
  // freeze, the ID the creation seed proved before it was closed, or a creation
  // seed that is still live. Any other surviving target may have been dragged
  // into a user's window, so its current location is never an anchor.
  const recordedAnchor = validAnchor(entry.frozen?.windowId) ?? validAnchor(entry.cdpWindowId);
  const seedLocation = recordedAnchor === undefined && seed ? await withinCall(getWindowForTarget(seed.targetId)) : undefined;
  const anchor = recordedAnchor ?? validAnchor(seedLocation?.windowId);
  if (anchor === undefined) return { reason: 'window_unresolved', closedTargets: 0, knownTargets: known.size, selectedTargets: 0 };
  // Every page is inspected, not just known ones, so foreign tabs sharing the
  // anchor are reported as target_unproven (wiki target-ownership-proof).
  const pageTargets = pages.filter(page => page.type === 'page');
  const locations = await mapLimit(pageTargets, LOOKUP_CONCURRENCY, async page => {
    throwIfCancelled();
    if (seedLocation && page === seed) return { location: seedLocation };
    try { return { location: await withinCall(getWindowForTarget(page.targetId)) }; }
    catch (error) { throwIfCancelled(); return { error }; }
  });
  const selected = new Set();
  let unresolved = false;
  pageTargets.forEach((page, index) => {
    const { location, error } = locations[index];
    if (error) { if (known.has(page.targetId)) unresolved = true; return; }
    if (location?.windowId !== anchor) return;
    if (!known.has(page.targetId)) { onUnproven(unprovenTarget(page, location.windowId, anchor)); return; }
    selected.add(page.targetId);
  });
  if (!selected.size) return { reason: 'no_known_targets', closedTargets: 0, knownTargets: known.size, selectedTargets: 0 };
  let closedTargets = 0;
  for (const id of selected) {
    assertOwner(); throwIfCancelled();
    // A tab can be dragged while discovery awaits CDP. Recheck immediately
    // before each mutation; never close a known tab in a different window.
    try {
      if ((await withinCall(getWindowForTarget(id)))?.windowId !== anchor) continue;
    } catch { throwIfCancelled(); unresolved = true; continue; }
    assertOwner(); throwIfCancelled();
    const result = await withinCall(closeTarget(id));
    if (result?.success !== false) { closedTargets++; onClosed(); }
  }
  const remaining = await withinCall(targets());
  const remainingTargets = remaining.filter(page => selected.has(page.targetId) || known.has(page.targetId)).length;
  // Dia's native window can survive removal of every CDP target, including its
  // live seed. Keep ownership until a healthy native sweep confirms closure.
  return { closedTargets, knownTargets: known.size, selectedTargets: selected.size, remainingTargets,
    reason: remainingTargets && !unresolved ? 'targets_remain' : 'window_unresolved' };
}
