import { mkdirSync, openSync, writeFileSync, appendFileSync, closeSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { WINDOW_STATE_DIR, pidAlive, classifyWindows, expireDeadPendingWindows, recordClosedWindow, requestWindowClose } from './windows.js';
import { logContext, emit, getLogOrigin } from "./toollog.js";
import { inventoryCall, throwIfCancelled, withinCall } from './inventory-context.js';
import { PROCESS_LOCAL_SWEEP_FAILURES, SWEEP_STOPPED, sweepFailureMetadata, acquireLockCause, LOCK_TTL_MS } from './sweep-metadata.js';
import { inventorySnapshotFile } from './inventory-snapshot.js';
import { reportLongLivedWindows } from './long-lived-windows.js';
import { completeInventory, observeWindows, reconcileGoneWindows, restartEvidence } from './gone-windows.js';
import { SAMPLE_CODES } from './resource-sample.js';
import { ownerMatches, entryAlive, withinOrphanGrace, orphanGraceMs, pidOrphanGraceMs } from './session-owner.js';
import { pruneBridgeState } from './state-prune.js';
import { readScriptActivity } from './osascript-inflight.js';

export const devMaintenanceDisabled = (env = process.env, origin = getLogOrigin()) => origin === 'dev' && env.DIA_DEV_DISABLE_MAINTENANCE === '1';

// True when the registry holds an entry only a native sweep can settle: a pending
// creation, a requested or unfinished close, or a window whose owner is gone. A
// clean registry needs no startup sweep; the periodic timer still runs. A dead
// owner's keepOpen window is kept, not closed, and a window still held for its
// owner (orphan grace) is not closed yet: neither is startup work.
export function hasSweepWork(registry, { alive = pidAlive, dir = WINDOW_STATE_DIR, now = Date.now(), logicalGraceMs = orphanGraceMs(), pidGraceMs = pidOrphanGraceMs() } = {}) {
  try {
    return registry.some(entry => {
      if (entry.pending || entry.closeRequested || entry.closing) return true;
      if (entryAlive(entry, { alive, dir, now, logicalGraceMs })) return false;
      if (entry.keepOpen) return false;
      return !withinOrphanGrace(entry, { now, logicalGraceMs: 0, pidGraceMs });
    });
  } catch { return true; }
}
const SWEEP_DEADLINE_MS = 90_000;
const read = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };

// flock is held by this process's open file description, including after the
// helper exits. The stable guard inode is never unlinked: kernel release on
// process death avoids the stale-directory ABA race of mkdir-based locks.
// shared: any number of holders at once, but none beside an exclusive one.
// Null means another holder has it, so only without wait. A waiting caller gets the lock
// or an error: the helper exits 75 for every failed flock, and a waiting one is never busy.
export async function acquireKernelGuard(file, { wait = false, shared = false, signal, timeoutMs = wait ? 90_000 : 5000, perl = '/usr/bin/perl' } = {}) {
  const fd = openSync(file, 'a+', 0o600);
  const helper = spawn(perl, ['-MFcntl=:flock', '-e',
    `open(my $guard, "+<&=3") or exit 70; exit(flock($guard, ${shared ? 'LOCK_SH' : 'LOCK_EX'}${wait ? '' : ' | LOCK_NB'}) ? 0 : 75);`],
  { stdio: ['ignore', 'ignore', 'ignore', fd] });
  try {
    const code = await new Promise((resolve, reject) => {
      const abort = () => { helper.kill(); reject(signal.reason); };
      const timer = setTimeout(() => { helper.kill(); reject(new Error('Window lock helper timed out')); }, timeoutMs);
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
      helper.once('error', error => { cleanup(); reject(error); });
      helper.once('exit', code => { cleanup(); resolve(code); });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
    if (code === 75 && !wait) { closeSync(fd); return null; }
    if (code !== 0) throw new Error('Sweep lock helper failed');
    return fd;
  } catch (error) { closeSync(fd); throw error; }
}

// diagnostics is write-only for logging: the stage reached and the holder record
// read under the guard. It never changes what the lock decides.
export async function acquireSweepLock({ dir = WINDOW_STATE_DIR, now = Date.now, alive = pidAlive, pid = process.pid, diagnostics = {} } = {}) {
  diagnostics.stage = 'guard';
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'sweep.lock');
  const guard = await acquireKernelGuard(join(dir, 'sweep.guard'));
  if (guard === null) return null;
  const token = randomUUID();
  try {
    diagnostics.stage = 'check';
    throwIfCancelled();
    const previous = read(file);
    diagnostics.holder = previous;
    let exists = false, age = 0;
    try { age = now() - (previous?.startedAt ?? statSync(file).mtimeMs); exists = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (exists) {
      if (age <= LOCK_TTL_MS && (!previous || alive(previous.pid, { createdAt: previous.startedAt }))) { closeSync(guard); return null; }
      rmSync(file);
    }
    diagnostics.stage = 'write';
    const fd = openSync(file, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify({ pid, startedAt: now(), token })); } finally { closeSync(fd); }
  } catch (error) { closeSync(guard); throw error; }
  let released = false;
  const assertLeader = () => {
    throwIfCancelled();
    const current = read(file);
    if (released || current?.token !== token || now() - current.startedAt >= LOCK_TTL_MS) throw new Error('Sweep leadership expired');
  };
  return { guardFd: guard, assertLeader, release: async () => {
    if (released) return;
    released = true;
    try { if (read(file)?.token === token) rmSync(file); } finally { closeSync(guard); }
  } };
}

export function createWindowSweeper({ readInventory, readRegistry, sweepAgentWindows, close, targets, closeTarget,
  register, registerIfAbsent, retain, unregister, unregisterPending, requestClose = entry => requestWindowClose(entry, dir), getWindowForTarget, logger,
  forgetWindow = id => readInventory?.forgetWindow?.(id), recordClosed = (entry, closedAt) => recordClosedWindow(entry, { dir, closedAt }),
  resourceSample, idleFreeze, longLived = reportLongLivedWindows, goneEvidence = restartEvidence, pruneState = pruneBridgeState,
  dir = WINDOW_STATE_DIR, acquire = acquireSweepLock, alive = pidAlive, now = Date.now, schedule = setInterval, cancel = clearInterval, origin = getLogOrigin(),
  // Machine-wide AppleScript calls in flight. Test processes share one marker
  // folder across files, so they inject this rather than read each other's.
  scriptActivity = process.env.NODE_TEST_CONTEXT ? () => null : readScriptActivity,
  // A background sweep that yielded to a busy osascript retries once soon,
  // instead of waiting a whole interval.
  contentionRetryMs = Number(process.env.DIA_SWEEP_CONTENTION_RETRY_MS) || 15_000, scheduleRetry = setTimeout, cancelRetry = clearTimeout,
  logicalGraceMs = orphanGraceMs(), pidGraceMs = pidOrphanGraceMs(),
  intervalMs = Number(process.env.DIA_SWEEP_INTERVAL_MS) || 600_000,
  startupMinMs = Number(process.env.DIA_STARTUP_SWEEP_MIN_MS) || 120_000,
  failureCooldownMs = Number(process.env.DIA_SWEEP_FAILURE_COOLDOWN_MS) || 60_000,
  longLivedIntervalMs = Number(process.env.DIA_LONG_LIVED_INTERVAL_MS) || 3_600_000,
  snapshotFile = inventorySnapshotFile(),
  expireMs = Number(process.env.DIA_PENDING_EXPIRE_MS) || 1_800_000 } = {}) {
  const disabled = devMaintenanceDisabled(process.env, origin);
  let timer, retryTimer = null, active = false, stopped = false, startupDone = false, running, controller, runMetadata;
  // One pending retry at most: repeated skips never stack timers, and a retry
  // that is skipped again schedules none, so each startup or timer pass retries once.
  const retryAfterContention = trigger => {
    if (stopped || !active || retryTimer || !(contentionRetryMs > 0)) return;
    retryTimer = scheduleRetry(() => {
      retryTimer = null;
      if (!stopped && active) void Promise.resolve(run(trigger, undefined, false, { retry: true })).catch(() => {});
    }, contentionRetryMs);
    retryTimer?.unref?.();
  };
  const lastFile = join(dir, 'sweep-last-run');
  // Older live bridges replace lastFile with {at} on every pre-create sweep.
  // Keep periodic progress and consumed skip offsets outside their write path.
  const scheduleFile = join(dir, 'sweep-schedule');
  // Append-only bytes let lock losers count a skip without racing a shared
  // read/modify/write. The stamp records the consumed offset under the guard.
  const skipsFile = join(dir, 'sweep-startup-skips');
  const skipOffset = () => { try { return statSync(skipsFile).size; } catch { return 0; } };
  const cooldownMs = streak => Math.min(intervalMs,
    (Number.isSafeInteger(failureCooldownMs) && failureCooldownMs > 0 ? failureCooldownMs : 60_000) * 2 ** Math.min(streak - 1, 53));
  const execute = async (trigger, initial, metadata, changed, retry = false) => {
    const started = now(), failures = [];
    const props = { trigger, closed: 0, closedWindows: [], closedWindowsTruncated: 0,
      keepOpenOrphans: 0, otherAgent: 0, user: 0, unknown: 0, pendingPruned: 0, failures };
    let phase = 'acquire_lock', inventoryFailed = false;
    const errorSteps = new Map();
    // Nested helpers catch individual failures and continue. Remember the leaf
    // operation so their onFailure callback cannot lose the original step.
    const trace = (step, operation) => typeof operation !== 'function' ? operation : (...args) => {
      const record = error => { if (!errorSteps.has(error)) errorSteps.set(error, step); throw error; };
      try {
        const result = operation(...args);
        return result && typeof result.then === 'function' ? Promise.resolve(result).catch(record) : result;
      } catch (error) { return record(error); }
    };
    const at = (step, operation) => { phase = step; return trace(step, operation)(); };
    const lockDiagnostics = {};
    const failure = (error, step = errorSteps.get(error) || phase) => {
      const detail = sweepFailureMetadata(error, step);
      if (detail.failedStep === 'acquire_lock' && !props.lockCause) {
        try {
          // The holder read under the guard is exact; otherwise read the file now.
          const holder = Object.hasOwn(lockDiagnostics, 'holder') ? lockDiagnostics.holder : read(join(dir, 'sweep.lock'));
          props.lockCause = acquireLockCause(error, { holder, alive, now: now(), stage: lockDiagnostics.stage });
        } catch { /* Logging only. */ }
      }
      if (!PROCESS_LOCAL_SWEEP_FAILURES.has(detail.failureClass) && (['read_inventory', 'confirm_inventory'].includes(detail.failedStep)
        || ['inventory_unavailable', 'apple_event_timeout'].includes(detail.failureClass))) inventoryFailed = true;
      if (!failures.includes(detail.failureClass)) failures.push(detail.failureClass);
      if (!props.failedStep) Object.assign(props, { failedStep: detail.failedStep, errorCode: detail.errorCode });
    };
    let lock, snapshot, inventoryReadAt, skipped = false, freshStartup = false, stamp = {};
    const assertLeader = trace('assert_leader', () => lock.assertLeader());
    const entriesSeen = new Map();
    const registry = trace('read_registry', () => {
      const entries = readRegistry();
      for (const entry of entries) if (!entry.pending && entry.windowId) entriesSeen.set(entry.windowId, { ...entry });
      return entries;
    });
    const readTargets = trace('read_targets', () => withinCall(targets()));
    const registered = operation => typeof operation !== 'function' ? operation : (...args) => {
      const result = operation(...args);
      if (result) changed();
      return result;
    };
    const removed = operation => typeof operation !== 'function' ? operation : (...args) => {
      const result = operation(...args);
      changed();
      return result;
    };
    const registrations = { register: trace('register_window', registered(register)), registerIfAbsent: trace('register_window', registered(registerIfAbsent)),
      retain: trace('retain_window', registered(retain)), unregister: trace('unregister_window', removed(unregister)), unregisterPending: trace('unregister_pending', removed(unregisterPending)) };
    const freshState = async (initialState, step) => at(step, async () => {
      inventoryReadAt = now();
      const state = initialState && !initialState.inventoryShared && !initialState.inventoryReused ? initialState : await withinCall(readInventory({ retry: true }));
      if (!state || !Array.isArray(state.inventory)) throw Object.assign(new Error('Sweep inventory unavailable'), { code: 'INVENTORY_UNAVAILABLE' });
      throwIfCancelled();
      if (state.inventoryStale) throw Object.assign(new Error('Sweep requires fresh inventory'), { code: 'INVENTORY_STALE' });
      if (!completeInventory(state)) throw Object.assign(new Error('Sweep requires complete native inventory'), { code: 'INVENTORY_UNAVAILABLE' });
      metadata.validatedInventory ??= JSON.stringify(state.inventory);
      snapshot = state;
      if (trigger === 'startup') freshStartup = true;
      return state;
    });
    const mutations = new Set(), closedIds = new Set(), forgotten = [];
    // Before its record goes: a sibling's older snapshot still lists this window.
    const settleClosed = (id, entry) => {
      if (entry) try { recordClosed(entry, now()); } catch { /* Best effort. */ }
      forgotten.push((async () => forgetWindow(id))().catch(() => {}));
    };
    const markClosed = id => {
      changed();
      if (closedIds.has(id)) return;
      closedIds.add(id); props.closed = closedIds.size;
      const entry = entriesSeen.get(id);
      settleClosed(id, entry);
      if (!entry) return;
      if (props.closedWindows.length >= 20) { props.closedWindowsTruncated++; return; }
      try {
        const at = now();
        const age = value => {
          const timestamp = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
          return Number.isFinite(timestamp) && timestamp >= 0 ? Math.max(0, at - timestamp) : null;
        };
        props.closedWindows.push({ windowId: id, profile: entry.profileName || null,
          owner: ownerMatches(entry) ? 'this_session' : entryAlive(entry, { alive, dir: WINDOW_STATE_DIR, now: at, logicalGraceMs }) ? 'other_agent' : 'orphaned_agent',
          keepOpen: Boolean(entry.keepOpen), ownerPid: entry.pid, windowAgeMs: age(entry.createdAt), ownerIdleMs: age(entry.lastUsedAt) });
      } catch { /* Metadata must not reject a completed close or its drain promise. */ }
    };
    const trackMutation = promise => {
      const pending = Promise.resolve(promise);
      mutations.add(pending);
      pending.then(() => mutations.delete(pending), () => mutations.delete(pending));
      return pending;
    };
    const mutate = (operation, windowId) => {
      throwIfCancelled();
      assertLeader();
      // Cancellation stops the sweep's continuation, not an already dispatched
      // browser mutation. Keep its real settlement (and native child) in the
      // drain set so no successor can overlap it after the guard is released.
      const pending = inventoryCall.run({ ...inventoryCall.getStore(), signal: undefined, trackMutation, mutationGuardFd: lock.guardFd },
        () => trackMutation(operation()));
      // Dia may still list a window it was told to close; that one keeps its record.
      if (windowId) pending.then(result => result?.confirmedAbsent === false ? changed() : markClosed(windowId), () => {});
      return withinCall(pending).catch(error => {
        // A wrapper can fail before its native child exits. Stop this pass as
        // well as any successor until the dispatched mutations have drained.
        controller.abort(error);
        throw error;
      });
    };
    try {
      lock = await at('acquire_lock', () => acquire({ dir, now, alive, diagnostics: lockDiagnostics }));
      if (!lock) { skipped = true; if (trigger === 'startup') { startupDone = true; appendFileSync(skipsFile, '\n'); } return []; }
      // All bridges have timers, but only one does inventory work per interval.
      // Recheck under the lock so staggered timers don't each run a full sweep.
      phase = 'read_schedule';
      const savedSchedule = read(scheduleFile);
      stamp = savedSchedule || read(lastFile) || {};
      if (typeof stamp !== 'object' || Array.isArray(stamp)) stamp = {};
      for (const key of ['at', 'timerAt', 'failedAt', 'longLivedAt']) {
        if (!Number.isFinite(stamp[key]) || stamp[key] < 0 || stamp[key] > now()) delete stamp[key];
      }
      for (const key of ['skippedThrough', 'failStreak', 'cooldownSkips', 'contentionSkips']) {
        if (!Number.isSafeInteger(stamp[key]) || stamp[key] < 0) delete stamp[key];
      }
      if (stamp.failedAt === undefined || !stamp.failStreak) {
        delete stamp.failedAt; delete stamp.failStreak;
      }
      if ((trigger === 'startup' || trigger === 'timer') && stamp.failedAt !== undefined
        && now() - stamp.failedAt < cooldownMs(stamp.failStreak)) {
        // Only the timestamp is recovery evidence. Cached inventory must never
        // become input to expiry, sweep, or close decisions.
        const readAt = read(snapshotFile)?.readAt;
        if (!Number.isSafeInteger(readAt) || readAt <= stamp.failedAt || readAt > now()) {
          stamp.cooldownSkips = Math.min(Number.MAX_SAFE_INTEGER, (stamp.cooldownSkips || 0) + 1);
          at('write_schedule', () => writeFileSync(scheduleFile, JSON.stringify(stamp)));
          skipped = true;
          if (trigger === 'startup') { startupDone = true; appendFileSync(skipsFile, '\n'); }
          return [];
        }
      }
      if (!savedSchedule) {
        stamp.timerAt ??= stamp.at;
        // Persist migration even if this run is throttled: subsequent legacy
        // writes must not reset the first new timer's anchor either.
        at('write_schedule', () => writeFileSync(scheduleFile, JSON.stringify(stamp)));
      }
      if ((trigger === 'timer' && now() - (stamp.timerAt ?? stamp.at ?? -Infinity) < intervalMs)
        || (trigger === 'startup' && now() - (stamp.at ?? -Infinity) < startupMinMs)) {
        skipped = true;
        if (trigger === 'startup') { startupDone = true; appendFileSync(skipsFile, '\n'); }
        return [];
      }
      // A background sweep that would spawn its own osascript yields to one already
      // running on this machine (usually a tool's), instead of contending with it.
      // Only the skip is counted: no failure, cooldown or schedule change. The
      // next completed sweep reports the count; one bounded retry follows.
      if ((trigger === 'startup' || trigger === 'timer') && (!initial || initial.inventoryShared || initial.inventoryReused)) {
        let inFlight = null;
        try { inFlight = scriptActivity()?.appleScriptInFlightMachine; } catch { /* Unknown activity never blocks a sweep. */ }
        if (inFlight > 0) {
          skipped = true;
          stamp.contentionSkips = Math.min(Number.MAX_SAFE_INTEGER, (stamp.contentionSkips || 0) + 1);
          try { writeFileSync(scheduleFile, JSON.stringify(stamp)); } catch { /* Counting only. */ }
          if (!retry) retryAfterContention(trigger);
          return [];
        }
      }
      props.cooldownSkips = stamp.cooldownSkips || 0;
      delete stamp.cooldownSkips;
      if (stamp.contentionSkips) props.contentionSkips = stamp.contentionSkips;
      delete stamp.contentionSkips;
      const state = await freshState(initial, 'read_inventory');
      let windows = state.inventory;
      const readWindows = async () => {
        metadata.inventoryRefreshed = true;
        snapshot = null;
        const state = await freshState(null, 'confirm_inventory');
        return state.inventory;
      };
      // Keep the existing confirmation before forgetting absent ownership. A
      // window may have appeared while the first native snapshot was read.
      if (registry().some(entry => !entry.pending && !windows.some(window => window.id === entry.windowId))) windows = await readWindows();
      observeWindows(windows, { dir, registry: registry(), now: inventoryReadAt });
      await reconcileGoneWindows(snapshot, { dir, read: registry, unregister: id => {
        const entry = entriesSeen.get(id);
        if (entry?.closeRequested) settleClosed(id, entry);
        return registrations.unregister(id);
      }, now: now(), readAt: inventoryReadAt,
        evidence: goneEvidence, assertLeader });
      props.pendingPruned = await at('expire_pending', () => expireDeadPendingWindows({ windows, registry: registry(), targets: readTargets,
        getWindowForTarget: trace('get_target_window', getWindowForTarget), ...registrations,
        refreshRegistry: registry, alive, now: now(), expireMs, onFailure: failure, assertLeader }));
      const classified = at('classify_windows', () => classifyWindows(windows, registry(), { alive, now: now(), logicalGraceMs, dir }));
      props.keepOpenOrphans = classified.filter(window => window.owner === 'orphaned_agent' && window.keepOpen).length;
      for (const [key, owner] of [['otherAgent', 'other_agent'], ['user', 'user'], ['unknown', 'unknown']]) props[key] = classified.filter(window => window.owner === owner).length;
      const closed = await at('sweep_windows', () => sweepAgentWindows({ windows, registry: registry(),
        close: trace('close_window', id => mutate(() => close(id), id)), targets: readTargets, closeTarget: trace('close_target', id => {
        snapshot = null;
        return mutate(async () => {
          const result = await closeTarget(id);
          if (result?.success !== false) changed();
          return result;
        });
      }), ...registrations, requestClose,
        refreshRegistry: registry, readWindows, alive, now: now(), onFailure: failure, assertLeader, onClosed: markClosed,
        recordClosed: entry => settleClosed(entry.windowId, entry), forgetMissing: false, logicalGraceMs, pidGraceMs }));
      if (pruneState && trigger === 'timer') {
        // Housekeeping only: a failure is reported but never fails the sweep or
        // feeds the inventory cooldown.
        try {
          await Promise.allSettled([...mutations]);
          props.statePruned = await pruneState({ dir, inventory: snapshot?.inventory || windows, registry: registry(), now: now(),
            assertLeader, signal: inventoryCall.getStore()?.signal });
        } catch { throwIfCancelled(); props.statePruneFailed = true; }
      }
      if (longLived && trigger === 'timer' && now() - (stamp.longLivedAt ?? -Infinity) >= longLivedIntervalMs) {
        assertLeader();
        stamp.longLivedAt = now();
        // Reserve under the machine-wide lock before the ten-second sample.
        // Startup and create sweeps preserve this stamp without consuming it.
        writeFileSync(scheduleFile, JSON.stringify(stamp));
        const entries = registry();
        const report = await longLived({ inventory: (snapshot?.inventory || windows).filter(window => !closedIds.has(window.id)),
          registry: entries, alive, now, assertLeader, signal: inventoryCall.getStore()?.signal });
        assertLeader();
        stamp.longLivedResults = report.rows.map(row => {
          const entry = entries.find(entry => !entry.pending && entry.windowId === row.windowId);
          return { windowId: row.windowId, pid: entry.pid, createdAt: entry.createdAt, hot: row.hot, cpuPct: row.cpuPct, at: report.at,
            rendererCount: row.rendererCount, shared: row.shared, rssKiB: row.rssKiB, footprintKiB: row.footprintKiB };
        });
        emit('windows', 'windows.long_lived', { props: report.props });
      }
      if (idleFreeze && trigger === 'timer') {
        await at('idle_freeze', () => idleFreeze({ windows: (snapshot?.inventory || windows).filter(window => !closedIds.has(window.id)), assertLeader }));
      }
      return closed;
    } catch (error) { failure(error); return []; }
    finally {
      if (freshStartup) startupDone = true;
      await Promise.allSettled([...mutations]);
      await Promise.allSettled(forgotten);
      if (lock && !skipped && resourceSample && trigger !== 'create' && !inventoryCall.getStore()?.signal?.aborted) {
        const unavailable = code => {
          props.failedSample = true;
          props.failureCode = SAMPLE_CODES.includes(code) ? code : 'sample_error';
        };
        try {
          const offset = skipOffset();
          const result = await at('resource_sample', () => resourceSample({ trigger, skippedStartups: Math.max(0, offset - (stamp.skippedThrough || 0)),
            readInventory: () => snapshot && !snapshot.inventoryStale ? snapshot.inventory.filter(window => !closedIds.has(window.id)) : null,
            readRegistry: registry, classify: (inventory, registry) => classifyWindows(inventory, registry, { alive, now: now(), logicalGraceMs, dir }),
            signal: inventoryCall.getStore()?.signal }));
          if (result?.emitted !== false) stamp.skippedThrough = offset;
          if (result?.ok === false && result.emitted !== false) unavailable(result.failureCode);
        } catch (error) { unavailable(error?.sampleCode); }
      }
      if (lock && !skipped) {
        // Startup/create traffic must not move the periodic anchor. Otherwise
        // a machine with constant bridge churn never gets a timer sample.
        if (snapshot && !snapshot.inventoryStale && !failures.length) {
          delete stamp.failedAt; delete stamp.failStreak;
          const at = now();
          const previousAnchor = stamp.timerAt ?? stamp.at;
          const anchor = previousAnchor ?? started;
          stamp = { ...stamp, at, timerAt: trigger === 'timer' && previousAnchor !== undefined
            ? anchor + Math.max(1, Math.floor((at - anchor) / intervalMs)) * intervalMs : anchor };
          try { writeFileSync(lastFile, JSON.stringify({ at })); } catch (error) { failure(error, 'write_schedule'); }
        }
        if (inventoryFailed && (trigger === 'startup' || trigger === 'timer')) {
          stamp.failedAt = now();
          stamp.failStreak = Math.min(Number.MAX_SAFE_INTEGER, (stamp.failStreak || 0) + 1);
          props.failStreak = stamp.failStreak;
          props.cooldownMs = cooldownMs(stamp.failStreak);
        }
        try { writeFileSync(scheduleFile, JSON.stringify(stamp)); } catch (error) { failure(error, 'write_schedule'); }
      }
      try { await at('release_lock', () => lock?.release()); } catch (error) { failure(error); skipped = false; }
      if (!skipped) {
        emit('windows', 'windows.sweep', { ok: failures.length === 0, durationMs: Math.max(0, now() - started), props,
          ...(failures.length ? { error: { tag: 'operation_failed' } } : {}) });
      }
      metadata.complete = Boolean(lock && !skipped && !failures.length && !stopped && !inventoryCall.getStore()?.signal?.aborted);
    }
  };
  const run = (trigger, initial, withResult = false, { retry = false } = {}) => {
    if (stopped || disabled) return Promise.resolve(withResult ? { closed: [], changed: false, complete: false } : []);
    // The sweep owns its logging/cancellation context. Carry only the create
    // call's mutation counter across that boundary, including coalesced callers.
    const windowPhases = trigger === 'create' ? logContext.getStore()?.windowPhases : null;
    if (!running) runMetadata = { changed: false, complete: false, inventoryRefreshed: false, validatedInventory: null, phases: new Set() };
    if (windowPhases) {
      runMetadata.phases.add(windowPhases);
      if (runMetadata.changed) windowPhases.sweepChanged?.();
    }
    const metadata = runMetadata;
    // Coalescing does not prove that a caller's earlier native read contained
    // the same windows and tabs as the snapshot this sweep validated.
    const callerInventory = withResult && initial ? JSON.stringify(initial.inventory) : null;
    const result = () => withResult ? running.then(closed => ({ closed, changed: metadata.changed, complete: metadata.complete,
      inventoryRefreshed: metadata.inventoryRefreshed || callerInventory !== metadata.validatedInventory })) : running;
    if (running) return result();
    const changed = () => {
      metadata.changed = true;
      for (const phases of metadata.phases) phases.sweepChanged?.();
    };
    // Startup/timer calls need their own bounded cancellation scope; don't
    // inherit a tool's deadline or stale inventory context into the timer. A tool that
    // waits for this sweep only shares how long its reads may still queue behind others.
    const caller = withResult ? inventoryCall.getStore() : null;
    const deadlineAt = Math.min(caller?.deadlineAt ?? Infinity, Date.now() + SWEEP_DEADLINE_MS);
    running = logContext.run({ write: logger }, () => {
      controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(new Error('Sweep deadline exceeded')), SWEEP_DEADLINE_MS);
      timeout.unref();
      return inventoryCall.run({ signal: controller.signal, deadlineAt, readGuardWait: caller?.readGuardWait || {}, noAutoHeal: true, noLaunch: true,
        caller: trigger === 'startup' ? 'startup_sweep' : trigger === 'timer' ? 'periodic_sweep' : 'tool' }, () => execute(trigger, initial, metadata, changed, retry))
        .finally(() => { clearTimeout(timeout); running = null; controller = null; runMetadata = null; });
    });
    return result();
  };
  return {
    run,
    prepareCreate: initial => run('create', initial, true),
    inventoryRead: async (state, { reuseUnchanged = false } = {}) => {
      if (disabled) return;
      if (!active || startupDone || state.inventoryStale) return;
      const result = await run('startup', state, true);
      startupDone = true;
      if (reuseUnchanged && result.changed) logContext.getStore()?.windowPhases?.sweepChanged?.();
      return !reuseUnchanged || result.changed || !result.complete || result.inventoryRefreshed;
    },
    // immediate: false arms only the periodic timer and marks startup done, so
    // later tool reads do not trigger a startup sweep either.
    start: ({ immediate = true } = {}) => {
      if (disabled) return Promise.resolve([]);
      if (active) return running || Promise.resolve();
      active = true;
      stopped = false;
      timer = schedule(() => run('timer'), intervalMs);
      timer.unref?.();
      if (!immediate) { startupDone = true; return Promise.resolve([]); }
      return run('startup');
    },
    stop: () => { stopped = true; active = false; if (timer) cancel(timer); if (retryTimer) { cancelRetry(retryTimer); retryTimer = null; } controller?.abort(Object.assign(new Error('Sweep stopped'), { code: SWEEP_STOPPED })); return running; }
  };
}
