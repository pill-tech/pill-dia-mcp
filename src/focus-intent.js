import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// dia_tab_focus and dia_profile_focus bring Dia to the front on purpose. The
// window-create focus guard (keepFocus) gives focus back to the app that was in
// front when Dia takes it; without this marker its after-check, 250 ms after a
// native create, would read Dia in front and undo a focus that ran alongside.
//
// Which app is in front is machine-wide, while a focus and a create can run in
// different bridges: per-session bridges in one daemon process, or Pill's
// per-thread stdio servers in separate processes. So every bridge of a process
// shares one tracker per state dir (sharedFocusIntent), and the tracker mirrors
// its state to focus-intent-<pid>.state there for other processes to read.
//
// covers(guardStartedAt) is true while any focus is in flight (a focus that
// later throws still counts while it runs), and for TTL ms after a focus
// returned, measured from its return to the guard's after-read, but only for a
// guard that started before that return: a guard that starts later read the
// front app after the focus and restores as usual. A focus that throws leaves no
// post-return marker behind.
//
// inFlight() leaves the post-return time out: a check that reads Dia's live window
// order sees where a returned focus left it, and needs to wait only for a running one.
export const FOCUS_INTENT_TTL_MS = 2_000;
// Bounds another process's in-flight row: the osascript timeout is 25 s, so a
// row older than this is a process that died or hung mid-focus.
export const FOCUS_INTENT_MAX_IN_FLIGHT_MS = 30_000;
// Another process's idle row older than this is removed by the next reader.
export const FOCUS_INTENT_PRUNE_MS = 60_000;
const MARKER = /^focus-intent-([1-9]\d*)\.state$/;
const readText = file => { try { return readFileSync(file, 'utf8'); } catch { return null; } };
const parse = text => { try { return JSON.parse(text); } catch { return null; } };
const time = value => Number.isFinite(value) ? value : null;
// Replaces a row whole, readable by this user alone; null removes it. Callers treat
// disk as best effort.
function writeRow(dir, file, row) {
  if (row === null) { rmSync(file, { force: true }); return; }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, JSON.stringify(row), { mode: 0o600 }); renameSync(temp, file); }
  finally { rmSync(temp, { force: true }); }
}
// Removes another process's row only if it is still the one that was read.
function pruneRow(path, text) {
  try { if (readText(path) === text) rmSync(path, { force: true }); } catch { /* Best effort. */ }
}

export function createFocusIntent({ now = Date.now, ttlMs = FOCUS_INTENT_TTL_MS, maxInFlightMs = FOCUS_INTENT_MAX_IN_FLIGHT_MS,
  pruneMs = FOCUS_INTENT_PRUNE_MS, dir = null, pid = process.pid, alive = () => true } = {}) {
  let inFlight = 0, inFlightSince = null, lastAt = null;
  const file = dir ? join(dir, `focus-intent-${pid}.state`) : null;
  // Wall-clock times compare across processes; a time ahead of this clock by
  // more than the TTL is bogus skew, not a recent focus.
  const fresh = (at, at0) => at !== null && at0 - at <= ttlMs && at - at0 <= ttlMs;
  const recent = (at, guardStartedAt, at0) => at !== null && at >= guardStartedAt && fresh(at, at0);
  // Disk is best effort: a failed write or read never changes a focus result.
  const publish = () => {
    if (!file) return;
    try { writeRow(dir, file, inFlight === 0 && lastAt === null ? null : { pid, inFlight, inFlightSince, lastAt }); }
    catch { /* Best effort. */ }
  };
  // Whether another process has a focus running or, for a guard, one that returned
  // since it started. Left out, guardStartedAt counts running ones only.
  const othersCover = (guardStartedAt = Infinity) => {
    let names;
    try { names = readdirSync(dir); } catch { return false; }
    const at0 = now();
    let covered = false;
    for (const name of names) {
      const owner = Number(MARKER.exec(name)?.[1]);
      if (!owner || owner === pid) continue;
      const path = join(dir, name), text = readText(path), row = parse(text);
      if (!row || row.pid !== owner) continue;
      const live = alive(owner);
      const since = time(row.inFlightSince), last = time(row.lastAt);
      const running = live && row.inFlight > 0 && since !== null && at0 - since <= maxInFlightMs && since - at0 <= ttlMs;
      if (running || recent(last, guardStartedAt, at0)) { covered = true; continue; }
      // Prune what can never count again: a dead process's row once its post-return
      // marker expired, or a live (or reused) pid's idle or stuck row long past use.
      const newest = Math.max(since ?? -Infinity, last ?? -Infinity);
      if (live ? at0 - newest > pruneMs : !fresh(last, at0)) pruneRow(path, text);
    }
    return covered;
  };
  return {
    now,
    // Runs an intentional focus. Only a returned call leaves the post-return marker.
    async run(fn) {
      if (inFlight++ === 0) inFlightSince = now();
      publish();
      try {
        const result = await fn();
        lastAt = now();
        return result;
      } finally {
        if (--inFlight === 0) inFlightSince = null;
        publish();
      }
    },
    // Whether Dia being in front now may be an intentional focus that overlapped a
    // guard started at guardStartedAt. The guard asks only when it reads Dia in
    // front, so the directory scan for other processes stays rare.
    covers(guardStartedAt) {
      if (inFlight > 0 || recent(lastAt, guardStartedAt, now())) return true;
      return Boolean(dir) && othersCover(guardStartedAt);
    },
    // Whether an intentional focus is running now, in this process or a live one.
    inFlight() {
      return inFlight > 0 || Boolean(dir) && othersCover();
    }
  };
}

// One tracker per state dir in this process, shared by all its bridges.
const shared = new Map();
export function sharedFocusIntent({ dir, ...options }) {
  if (!shared.has(dir)) shared.set(dir, createFocusIntent({ dir, ...options }));
  return shared.get(dir);
}

// Agent windows a create opened over the user's Dia window and has not put behind it
// yet. Creates overlap, in one process or in several, so a create restoring the user's
// window must not take another create's window for it. Mirrored like the focus intent,
// to focus-restore-<pid>.state.
//
// A mark is held for one restore, seconds at most. One older than this belongs to a
// create that hung or died, and its window counts as any other again.
export const FOCUS_RESTORE_MAX_AGE_MS = 30_000;
// A restore that failed leaves its window over the user's, so its mark stays this much
// longer. Short, because a user can also choose that window, and it then is a target.
export const FAILED_RESTORE_MARK_TTL_MS = 10_000;
// Reasons that mean there was nothing to restore. Any other one is a failure.
const RESTORE_SKIPS = new Set(['app_not_frontmost', 'agent_not_frontmost', 'focus_intent', 'previous_minimized', 'previous_missing']);
export const isFailedRestore = ({ restored, reason }) => restored !== true && !RESTORE_SKIPS.has(reason);
const RESTORE_MARKER = /^focus-restore-([1-9]\d*)\.state$/;

export function createFocusRestore({ now = Date.now, maxAgeMs = FOCUS_RESTORE_MAX_AGE_MS, dir = null, pid = process.pid, alive = () => true } = {}) {
  const marks = new Set();
  const file = dir ? join(dir, `focus-restore-${pid}.state`) : null;
  // A clock that went backwards must not keep a mark for good.
  const fresh = ({ at, expiresAt }, at0) => Number.isFinite(at) && Math.abs(at0 - at) <= maxAgeMs &&
    (expiresAt === undefined || Number.isFinite(expiresAt) && at0 <= expiresAt);
  const own = at0 => {
    for (const mark of marks) if (!fresh(mark, at0)) marks.delete(mark);
    return [...marks];
  };
  const publish = () => {
    if (!file) return;
    const windows = own(now());
    try { writeRow(dir, file, windows.length ? { pid, windows } : null); } catch { /* Best effort. */ }
  };
  const others = at0 => {
    let names;
    try { names = readdirSync(dir); } catch { return []; }
    return names.flatMap(name => {
      const owner = Number(RESTORE_MARKER.exec(name)?.[1]);
      if (!owner || owner === pid) return [];
      const path = join(dir, name), text = readText(path), row = parse(text);
      if (!row || row.pid !== owner || !Array.isArray(row.windows)) return [];
      const live = alive(owner) ? row.windows.filter(mark => typeof mark?.id === 'string' && fresh(mark, at0)) : [];
      if (!live.length) pruneRow(path, text);
      return live;
    });
  };
  return {
    // Returns the release, safe to call more than once. With retainMs it keeps the mark
    // for that long instead, never past its own maximum age.
    mark(windowId) {
      const mark = { id: String(windowId), at: now() };
      marks.add(mark);
      publish();
      return ({ retainMs } = {}) => {
        if (!marks.has(mark)) return;
        if (retainMs > 0) mark.expiresAt = Math.min(now() + retainMs, mark.at + maxAgeMs);
        else marks.delete(mark);
        publish();
      };
    },
    // Drops this process's marks of a window that closed or was focused on purpose.
    clear(windowId) {
      const cleared = [...marks].filter(mark => mark.id === String(windowId));
      for (const mark of cleared) marks.delete(mark);
      if (cleared.length) publish();
    },
    // Every window id marked now, by this process or a live one.
    snapshot() {
      const at0 = now();
      return [...new Set([...own(at0), ...(dir ? others(at0) : [])].map(mark => mark.id))];
    }
  };
}

const sharedRestores = new Map();
export function sharedFocusRestore({ dir, ...options }) {
  if (!sharedRestores.has(dir)) sharedRestores.set(dir, createFocusRestore({ dir, ...options }));
  return sharedRestores.get(dir);
}
