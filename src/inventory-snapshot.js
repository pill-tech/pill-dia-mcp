import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireKernelGuard } from './window-sweep.js';
import { contextMemoryFile } from './context-memory.js';
import { redactStoredAddress } from './redact.js';
import { emit, getLogBuild } from './toollog.js';

export const inventorySnapshotFile = (env = process.env) => join(dirname(contextMemoryFile(env)), 'inventory-last-good.json');
// When any bridge last saw an AppleScript read time out, beside the snapshot they share.
export const inventoryTimeoutFile = (snapshotFile = inventorySnapshotFile()) => snapshotFile ? join(dirname(snapshotFile), 'inventory-timeout.json') : null;
const writeIntervalMs = 5000;
const lastAttempt = new Map();
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string';
const optional = (value, valid) => value === undefined || valid(value);
function validSnapshot(value) {
  return object(value) && Number.isSafeInteger(value.readAt) && value.readAt >= 0 &&
    optional(value.startedAt, at => Number.isSafeInteger(at) && at >= 0 && at <= value.readAt) &&
    Number.isSafeInteger(value.pid) && value.pid > 0 && /^(?:[a-f0-9]{8}|unknown)$/.test(value.build) &&
    Array.isArray(value.inventory) && value.inventory.every(window => object(window) && text(window.id) &&
      optional(window.name, text) && optional(window.activeProfile, text) && optional(window.activeTabId, text) &&
      optional(window.frontmost, value => typeof value === 'boolean') && Array.isArray(window.profiles) &&
      window.profiles.every(profile => object(profile) && text(profile.name) && Number.isInteger(profile.index) &&
        Array.isArray(profile.tabs) && profile.tabs.every(tab => object(tab) && text(tab.id) && text(tab.title) &&
          text(tab.url) && typeof tab.loading === 'boolean')));
}
const validTimeout = value => object(value) && Number.isSafeInteger(value.timeoutAt) && value.timeoutAt >= 0 &&
  Number.isSafeInteger(value.pid) && value.pid > 0;
const debug = outcome => emit('inventory', 'inventory.snapshot', { props: { outcome } });

export function loadInventorySnapshot(file = inventorySnapshotFile()) {
  if (!file) return null;
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) { debug('unsafe_file'); return null; }
    const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!validSnapshot(value)) { debug('invalid_snapshot'); return null; }
    return value;
  } catch (error) {
    // Never log the file, parsed data or raw errors: they can contain private URLs.
    debug(error.code === 'ENOENT' ? 'missing_file' : error instanceof SyntaxError ? 'invalid_snapshot' : 'read_failed');
    return null;
  } finally { try { if (fd !== undefined) fs.closeSync(fd); } catch { /* Best-effort cache read. */ } }
}

// What reaches the disk: a tab's address and title, and the window's name, without their secrets. The reader keeps its
// own rows whole. Bridges that read the file find tabs by id: a cached address never picks the page a tool acts on (see
// readMappedState). GPU capture reads this file every time and does compare addresses, to name the profile and window
// behind a process. A cut one equals no live page's, so it proves nothing there, and with it can go the evidence that
// two profiles are not told apart: such a report may name none, or the wrong one. It is telemetry, and never acted on.
// What an older bridge wrote is cut when it is written again.
function withoutSecrets(snapshot) {
  const cut = new Map(); // Dia lists a profile's tabs once per window.
  const cutTab = tab => {
    const key = JSON.stringify([tab.url, tab.title]);
    if (!cut.has(key)) cut.set(key, redactStoredAddress(tab));
    return { ...tab, ...cut.get(key) };
  };
  // Dia names a window after its active tab, so the name is read next to that tab's address, as the tab's title is, and
  // next to that of any tab it is the title of: the active tab may be unknown, or have changed during the read.
  const cutName = ({ name, activeTabId, profiles }) => {
    if (name === undefined) return {};
    const named = profiles.flatMap(profile => profile.tabs).filter(tab => tab.title === name || (activeTabId && tab.id === activeTabId));
    return { name: [{ url: '' }, ...named].reduce((title, { url }) => redactStoredAddress({ url, title }).title, name) };
  };
  return { ...snapshot, inventory: snapshot.inventory.map(window => ({ ...window, ...cutName(window),
    profiles: window.profiles.map(profile => ({ ...profile, tabs: profile.tabs.map(cutTab) })) })) };
}

function replaceSnapshot(file, snapshot) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(withoutSecrets(snapshot)), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally { try { fs.unlinkSync(temporary); } catch { /* Already renamed, or best-effort cleanup. */ } }
}

// Native reads take turns across bridges: one Dia answers one bulk read at a time, and
// overlapping ones only slow each other into their timeouts. A caller that has to wait
// says when it asked, so the reader in front of it publishes despite the write throttle.
const wantedFile = file => `${file}.read.wanted`;
export const inventoryReadGuardFile = file => file ? `${file}.read.guard` : null;
const lastWantedAt = file => {
  try { const at = Number(fs.readFileSync(wantedFile(file), 'utf8')); return Number.isSafeInteger(at) ? at : -1; } catch { return -1; }
};

// Returns { waited, release }. A broken lock, or one not freed within waitMs (its holder
// may be stopped, or Dia hung), must never stop a read: the caller then reads without it
// and release does nothing. Only the caller's own cancellation ends this with an error.
export async function acquireInventoryReadGuard(file, guardFile, { signal, now = Date.now, waitMs, acquire = acquireKernelGuard } = {}) {
  const guard = { waited: false, release() {} };
  const hold = fd => { if (fd !== null) guard.release = () => fs.closeSync(fd); return fd !== null; };
  try {
    fs.mkdirSync(dirname(guardFile), { recursive: true, mode: 0o700 });
    if (hold(await acquire(guardFile, { signal })) || !(waitMs > 0)) return guard;
    guard.waited = true;
    try { fs.writeFileSync(wantedFile(file), String(now()), { mode: 0o600 }); } catch { /* The reader in front may then stay throttled. */ }
    hold(await acquire(guardFile, { wait: true, signal, timeoutMs: waitMs }));
  } catch {
    signal?.throwIfAborted();
    debug('read_failed');
  }
  return guard;
}

export async function saveInventorySnapshot(snapshot, file = inventorySnapshotFile(), now = Date.now) {
  if (!file || !validSnapshot(snapshot)) return;
  const at = now(), previous = lastAttempt.get(file);
  // A bridge waiting for this read cannot use a snapshot older than its own request.
  const throttled = readAt => at - readAt < writeIntervalMs && lastWantedAt(file) < readAt;
  if (previous !== undefined && throttled(previous)) return;
  lastAttempt.set(file, at);
  let guard;
  try {
    const recent = loadInventorySnapshot(file);
    if (recent && (recent.readAt >= snapshot.readAt || throttled(recent.readAt))) return;
    fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    // Reuse the sweep's kernel lock: a paused writer cannot lose its lock to a
    // lease expiry and later overwrite a newer snapshot. Contention never queues.
    guard = await acquireKernelGuard(`${file}.guard`);
    if (guard === null) { debug('writer_busy'); return; }
    const current = loadInventorySnapshot(file);
    if (current && (current.readAt >= snapshot.readAt || throttled(current.readAt))) return;
    replaceSnapshot(file, snapshot);
  } catch { debug('write_failed'); }
  finally {
    try { if (guard !== undefined && guard !== null) fs.closeSync(guard); } catch { /* Best-effort lock cleanup. */ }
  }
}

export const withoutWindows = (snapshot, gone) => snapshot.inventory.some(window => gone(window.id))
  ? { ...snapshot, inventory: snapshot.inventory.filter(window => !gone(window.id)) } : snapshot;

// Drops a window this bridge closed from the shared snapshot, which keeps its age. A
// busy writer is publishing a newer one; the closed-window record covers that gap.
export async function forgetInventoryWindow(windowId, file = inventorySnapshotFile()) {
  if (!file) return;
  const listed = () => {
    const snapshot = loadInventorySnapshot(file), pruned = snapshot && withoutWindows(snapshot, id => id === windowId);
    return pruned !== snapshot ? pruned : null;
  };
  let guard;
  try {
    if (!listed()) return;
    guard = await acquireKernelGuard(`${file}.guard`);
    const pruned = guard === null ? null : listed();
    if (pruned) replaceSnapshot(file, pruned);
  } catch { debug('write_failed'); }
  finally { try { if (guard !== undefined && guard !== null) fs.closeSync(guard); } catch { /* Best-effort lock cleanup. */ } }
}

export function loadInventoryTimeout(file = inventoryTimeoutFile()) {
  if (!file) return null;
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) { debug('unsafe_file'); return null; }
    const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!validTimeout(value)) { debug('invalid_snapshot'); return null; }
    return { timeoutAt: value.timeoutAt, pid: value.pid };
  } catch (error) {
    // No file is the normal state, checked on every read-only call: not worth a line.
    if (error.code !== 'ENOENT') debug(error instanceof SyntaxError ? 'invalid_snapshot' : 'read_failed');
    return null;
  } finally { try { if (fd !== undefined) fs.closeSync(fd); } catch { /* Best-effort cooldown read. */ } }
}

// Best effort, without the snapshot's kernel lock: two timeouts racing here are
// milliseconds apart, so either one starts the same cooldown. A record dated after
// now (a clock that stepped back) is replaced, or it would block new ones until then.
export function saveInventoryTimeout(record, file = inventoryTimeoutFile(), now = Date.now) {
  if (!file || !validTimeout(record)) return;
  let temporary;
  try {
    const existing = loadInventoryTimeout(file);
    if (existing && existing.timeoutAt >= record.timeoutAt && existing.timeoutAt <= now()) return;
    fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ timeoutAt: record.timeoutAt, pid: record.pid }), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch { debug('write_failed'); }
  finally { try { if (temporary) fs.unlinkSync(temporary); } catch { /* Already renamed, or best-effort cleanup. */ } }
}

// startedAt: when the native read began. What changed after that may be missing from it,
// however late it finished. Snapshots of older bridges have none.
export const inventorySnapshot = (inventory, readAt, startedAt) => ({ readAt, ...(startedAt === undefined ? {} : { startedAt }), pid: process.pid, build: getLogBuild(), inventory });
export const snapshotStartedAt = snapshot => snapshot.startedAt ?? snapshot.readAt;
