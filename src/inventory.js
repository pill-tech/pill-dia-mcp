import { observed, emit, logProfileName, recordEvaluateInventoryReuse } from "./toollog.js";
import { createTabHistory, tabLookupError } from './error-metadata.js';
import { inventoryCall, inventoryEpoch, isScriptTimeout, logInventory, throwIfCancelled, withinCall } from "./inventory-context.js";
export { inventoryCall, isScriptTimeout } from "./inventory-context.js";
import { setTimeout as delay } from "node:timers/promises";
import { getDiaInventory, OSASCRIPT_TIMEOUT_MS } from "./dia.js";
import { getBrowserTargets, resolvePageProfile, resolveProfileContexts, resolveTabTarget } from "./cdp.js";
import { pruneTabBindings, tabBindings } from "./tabs.js";

import { recordInventoryCounts, inventoryFallbackMetadata } from "./osascript-metadata.js";
import { inventorySnapshotFile, loadInventorySnapshot, saveInventorySnapshot, inventorySnapshot, snapshotStartedAt, withoutWindows, forgetInventoryWindow,
  acquireInventoryReadGuard, inventoryReadGuardFile, inventoryTimeoutFile, loadInventoryTimeout, saveInventoryTimeout } from './inventory-snapshot.js';
import { closedWindowRecords } from './windows.js';

const isScriptError = error => /osascript|Dia scripting|invalid JSON/.test(error?.message || "");
const failureFields = error => {
  const errorClass = error?.errorClass || (isScriptTimeout(error) ? 'apple_event_timeout' : 'other');
  return { step: error?.step || 'read_inventory', errorClass, causeErrorClass: errorClass, errorName: error?.name ?? null, errorCode: error?.code ?? null };
};
// Windows or tabs moved while the bulk read collected them, so it proves nothing. JXA
// retries once in its own process, unless its first pass was already slow. Either way
// Dia is answering, so a mutation's read tries again in a fresh osascript process.
export const isBulkIdentityChanged = error => error?.fallbackReason ? error.fallbackReason === 'identity_changed'
  : /bulk_failed:identity_changed/.test(error?.message || '');
const IDENTITY_RETRY_MS = [100, 200];
const TIMEOUT_RETRY_MS = [2000];
// How long all reads of one call together may queue behind other bridges' reads. With it
// a read and its retry (20 + 25 + 2 + 25 s) still end well inside the 90 s deadlines, so a
// hung Dia is reported as its own timeout, never as the tool's. A changed identity may be
// read a third time, which this does not cover: see roomForRead.
const READ_GUARD_WAIT_MS = 20_000;
// Room kept for a read's own time: its retry's pause and some headroom.
const READ_HEADROOM = 1.15;

export const isCachedInventory = state => Boolean(state.inventoryStale || state.inventoryShared || state.inventoryReused);
// A fresh native read made earlier in the same tool call, safe to map instead of reading again.
export const isPreparedInventory = state => Boolean(state && Array.isArray(state.inventory) && !isCachedInventory(state));

export function inventoryNote(state) {
  return state.inventoryStale ? { inventory: `stale (${Math.round(state.inventoryAgeMs / 1000)}s), ${state.inventoryTimeout ? "AppleScript timed out" : "AppleScript failed"}` } : {};
}

// Waits for a read several callers share, without letting one caller's cancellation end
// it for the others: abandon runs once the last one has left. owner: whether this caller
// answers for the read as its starter does. When the starter leaves, the oldest caller
// still waiting takes over, so the others can wait for its mapping instead of each
// reading again.
async function awaitSharedRead(shared, abandon) {
  const caller = {}, signal = inventoryCall.getStore()?.signal;
  const leave = () => {
    shared.callers.delete(caller);
    if (shared.callers.size) return;
    abandon();
    shared.controller.abort(signal.reason);
  };
  shared.callers.add(caller);
  signal?.addEventListener('abort', leave, { once: true });
  try {
    const result = await withinCall(shared.result);
    return { result, owner: shared.callers.values().next().value === caller };
  } finally { signal?.removeEventListener('abort', leave); }
}

export function createInventoryReader({ read = getDiaInventory, now = Date.now, wait = delay, log = logInventory,
  staleMs = Number(process.env.DIA_INVENTORY_STALE_MS) || 1_800_000,
  hotMs = Number(process.env.DIA_INVENTORY_HOT_MS ?? 2000), file = inventorySnapshotFile(), timeoutFile = inventoryTimeoutFile(file),
  readGuardFile = inventoryReadGuardFile(file), guardWaitMs = READ_GUARD_WAIT_MS, nativeTimeoutMs = OSASCRIPT_TIMEOUT_MS, acquireGuard, closedWindows = () => new Map(),
  timeoutCooldownMs = Number(process.env.DIA_INVENTORY_TIMEOUT_COOLDOWN_MS ?? 15_000) } = {}) {
  const logFailure = (fields, error) => log({ ...fields, ...failureFields(error) });
  // lastGoodEpoch: when this process's newest successful read began. It stays when
  // another process's shared snapshot replaces lastGood.
  let lastGood, lastGoodEpoch;
  let source = 'memory';
  // inFlight: the native read that read-only callers share (see startShared).
  let lastFresh, lastFreshEpoch, inFlight;
  // When the newest native read that failed with a script error or timeout
  // started. A cursor page reusing an older read is marked stale, so a walk that
  // began on a stale fallback keeps saying so on every page until a native read
  // succeeds again. Hot reuse and evaluate's freshSnapshot reuse never carry it:
  // their callers (CDP page tools) must not see a sibling's failure as stale.
  let lastFailed;
  // When a native read last timed out with none succeeding since it began. While
  // Dia does not answer Apple Events, another read would only block for the whole
  // osascript deadline and queue one more event, so for timeoutCooldownMs
  // (DIA_INVENTORY_TIMEOUT_COOLDOWN_MS, 0 disables) a shareable read answers with
  // the stale fallback at once. The next read after that probes Dia again, and so does
  // the first one after a window or tab change here, which the snapshot cannot show, or
  // after another process's newer snapshot, which proves that Dia answers again.
  // A read that fails with a changed identity does not end the cooldown: Dia answered,
  // but with no inventory, and the next read may block or fail just the same.
  // lastAnswerAt: when a native read here last succeeded, even one too old for lastGood.
  // Bridges share one Dia, so a timeout is also published in timeoutFile, and another
  // process's timeout cools this one down too, unless this process has since read
  // natively or changed a window or tab (see activeTimeout).
  let lastTimeoutAt, lastTimeoutEpoch, lastAnswerAt;
  const initialEpoch = inventoryEpoch();
  // The timeout a shareable read is still cooling down from, or null. sibling: only
  // another process saw it, so Dia may well answer this one: a caller that cannot use
  // the stale fallback may still ask.
  const activeTimeout = () => {
    if (!Number.isFinite(timeoutCooldownMs) || timeoutCooldownMs <= 0) return null;
    const at = now(), epoch = inventoryEpoch();
    const cooling = timeoutAt => at - timeoutAt >= 0 && at - timeoutAt < timeoutCooldownMs;
    let own = lastTimeoutEpoch === epoch && cooling(lastTimeoutAt) ? lastTimeoutAt : null;
    // A snapshot newer than this process's timeout proves that Dia answered since. A
    // cooldown that still holds is then another process's, from a later timeout.
    if (own !== null && !usableSnapshot().reason && lastGood.readAt > own) { own = null; lastTimeoutAt = undefined; }
    if (epoch === (lastGoodEpoch ?? initialEpoch)) {
      const shared = loadInventoryTimeout(timeoutFile);
      // A record from the future (another process's clock stepped back) proves nothing
      // and must not hide this process's own timeout. An answer in the same millisecond counts.
      if (shared && cooling(shared.timeoutAt) && !(lastAnswerAt >= shared.timeoutAt)) return { at: Math.max(own ?? 0, shared.timeoutAt), sibling: own === null };
    }
    return own === null ? null : { at: own, sibling: false };
  };
  // A read that began before a bridge closed a window may still list it.
  const withoutClosed = snapshot => {
    let closed;
    try { closed = closedWindows(); } catch { return snapshot; }
    return closed.size ? withoutWindows(snapshot, id => closed.get(id)?.closedAt >= snapshotStartedAt(snapshot)) : snapshot;
  };
  // The newest last-good snapshot, this process's or the shared file's, if young enough.
  const usableSnapshot = () => {
    const shared = loadInventorySnapshot(file);
    if (shared && (!lastGood || shared.readAt > lastGood.readAt)) { lastGood = shared; source = 'shared_file'; }
    if (!lastGood) return { reason: 'no_snapshot' };
    lastGood = withoutClosed(lastGood);
    const age = now() - lastGood.readAt;
    return age < 0 || age >= staleMs ? { reason: 'too_old', ageMs: Math.max(0, age) } : { source, ageMs: age };
  };
  // pageReuseMs: a listing page asked for with a cursor continues the snapshot its
  // first page read, so it may reuse this process's last fresh native read up to
  // that age instead of running another AppleScript scan of every window and tab
  // (DIA_LIST_PAGE_REUSE_MS). Only read-only callers qualify, and only while no
  // window or tab change happened since (the same epoch guard as hot reuse).
  // A page reuse never hides a newer failed read: it comes back stale, like the
  // fallback that failure served (see lastFailed). pageReuseIf(result) may veto a
  // page reuse (e.g. a mapper whose proof does not cover it); a vetoed page reads
  // natively like any shareable read, stale fallback included. reuse: false
  // skips hot, page and in-flight reuse but keeps a shareable read's publishing
  // and stale fallback (a mapper that needs native evidence for a shared read).
  // joinProof lets it still join another reuse: false read in flight, so parallel
  // mappers that need such evidence make one read, not one each.
  // askDespiteSibling skips only another process's cooldown: parallel callers still
  // join one read, and once that times out this process's own cooldown holds.
  // onRead(inventory) runs as this call's own native read becomes lastFresh, so the
  // caller knows its rows before any other call can be handed them.
  async function readInventory({ allowStale = false, retry = false, pageReuseMs = 0, pageReuseIf, reuse = true, joinProof = false, askDespiteSibling = false, onRead, tool = inventoryCall.getStore()?.tool || "unknown" } = {}) {
    const call = inventoryCall.getStore();
    const guarded = Boolean(call?.trackMutation) || Number.isInteger(call?.mutationGuardFd);
    const shareable = allowStale && !retry && !guarded;
    // How this process's last fresh read can answer without AppleScript, or null.
    const ownReuse = () => {
      const age = lastFresh ? now() - lastFresh.readAt : Infinity;
      if (!shareable || !reuse || lastFreshEpoch !== inventoryEpoch() || age < 0) return null;
      if (age < hotMs) return 'hot';
      return Number.isFinite(pageReuseMs) && age < pageReuseMs && (!pageReuseIf || pageReuseIf(lastFresh)) ? 'page' : null;
    };
    // Another process's timeout or snapshot as this call's answer, without asking Dia.
    const cooledFallback = (cooldown, ask = askDespiteSibling) => {
      if (!cooldown || (cooldown.sibling && (ask || ownReuse()))) return null;
      throwIfCancelled();
      const { reason, source, ageMs } = usableSnapshot();
      // A snapshot newer than the timeout proves that Dia answers again.
      if (reason || lastGood.readAt > cooldown.at) return null;
      log({ tool, durationMs: 0, event: 'timeout', recovered: true, recovery: 'stale_cooldown', source, ageMs });
      return { inventory: lastGood.inventory, inventoryStale: true, inventoryAgeMs: ageMs, inventoryTimeout: true,
        ...(cooldown.sibling ? { inventorySiblingCooldown: true } : {}) };
    };
    // What another bridge's read, which this one just waited for, answers: its snapshot,
    // or after its timeout the stale fallback, rather than one more deadline each.
    // It is shared evidence: never lastFresh, and its URLs never prove a CDP identity.
    const peerAnswer = (requested, flight) => {
      const peer = loadInventorySnapshot(file), age = peer ? now() - peer.readAt : -1;
      // After a window or tab change here only a read that began since can show it.
      const changed = flight.epoch !== inventoryEpoch() || flight.epoch !== (lastGoodEpoch ?? initialEpoch);
      if (peer && peer.readAt >= requested && age >= 0 && age < staleMs && (!changed || peer.startedAt >= requested)) {
        const { inventory, readAt } = withoutClosed(peer);
        return { inventory, readAt, inventoryShared: true };
      }
      return cooledFallback(activeTimeout(), flight.ask);
    };
    // The tool or sweep's own record, or this call's when there is none. Its deadline
    // counts too: what this call may still have to read must fit after the wait.
    const guardWait = call?.readGuardWait || {};
    let readsLeft = retry ? 2 : 1;
    const queueForRead = async signal => {
      guardWait.leftMs ??= guardWaitMs;
      // 15% of each read's deadline covers the retry's pause and leaves headroom.
      const spareMs = (call?.deadlineAt ?? Infinity) - Date.now() - readsLeft * nativeTimeoutMs * READ_HEADROOM;
      const began = performance.now();
      try {
        return await acquireInventoryReadGuard(file, readGuardFile, { signal, now, waitMs: Math.floor(Math.min(guardWait.leftMs, spareMs)), acquire: acquireGuard });
      } finally { guardWait.leftMs -= performance.now() - began; }
    };
    // Whether another read as slow as the slowest that failed still ends before this
    // call's deadline. A quick failure shows that Dia answers quickly, so only slow ones
    // give up their next try, and the call then reports Dia's own error in time.
    const roomForRead = (failed, pauseMs) =>
      (call?.deadlineAt ?? Infinity) - Date.now() >= pauseMs + Math.max(...failed.map(row => row.durationMs)) * READ_HEADROOM;
    const fresh = async (flight = null, timing = { started: now() }) => {
      throwIfCancelled();
      const requested = now(), guard = readGuardFile ? await queueForRead(inventoryCall.getStore()?.signal) : { waited: false, release() {} };
      let native;
      try {
        throwIfCancelled();
        const answer = flight && guard.waited ? peerAnswer(requested, flight) : null;
        if (answer) return answer;
        timing.started = now();
        const epoch = inventoryEpoch();
        native = read();
        return await finishRead(native, timing.started, epoch);
      } finally {
        // Not when a cancelled caller leaves, but once its read has settled, and a turn
        // later: a timeout is on record then, so the next bridge need not run into its own.
        Promise.resolve(native).catch(() => {}).then(() => setImmediate(guard.release));
      }
    };
    const finishRead = async (native, started, epoch) => {
      const result = await withinCall(native);
      throwIfCancelled();
      const inventory = Array.isArray(result) ? result : result.inventory;
      const durationMs = now() - started;
      const snapshot = inventorySnapshot(inventory, now(), started);
      const freshResult = { inventory, readAt: snapshot.readAt, ...inventoryFallbackMetadata(result) };
      lastTimeoutAt = undefined;
      lastAnswerAt = snapshot.readAt;
      // A read that began before a change may finish after one that began since: it is
      // still this call's answer, but must not hide the newer evidence. Nor may the
      // shared file get it: its later readAt would bring it back over lastGood.
      if (lastGoodEpoch === undefined || epoch >= lastGoodEpoch) {
        lastGood = snapshot;
        lastGoodEpoch = epoch;
        source = 'memory';
        await saveInventorySnapshot(snapshot, file, now);
        throwIfCancelled();
      }
      onRead?.(inventory);
      if (!lastFresh || epoch >= lastFreshEpoch) {
        lastFresh = freshResult;
        lastFreshEpoch = epoch;
      }
      recordInventoryCounts(inventory);
      if (result.bulkFallback) log({ tool, durationMs, event: "bulk_to_walk", recovered: true });
      if (durationMs > 5000) log({ tool, durationMs, event: "slow_read", recovered: true });
      return freshResult;
    };
    // A shared read belongs to all its callers, so none of their signals ends it for
    // the others: it stops once the last one has left. Each caller keeps its own
    // deadline, and osascript's bounds the read. timing.started: when the read began, so
    // a joiner dates a failure by it rather than by its own later start. ask: whether a
    // caller wants Dia asked although another process saw it time out.
    const startShared = timing => {
      const controller = new AbortController();
      const shared = { epoch: inventoryEpoch(), timing, ask: askDespiteSibling, proof: !reuse, controller, callers: new Set() };
      inFlight = shared;
      shared.result = inventoryCall.run({ ...call, signal: controller.signal }, async () => {
        try { return await fresh(reuse ? shared : null, timing); }
        finally { if (inFlight === shared) inFlight = undefined; }
      });
      shared.result.catch(() => {}); // Callers that left no longer handle it.
      return shared;
    };
    const awaitShared = shared => awaitSharedRead(shared, () => { if (inFlight === shared) inFlight = undefined; });
    const attempt = async () => {
      // When the native read this attempt waits on began: its own, or the joined one's.
      let timing = { started: now() };
      const fields = { props: { shared: null, sharedAgeMs: null, postKillMs: null } };
      try {
        const result = await observed("inventory", "inventory.read", async () => { try {
          throwIfCancelled();
          let result;
          const joined = shareable && inFlight?.epoch === inventoryEpoch() && (reuse || (joinProof && inFlight.proof)) ? inFlight : null;
          if (joined) {
            fields.props.shared = 'inflight';
            timing = joined.timing;
            joined.ask ||= askDespiteSibling;
            const answer = await awaitShared(joined);
            result = answer.result;
            if (answer.owner) fields.props.shared = null;
          } else {
            const kept = ownReuse();
            if (kept) {
              fields.props.shared = kept;
              result = lastFresh;
            } else if (shareable) {
              // Only read-only work is published.
              ({ result } = await awaitShared(startShared(timing)));
            } else result = await fresh(null, timing);
          }
          throwIfCancelled();
          if (result.inventoryStale) return result;
          // The read another process was already running.
          if (result.inventoryShared) fields.props.shared = 'inflight';
          const age = Math.max(0, now() - result.readAt);
          fields.props.sharedAgeMs = fields.props.shared ? age : null;
          const failedSince = fields.props.shared === 'page' && lastFailed && lastFailed.at > result.readAt;
          return { ...result, inventoryStale: Boolean(failedSince), inventoryAgeMs: age, inventoryShared: Boolean(fields.props.shared),
            ...(failedSince ? { inventoryTimeout: lastFailed.timeout } : {}) };
        } catch (error) {
          // Time from the killed osascript's rejection to this line (#74).
          if (Number.isFinite(error?.osascriptRejectedAt)) fields.props.postKillMs = Math.max(0, Math.round(now() - error.osascriptRejectedAt));
          throw error;
        } }, fields);
        return result;
      } catch (error) {
        throwIfCancelled();
        // The failed read's start, so a slow failure never marks a scan that began
        // after it stale, and never moves lastFailed back past a newer failure.
        if (isScriptError(error) && !(lastFailed?.at > timing.started)) lastFailed = { at: timing.started, timeout: isScriptTimeout(error) };
        // What this call has already waited for, so it need not also wait for a window read.
        // A changed identity is an answer: Dia is no longer silent.
        if (call && isScriptTimeout(error)) call.fullTimeoutAt = now();
        else if (call && isBulkIdentityChanged(error)) call.fullTimeoutAt = undefined;
        // Not lastFresh: a read that just succeeded sets that only once its snapshot is saved.
        if (isScriptTimeout(error) && !(lastGood?.readAt > timing.started || lastAnswerAt > timing.started)) {
          lastTimeoutAt = now();
          lastTimeoutEpoch = inventoryEpoch();
          // Dia answered another process meanwhile: cool down here, but not everywhere.
          if (!(loadInventorySnapshot(file)?.readAt > timing.started)) saveInventoryTimeout({ timeoutAt: lastTimeoutAt, pid: process.pid }, timeoutFile, now);
        }
        if (error.bulkFallback || /bulk_to_walk/.test(error.message)) logFailure({ tool, durationMs: now() - timing.started, event: "bulk_to_walk", recovered: false }, error);
        return { error, durationMs: now() - timing.started };
      }
    };
    // Another process's timeout says nothing about a read this one can still reuse.
    const cooled = shareable && reuse ? cooledFallback(activeTimeout()) : null;
    if (cooled) {
      if (call) call.stale = cooled;
      return cooled;
    }
    const first = await attempt();
    // A stale page reuse sets the call's stale note; a later fresh native read
    // in the same call clears it. So does any answer after a sibling's cooldown,
    // which may come from the read another call of this process started.
    const settled = result => {
      const call = inventoryCall.getStore();
      if (call && result.inventoryStale) call.stale = result;
      else if (call?.stale && (!result.inventoryShared || call.stale.inventorySiblingCooldown)) call.stale = null;
      return result;
    };
    if (!first.error) return settled(first);
    let recovery = { recovery: 'none' };
    const stale = () => {
      if (!shareable || !isScriptError(first.error)) return null;
      const snapshot = usableSnapshot();
      recovery = { recovery: snapshot.reason ? 'none' : 'stale', ...snapshot };
      if (snapshot.reason) return null;
      return { inventory: lastGood.inventory, inventoryStale: true, inventoryAgeMs: snapshot.ageMs, inventoryTimeout: isScriptTimeout(first.error) };
    };
    const fallback = stale();
    if (retry && (isScriptTimeout(first.error) || isBulkIdentityChanged(first.error))) {
      const logAttempt = ({ error, durationMs }, fields) => logFailure({ tool, durationMs, event: isScriptTimeout(error) ? "timeout" : "script_error", ...fields }, error);
      // A changed identity gets JXA's own short settle pause, not the timeout back-off,
      // and another try only while that stays the reason: a timeout is never tried a third time.
      const pauses = isScriptTimeout(first.error) ? TIMEOUT_RETRY_MS : IDENTITY_RETRY_MS;
      const failed = [first];
      let latest = first;
      for (const pauseMs of pauses) {
        if (latest !== first && !isBulkIdentityChanged(latest.error)) break;
        if (isBulkIdentityChanged(latest.error) && !roomForRead(failed, pauseMs)) break;
        readsLeft = 1;
        try { await withinCall(wait(pauseMs)); latest = await attempt(); }
        catch (error) {
          for (const row of failed) logAttempt(row, { recovered: false, recovery: row === latest ? "cancelled" : "retry" });
          throw error;
        }
        if (!latest.error) break;
        failed.push(latest);
      }
      const recovered = !latest.error;
      for (const row of failed) if (recovered || row !== latest) logAttempt(row, { recovered, recovery: "retry" });
      if (recovered) return settled(latest);
      if (isScriptError(latest.error)) logAttempt(latest, { recovered: false });
    } else if (isScriptError(first.error)) {
      logFailure({ tool, durationMs: first.durationMs, event: isScriptTimeout(first.error) ? "timeout" : "script_error", recovered: Boolean(fallback), ...recovery }, first.error);
    }
    if (fallback) {
      const call = inventoryCall.getStore();
      if (call) call.stale = fallback;
      return fallback;
    }
    throw first.error;
  }
  // Shared-file recovery must never qualify as a native read by this process.
  readInventory.freshSnapshot = () => {
    if (!lastFresh) return undefined;
    const at = now();
    return { inventory: lastFresh.inventory, inventoryAgeMs: at - lastFresh.readAt, readAt: lastFresh.readAt, inventoryEpoch: lastFreshEpoch };
  };
  // The last-good snapshot a timed-out read would fall back to, without asking Dia. It may
  // be another process's, so it is stale evidence only and carries no epoch then.
  readInventory.staleSnapshot = () => {
    const { reason, source, ageMs } = usableSnapshot();
    return reason ? undefined : { inventory: lastGood.inventory, readAt: lastGood.readAt, inventoryAgeMs: ageMs, source,
      ...(source === 'memory' ? { inventoryEpoch: lastGoodEpoch } : {}) };
  };
  // A window this process closed must not come back from anything it read before.
  readInventory.forgetWindow = async windowId => {
    const gone = id => id === windowId;
    if (lastGood) lastGood = withoutWindows(lastGood, gone);
    if (lastFresh) lastFresh = withoutWindows(lastFresh, gone);
    await forgetInventoryWindow(windowId, file);
  };
  return readInventory;
}

// Keep a fast in-memory snapshot and share a private last-good file with new bridges.
export const readInventory = createInventoryReader({ closedWindows: closedWindowRecords });

// Whether this process created the bound tab after the snapshot's read began.
const predatesTab = ({ inventoryEpoch: epoch }, { createdEpoch }) => Number.isInteger(createdEpoch) && Number.isInteger(epoch) && epoch < createdEpoch;

// Whether a snapshot can stand in for a native read of this bound tab: it lists the
// tab, or it began before this process created the tab and lists the window and
// profile the tab went into. A window made for the tab is in no such snapshot, so
// there the profile alone must be known. A later snapshot without the tab means it
// closed or moved.
function snapshotCoversTab(snapshot, tabId, binding) {
  const { inventory } = snapshot, { profileName, windowId, newWindow } = binding;
  if (inventory.some(window => window.profiles.some(profile => profile.name === profileName && profile.tabs.some(tab => tab.id === tabId)))) return true;
  return predatesTab(snapshot, binding) &&
    inventory.some(window => (newWindow === true || !windowId || window.id === windowId) && window.profiles.some(profile => profile.name === profileName));
}

// How old a snapshot is as evidence for this bound tab. One that predates the tab
// counts from the native create, which itself proved the tab: a slow create must not
// use up the reuse window before the first page call. Reuse never moves that date.
function snapshotAgeForTab(snapshot, binding) {
  const { readAt, inventoryAgeMs } = snapshot, { createdAt } = binding;
  if (!predatesTab(snapshot, binding) || ![createdAt, readAt, inventoryAgeMs].every(Number.isFinite) || createdAt < readAt) return inventoryAgeMs;
  // The reader's own clock, as of this snapshot.
  return readAt + inventoryAgeMs - createdAt;
}

// Whether a began after b, or finished later when no window or tab changed in between.
const isNewerSnapshot = (a, b) => (a.inventoryEpoch ?? -1) !== (b.inventoryEpoch ?? -1)
  ? (a.inventoryEpoch ?? -1) > (b.inventoryEpoch ?? -1) : a.readAt > b.readAt;

// This process's own native reads of single windows, by window id. They answer for the
// tabs of that window only: they never reach the last-good snapshot or its file, and
// nothing another process read ever gets in here. read(windowId) asks Dia for one window;
// fresh() and stale() are the full reader's freshSnapshot and staleSnapshot.
export function createWindowSnapshots({ read, fresh = () => undefined, stale = () => undefined, now = Date.now, log = logInventory,
  staleMs = Number(process.env.DIA_INVENTORY_STALE_MS) || 1_800_000,
  timeoutCooldownMs = Number(process.env.DIA_INVENTORY_TIMEOUT_COOLDOWN_MS ?? 15_000) }) {
  const snapshots = new Map(), inFlight = new Map();
  // timedOut: when a window read here last timed out with no native read succeeding since
  // it began, and the epoch then. Until the cooldown ends, another would only block for
  // the whole osascript deadline again.
  let timedOut, lastAnswerAt;
  const answered = () => { timedOut = undefined; lastAnswerAt = now(); };
  const forget = windowId => { snapshots.delete(windowId); };
  // A full read this process made since supersedes the window's own one, also when it
  // went around prune (a sweep's, or another session's of this process).
  const own = windowId => {
    const snapshot = snapshots.get(windowId), full = snapshot && fresh();
    if (full && !isNewerSnapshot(snapshot, full)) { forget(windowId); return undefined; }
    return snapshot;
  };
  // inventoryEpoch: the epoch as the read began.
  const record = ({ window, readAt, inventoryEpoch }) => {
    const kept = snapshots.get(window.id), snapshot = { inventory: [window], readAt, inventoryEpoch };
    if (!kept || !isNewerSnapshot(kept, snapshot)) snapshots.set(window.id, snapshot);
  };
  // A newer snapshot, this process's or another's, proves that Dia answers again.
  const silentSince = at => Number.isFinite(at) && !(lastAnswerAt > at) && ![fresh(), stale()].some(snapshot => snapshot?.readAt > at);
  const cooling = () => {
    if (!timedOut) return false;
    const age = now() - timedOut.at;
    if (Number.isFinite(timeoutCooldownMs) && age >= 0 && age < timeoutCooldownMs && timedOut.epoch === inventoryEpoch() && silentSince(timedOut.at)) return true;
    timedOut = undefined;
    return false;
  };
  const start = windowId => {
    const controller = new AbortController(), started = now(), epoch = inventoryEpoch();
    const shared = { epoch, started, controller, callers: new Set() };
    inFlight.set(windowId, shared);
    shared.result = inventoryCall.run({ ...inventoryCall.getStore(), signal: controller.signal }, async () => {
      try {
        const [window] = await read(windowId);
        answered();
        return { window, readAt: now(), inventoryEpoch: epoch };
      } catch (error) {
        if (isScriptTimeout(error) && !(lastAnswerAt > started)) timedOut = { at: now(), epoch: inventoryEpoch() };
        throw error;
      } finally { if (inFlight.get(windowId) === shared) inFlight.delete(windowId); }
    });
    shared.result.catch(() => {}); // Callers that left no longer handle it.
    return shared;
  };
  // The caller of a window read logs its timeout, as only it knows whether something
  // else answered. A cooldown asked Dia nothing, so it is no failure of its own.
  const logUnanswered = ({ cooldown = false, durationMs, error }) => {
    if (!cooldown) log({ durationMs, event: 'timeout', recovered: false, recovery: 'none', ...failureFields(error) });
  };
  return {
    answered, forget, record, logUnanswered,
    // After a full read of this call: when it timed out behind the call's own window read,
    // the cooldown counts from there, or that longer read alone would use it up.
    extendCooldown() {
      const call = inventoryCall.getStore();
      if (timedOut && call?.windowTimedOut && call.fullTimeoutAt > timedOut.at && silentSince(timedOut.at)) timedOut.at = call.fullTimeoutAt;
    },
    // The newest of this process's own fresh snapshots that can hold this window.
    newest(windowId) {
      const snapshot = own(windowId);
      return snapshot ? { ...snapshot, inventoryAgeMs: now() - snapshot.readAt } : fresh();
    },
    // After a full native read whose epoch was `epoch` or later when it began.
    prune(inventory, epoch) {
      answered();
      const listed = new Set(inventory.map(window => window.id));
      for (const [windowId, snapshot] of snapshots) if (snapshot.inventoryEpoch <= epoch || !listed.has(windowId)) forget(windowId);
    },
    // One native read of the window, shared by parallel callers unless a window or tab
    // changed since it began. { timeout: true } when Dia did not answer, now or (cooldown)
    // moments ago; null when the read failed in any other way. A call whose own full read
    // timed out does not wait again. Another call's says little about this short one.
    async refresh(windowId) {
      throwIfCancelled();
      const call = inventoryCall.getStore();
      if (cooling() || silentSince(call?.fullTimeoutAt)) return { timeout: true, cooldown: true, durationMs: 0 };
      let shared = inFlight.get(windowId);
      if (shared?.epoch !== inventoryEpoch()) shared = start(windowId);
      try { return (await awaitSharedRead(shared, () => { if (inFlight.get(windowId) === shared) inFlight.delete(windowId); })).result; }
      catch (error) {
        throwIfCancelled();
        if (!isScriptTimeout(error)) return null;
        if (call) call.windowTimedOut = true;
        return { timeout: true, durationMs: now() - shared.started, error };
      }
    },
    // A refresh the caller has verified, as tabTarget's reused inventory.
    accept(result) {
      record(result);
      const call = inventoryCall.getStore();
      if (call?.stale) call.stale = null;
      return { inventory: [result.window], readAt: result.readAt, inventoryEpoch: result.inventoryEpoch, inventoryAgeMs: 0, inventoryStale: false, inventoryReused: true };
    },
    // What a refresh that timed out answers for this bound tab, or null when nothing read
    // earlier shows it in its window. Only that window's row: the rest proves nothing here.
    fallback(read, { windowId, tabId, binding }) {
      const { cooldown = false, durationMs } = read, kept = own(windowId), last = stale();
      const snapshots = [kept && { ...kept, source: 'memory' }, last];
      // The fresher one first. Another process's has no epoch here, so its time decides.
      if (kept && last && (last.inventoryEpoch === undefined ? last.readAt > kept.readAt : isNewerSnapshot(last, kept))) snapshots.reverse();
      for (const snapshot of snapshots) {
        const window = snapshot?.inventory.find(window => window.id === windowId);
        if (!window) continue;
        const { source, readAt, inventoryEpoch } = snapshot, ageMs = now() - readAt;
        const row = { inventory: [window], readAt, ...(inventoryEpoch === undefined ? {} : { inventoryEpoch }) };
        if (ageMs < 0 || ageMs >= staleMs || !snapshotCoversTab(row, tabId, binding)) continue;
        log({ durationMs, event: 'timeout', recovered: true, recovery: cooldown ? 'stale_cooldown' : 'stale', source, ageMs });
        const answer = { ...row, inventoryAgeMs: ageMs, inventoryStale: true, inventoryTimeout: true, inventoryReused: true };
        const call = inventoryCall.getStore();
        if (call) call.stale = answer;
        return answer;
      }
      logUnanswered(read);
      return null;
    }
  };
}

// freshSnapshot(binding): this process's newest fresh native snapshot for the bound tab.
// readOwnWindowSnapshot({ windowId, profileName, tabId, binding }): reads only the bound
// tab's window, or answers null when that cannot decide and the full inventory must.
export function createMappedStateReader({ inventory = readInventory, targets = getBrowserTargets, bindings = tabBindings, prune = pruneTabBindings, observe = () => {}, memoryStore, history = createTabHistory(),
  freshSnapshot = () => inventory.freshSnapshot?.(), readOwnWindowSnapshot,
  reuseMs = Number(process.env.DIA_EVALUATE_INVENTORY_REUSE_MS ?? 60_000) } = {}) {
  // lastMappedInventory: the native inventory lastMapped was proved from.
  let lastMapped, lastMappedInventory;
  // Mappings still running that may yet prove an inventory. rows: the native inventory
  // it maps, once read. A call that got cached rows proves nothing and leaves at once.
  const mappings = new Set();
  // Whether a fresh mapping proved every window/profile row and tab of this
  // inventory: the same proof the cached branch below asks of shared reads.
  const mappingCovers = inventory => Array.isArray(inventory) && inventory.every(window => window.profiles.every(profile =>
    lastMapped?.some(previous => previous.profile === profile.name && previous.windowId === window.id &&
      profile.tabs.every(tab => previous.tabs.some(prior => prior.id === tab.id)))));
  // Whether a page that the last mapping matched to one of these tabs is gone. Dia may
  // have replaced it, which mappingCovers cannot tell: the tab keeps its id.
  const lostTarget = (profiles, targetInfos) => {
    const live = new Set(targetInfos.filter(target => target.type === 'page').map(target => target.targetId));
    const listed = new Set(profiles.flatMap(profile => profile.tabs.map(tab => tab.id)));
    return Boolean(lastMapped?.some(previous => previous.tabs.some(tab => listed.has(tab.id) && tab.targetMatches.some(match => !live.has(match.targetId)))));
  };
  async function readMappedState(options = {}) {
    const mapping = { mutation: Boolean(options.mutation) };
    mapping.ended = new Promise(resolve => { mapping.end = () => { mappings.delete(mapping); resolve(); }; });
    mappings.add(mapping);
    try { return await mapState(options, mapping); }
    finally { mapping.end(); }
  }
  // Waits until the read's own mapping has proved it, or no running one can any more.
  // Rows that an earlier mapping covers wait only for a mapping that may be their own.
  // Nobody joins a mutation's read in flight, but once it is done a hot caller can get
  // its rows. The mutation names them by then (onRead), even if its reader has yet to
  // return, so one without rows owns none. Only calls with cached rows wait, and they
  // have left the set, so waits on mappings alone never form a circle or a queue. A
  // window lock could close one: a mapping may queue for a lock that this call keeps
  // until it ends. So a call that holds any goes on unproved, and callers that need
  // the proof read for themselves.
  async function awaitProof(inventory) {
    if (inventoryCall.getStore()?.windowReleases?.length) return;
    const waiting = new Set(mappings);
    const mayOwn = ({ mutation, rows }) => rows ? rows === inventory : !mutation;
    while (lastMappedInventory !== inventory) {
      const useful = mappingCovers(inventory) ? [...waiting].filter(mayOwn) : [...waiting];
      if (!useful.length) return;
      await withinCall(Promise.race(useful.map(mapping => mapping.ended.then(() => waiting.delete(mapping)))));
    }
  }
  async function mapState({ mutation = false, retry = mutation, reusedInventory, preparedInventory, requireMappingProof = true, pageReuseMs = 0, reuse = true, joinProof = false, askDespiteSibling = false }, mapping) {
    // A tool that already read native inventory itself in this call hands it over,
    // so the lookup does not spawn a second AppleScript read. Only a genuine fresh
    // read qualifies: cached, shared or reused inventory always reads again.
    // A cursor page may reuse a read a raw reader (sweep, dia_windows) made after
    // this mapper's last fresh mapping. Reuse it only when that mapping covers it:
    // otherwise the proof check below could discard it for a native read anyway,
    // after a wasted page reuse, targets() call and mapping, so read natively
    // (shareable, with fallback) now instead.
    const state = reusedInventory || (isPreparedInventory(preparedInventory) ? preparedInventory
      : await inventory({ allowStale: !mutation, retry, ...(reuse ? {} : { reuse: false, joinProof }), ...(askDespiteSibling ? { askDespiteSibling } : {}),
        ...(mutation ? { onRead: rows => { mapping.rows = rows; } } : {}),
        ...(!mutation && reuse && pageReuseMs > 0 ? { pageReuseMs, pageReuseIf: result => mappingCovers(result.inventory) } : {}) }));
    const cached = isCachedInventory(state);
    // Inventory can finish before its starter proves the native/CDP identity.
    // Joiners wait for that proof, retaining their own cancellation and result.
    if (cached) mapping.end(); else mapping.rows = state.inventory;
    if (state.inventoryShared) await awaitProof(state.inventory);
    for (const tabId of bindings.keys()) history.record(tabId);
    if (!cached) history.inventory(state.inventory);
    const targetInfos = await withinCall(targets());
    if (!cached) { observe(state.inventory); prune(state.inventory, targetInfos, bindings, history); }
    const mappingStarted = performance.now();
    let profiles;
    if (cached) {
      // A cached URL must never establish profile identity. Keep identities proved
      // with fresh native data, even if a sibling inventory read replaced the cache.
      const withoutUrls = state.inventory.map(window => ({ ...window, profiles: window.profiles.map(profile => ({
        ...profile, tabs: profile.tabs.map(tab => ({ ...tab, url: "" }))
      })) }));
      profiles = resolveProfileContexts(withoutUrls, targetInfos, bindings).map(profile => {
        const previous = lastMapped?.filter(p => p.profile === profile.profile && p.mappingStatus === "mapped") || [];
        const contexts = new Set(previous.map(p => p.browserContextId));
        if (profile.browserContextId) contexts.add(profile.browserContextId);
        const context = contexts.size === 1 ? [...contexts][0] : null;
        return { ...profile, browserContextId: context, mappingStatus: context ? "mapped" : "unresolved",
          mappingSource: context ? (profile.mappingSource || previous[0]?.mappingSource) : null,
          tabs: profile.tabs.map(tab => {
            const original = state.inventory.flatMap(w => w.profiles).filter(p => p.name === profile.profile).flatMap(p => p.tabs).find(t => t.id === tab.id);
            const priorTargets = previous.flatMap(p => p.tabs).filter(t => t.id === tab.id).flatMap(t => t.targetMatches);
            const binding = bindings.get(tab.id);
            return { ...tab, url: original?.url || "", targetMatches: targetInfos.filter(target =>
              target.type === "page" && (target.browserContextId || "default") === context &&
              ((binding?.profileName === profile.profile && binding.targetId === target.targetId && binding.browserContextId === context) ||
                priorTargets.some(match => match.targetId === target.targetId && match.browserContextId === context))
            ).map(target => ({ targetId: target.targetId, browserContextId: context, url: target.url, title: target.title })) };
          }) };
      });
      // Rows of a raw read, or of another session's, have no mapping here: an older one
      // that covers them may not know their pages. Remapping drops the lost ones, so
      // this costs one shared read, not one per call.
      const outdated = lastMappedInventory !== state.inventory && lostTarget(profiles, targetInfos);
      if (requireMappingProof && state.inventoryShared && (outdated || profiles.some(profile => {
        const proved = lastMapped?.some(previous => previous.profile === profile.profile && previous.windowId === profile.windowId &&
          profile.tabs.every(tab => previous.tabs.some(prior => prior.id === tab.id)));
        return !proved && (profile.mappingStatus !== 'mapped' || profile.tabs.some(tab => !tab.targetMatches.length));
      }))) {
        // Raw inventory consumers (e.g. dia_windows) may leave no mapping proof
        // for a hot or in-flight read. Obtain fresh native evidence rather than
        // matching cached URLs to CDP, through a read-only native read: it keeps
        // the stale fallback a page read has, instead of a mutation's retried read
        // with none. Parallel callers share that read and its mapping. Should this
        // fail too, the next read is this call's own, so the check cannot repeat again.
        return readMappedState({ reuse: false, joinProof: reuse });
      }
    } else {
      let memory = {};
      try { memory = memoryStore?.load() || {}; } catch { /* Live mapping does not depend on storage. */ }
      profiles = resolveProfileContexts(state.inventory, targetInfos, bindings, memory);
      try { await memoryStore?.remember(profiles); } catch { /* A store failure must not fail the tool. */ }
      lastMapped = profiles;
      lastMappedInventory = state.inventory;
    }
    let mapped = 0, remembered = 0;
    const mappedProfiles = new Set(), unmappedProfiles = new Set(), rememberedProfiles = new Set();
    for (const profile of profiles) {
      const hit = profile.mappingStatus === "mapped";
      if (hit) mapped++;
      if (hit && profile.mappingSource === "remembered") {
        remembered++;
        rememberedProfiles.add(logProfileName(profile.profile));
      }
      (hit ? mappedProfiles : unmappedProfiles).add(logProfileName(profile.profile));
    }
    emit("profiles", "profile.lookup", { kind: "perf", ok: true, durationMs: performance.now() - mappingStarted,
      props: { entries: profiles.length, mapped, unmapped: profiles.length - mapped, remembered,
        mappedProfiles: [...mappedProfiles].sort().join(","), unmappedProfiles: [...unmappedProfiles].sort().join(","),
        rememberedProfiles: [...rememberedProfiles].sort().join(",") } });
    return { ...state, targetInfos, profiles };
  }
  async function tabTarget({ profileName, tabId, targetId }, options) {
    return observed("profiles", "profile.lookup", async () => {
      const boundTabId = tabId || [...bindings].find(([, candidate]) => candidate.profileName === profileName && candidate.targetId === targetId)?.[0] ||
        history.closedTab(profileName, targetId);
      let reusedInventory, reusedBinding;
      if (options?.reuseInventoryForBoundTab && !options.mutation && !isPreparedInventory(options.preparedInventory)) {
        const binding = bindings.get(boundTabId);
        let reason = 'fresh';
        if (!Number.isFinite(reuseMs) || reuseMs <= 0) reason = 'disabled';
        else if (!binding) reason = 'no_binding';
        else if (binding.profileName !== profileName || (targetId && targetId !== binding.targetId)) reason = 'mismatch';
        else {
          const snapshot = freshSnapshot(binding);
          if (snapshot) {
            const inventoryAgeMs = snapshotAgeForTab(snapshot, binding);
            if (!Number.isFinite(inventoryAgeMs) || inventoryAgeMs < 0 || inventoryAgeMs > reuseMs) reason = 'too_old';
            else if (!snapshotCoversTab(snapshot, boundTabId, binding)) reason = 'not_in_snapshot';
            else {
              reusedInventory = { ...snapshot, inventoryAgeMs, inventoryStale: false, inventoryReused: true };
              reusedBinding = { ...binding };
              reason = 'reused';
            }
          }
        }
        recordEvaluateInventoryReuse(reason, reusedInventory?.inventoryAgeMs);
        if (readOwnWindowSnapshot && ['fresh', 'too_old', 'not_in_snapshot'].includes(reason) && !options.askDespiteSibling &&
          typeof binding.windowId === 'string' && binding.windowId) {
          // Copied before the read, so a binding that changes meanwhile is re-checked below.
          const selected = { ...binding };
          reusedInventory = await readOwnWindowSnapshot({ windowId: selected.windowId, profileName, tabId: boundTabId, binding: selected }) || undefined;
          if (reusedInventory) reusedBinding = selected;
        }
      }
      // A bound page lookup proves its selected target below, without refreshing
      // unrelated cached rows that might predate this tab's creation.
      let state = await readMappedState({ ...options, reusedInventory, requireMappingProof: false });
      const assertOriginalTarget = () => {
        if (reusedBinding && !state.targetInfos.some(target => target.type === 'page' && target.targetId === reusedBinding.targetId &&
          (target.browserContextId || 'default') === reusedBinding.browserContextId)) {
          throw tabLookupError(tabId ? `Bound CDP target for tab ${tabId} is gone` : `Bound CDP target ${targetId} (tab ${boundTabId || "unknown"}) is gone`, 'target_closed');
        }
      };
      assertOriginalTarget();
      if (reusedInventory && ['profileName', 'targetId', 'browserContextId', 'windowId'].some(key => bindings.get(boundTabId)?.[key] !== reusedBinding[key])) {
        // Another tool may prune or change ownership while Target.getTargets is
        // in flight. Re-check with native data rather than resolving by URL.
        recordEvaluateInventoryReuse('mismatch');
        state = await readMappedState({ ...options, preparedInventory: undefined, mutation: true });
        assertOriginalTarget();
        // Preserve the target selected before the await, even when pruning
        // removed its binding and the fresh inventory offers a URL match.
        targetId ||= reusedBinding.targetId;
      }
      const unproved = () => {
        // Nothing Dia answers brings a closed target back: resolve() reports it.
        if (!state.inventoryShared || closedTarget(state, profileName, tabId)) return false;
        const binding = bindings.get(boundTabId);
        const rows = state.profiles.filter(profile => profile.profile === profileName);
        const proved = rows.length && rows.every(profile => profile.mappingStatus === 'mapped');
        const tabProved = !tabId || rows.some(profile => profile.tabs.some(tab => tab.id === tabId && tab.targetMatches.length));
        // A new binding proves its target even if the cache predates creation.
        // Unbound tabs need fresh evidence when no earlier mapping proves them.
        return binding?.profileName !== profileName && (!proved || !tabProved);
      };
      const proveShared = async () => {
        if (!unproved()) return;
        // Parallel calls that need this evidence share one read. Its own mapping proves
        // these rows as well as another read here would.
        state = await readMappedState({ reuse: false, joinProof: true, requireMappingProof: false });
        if (!state.inventoryStale && (!unproved() || lastMappedInventory === state.inventory)) return;
        // After a timeout this read is the retry: a third deadline would outlast the tool's.
        state = await readMappedState({ mutation: true, retry: !state.inventoryTimeout });
      };
      await proveShared();
      const resolve = () => resolveFromState(state, { profileName, tabId, targetId, boundTabId });
      if (!state.inventorySiblingCooldown) return resolve();
      try { return resolve(); }
      catch (error) {
        // The live target list proves a bound target gone, whatever Dia would answer.
        // A native read would also prune the binding and offer another page by URL.
        if (error?.errorClass === 'target_closed') throw error;
        // Only another process saw Dia time out, and its snapshot does not prove this
        // tab: ask Dia, once for all parallel calls. The stale fallback of that read is
        // this process's own, so this cannot repeat.
        state = await readMappedState({ ...options, askDespiteSibling: true, requireMappingProof: false });
        await proveShared();
        return resolve();
      }
    }, { ids: { tabId, targetId }, props: { profile: profileName } });
  }
  // Whether this tab's binding was pruned because its CDP target closed. Without the
  // binding the tab would resolve by URL, to another page that this process never
  // bound or checked for outside navigation. A target that is listed again never closed.
  function closedTarget(state, profileName, tabId) {
    const closed = tabId && !bindings.has(tabId) ? history.closedBinding(tabId) : null;
    return closed?.profileName === profileName && !state.targetInfos.some(target => target.type === 'page' && target.targetId === closed.targetId);
  }
  function resolveFromState(state, { profileName, tabId, targetId, boundTabId }) {
    const cached = isCachedInventory(state);
    const profiles = state.profiles;
    const binding = bindings.get(boundTabId);
    if (!cached && tabId && profiles.some(profile => profile.profile === profileName) && !profiles.some(profile => profile.profile === profileName && profile.tabs.some(tab => tab.id === tabId))) {
      throw tabLookupError(`Unknown tab ${tabId} in Dia profile ${profileName}`, 'unknown_tab_id');
    }
    if (closedTarget(state, profileName, tabId)) throw tabLookupError(`Bound CDP target for tab ${tabId} is gone`, 'target_closed');
    if (!tabId && targetId && !state.targetInfos.some(target => target.type === "page" && target.targetId === targetId)) {
      throw tabLookupError(`Bound CDP target ${targetId} (tab ${boundTabId || "unknown"}) is gone`, boundTabId ? 'target_closed' : 'target_not_found', boundTabId);
    }
    if (cached && binding?.profileName === profileName) {
      const live = state.targetInfos.find(t => t.type === "page" && t.targetId === binding.targetId && (t.browserContextId || "default") === binding.browserContextId);
      if (!live) throw tabLookupError(tabId ? `Bound CDP target for tab ${tabId} is gone` : `Bound CDP target ${targetId} (tab ${boundTabId || "unknown"}) is gone`, 'target_closed');
      if (targetId && targetId !== live.targetId) throw new Error(`Target ${targetId} does not match tab ${tabId}`);
      return { ...state, tab: tabId ? { id: tabId } : null, target: live };
    }
    const profile = resolvePageProfile(profiles, profileName);
    if (cached && tabId) {
      const tab = profile.tabs.find(t => t.id === tabId);
      if (!tab) throw tabLookupError(`Unknown tab ${tabId} in Dia profile ${profileName}`, 'unknown_tab_id');
      const candidates = state.targetInfos.filter(target => target.type === "page" &&
        (target.browserContextId || "default") === profile.browserContextId &&
        tab.targetMatches.some(match => match.targetId === target.targetId) && (!targetId || target.targetId === targetId));
      // No page at all, so no targetId could help: the same class as from a fresh read
      // (resolveTabTarget). A stale snapshot does not show that much.
      if (!candidates.length && !targetId && !state.inventoryStale) {
        throw tabLookupError(`Tab ${tabId} in profile ${profileName} does not resolve to exactly one live CDP page target`, history.failureClass(tabId) || 'target_not_found');
      }
      if (candidates.length !== 1 || (!targetId && profile.tabs.some(other => other.id !== tabId && other.targetMatches.some(match => match.targetId === candidates[0].targetId)))) throw new Error(`Tab ${tabId} in profile ${profileName} does not resolve to exactly one live CDP page target; provide targetId for shared native matches`);
      return { ...state, profile, tab, target: candidates[0] };
    }
    return { ...state, profile, ...resolveTabTarget({ profile, targetInfos: state.targetInfos, tabId, targetId, bindings, history }) };
  }
  return { readMappedState, tabTarget };
}
