import { AsyncLocalStorage } from 'node:async_hooks';
import { stateDir } from "./paths.js";
import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const ownerContext = new AsyncLocalStorage();
// ps lstart has whole-second resolution; the skew also absorbs small clock steps.
export const START_SKEW_MS = 5_000;
const START_CACHE_MS = 2_000;
const OWN_START_RETRY_MS = 60_000;

// kill(pid, 0) only proves some process holds the number. macOS recycles PIDs
// in minutes under load, so the start time is the process identity.
// Returns epoch ms, null when ps lists no such process, and throws when ps
// itself fails or prints something unreadable.
export function readProcessStartTime(pid, { exec = execFileSync } = {}) {
  let stdout;
  try {
    stdout = exec('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 1500, maxBuffer: 4096,
      stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C' } });
  } catch (error) {
    // ps exits 1 with no rows for a PID that is gone.
    if (error?.status === 1 && !error.signal && !String(error.stdout ?? '').trim()) return null;
    throw error;
  }
  const text = String(stdout).trim();
  if (!text) return null;
  const start = Date.parse(text);
  if (!Number.isFinite(start)) throw new Error(`Unreadable ps lstart for pid ${pid}`);
  return start;
}

const asTime = value => typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
// The latest moment the owner can have started: a daemon starts before its
// daemonStartedAt stamp, and any owner starts before it writes its record.
const startCeiling = expected => {
  const daemon = expected.sessionId ? asTime(expected.daemonStartedAt) : NaN;
  return Number.isFinite(daemon) ? daemon : asTime(expected.createdAt);
};

export function createPidAlive({ kill = (pid, signal) => process.kill(pid, signal), readStartTime = readProcessStartTime,
  now = Date.now, cacheMs = START_CACHE_MS, selfPid = process.pid } = {}) {
  const cache = new Map();
  const signalled = pid => { try { kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; } };
  const startOf = pid => {
    const hit = cache.get(pid);
    if (hit && (pid === selfPid || now() - hit.at < cacheMs)) return hit.start;
    const start = readStartTime(pid);
    if (start === null) cache.delete(pid); else cache.set(pid, { start, at: now() });
    return start;
  };
  return function pidAlive(pid, expected) {
    if (!Number.isInteger(pid) || pid <= 0 || !signalled(pid)) return false;
    if (!expected || typeof expected !== 'object') return true;
    const recorded = Number.isFinite(expected.ownerStartTime) ? expected.ownerStartTime : null;
    const ceiling = recorded === null ? startCeiling(expected) : NaN;
    if (recorded === null && !Number.isFinite(ceiling)) return true;
    let start;
    // A ps failure must never get a live owner's windows swept.
    try { start = startOf(pid); } catch { return true; }
    if (start === null) return signalled(pid);
    if (recorded !== null) return Math.abs(start - recorded) <= START_SKEW_MS;
    // Born after the owner wrote its record: the PID was recycled.
    return start <= ceiling + START_SKEW_MS;
  };
}

// pidAlive(pid) is kill(pid, 0); pidAlive(pid, entry) also proves the live
// process is the entry's owner. Dead PIDs never spawn ps.
export const pidAlive = createPidAlive();

let ownStart, ownStartFailedAt = -Infinity;
export function ownProcessStartTime({ read = readProcessStartTime, now = Date.now } = {}) {
  if (ownStart !== undefined || now() - ownStartFailedAt < OWN_START_RETRY_MS) return ownStart;
  try { ownStart = read(process.pid) ?? undefined; } catch {}
  if (ownStart === undefined) ownStartFailedAt = now();
  return ownStart;
}

// Read lazily: most owner comparisons never need it.
const stdioOwner = Object.freeze({ pid: process.pid, get ownerStartTime() { return ownProcessStartTime(); } });
export const currentOwner = () => ownerContext.getStore() || stdioOwner;
export const ownerMatches = (entry, owner = currentOwner()) => entry.pid === owner.pid &&
  (entry.sessionId || null) === (owner.sessionId || null) &&
  (!entry.sessionId || entry.daemonStartedAt === owner.daemonStartedAt) &&
  // A record from an earlier process that held this PID is not ours.
  (!Number.isFinite(entry.ownerStartTime) || !Number.isFinite(owner.ownerStartTime) || Math.abs(entry.ownerStartTime - owner.ownerStartTime) <= START_SKEW_MS);
export const sessionHash = id => createHash('sha256').update(id).digest('hex').slice(0, 24);
export const ownerIds = owner => owner?.sessionId ? { session: sessionHash(owner.sessionId), transport: 'http' } : {};
export function entryAlive(entry, { alive = pidAlive, dir = process.env.DIA_AGENT_WINDOW_DIR || join(stateDir(), 'windows'), now = Date.now(), graceMs = 30_000, ignoreSession = false } = {}) {
  if (currentOwner().closing && ownerMatches(entry)) return false;
  if (!entry.sessionId || ignoreSession) return alive(entry.pid, entry);
  let state;
  try { state = JSON.parse(readFileSync(join(dir, 'sessions', `${entry.pid}.json`), 'utf8')); } catch {}
  if (!alive(entry.pid, entry)) return Boolean(state?.daemonStartedAt === entry.daemonStartedAt && now - state.heartbeatAt < graceMs);
  // An unreadable heartbeat is conservative: never sweep another live daemon.
  if (!state) return true;
  if (state.daemonStartedAt !== entry.daemonStartedAt) return false;
  return state.sessions.includes(entry.sessionId);
}
export function publishSessions({ dir, pid = process.pid, daemonStartedAt, sessions, details = {}, ownerStartTime = pid === process.pid ? ownProcessStartTime() : undefined }) {
  const folder = join(dir, 'sessions');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, `${pid}.json`), temporary = `${file}.${randomUUID()}.tmp`;
  try { writeFileSync(temporary, JSON.stringify({ pid, daemonStartedAt, ...(Number.isFinite(ownerStartTime) ? { ownerStartTime } : {}), heartbeatAt: Date.now(), sessions: [...sessions], details }), { mode: 0o600 }); renameSync(temporary, file); }
  finally { try { unlinkSync(temporary); } catch {} }
}

// Keep dead owners' heartbeat for the crash grace, but report each lost session once.
export function recoverSessions({ dir, pid = process.pid, alive = pidAlive, now = Date.now() }) {
  const folder = join(dir, 'sessions');
  let names; try { names = readdirSync(folder); } catch { return []; }
  const lost = [];
  for (const name of names.filter(name => /^\d+\.json$/.test(name))) {
    const file = join(folder, name); let state;
    try { state = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
    if (!Number.isInteger(state?.pid) || state.recoveredAt || (state.pid !== pid && alive(state.pid, { createdAt: state.daemonStartedAt, ownerStartTime: state.ownerStartTime })) || !Array.isArray(state.sessions)) continue;
    for (const id of state.sessions) if (typeof id === 'string') lost.push({ sessionId: id,
      durationMs: Math.max(0, now - (state.details?.[id]?.openedAt || state.heartbeatAt || now)), toolCalls: state.details?.[id]?.toolCalls || 0 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try { writeFileSync(temporary, JSON.stringify({ ...state, recoveredAt: now }), { mode: 0o600 }); renameSync(temporary, file); }
    finally { try { unlinkSync(temporary); } catch {} }
  }
  return lost;
}
