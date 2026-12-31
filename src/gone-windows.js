import { mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WINDOW_STATE_DIR, readRegistry, registryLastSeen, unregisterWindow } from './windows.js';
import { emit } from './toollog.js';
import { ownerMatches } from './session-owner.js';
import { isSecretParam, redactStoredAddress, redactUrlSecrets } from './redact.js';

const execute = promisify(execFile);
const DAY = 86_400_000;
const name = id => String(id).replace(/[^A-Za-z0-9-]/g, '_');
const read = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const time = value => typeof value === 'number' ? value : Date.parse(value);
const iso = value => Number.isFinite(time(value)) ? new Date(time(value)).toISOString() : null;
const same = (a, b) => a?.windowId === b?.windowId && a?.pid === b?.pid && a?.createdAt === b?.createdAt;
const holdsSecret = text => redactUrlSecrets(text) !== text;
const capUrl = url => {
  url = url.slice(0, 2048);
  while (Buffer.byteLength(url) > 2048) url = url.slice(0, -1);
  return url;
};
function write(file, value) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, JSON.stringify(value), { mode: 0o600 }); renameSync(temp, file); }
  finally { rmSync(temp, { force: true }); }
}

// Absence is evidence only in a complete native read, never in recovery data.
export function completeInventory(state) {
  if (!state || !Array.isArray(state.inventory)) return false;
  return [state, state.inventory].every(value => value.ok !== false && !value.inventoryStale && !value.truncated &&
    !value.inventoryTruncated && !value.partial && !value.fallback && !value.bulkFallback && !value.fallbackReason);
}

export function reopenTabs(tabs) {
  const result = [];
  for (const tab of tabs || []) {
    if (typeof tab?.url !== 'string') continue;
    let url = tab.url;
    if (/^(?:chrome:\/\/|about:blank#dia-agent-window-)/i.test(url)) continue;
    // Persist web locations only. data/javascript URLs can embed page content.
    let parsed;
    try { parsed = new URL(url); } catch { continue; }
    if (!['http:', 'https:', 'about:'].includes(parsed.protocol) || parsed.username || parsed.password) continue;
    if ([...parsed.searchParams.keys()].some(key => /^(token|code|key|secret|password|session|auth)$/i.test(key) || isSecretParam(key)) || holdsSecret(parsed.search)) url = url.split('?')[0];
    // A fragment can carry OAuth credentials too; it is never needed to reopen a login.
    // The & is for a query that ends in one: `&#038;` is an & written for HTML, though its # starts the fragment.
    if (/(?:^|[&#])[!/]*(token|code|key|secret|password|session|auth|access_token|id_token)=/i.test(parsed.hash) || holdsSecret(`&${parsed.hash}`)) url = url.split('#')[0];
    // What is left can still hold a download link's key in its path. A title is cut as the snapshot's titles are, next to
    // the address the tab had: an untitled page's title is its address, and any title may show a card number.
    const title = typeof tab.title === 'string' ? redactStoredAddress(tab).title.slice(0, 200) : '';
    result.push({ url: capUrl(redactUrlSecrets(url)), title });
    if (result.length === 20) break;
  }
  return result;
}

export function observeWindows(inventory, { dir = WINDOW_STATE_DIR, registry = readRegistry(dir), now = Date.now() } = {}) {
  if (!completeInventory({ inventory })) return;
  const locations = new Map();
  for (const window of inventory) for (const profile of window.profiles) for (const tab of profile.tabs) {
    if (!locations.has(tab.id)) locations.set(tab.id, new Set());
    locations.get(tab.id).add(window.id);
  }
  for (const entry of registry) {
    if (entry.pending) continue;
    const window = inventory.find(window => window.id === entry.windowId);
    if (!window) continue;
    const file = join(dir, `sighting-${name(entry.windowId)}.state`), previous = read(file);
    if (same(previous, entry) && time(previous.lastSeenAt) > now) continue;
    // Dia repeats shared profile tabs in multiple windows. Only a persisted
    // creation binding or exclusive native membership proves this window's tab.
    const known = new Set((entry.lifecycleTargets || []).map(ref => ref.tabId));
    const tabs = entry.keepOpen ? reopenTabs([...new Map(window.profiles.flatMap(profile => profile.tabs)
      .filter(tab => known.has(tab.id) || locations.get(tab.id)?.size === 1).map(tab => [tab.id, tab])).values()]) : undefined;
    mkdirSync(dir, { recursive: true });
    write(file, { windowId: entry.windowId, pid: entry.pid, createdAt: entry.createdAt, lastSeenAt: iso(now), ...(tabs ? { tabs } : {}) });
  }
}

export async function restartEvidence({ now = Date.now(), exec = execute, dir = WINDOW_STATE_DIR } = {}) {
  const [boot, dia] = await Promise.allSettled([
    exec('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { timeout: 2000, maxBuffer: 4096 }),
    exec('/bin/ps', ['-axo', 'lstart=,command='], { timeout: 2000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } })
  ]);
  const seconds = boot.status === 'fulfilled' && /sec\s*=\s*(\d+)/.exec(boot.value.stdout)?.[1];
  const row = dia.status === 'fulfilled' && dia.value.stdout.split('\n').find(row => /^\s*\/Applications\/Dia\.app\/Contents\/MacOS\/Dia(?:\s|$)/.test(row.slice(25)));
  const start = row ? Date.parse(row.slice(0, 24).trim()) : NaN;
  const relaunched = read(join(dir, 'launcher-relaunch.state'))?.at;
  return { relaunchedAt: time(relaunched) <= now ? iso(relaunched) : null,
    bootTime: seconds && +seconds * 1000 <= now ? iso(+seconds * 1000) : null,
    diaStartTime: Number.isFinite(start) && start <= now ? iso(start) : null };
}

export function goneCause(entry, evidence) {
  const seen = time(registryLastSeen(entry));
  if (time(evidence.bootTime) > seen) return 'host_rebooted';
  if (time(evidence.diaStartTime) > seen || time(evidence.relaunchedAt) > seen) return 'dia_restarted';
  return entry.closeRequested ? 'closed_by_bridge' : 'closed_outside_bridge';
}

export function goneRecords(dir = WINDOW_STATE_DIR) {
  let names;
  try { names = readdirSync(dir); } catch { return []; }
  return names.filter(file => /^gone-.*\.state$/.test(file)).flatMap(file => {
    const record = read(join(dir, file));
    return record?.windowId && iso(record.goneAt) ? [record] : [];
  });
}

export async function reconcileGoneWindows(state, { dir = WINDOW_STATE_DIR, read: registry = () => readRegistry(dir),
  unregister = id => unregisterWindow(id, dir), now = Date.now(), readAt = now,
  evidence = restartEvidence, assertLeader = () => {}, log = (options) => emit('windows', 'window.gone', options) } = {}) {
  if (!completeInventory(state)) return [];
  const entries = registry(), live = new Set(state.inventory.map(window => window.id));
  const pending = entry => entries.some(other => other.pending && (other.windowId === entry.windowId ||
    (other.seed && other.seed === entry.seed) || (ownerMatches(other, entry) && other.profileName === entry.profileName)));
  const candidates = entries.filter(entry => !entry.pending && !entry.closing && !pending(entry) && !live.has(entry.windowId) &&
    time(entry.createdAt) <= readAt && time(registryLastSeen(entry)) <= readAt);
  const facts = candidates.length ? await evidence({ now, dir }) : {};
  const gone = [];
  for (const entry of candidates) {
    assertLeader();
    const fresh = registry();
    const current = fresh.find(other => !other.pending && same(entry, other));
    if (!current || current.closing || fresh.some(other => other.pending && (other.windowId === entry.windowId ||
      (other.seed && other.seed === entry.seed) || (ownerMatches(other, entry) && other.profileName === entry.profileName))) || time(registryLastSeen(current)) > readAt) continue;
    const file = join(dir, `gone-${name(entry.windowId)}.state`), previous = read(file);
    const record = same(previous, current) ? previous : {
      windowId: current.windowId, pid: current.pid, ownerPid: current.pid, createdAt: current.createdAt,
      goneAt: iso(now), lastSeenAt: iso(registryLastSeen(current)), keepOpen: Boolean(current.keepOpen),
      label: String(current.label || '').slice(0, 80), profileName: current.profileName || '', cause: goneCause(current, facts),
      bootTime: iso(facts.bootTime), diaStartTime: iso(Math.max(time(facts.diaStartTime) || 0, time(facts.relaunchedAt) || 0) || NaN),
      ...(current.keepOpen ? { tabs: reopenTabs(current.tabs) } : {})
    };
    mkdirSync(dir, { recursive: true });
    if (!same(previous, current)) write(file, record);
    unregister(current.windowId);
    if (!same(previous, current)) {
      log({ ids: { windowId: record.windowId, ownerPid: record.ownerPid }, props: { ...record, profile: record.profileName } });
      gone.push(record);
    }
  }
  for (const record of goneRecords(dir)) if (now - time(record.goneAt) > 7 * DAY) {
    assertLeader(); rmSync(join(dir, `gone-${name(record.windowId)}.state`), { force: true });
  }
  return gone;
}

export function recentlyGone(dir = WINDOW_STATE_DIR, now = Date.now()) {
  return goneRecords(dir).filter(record => now - time(record.goneAt) >= 0 && now - time(record.goneAt) <= DAY)
    .sort((a, b) => time(b.goneAt) - time(a.goneAt)).slice(0, 10).map(record => {
      const at = value => iso(value)?.slice(11, 16) + 'Z';
      const reason = record.cause === 'host_rebooted' ? `because the Mac rebooted at ${at(record.bootTime)}; Dia did not restore it` :
        record.cause === 'dia_restarted' ? `because Dia restarted at ${at(record.diaStartTime)}` :
          record.cause === 'closed_by_bridge' ? 'by the bridge' : 'outside the bridge';
      return { windowId: record.windowId, label: record.label, profile: record.profileName, keepOpen: record.keepOpen,
        cause: record.cause, goneAt: record.goneAt,
        note: `${record.keepOpen ? 'keepOpen window' : 'Window'} closed ${reason}. Reopen with dia_window_create.`,
        ...(record.keepOpen ? { tabs: reopenTabs(record.tabs) } : {}) };
    });
}
