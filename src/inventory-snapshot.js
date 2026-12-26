import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireKernelGuard } from './window-sweep.js';
import { contextMemoryFile } from './context-memory.js';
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

export async function saveInventorySnapshot(snapshot, file = inventorySnapshotFile(), now = Date.now) {
  if (!file || !validSnapshot(snapshot)) return;
  const at = now(), previous = lastAttempt.get(file);
  if (previous !== undefined && at - previous < writeIntervalMs) return;
  lastAttempt.set(file, at);
  let guard, temporary;
  try {
    const recent = loadInventorySnapshot(file);
    if (recent && (recent.readAt >= snapshot.readAt || at - recent.readAt < writeIntervalMs)) return;
    fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    // Reuse the sweep's kernel lock: a paused writer cannot lose its lock to a
    // lease expiry and later overwrite a newer snapshot. Contention never queues.
    guard = await acquireKernelGuard(`${file}.guard`);
    if (guard === null) { debug('writer_busy'); return; }
    const current = loadInventorySnapshot(file);
    if (current && (current.readAt >= snapshot.readAt || at - current.readAt < writeIntervalMs)) return;
    temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(snapshot), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch { debug('write_failed'); }
  finally {
    try { if (temporary) fs.unlinkSync(temporary); } catch { /* Already renamed, or best-effort cleanup. */ }
    try { if (guard !== undefined && guard !== null) fs.closeSync(guard); } catch { /* Best-effort lock cleanup. */ }
  }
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

export const inventorySnapshot = (inventory, readAt) => ({ readAt, pid: process.pid, build: getLogBuild(), inventory });
