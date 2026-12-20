import { classifyWindows, pidAlive, WINDOW_STATE_DIR } from './windows.js';
import { ownerMatches, ownerForPid, entryAlive } from './session-owner.js';
import { measureWindowCpu } from './process-attribution.js';
import { safeHost } from './toollog.js';
import { EVIDENCE_FILE } from './renderer-evidence.js';
import { join } from 'node:path';

export const AGENT_OWNERS = new Set(['this_session', 'other_agent', 'orphaned_agent']);
const duration = (value, now) => {
  const at = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(at) && at >= 0 ? Math.max(0, now - at) : null;
};
const setting = (value, fallback) => value !== undefined && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : fallback;

export async function reportLongLivedWindows({ inventory, registry, signal, assertLeader, now = Date.now,
  alive = pidAlive, pid = process.pid, dir = WINDOW_STATE_DIR, measure = measureWindowCpu,
  ageMs = setting(process.env.DIA_LONG_LIVED_AGE_MS, 7_200_000),
  idleMs = setting(process.env.DIA_LONG_LIVED_IDLE_MS, 1_800_000),
  hotPct = setting(process.env.DIA_LONG_LIVED_HOT_PCT, 5) } = {}) {
  const at = now(), entries = new Map(registry.filter(row => !row.pending).map(row => [row.windowId, row]));
  const classified = [...new Map(classifyWindows(inventory, registry, { alive, pid, now: at }).map(row => [row.id, row])).values()];
  const agents = classified.filter(row => AGENT_OWNERS.has(row.owner));
  // Dia can repeat a profile's global tabs in several native windows. Those
  // tabs cannot identify a window's hosts without renderer attribution.
  const tabWindows = new Map();
  for (const window of classified) for (const profile of window.profiles) for (const tab of profile.tabs) {
    if (!tabWindows.has(tab.id)) tabWindows.set(tab.id, new Set());
    tabWindows.get(tab.id).add(window.id);
  }
  const candidates = agents.flatMap(window => {
    const entry = entries.get(window.id);
    if (!entry || window.ownerPid !== entry.pid || ownerMatches(entry, ownerForPid(pid))) return [];
    const age = duration(entry.createdAt, at), idle = duration(entry.lastUsedAt ?? entry.createdAt, at), ownerAlive = entryAlive(entry, { alive, dir });
    if (age === null || age <= ageMs || (ownerAlive && (idle === null || idle <= idleMs))) return [];
    return [{ window, entry, age, idle, ownerAlive }];
  }).sort((a, b) => b.age - a.age || a.window.id.localeCompare(b.window.id));
  let measured = { attribution: 'ok', traceMs: 0, perWindow: [] };
  if (candidates.length) {
    assertLeader();
    try { measured = await measure({ inventory, registry, windowIds: candidates.map(row => row.window.id), signal, evidenceFile: join(dir, EVIDENCE_FILE) }); }
    catch { signal?.throwIfAborted(); measured = { attribution: 'unavailable', attributionReason: 'process_snapshot_unavailable', perWindow: [] }; }
    assertLeader();
  }
  const rows = candidates.map(({ window, entry, age, idle, ownerAlive }) => {
    const cpu = measured.perWindow?.find(row => row.windowId === window.id);
    const cpuPct = Number.isFinite(cpu?.cpuPct) && cpu.cpuPct >= 0 ? cpu.cpuPct : null;
    const kib = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
    const rssKiB = kib(cpu?.rssKiB), footprintKiB = kib(cpu?.footprintKiB);
    const attributedHosts = measured.hostsByWindow?.[window.id] || [];
    const hosts = [...new Set([...attributedHosts, ...window.profiles.flatMap(profile => profile.tabs
      .filter(tab => tabWindows.get(tab.id)?.size === 1).map(tab => safeHost(tab.url)))].filter(Boolean))];
    return { windowId: window.id, owner: window.owner, keepOpen: Boolean(entry.keepOpen), profile: entry.profileName || null,
      hosts, ageMs: age, idleMs: idle, ownerAlive, bridgeBuild: entry.bridgeBuild || null, frozen: Boolean(entry.frozen),
      frozenForMs: entry.frozen ? duration(entry.frozen.at, at) : null, lastFreezeFailure: entry.lastFreezeFailure || null,
      rendererPids: [...new Set(cpu?.rendererPids || [])], shared: Boolean(cpu?.shared), ...(cpuPct !== null ? { cpuPct, hot: cpuPct > hotPct } : {}),
      rendererCount: new Set(cpu?.rendererPids || []).size, ...(rssKiB !== null ? { rssKiB } : {}), ...(footprintKiB !== null ? { footprintKiB } : {}),
      ...(rssKiB === null && footprintKiB === null ? { memoryReason: cpu?.memoryReason || measured.attributionReason || 'frame_pid_mapping_missing' } : {}) };
  });
  const measuredRows = rows.filter(row => row.rssKiB !== undefined || row.footprintKiB !== undefined);
  const total = key => measuredRows.some(row => row[key] !== undefined) ? measuredRows.reduce((sum, row) => sum + (row[key] ?? 0), 0) : null;
  // Rank by memory so the windows worth closing survive the 20-row cut.
  rows.sort((a, b) => (b.footprintKiB ?? b.rssKiB ?? -1) - (a.footprintKiB ?? a.rssKiB ?? -1) || b.ageMs - a.ageMs || a.windowId.localeCompare(b.windowId));
  return { at, rows, props: { checked: candidates.length, flagged: rows.length, keepOpen: rows.filter(row => row.keepOpen).length,
    memoryWindows: measuredRows.length, rssKiB: total('rssKiB'), footprintKiB: total('footprintKiB'),
    hot: rows.filter(row => row.hot).length, windows: rows.slice(0, 20), windowsTruncated: Math.max(0, rows.length - 20),
    userOrUnknown: classified.length - agents.length, attribution: measured.attribution, traceMs: measured.traceMs ?? null,
    ...(measured.rendererBuckets ? { rendererBuckets: measured.rendererBuckets } : {}), ...(measured.cdpWindows ? { cdpWindows: measured.cdpWindows } : {}),
    ...(measured.attributionReason ? { attributionReason: measured.attributionReason } : {}) } };
}
