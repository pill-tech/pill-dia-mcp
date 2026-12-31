import { inventoryCall, withinCall, throwIfCancelled } from './inventory-context.js';
import { closeWindowTargets } from './window-close.js';
import { errorTag } from './toollog.js';

export const pendingRecordId = entry => `pending-${entry.seed.split('dia-agent-window-')[1]}`;
export const pendingRecoveryHint = entry => `Recover with dia_window_close({windowId:"${pendingRecordId(entry)}"}), then create again`;

const tabs = window => window.profiles.flatMap(profile => profile.tabs);
const same = (a, b) => a && b && a.seed === b.seed && a.pid === b.pid && a.createdAt === b.createdAt;

// Losing a seed is not permission to close a page. Only an empty singleton,
// with every baseline tab still in place and no competing claim, is disposable.
export async function recoverPendingCreation(entry, { readInventory, readRegistry, getBrowserTargets,
  registerWindow, registerPendingWindow, unregisterWindow, recordClosed = () => {}, closeDiaWindow, closeTarget, getWindowForTarget }) {
  const current = () => readRegistry().find(row => row.pending && row.seed === entry.seed);
  const releaseClaim = windowId => {
    const owner = readRegistry().find(row => !row.pending && row.windowId === windowId);
    if (same(owner, entry) && owner.seedTargetId === entry.seedTargetId && owner.keepOpen === entry.keepOpen &&
        owner.closing && !owner.adopted && !owner.recoveredFromPending) unregisterWindow(windowId);
  };
  const assertCurrent = () => {
    if (!same(current(), entry) || current().keepOpen !== entry.keepOpen || current().closing) throw new Error(`Pending window ownership changed or cleanup is still running; ${pendingRecoveryHint(entry)}`);
    throwIfCancelled();
  };
  assertCurrent();
  if (!entry.seedTargetId) return { state: 'pending', reason: 'creation_result_unknown' };
  const pages = await withinCall(getBrowserTargets());
  if (pages.some(page => page.targetId === entry.seedTargetId)) return { state: 'pending', reason: 'seed_still_present' };
  const inventory = (await withinCall(readInventory({ retry: true }))).inventory;
  assertCurrent();
  const newWindows = entry.beforeWindowIds ? inventory.filter(window => !entry.beforeWindowIds.includes(window.id)) : [];
  const baselineIntact = entry.beforeTabsByWindow?.every(before => {
    const window = inventory.find(window => window.id === before.id);
    const ids = window && tabs(window).map(tab => tab.id);
    return ids && ids.length === before.tabIds.length && before.tabIds.every(id => ids.includes(id));
  });
  const window = newWindows.length === 1 ? newWindows[0] : null;
  const fresh = readRegistry();
  const competing = fresh.some(other => !same(other, entry) &&
    (other.pending && other.state !== 'abandoned' || other.windowId === window?.id));
  const noNewTargets = entry.beforeTargetIds && pages.every(page => entry.beforeTargetIds.includes(page.targetId));
  if (!window || tabs(window).length || !window.profiles.some(profile => profile.name === entry.profileName) ||
      !baselineIntact || competing || !noNewTargets) {
    // Keep the orphan protected from main-window routing and let the sweep
    // reconcile it, without making this session's next create a dead end.
    registerPendingWindow(entry.seed, { ...entry, state: 'abandoned', reason: 'seed_gone_identity_unproven' });
    return { state: 'abandoned', reason: 'seed_gone_identity_unproven' };
  }
  const existing = fresh.find(row => !row.pending && row.windowId === window.id);
  if (existing?.adopted || existing?.recoveredFromPending) return { state: 'pending', reason: 'window_already_recovered' };
  if (existing && (existing.closing || existing.keepOpen !== entry.keepOpen)) return { state: 'pending', reason: 'ownership_conflict' };
  // This claim only authorizes cleanup. Closing excludes it from tab routing
  // and pending promotion until every exit below releases it.
  const owner = registerWindow(window.id, { ...(existing || entry), closing: true, exclusive: !existing });
  if (!owner) return { state: 'pending', reason: 'ownership_conflict' };
  const assertOwner = () => {
    const row = readRegistry().find(row => !row.pending && row.windowId === window.id);
    if (!same(row, entry) || row.keepOpen !== entry.keepOpen || !row.closing || row.adopted || row.recoveredFromPending) throw new Error('Agent window ownership changed before cleanup');
    throwIfCancelled();
  };
  let closeUncertain = false;
  try {
    // Recheck after publishing the cleanup marker: it must never confer
    // authority over a page that appeared in the meantime.
    const check = (await withinCall(readInventory({ retry: true }))).inventory.find(row => row.id === window.id);
    assertCurrent(); assertOwner();
    const latestPages = await withinCall(getBrowserTargets());
    assertCurrent(); assertOwner();
    if ((check && tabs(check).length) || latestPages.some(page => !entry.beforeTargetIds.includes(page.targetId))) {
      registerPendingWindow(entry.seed, { ...entry, state: 'abandoned', reason: 'window_acquired_tabs_or_targets' });
      return { state: 'abandoned', reason: 'window_acquired_tabs_or_targets' };
    }
    registerPendingWindow(entry.seed, { ...entry, closing: true, windowId: window.id, reason: 'empty_seed_gone_cleanup' });
    if (check) {
      try { assertOwner(); await withinCall(closeDiaWindow(window.id)); }
      catch (error) {
        closeUncertain = errorTag(error) === 'osascript_timeout';
        throwIfCancelled();
        // The registry + browser close path remains usable when scripting is
        // busy. An empty window has no targets, so verification still decides.
        await closeWindowTargets(owner, { bindings: new Map(), targets: getBrowserTargets, getWindowForTarget, closeTarget, assertOwner });
      }
    }
    const remaining = (await withinCall(readInventory({ retry: true }))).inventory;
    assertOwner();
    if (remaining.some(row => row.id === window.id)) throw new Error('Agent window cleanup not confirmed; no retry was started');
    // Before its claim goes: an older snapshot may still list the window.
    recordClosed({ ...owner, windowId: window.id });
    registerPendingWindow(entry.seed, { ...entry, state: 'closed', reason: 'empty_seed_gone_closed' });
    return { state: 'closed', reason: 'empty_seed_gone_closed' };
  } catch (error) {
    // A timed-out native close can still finish. Leave closing set so neither
    // another tool call nor a late creation callback can start a second window.
    if (!closeUncertain && !inventoryCall.getStore()?.signal?.aborted && same(current(), entry)) {
      registerPendingWindow(entry.seed, { ...entry, closing: false, reason: 'empty_cleanup_failed' });
    }
    throw new Error(`${error.message}; ${pendingRecoveryHint(entry)}`, { cause: error });
  } finally {
    // Pending retains orphan/late-close protection; the speculative ordinary
    // row must not outlive cleanup and become a reusable agent window.
    releaseClaim(window.id);
  }
}
