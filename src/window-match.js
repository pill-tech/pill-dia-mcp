import { throwIfCancelled, withinCall } from './inventory-context.js';
import { LOOKUP_CONCURRENCY, mapLimit } from './map-limit.js';

// Native window IDs are UUIDs; Chromium window IDs are unrelated integers. A
// blank-URL fallback needs a unique new window on BOTH sides of that boundary.
export function seedMatches(windows, entry, targets = []) {
  const find = url => windows.flatMap(window => window.profiles.flatMap(profile =>
    profile.tabs.filter(tab => tab.url === url).map(tab => ({ window, profile, tab }))));
  const exact = find(entry.seed);
  if (exact.length) return exact.length === 1 && entry.beforeWindowIds?.includes(exact[0].window.id) ? [] : exact;
  const target = targets.find(target => target.targetId === entry.seedTargetId);
  // A stripped blank URL is shared by unrelated pages and is never identity.
  const matches = target?.url && target.url !== 'about:blank' ? find(target.url).filter(match => match.profile.name === entry.profileName) : [];
  return matches.length === 1 && entry.beforeWindowIds?.includes(matches[0].window.id) ? [] : matches;
}

export async function matchAgentSeed(windows, entry, targets, getWindowForTarget) {
  const exact = seedMatches(windows, entry, targets);
  if (exact.length) return { matches: exact, method: 'exact_seed' };
  const target = targets.find(target => target.targetId === entry.seedTargetId);
  if (!getWindowForTarget || target?.url !== entry.seed || !entry.beforeWindowIds || !entry.beforeTabsByWindow || !entry.beforeTabIds || !entry.beforeTargetIds) return { matches: [], method: 'none' };
  const profiles = entry.seedProfiles?.filter(profile => profile.browserContextId === (target.browserContextId || 'default')) || [];
  if (profiles.length !== 1) return { matches: [], method: 'none' };
  // Moving an old page into another native window can keep its CDP target ID.
  // Refuse the fallback if any baseline native tab moved or disappeared.
  if (entry.beforeTabsByWindow.some(before => {
    const current = windows.find(window => window.id === before.id);
    const tabIds = new Set(current?.profiles.flatMap(profile => profile.tabs.map(tab => tab.id)) || []);
    return !current || tabIds.size !== before.tabIds.length || before.tabIds.some(id => !tabIds.has(id));
  })) return { matches: [], method: 'none' };
  const newWindows = windows.filter(window => !entry.beforeWindowIds.includes(window.id));
  if (newWindows.length !== 1) return { matches: [], method: 'none' };
  const window = newWindows[0];
  const tabs = window.profiles.flatMap(profile => profile.tabs.filter(tab => !entry.beforeTabIds.includes(tab.id)).map(tab => ({ window, profile, tab })));
  if (tabs.length !== 1 || tabs[0].profile.name !== profiles[0].profile || !['', 'about:blank', 'missing value'].includes(tabs[0].tab.url ?? '')) return { matches: [], method: 'none' };
  const pages = targets.filter(target => target.type === 'page');
  const locations = await mapLimit(pages, LOOKUP_CONCURRENCY, async page => {
    throwIfCancelled();
    return { targetId: page.targetId, ...(await withinCall(getWindowForTarget(page.targetId))) };
  });
  if (locations.some(location => !Number.isInteger(location.windowId))) return { matches: [], method: 'none' };
  const oldWindows = new Set(locations.filter(location => entry.beforeTargetIds.includes(location.targetId)).map(location => location.windowId));
  const newLocations = locations.filter(location => !oldWindows.has(location.windowId));
  if (new Set(newLocations.map(location => location.windowId)).size !== 1 || newLocations.length !== 1 || newLocations[0].targetId !== target.targetId) return { matches: [], method: 'none' };
  return { matches: tabs, method: 'cdp_window_id', cdpWindowId: newLocations[0].windowId };
}
