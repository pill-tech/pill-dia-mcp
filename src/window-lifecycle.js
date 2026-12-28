import { mkdirSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { loadavg } from 'node:os';
import { acquireKernelGuard } from './window-sweep.js';
import { WINDOW_STATE_DIR, readRegistry, updateWindowLifecycle, classifyWindows, pidAlive, blankRecoveredWindow } from './windows.js';
import { inventoryCall, withinCall, withInventoryCaller } from './inventory-context.js';
import { emit, errorTag, safeHost } from './toollog.js';
import { freezeTickSummary } from './freeze-metadata.js';
import { wakeBudget, frozenWakeError } from './wake-recovery.js';
import { checkFreezeProcesses } from './process-attribution.js';
import { EVIDENCE_FILE } from './renderer-evidence.js';
import { currentOwner, ownerMatches, entryAlive } from './session-owner.js';

import { provenWindowTargets, unprovenTarget } from './window-targets.js';
import { observeWindows } from './gone-windows.js';
const LOOKUP_CONCURRENCY = 8;
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const index = next++; results[index] = await fn(items[index], index); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
const identity = (a, b) => a && b && ownerMatches(a, b) && a.createdAt === b.createdAt && a.windowId === b.windowId;
const allowed = window => window && ['this_session', 'other_agent', 'orphaned_agent'].includes(window.owner) && !window.closing;
export function idleMs(entry, now) {
  const last = Number.isFinite(entry.lastUsedAt) ? entry.lastUsedAt : Date.parse(entry.createdAt);
  return Number.isFinite(last) ? Math.max(0, now - last) : null;
}

// Per-window reader/writer gate. Tool calls share an unfrozen window, so one slow tab never
// holds up its siblings; a freeze or a wake needs it alone. The kernel lock beside it says
// the same to other bridges: one LOCK_SH for all of this process's readers, or one LOCK_EX.
function createWindowGates(acquire) {
  const gates = new Map();
  const drain = (key, gate) => {
    while (gate.queue.length && !gate.writer && (gate.queue[0].shared || !gate.readers)) {
      const next = gate.queue.shift();
      if (next.shared) gate.readers++; else gate.writer = true;
      next.resolve(true);
    }
    if (!gate.readers && !gate.writer && !gate.queue.length && gates.get(key) === gate) gates.delete(key);
  };
  // Resolves to true once entered. False: busy without wait, or a wake that waited here
  // was overtaken by another's, after which a shared lease may be all it needs.
  const enter = (key, gate, shared, wait, signal) => {
    if (!gate.queue.length && !gate.writer && (shared || !gate.readers)) {
      if (shared) gate.readers++; else gate.writer = true;
      return true;
    }
    if (!wait) return false;
    return new Promise((resolve, reject) => {
      const settle = done => value => { signal?.removeEventListener('abort', abort); done(value); };
      const waiter = { shared, resolve: settle(resolve) };
      const abort = () => {
        gate.queue.splice(gate.queue.indexOf(waiter), 1);
        settle(reject)(signal.reason);
        drain(key, gate);
      };
      gate.queue.push(waiter);
      if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
    });
  };
  // One lock for all readers, so none of their signals ends it for the others.
  const holdShared = (gate, file) => gate.lock ||= (() => {
    const controller = new AbortController(), lock = { controller };
    lock.fd = (async () => {
      const fd = await acquire(file, { wait: true, shared: true, signal: controller.signal });
      if (fd === null) throw new Error('Window guard unavailable');
      return lock.held = fd;
    })();
    // A failed acquisition is not kept: the next reader tries again.
    lock.fd.catch(() => { if (gate.lock === lock) gate.lock = null; });
    return lock;
  })();
  const dropShared = lock => {
    if (!lock) return;
    if (lock.held !== undefined) { closeSync(lock.held); return; }
    lock.controller.abort(new Error('Window guard no longer needed'));
    lock.fd.then(closeSync, () => {});
  };
  const once = fn => { let done = false; return () => { if (!done) { done = true; fn(); } }; };
  const share = async (key, gate, file) => {
    const release = once(() => {
      if (--gate.readers === 0) { const lock = gate.lock; gate.lock = null; dropShared(lock); }
      drain(key, gate);
    });
    try { await withinCall(holdShared(gate, file).fd); return release; }
    catch (error) { release(); throw error; }
  };
  // Returns the release, or null when the window is busy (see enter). An exclusive
  // release has downgrade(): it lets the waiting tool calls in and keeps a shared lease.
  return async function guard(key, file, { wait, mode }) {
    const shared = mode === 'shared', signal = inventoryCall.getStore()?.signal;
    if (!gates.has(key)) gates.set(key, { readers: 0, writer: false, queue: [], lock: null });
    const gate = gates.get(key);
    if (!await enter(key, gate, shared, wait, signal)) return null;
    if (shared) return share(key, gate, file);
    let fd;
    const leave = once(() => { gate.writer = false; if (fd !== undefined && fd !== null) closeSync(fd); });
    try { fd = await acquire(file, { wait, signal }); }
    catch (error) { leave(); drain(key, gate); throw error; }
    const release = once(() => { leave(); drain(key, gate); });
    // A lock that was waited for and not had is an error: touch would only ask again.
    if (fd === null) { release(); if (wait) throw new Error('Window guard unavailable'); return null; }
    release.downgrade = () => {
      // No local freeze can come between, and lastUsedAt keeps another bridge's away.
      leave();
      gate.readers++;
      const wakes = gate.queue.filter(waiter => !waiter.shared);
      gate.queue = gate.queue.filter(waiter => waiter.shared);
      for (const waiter of wakes) waiter.resolve(false);
      const held = share(key, gate, file);
      drain(key, gate);
      return held;
    };
    return release;
  };
}

export function createWindowLifecycle({ callTarget, callBrowser, breakTargetHang, targetList, targets, getWindowForTarget,
  captureProcesses, processSample,
  bindings = new Map(), read = readRegistry, update = updateWindowLifecycle, classify = classifyWindows,
  dir = WINDOW_STATE_DIR, acquire = acquireKernelGuard, now = Date.now, pid = process.pid, createWakeBudget = wakeBudget,
  idleFreezeMs = Number(process.env.DIA_IDLE_FREEZE_MS) || 600_000,
  verifyPct = process.env.DIA_FREEZE_VERIFY_PCT,
  log = (name, options) => emit('windows', name, options) } = {}) {
  const disabled = new Set(), lockGate = createWindowGates((...args) => acquire(...args));
  const frozenAge = entry => Math.max(0, now() - entry.frozen.at);
  const threshold = verifyPct !== undefined && verifyPct !== '' && Number.isFinite(Number(verifyPct)) && Number(verifyPct) >= 0 ? Number(verifyPct) : 2;
  const record = id => read().find(entry => !entry.pending && entry.windowId === id);
  const ownership = entry => {
    // This process is alive by definition; only another owner needs the identity check (ps).
    const self = pid === currentOwner().pid ? currentOwner() : { pid };
    const mine = ownerMatches(entry, self), alive = mine ? !(currentOwner().closing && ownerMatches(entry)) : entryAlive(entry, { alive: pidAlive, dir });
    return { owner: mine ? 'this_session' : alive ? 'other_agent' : 'orphaned_agent', ownerAlive: alive };
  };
  const event = (name, entry, reason, count, failures, skippedTargets = [], details = {}) => log(name, {
    ok: failures.length === 0, ids: { windowId: entry.windowId },
    props: { reason, idleMs: idleMs(entry, now()) ?? 0, targetCount: count, failures, skippedTargets,
      ...(name === 'window.unfreeze' ? { frozenForMs: frozenAge(entry), ...ownership(entry), keepOpen: Boolean(entry.keepOpen), loadavg: loadavg(), pages: (entry.frozen.targetIds || []).map(targetId => ({ targetId, steps: [], targetInfo: null, inTargetList: null, attribution: 'unavailable' })), ...details } : {}) },
    ...(failures.length ? { error: { tag: name === 'window.unfreeze' ? 'frozen_wake_failed' : 'operation_failed' } } : {})
  });
  function unavailable(id) {
    disabled.add(id);
    const entry = record(id);
    if (entry?.frozen) {
      rememberFailure(entry);
      event('window.unfreeze', entry, 'tool', 0, ['inventory_stale']);
    }
  }
  function rememberFailure(entry, recovered = new Set()) {
    const context = inventoryCall.getStore();
    if (!context) return;
    context.frozenWakeFailures ||= new Map();
    for (const targetId of entry.frozen.targetIds || []) {
      if (recovered.has(targetId)) context.frozenWakeFailures.delete(targetId);
      else context.frozenWakeFailures.set(targetId, frozenAge(entry));
    }
  }
  async function guard(id, options) {
    mkdirSync(dir, { recursive: true });
    return lockGate(id, join(dir, `lifecycle-${id.replace(/[^A-Za-z0-9-]/g, '_')}.guard`), options);
  }
  async function group(entry, window, reference, inventory) {
    const live = await targets();
    const frozenIds = Array.isArray(entry.frozen?.targetIds) ? entry.frozen.targetIds : [];
    // Target ids are never reused. When a clean target read lists none of the
    // recorded frozen targets (any type), nothing is left to wake or lose.
    if (frozenIds.length && !frozenIds.some(id => live.some(target => target.targetId === id))) return { staleTargetsGone: true };
    const pages = live.filter(page => page.type === 'page');
    const known = provenWindowTargets(entry, { pages, window, inventory, bindings, reference });
    const frozenTargets = new Set(frozenIds);
    // A wake with a recorded target set must stay symmetric with that freeze.
    const eligible = page => known.has(page.targetId) && (!entry.frozen?.targetIds || frozenTargets.has(page.targetId));
    const ref = [...known.values()].find(ref => pages.some(page => page.targetId === ref.targetId && eligible(page)));
    if (!ref) throw Object.assign(new Error('No proven native tab target for agent window'), { code: 'NO_PROVEN_TARGET' });
    const anchor = pages.find(page => page.targetId === ref.targetId);
    const info = await getWindowForTarget(anchor.targetId);
    if (!Number.isInteger(info.windowId)) throw new Error('Agent window unresolved');
    if (entry.frozen?.windowId !== undefined && entry.frozen.windowId !== info.windowId) throw new Error('Frozen window anchor moved');
    // A wake can only touch or fail on owned or recorded targets, so it never
    // probes the user's other tabs inside its discovery deadline. A freeze
    // still scans every page to log windowId-sharing foreign targets.
    const candidates = entry.frozen ? pages.filter(page => known.has(page.targetId) || frozenTargets.has(page.targetId)) : pages;
    const locations = await mapLimit(candidates, LOOKUP_CONCURRENCY, page => page === anchor ? { location: info }
      : getWindowForTarget(page.targetId).then(location => ({ location }), error => ({ error })));
    const result = [], failures = [], skippedTargets = [];
    candidates.forEach((page, index) => {
      const { location, error } = locations[index];
      if (error) {
        // An unresolved page may be a frozen sibling. Keep retry state until
        // its membership is known; never wake it through an unproven window.
        if (known.has(page.targetId) || frozenTargets.has(page.targetId)) failures.push(errorTag(error));
      } else if (location.windowId === info.windowId) {
        if (eligible(page)) result.push(page);
        else if (!known.has(page.targetId)) {
          skippedTargets.push(unprovenTarget(page, location.windowId, info.windowId));
          if (frozenTargets.has(page.targetId)) failures.push('operation_failed');
        }
      } else if (frozenTargets.has(page.targetId)) failures.push('operation_failed');
    });
    return { pages: result, anchor, reference: ref, failures, skippedTargets, ...info };
  }
  async function nudge(group, invoke = callTarget, restore = invoke, mutate = fn => fn()) {
    const { windowId, anchor } = group;
    const { bounds } = await invoke(anchor, 'Browser.getWindowBounds', { windowId });
    const set = bounds => invoke(anchor, 'Browser.setWindowBounds', { windowId, bounds });
    if (!['normal', 'maximized'].includes(bounds.windowState)) throw new Error('Unsupported window state for background wake');
    let failure, mutated = false;
    try {
      await mutate(async () => {
        mutated = true;
        if (bounds.windowState !== 'normal') await set({ windowState: 'normal' });
        await set({ width: bounds.width + 1 });
      });
    } catch (error) { failure = error; }
    finally {
      // Cleanup has its own bounded CDP calls even after the tool's cancellation.
      if (mutated) await inventoryCall.run({ ...inventoryCall.getStore(), signal: undefined, noAutoHeal: true }, async () => {
        for (const value of [{ windowState: 'normal' }, { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height }, { windowState: bounds.windowState }]) {
          try { await restore(anchor, 'Browser.setWindowBounds', { windowId, bounds: value }); } catch (error) { failure ||= error; }
        }
      });
    }
    if (failure) throw failure;
  }
  async function wake(entry, window, reason, reference, inventory) {
    if (!entry.frozen) return;
    const failures = [], skippedTargets = [], pages = [], discovery = [], budget = createWakeBudget();
    let count = 0, staleTargetsGone = false;
    try {
      const found = await budget.command(discovery, 'discovery', 'window_membership', () => group(entry, window, reference, inventory), 2000);
      if (found.staleTargetsGone) {
        if (update(entry, { frozen: null })) staleTargetsGone = true;
        else failures.push('operation_failed');
      } else {
        skippedTargets.push(...found.skippedTargets);
        failures.push(...found.failures);
        count = found.pages.length;
        const selected = found.pages.find(page => (entry.lifecycleTargets || []).some(ref => ref.tabId === window.activeTabId && ref.targetId === page.targetId)) || found.anchor;
        for (const page of found.pages) {
          const detail = { targetId: page.targetId, steps: [], targetInfo: null, inTargetList: null, attribution: 'unavailable', workedStep: null };
          pages.push(detail);
          const command = (step, method, params, options) => budget.command(detail.steps, step, method, () => callTarget(page, method, params, 1000, options));
          for (const step of ['page_session', 'fresh_session', 'activate_nudge', 'terminate_active']) {
            let nudging;
            try {
              await budget.scope(async () => {
                if (step === 'activate_nudge') {
                  await budget.command(detail.steps, step, 'Target.activateTarget', () => callBrowser('Target.activateTarget', { targetId: page.targetId }, 1000));
                  const invoke = (target, method, params) => budget.command(detail.steps, step, method, () => callTarget(target, method, params, 500), 500);
                  const restore = (target, method, params) => budget.command(detail.steps, step, method, () => callTarget(target, method, params, 250), 250, true);
                  // Keep 1s inside the shared deadline for the three 250ms
                  // restoration commands, including after tool cancellation.
                  nudging = nudge(found, invoke, restore, fn => budget.scope(fn, 1500, false, 1000));
                  await nudging;
                } else {
                  if (step === 'terminate_active') await budget.command(detail.steps, step, 'Runtime.terminateExecution', () => breakTargetHang(page, { probe: false }));
                  await command(step, 'Page.setWebLifecycleState', { state: 'active' }, { reuseSession: step === 'page_session' });
                }
                const probe = await command(step, 'Runtime.evaluate', { expression: '1', returnByValue: true });
                if (probe.exceptionDetails || probe.result?.value !== 1) throw Error('Wake probe failed');
                if (page === selected) {
                  const visible = await command(step, 'Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true });
                  if (visible.result?.value !== 'visible') throw Object.assign(Error('Still hidden'), { tag: 'still_hidden' });
                }
              }, 3000);
              detail.workedStep = step;
              break;
            } catch (error) {
              if (nudging) try { await budget.scope(() => nudging, 1000, true); } catch {}
              detail.failure = error.tag === 'still_hidden' ? 'still_hidden' : errorTag(error);
            }
          }
          if (!detail.workedStep) failures.push(detail.failure || 'frozen_wake_failed');
        }
        if (failures.length === 0 && !update(entry, { frozen: null })) failures.push('operation_failed');
      }
    } catch (error) { failures.push(errorTag(error)); }
    if (!pages.length) for (const targetId of entry.frozen.targetIds || []) pages.push({ targetId, steps: [...discovery], targetInfo: null, inTargetList: null, attribution: 'unavailable', workedStep: null });
    // Diagnostics use only browser endpoints and cannot consume a later page's
    // recovery budget. They are safe even when window discovery failed.
    for (const detail of pages) {
      try {
        const info = await budget.command(detail.steps, 'diagnostics', 'Target.getTargetInfo', () => callBrowser('Target.getTargetInfo', { targetId: detail.targetId }, 2000), 2000);
        detail.targetInfo = { type: info.targetInfo.type, attached: info.targetInfo.attached, host: safeHost(info.targetInfo.url) };
      } catch {}
      try {
        const list = await budget.command(detail.steps, 'diagnostics', 'target_list', () => targetList(), 500);
        detail.inTargetList = list.some(target => (target.id || target.targetId) === detail.targetId);
      } catch {}
    }
    if (failures.length) disabled.add(entry.windowId);
    if (failures.length) rememberFailure(entry, new Set(pages.filter(page => page.workedStep).map(page => page.targetId)));
    event('window.unfreeze', entry, reason, count, failures, skippedTargets, { pages, ...(staleTargetsGone ? { staleTargetsGone } : {}) });
  }
  async function touch(window, reference, reason = 'tool', inventory, { cached = false } = {}) {
    if (!allowed(window)) return;
    const context = inventoryCall.getStore();
    if (context?.windowLeases?.has(window.id)) {
      const held = await context.windowLeases.get(window.id);
      if (held !== true) return held;
      const entry = record(window.id);
      try {
        if (reference && entry) update(entry, { lifecycleTargets: [...(entry.lifecycleTargets || []).filter(ref => ref.tabId !== reference.tabId), reference] });
      } catch { disabled.add(window.id); }
      return true;
    }
    const use = (async () => {
      const usable = () => {
        const entry = record(window.id);
        return entry && !entry.closing && allowed(classify([window], read()).find(row => row.id === window.id)) ? entry : null;
      };
      // Synchronous from the read of entry on: calls sharing the window lose no target.
      const markUsed = entry => {
        // A later turn of the window's logical owner keeps it wakeable too.
        const patch = { lastUsedAt: now(), ...(entry.pid === pid || ownerMatches(entry, currentOwner()) ? { lifecycleVersion: 1 } : {}) };
        if (reference) patch.lifecycleTargets = [...(entry.lifecycleTargets || []).filter(ref => ref.tabId !== reference.tabId), reference];
        update(entry, patch);
        return { ...entry, ...(patch.lifecycleTargets ? { lifecycleTargets: patch.lifecycleTargets } : {}) };
      };
      let release;
      try {
        for (;;) {
          let entry;
          // A window already known to be frozen needs no shared lease first.
          if (cached || !record(window.id)?.frozen) {
            release = await guard(window.id, { wait: true, mode: 'shared' });
            entry = usable();
            if (!entry) { release(); return; }
            if (!entry.frozen) { markUsed(entry); break; }
            release();
            // A freeze can win the guard after a cached lookup. Its wake must use
            // fresh inventory, while an unfrozen cache hit still holds the lease.
            if (cached) return 'fresh';
          }
          release = await guard(window.id, { wait: true, mode: 'exclusive' });
          // Another call woke it while this one waited: a shared lease may do now.
          if (!release) continue;
          entry = usable();
          if (!entry) { release(); return; }
          entry = markUsed(entry);
          if (entry.frozen) await wake(entry, window, reason, reference, inventory);
          // The call ended meanwhile, with nothing left to hold a lease for.
          if (!context?.signal?.aborted) release = await release.downgrade();
          break;
        }
        // A tool deadline can reply while the nudge's finally is restoring bounds.
        // That call already drained its release list, so release here after cleanup.
        if (context?.windowLeases && !context.signal?.aborted) context.windowReleases.push(release);
        else release();
        return true;
      } catch (error) { release?.(); throw error; }
    })().catch(error => {
      disabled.add(window.id);
      const entry = record(window.id);
      if (entry?.frozen) { rememberFailure(entry); event('window.unfreeze', entry, reason, 0, [errorTag(error)]); }
      // Waking must never prevent the requested tool from running.
    });
    context?.windowLeases?.set(window.id, use);
    const result = await use;
    if (result === 'fresh' && context?.windowLeases?.get(window.id) === use) context.windowLeases.delete(window.id);
    return result;
  }
  async function freeze({ windows, assertLeader }) {
    const outcomes = [];
    let notAgent = 0, liveRead;
    const note = (window, entry, reason, staleCleared) => outcomes.push({ windowId: window.id, owner: window.owner,
      keepOpen: Boolean(window.keepOpen), idleMs: entry ? idleMs(entry, now()) : null, reason, ...(staleCleared ? { staleCleared } : {}) });
    // One browser-level target read per tick, never a page session. A failed,
    // malformed or empty read means staleness is unknown, so marks stay put.
    const liveTargetIds = () => liveRead ??= (async () => {
      try {
        const live = await targets();
        return Array.isArray(live) && live.length ? new Set(live.map(target => target?.targetId).filter(Boolean)) : null;
      } catch { return null; }
    })();
    // Target ids are never reused: a mark none of whose targets is listed in a
    // clean read froze pages that died (a Dia relaunch) and freezes nothing now.
    const staleFrozen = async entry => {
      const frozenIds = Array.isArray(entry.frozen?.targetIds) ? entry.frozen.targetIds : [];
      if (!frozenIds.length) return false;
      const live = await liveTargetIds();
      return Boolean(live?.size) && !frozenIds.some(id => live.has(id));
    };
    try {
      // Timer reads bypass the tool inventory wrapper; they must wake a handoff
      // the owner brought forward as well as skip it in this freeze pass.
      await onInventory(windows);
      const registry = read();
      const initial = new Map(registry.filter(entry => !entry.pending).map(entry => [entry.windowId, entry]));
      for (const window of classify(windows, registry)) {
        if (!allowed(window)) { notAgent++; continue; }
        if (window.frontmost) { note(window, initial.get(window.id), 'frontmost'); continue; }
        if (disabled.has(window.id)) { note(window, initial.get(window.id), 'failed_before'); continue; }
        let release, entry, count = 0, reason, staleCleared = false;
        const failures = [], skippedTargets = [];
        try {
          assertLeader();
          release = await guard(window.id, { wait: false, mode: 'exclusive' });
          if (!release) { reason = 'busy'; continue; }
          entry = record(window.id);
          if (!entry) { reason = 'no_record'; continue; }
          if (entry.closing) { reason = 'closing'; continue; }
          if (!allowed(classify(windows, read()).find(row => row.id === window.id))) { reason = 'owner_changed'; continue; }
          if (entry.frozen && await staleFrozen(entry)) {
            try { assertLeader(); } catch { reason = 'already_frozen'; continue; }
            const current = record(window.id);
            if (!identity(entry, current) || current?.frozen?.at !== entry.frozen.at) { reason = 'identity_changed'; continue; }
            let cleared;
            try { cleared = update(entry, { frozen: null }); } catch {}
            if (!cleared) { reason = 'update_failed'; continue; }
            // lifecycleTargets stay: gone-window detection still reads their tabIds.
            entry = { ...entry, frozen: null };
            staleCleared = true;
          }
          if (entry.frozen) {
            reason = 'already_frozen';
            try {
              if (!entry.frozen.verifiedAt) {
                let result;
                try {
                  const baseline = entry.frozen.verification;
                  result = baseline?.reason ? { verify: 'unavailable', reason: baseline.reason }
                    : checkFreezeProcesses(baseline, await processSample?.({ signal: inventoryCall.getStore()?.signal }) || { at: now(), processes: [], targets: [] }, threshold);
                } catch { result = { verify: 'unavailable', reason: 'process_snapshot_unavailable' }; }
                assertLeader();
                if (!identity(entry, record(window.id)) || record(window.id)?.frozen?.at !== entry.frozen.at) continue;
                log('window.freeze_verify', { ids: { windowId: window.id }, props: { windowId: window.id, owner: window.owner,
                  keepOpen: Boolean(window.keepOpen), host: entry.frozen.host, frozenForSec: Math.max(0, (now() - entry.frozen.at) / 1000), ...result } });
                update(entry, { frozen: { ...entry.frozen, verifiedAt: now() } });
              }
            } catch { /* Verification must never enter freeze rollback and wake pages. */ }
            continue;
          }
          // The sweep never closes a recovered orphan that still holds a page
          // (payment-challenge rule), so it idles like a keepOpen orphan: frozen,
          // with its pages kept and wakeable. No live owner can be an old bridge.
          const preserved = window.owner === 'orphaned_agent' && (window.keepOpen || (entry.recoveredFromPending && !blankRecoveredWindow(entry, windows)));
          // Any other keepOpen:false orphan is the sweep's to close. Checked first
          // so a record its dead owner never touched is not called an old bridge.
          if (window.owner === 'orphaned_agent' && !preserved) { reason = 'orphan_not_keepopen'; continue; }
          // New leaders must not freeze a live old bridge that cannot wake its pages.
          if (entry.lifecycleVersion !== 1 && !preserved) { reason = 'old_bridge'; continue; }
          const idle = idleMs(entry, now());
          if (idle === null) { reason = 'idle_unknown'; continue; }
          if (idle < idleFreezeMs) { reason = 'not_idle'; continue; }
          let found;
          try { found = await group(entry, window, undefined, windows); }
          catch (error) {
            // A record nothing ever touched may have no target to prove yet.
            // That is not a failure: retry next tick rather than disable it.
            if (error?.code === 'NO_PROVEN_TARGET') { reason = 'no_proven_target'; continue; }
            throw error;
          }
          skippedTargets.push(...found.skippedTargets);
          if (found.failures.length) throw new Error('Incomplete page window membership');
          if (!['normal', 'maximized'].includes(found.bounds.windowState)) { reason = 'window_state'; continue; }
          let verification;
          try { verification = await captureProcesses?.({ window, entry: { ...entry, lifecycleTargets: [...(entry.lifecycleTargets || []), found.reference] }, pages: found.pages,
            signal: inventoryCall.getStore()?.signal, evidenceFile: join(dir, EVIDENCE_FILE) }) || { reason: 'baseline_missing' }; }
          catch { verification = { reason: 'process_snapshot_unavailable' }; }
          assertLeader();
          if (!identity(entry, record(window.id))) { reason = 'identity_changed'; continue; }
          if (!allowed(classify(windows, read()).find(row => row.id === window.id))) { reason = 'owner_changed'; continue; }
          const patch = { frozen: { at: now(), windowId: found.windowId, targetIds: found.pages.map(page => page.targetId), host: safeHost(found.anchor.url), verification }, lifecycleTargets: [...(entry.lifecycleTargets || []).filter(ref => ref.tabId !== found.reference.tabId), found.reference] };
          if (!update(entry, patch)) { reason = 'update_failed'; continue; }
          entry = { ...entry, ...patch };
          count = found.pages.length;
          for (const page of found.pages) {
            assertLeader();
            await callTarget(page, 'Page.setWebLifecycleState', { state: 'frozen' });
          }
          reason = 'froze';
        } catch (error) {
          reason = 'failed';
          failures.push(errorTag(error));
          if (entry && identity(entry, record(window.id))) {
            try { update(entry, { lastFreezeFailure: { at: now(), tag: errorTag(error) } }); } catch {}
          }
          const recovery = entry?.frozen ? entry : record(window.id);
          if (recovery?.frozen && identity(entry, recovery)) {
            await inventoryCall.run({ ...inventoryCall.getStore(), signal: undefined, noAutoHeal: true }, () => wake(recovery, window, 'freeze_failed', undefined, windows));
          }
          disabled.add(window.id);
        } finally {
          release?.();
          if (count || failures.length) event('window.freeze', entry || { windowId: window.id }, 'idle', count, failures, skippedTargets);
          note(window, entry || initial.get(window.id), reason, staleCleared);
        }
      }
    } finally {
      // This is a local registry snapshot only; summary logging never discovers
      // targets or changes which skip branches reach browser operations.
      try { log('window.freeze_tick', { props: freezeTickSummary(outcomes, read(), notAgent, idleFreezeMs) }); } catch {}
    }
  }
  async function onInventory(windows) {
    observeWindows(windows, { dir, registry: read(), now: now() });
    for (const window of classify(windows, read())) if (allowed(window) && window.frontmost && record(window.id)?.frozen) {
      await touch(window, undefined, 'front', windows);
    }
  }
  function explainError(error) {
    const age = inventoryCall.getStore()?.frozenWakeFailures?.get(error.targetId);
    return age !== undefined && errorTag(error) === 'renderer_unresponsive' ? frozenWakeError(age, error) : error;
  }
  return { touch, freeze: options => withInventoryCaller('freeze_tick', () => freeze(options)), unavailable, inventory: onInventory, explainError };
}
