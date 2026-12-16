import { safeHost } from './toollog.js';

export const tabsOf = window => window.profiles.flatMap(profile => profile.tabs);

// Dia can expose one shared native tab in several windows and can report a
// foreign page under an agent's CDP windowId. Neither is ownership evidence.
export function provenWindowTargets(entry, { pages, window, inventory, bindings = new Map(), reference } = {}) {
  const refs = [...(entry.lifecycleTargets || []), ...[...bindings].filter(([, binding]) => binding.windowId === entry.windowId).map(([tabId, binding]) => ({ ...binding, tabId }))];
  if (reference && window && tabsOf(window).some(tab => tab.id === reference.tabId)) refs.push(reference);
  const known = new Map([entry.seedTargetId, ...(entry.frozen?.targetIds || [])].filter(Boolean).map(targetId => [targetId, { targetId }]));
  for (const ref of refs) known.set(ref.targetId, ref);
  if (window && inventory) {
    const native = inventory.flatMap(row => tabsOf(row).map(tab => ({ windowId: row.id, tab })));
    for (const tab of tabsOf(window)) {
      if (!tab.url || ['about:blank', 'missing value'].includes(tab.url)) continue;
      const matches = native.filter(row => row.tab.url === tab.url || row.tab.id === tab.id);
      const targets = pages.filter(page => page.type === 'page' && page.url === tab.url);
      if (matches.length === 1 && matches[0].windowId === window.id && targets.length === 1) {
        const targetId = targets[0].targetId;
        if (!known.has(targetId)) known.set(targetId, { tabId: tab.id, targetId });
      }
    }
    for (const ref of refs) {
      const locations = native.filter(row => row.tab.id === ref.tabId);
      if (locations.length && !locations.some(row => row.windowId === window.id)) known.delete(ref.targetId);
    }
  }
  return known;
}

export const unprovenTarget = (page, windowId, anchorWindowId) => ({ reason: 'target_unproven',
  targetId: page.targetId, host: safeHost(page.url), windowId, anchorWindowId });
