import { assertMayCloseWindow } from './window-close.js';
import { provenWindowTargets } from './window-targets.js';
import { inventoryCall, withinCall, throwIfCancelled } from './inventory-context.js';
import { commitCreations } from './creation.js';
import { observed, safeHost, setLogProfile, setLogTarget } from './toollog.js';
import { safeErrorMessage } from './redact.js';
import { tabLookupError } from './error-metadata.js';

// Runs the old tab's cleanup on its own deadline, early enough before the tool's that the
// caller still gets the verified replacement's ids. Cancelling the call still ends it.
const MAX_HEADROOM_MS = 5_000;
async function withCloseDeadline(closeTimeoutMs, fn) {
  const call = inventoryCall.getStore();
  const budgetMs = closeTimeoutMs ?? (Number.isFinite(call?.deadlineAt)
    ? call.deadlineAt - Date.now() - Math.min(MAX_HEADROOM_MS, Math.floor(call.toolTimeoutMs * 0.15)) : null);
  if (budgetMs === null) return fn();
  const controller = new AbortController(), upstream = call?.signal;
  const cancel = () => controller.abort(upstream.reason);
  const expire = () => controller.abort(new Error('Old tab cleanup ran out of time; the replacement is kept'));
  if (upstream?.aborted) cancel(); else upstream?.addEventListener('abort', cancel, { once: true });
  if (budgetMs <= 0) expire();
  const timer = setTimeout(expire, Math.max(0, budgetMs));
  try {
    return await inventoryCall.run({ ...call, signal: controller.signal }, async () => { throwIfCancelled(); return fn(); });
  } finally { clearTimeout(timer); upstream?.removeEventListener('abort', cancel); }
}

// Discovery deliberately avoids tabTarget/lifecycle.touch: even a navigation
// history read or wake attempt can wait forever on the page being replaced.
export async function recreateTab(args, { targets, inventory, readRegistry, classify, bindings, history,
  getWindowForTarget, assertNotClosing, create, check, closeTarget, closeEmptyWindow, commit = commitCreations, closeTimeoutMs }) {
  const props = { phaseMs: {}, outcome: 'resolve_failed', closedOld: false, closedOldWindow: false };
  const ids = {};
  const phase = async (name, fn) => {
    const start = performance.now();
    try { return await withinCall(fn()); }
    finally { props.phaseMs[name] = performance.now() - start; }
  };
  return observed('tabs', 'tab.recreate', async () => {
    let old, entry, oldLocation, native;
    const assertStable = pages => {
      const registry = readRegistry();
      const current = registry.find(row => !row.pending && row.windowId === entry.windowId);
      if (!current || current.pid !== entry.pid || current.createdAt !== entry.createdAt) throw new Error('Agent window ownership changed; old tab kept');
      const window = classify(native, registry, { targets: pages }).find(row => row.id === entry.windowId);
      assertMayCloseWindow(window?.owner, entry.windowId, window?.ownerPid);
      if (!provenWindowTargets(current, { pages, window, inventory: native, bindings }).has(old.targetId)) throw new Error('Old target ownership changed; old tab kept');
      assertNotClosing(entry.windowId, registry, { allowOrphan: true });
      const target = pages.find(page => page.targetId === old.targetId);
      if (target && target.url !== old.url) throw new Error('Old target navigated during replacement; old tab kept');
      const refs = [...bindings.values(), ...(current.lifecycleTargets || [])];
      if (refs.some(ref => ref.targetId === old.targetId && ref.pendingNavigation?.change.kind === 'outside')) throw new Error('Outside navigation is pending; old tab kept');
      throwIfCancelled();
      return target;
    };
    const assertOwner = async (refresh = false) => {
      if (refresh) {
        const state = await withinCall(inventory({ retry: true, allowStale: false }));
        if (state.inventoryStale) throw new Error('Old window ownership unavailable; old tab kept');
        native = state.inventory;
      }
      const location = await withinCall(getWindowForTarget(old.targetId));
      const pages = await withinCall(targets());
      if (location?.windowId !== oldLocation.windowId) throw new Error('Old tab moved windows; old tab kept');
      assertStable(pages);
      return pages;
    };
    // Another live page of this window proves that it is not empty, without a native read.
    // Finding none proves nothing: then closeEmptyWindow decides. Only recorded targets
    // count, never a URL: the replacement has the old tab's.
    const liveSibling = async pages => {
      const current = readRegistry().find(row => !row.pending && row.windowId === entry.windowId);
      if (!current) return false;
      const known = provenWindowTargets(current, { pages, bindings });
      for (const page of pages) {
        if (page.type !== 'page' || !page.url || page.targetId === old.targetId || !known.has(page.targetId)) continue;
        try { if ((await withinCall(getWindowForTarget(page.targetId)))?.windowId === oldLocation.windowId) return true; }
        catch { throwIfCancelled(); }
      }
      return false;
    };
    await phase('resolve', async () => {
      if (!args.tabId && !args.targetId) throw new Error('Provide tabId or targetId');
      const pages = await withinCall(targets());
      const registry = readRegistry();
      const refs = [...bindings].map(([tabId, binding]) => ({ ...binding, tabId }));
      const saved = registry.filter(row => !row.pending).flatMap(row => (row.lifecycleTargets || []).map(ref => ({ ...ref, windowId: row.windowId })));
      const tabTargets = new Set([...refs, ...saved].filter(ref => ref.tabId === args.tabId).map(ref => ref.targetId));
      if (args.tabId && args.targetId && tabTargets.size && !tabTargets.has(args.targetId)) throw new Error('tabId and targetId identify different tabs');
      // The page of a bound tab whose target closed is gone: matching the tab by URL below
      // would find another page. A target that is listed again never closed.
      const closed = args.tabId && !tabTargets.size ? history?.closedBinding(args.tabId) : null;
      if (closed) {
        if (!pages.some(page => page.type === 'page' && page.targetId === closed.targetId)) throw tabLookupError(`Bound CDP target for tab ${args.tabId} is gone; nothing was opened or closed`, 'target_closed');
        if (args.targetId && args.targetId !== closed.targetId) throw new Error('tabId and targetId identify different tabs');
        tabTargets.add(closed.targetId);
      }
      const state = await withinCall(inventory({ retry: true, allowStale: false }));
      if (state.inventoryStale) throw new Error('Fresh inventory is required to establish old tab ownership');
      native = state.inventory;
      let candidates = pages.filter(page => page.type === 'page' && (args.targetId ? page.targetId === args.targetId : tabTargets.has(page.targetId)));
      if (!args.targetId && !tabTargets.size) {
        const locations = native.flatMap(window => window.profiles.flatMap(profile => profile.tabs.filter(tab => tab.id === args.tabId).map(tab => ({ window, profile, tab }))));
        const urls = new Set(locations.map(row => row.tab.url));
        candidates = pages.filter(page => page.type === 'page' && urls.has(page.url));
      }
      if (candidates.length !== 1) throw new Error('Old target is missing or ambiguous; nothing was opened or closed');
      old = { ...candidates[0] };
      const owners = classify(native, registry, { targets: pages });
      const matches = owners.filter(window => {
        const record = registry.find(row => !row.pending && row.windowId === window.id);
        return record && provenWindowTargets(record, { pages, window, inventory: native, bindings }).has(old.targetId);
      });
      if (matches.length !== 1) {
        const nativeMatches = owners.filter(window => window.profiles.some(profile => profile.tabs.some(tab => args.tabId ? tab.id === args.tabId : tab.url === old.url)));
        if (nativeMatches.length === 1) assertMayCloseWindow(nativeMatches[0].owner, nativeMatches[0].id, nativeMatches[0].ownerPid);
        throw new Error('Old target has unknown or ambiguous window ownership; nothing was opened or closed');
      }
      const window = matches[0];
      Object.assign(props, { oldTargetId: old.targetId, oldWindowId: window.id, oldOwner: window.owner, host: safeHost(old.url) || '' });
      assertMayCloseWindow(window.owner, window.id, window.ownerPid);
      entry = registry.find(row => !row.pending && row.windowId === window.id);
      props.oldFrozen = Boolean(entry.frozen);
      const ref = [...refs, ...saved].find(ref => ref.targetId === old.targetId && ref.windowId === window.id);
      if (args.tabId && ref && ref.tabId !== args.tabId) throw new Error('tabId and targetId identify different tabs');
      if (args.tabId && !ref) {
        const tabs = native.flatMap(row => row.profiles.flatMap(profile => profile.tabs.filter(tab => tab.id === args.tabId)));
        if (tabs.length !== 1 || tabs[0].url !== old.url || pages.filter(page => page.type === 'page' && page.url === old.url).length !== 1) throw new Error('tabId and targetId do not have a unique identity');
      }
      const profile = entry.profileName;
      if (!profile || (args.profile && args.profile !== profile)) throw new Error('Requested profile does not match the old agent window');
      if (ref?.pendingNavigation?.change.kind === 'outside') throw new Error('Outside navigation is pending; old tab kept. Inspect and acknowledge it before replacing.');
      oldLocation = await withinCall(getWindowForTarget(old.targetId));
      if (!Number.isInteger(oldLocation?.windowId)) throw new Error('Old target window is unresolved; old tab kept');
      await assertOwner();
      setLogProfile(profile, 'registry');
    });
    let replacement;
    try {
      props.outcome = 'new_failed';
      replacement = await phase('create', () => create({ profileName: entry.profileName, url: old.url,
        keepOpen: Boolean(entry.keepOpen), label: args.label || '', oldWindowId: entry.windowId, initialInventory: native }));
      Object.assign(ids, { targetId: replacement.targetId, tabId: replacement.tabId, windowId: replacement.windowId });
      setLogTarget({ targetId: replacement.targetId });
      await phase('check', () => check(replacement));
      throwIfCancelled();
      // From here on the replacement is the caller's, also if the cleanup below runs out of time.
      commit();
    } catch (error) {
      // A refused address is not a failed page: the caller and the log need its reason.
      if (error?.tag === 'cdp_method_refused') throw Object.assign(new Error(`${error.message} Old tab kept (${old.targetId}).`, { cause: error }), { tag: error.tag, errorClass: error.errorClass });
      // Nor is a page that shows a dialog as it loads: that only has to be answered, in the new tab.
      if (error?.tag === 'modal_dialog') throw Object.assign(new Error(`${error.message}${replacement ? ` The dialog is in the replacement tab, which stays open: target ${replacement.targetId}, tab ${replacement.tabId}, window ${replacement.windowId}. Use that tab once the dialog is answered, rather than calling dia_tab_recreate again.` : ''} Old tab kept (${old.targetId}).`, { cause: error }), { tag: error.tag, errorClass: error.errorClass });
      throw new Error(`Replacement tab failed; old tab kept (${old.targetId}).${replacement ? ` New target: ${replacement.targetId}, window: ${replacement.windowId}.` : ''}`, { cause: error });
    }
    const result = { oldTargetId: old.targetId, oldWindowId: entry.windowId, newTabId: replacement.tabId,
      newTargetId: replacement.targetId, newWindowId: replacement.windowId, host: props.host,
      keepOpen: replacement.keepOpen, closedOld: false, closedOldWindow: false };
    props.outcome = 'kept_old';
    if (args.closeOld !== false) {
      props.outcome = 'close_failed';
      try {
        await withCloseDeadline(closeTimeoutMs, () => phase('close', async () => {
          const pages = await assertOwner(true);
          const current = assertStable(pages);
          if (current) {
            const closed = await withinCall(closeTarget(old.targetId, { authorize: (latest, location) => {
              if (location?.windowId !== oldLocation.windowId) throw new Error('Old tab moved windows; old tab kept');
              if (!assertStable(latest)) throw new Error('Old target disappeared before close');
            } }));
            if (closed?.success === false) throw new Error('Old target close was refused');
          }
          const remaining = await withinCall(targets());
          if (remaining.some(page => page.targetId === old.targetId)) throw new Error('Old target still exists');
          result.closedOld = props.closedOld = true;
          for (const [tabId, binding] of bindings) if (binding.targetId === old.targetId) bindings.delete(tabId);
          if (await liveSibling(remaining)) return;
          const window = await closeEmptyWindow(entry, old);
          result.closedOldWindow = props.closedOldWindow = window.closed === true;
          // Dia still lists it (confirmedAbsent: false), and a close request is on record.
          if (window.deferred) Object.assign(result, { oldWindowCloseDeferred: true,
            hint: 'Dia was told to close the old window but still lists it; a later sweep will confirm or close it' });
        }));
        props.outcome = 'replaced';
      } catch (error) {
        // The replacement is already usable. Always return its rebind ids even
        // if disposing of the old target/window needs another explicit call.
        return { ...result, cleanupFailed: true, cleanupError: safeErrorMessage(error), hint: 'Replacement answers; old target/window cleanup is incomplete. Inspect the old ids before closing.' };
      }
    }
    return result;
  }, { ids, props });
}
