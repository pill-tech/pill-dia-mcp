import { assertMayCloseWindow } from './window-close.js';
import { provenWindowTargets } from './window-targets.js';
import { withinCall, throwIfCancelled } from './inventory-context.js';
import { observed, safeHost, setLogProfile, setLogTarget } from './toollog.js';
import { safeErrorMessage } from './redact.js';

// Discovery deliberately avoids tabTarget/lifecycle.touch: even a navigation
// history read or wake attempt can wait forever on the page being replaced.
export async function recreateTab(args, { targets, inventory, readRegistry, classify, bindings,
  getWindowForTarget, assertNotClosing, create, check, closeTarget, closeEmptyWindow }) {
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
    await phase('resolve', async () => {
      if (!args.tabId && !args.targetId) throw new Error('Provide tabId or targetId');
      const pages = await withinCall(targets());
      const registry = readRegistry();
      const refs = [...bindings].map(([tabId, binding]) => ({ ...binding, tabId }));
      const saved = registry.filter(row => !row.pending).flatMap(row => (row.lifecycleTargets || []).map(ref => ({ ...ref, windowId: row.windowId })));
      const tabTargets = new Set([...refs, ...saved].filter(ref => ref.tabId === args.tabId).map(ref => ref.targetId));
      if (args.tabId && args.targetId && tabTargets.size && !tabTargets.has(args.targetId)) throw new Error('tabId and targetId identify different tabs');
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
    } catch (error) {
      // A refused address is not a failed page: the caller and the log need its reason.
      if (error?.tag === 'cdp_method_refused') throw Object.assign(new Error(`${error.message} Old tab kept (${old.targetId}).`, { cause: error }), { tag: error.tag, errorClass: error.errorClass });
      throw new Error(`Replacement tab failed; old tab kept (${old.targetId}).${replacement ? ` New target: ${replacement.targetId}, window: ${replacement.windowId}.` : ''}`, { cause: error });
    }
    const result = { oldTargetId: old.targetId, oldWindowId: entry.windowId, newTabId: replacement.tabId,
      newTargetId: replacement.targetId, newWindowId: replacement.windowId, host: props.host,
      keepOpen: replacement.keepOpen, closedOld: false, closedOldWindow: false };
    props.outcome = 'kept_old';
    if (args.closeOld !== false) {
      props.outcome = 'close_failed';
      try {
        await phase('close', async () => {
          const pages = await assertOwner(true);
          const current = assertStable(pages);
          if (current) {
            const closed = await withinCall(closeTarget(old.targetId, { authorize: (latest, location) => {
              if (location?.windowId !== oldLocation.windowId) throw new Error('Old tab moved windows; old tab kept');
              if (!assertStable(latest)) throw new Error('Old target disappeared before close');
            } }));
            if (closed?.success === false) throw new Error('Old target close was refused');
          }
          if ((await withinCall(targets())).some(page => page.targetId === old.targetId)) throw new Error('Old target still exists');
          result.closedOld = props.closedOld = true;
          for (const [tabId, binding] of bindings) if (binding.targetId === old.targetId) bindings.delete(tabId);
          result.closedOldWindow = props.closedOldWindow = await closeEmptyWindow(entry, old);
        });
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
