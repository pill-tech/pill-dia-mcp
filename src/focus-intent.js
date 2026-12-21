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
    try {
      if (inFlight === 0 && lastAt === null) { rmSync(file, { force: true }); return; }
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temp = `${file}.${randomUUID()}.tmp`;
      try { writeFileSync(temp, JSON.stringify({ pid, inFlight, inFlightSince, lastAt }), { mode: 0o600 }); renameSync(temp, file); }
      finally { rmSync(temp, { force: true }); }
    } catch { /* Best effort. */ }
  };
  const othersCover = guardStartedAt => {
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
      if (live ? at0 - newest > pruneMs : !fresh(last, at0)) {
        try { if (readText(path) === text) rmSync(path, { force: true }); } catch { /* Best effort. */ }
      }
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
    }
  };
}

// One tracker per state dir in this process, shared by all its bridges.
const shared = new Map();
export function sharedFocusIntent({ dir, ...options }) {
  if (!shared.has(dir)) shared.set(dir, createFocusIntent({ dir, ...options }));
  return shared.get(dir);
}
