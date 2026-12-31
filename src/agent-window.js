import { currentOwner, ownerMatches, sameProcess } from "./session-owner.js";
import { observed, emit, errorTag, windowPhase, startWindowPhase, countWindowPoll, countWindowInventoryRead, markWindowSweepChanged } from "./toollog.js";
import { CdpCommandNotSentError } from "./cdp.js";
import { trackCreation } from "./creation.js";
import { inventoryCall, throwIfCancelled, withinCall } from "./inventory-context.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { findDiaProfiles } from "./dia.js";
import { resolveProfileContexts } from "./cdp.js";
import { assertProfileNotClosing, claimRecoveredWindow, closeRecoveredSeed } from "./windows.js";
import { matchAgentSeed, seedMatches } from "./window-match.js";
import { LOOKUP_CONCURRENCY, mapLimit } from "./map-limit.js";
import { sweepFailureMetadata } from "./sweep-metadata.js";
import { recoverPendingCreation, pendingRecoveryHint } from './pending-creation.js';
import { FAILED_RESTORE_MARK_TTL_MS } from './focus-intent.js';

export function createAgentWindowFactory({ readInventory, readRegistry, sweepAgentWindows,
  closeDiaWindow, createWindowTarget, closeTarget, getBrowserTargets, registerWindow, registerPendingWindow, unregisterPendingWindow, unregisterWindow = () => {}, requestWindowClose = () => null, recordClosed = () => {}, resolvePendingWindows, getWindowForTarget, markUnrestored = () => () => {}, observeTargets = async () => ({ events: [], stop() {} }), findSeedWindows, wait = delay, attempts = Infinity, pollTimeoutMs = 15_000, seedLookupMs = 2000, now = () => performance.now() }) {
  const timedWrite = fn => (...args) => windowPhase('registryWrite', () => fn(...args));
  registerWindow = timedWrite(registerWindow);
  registerPendingWindow = timedWrite(registerPendingWindow);
  unregisterWindow = timedWrite(unregisterWindow);
  unregisterPendingWindow = timedWrite(unregisterPendingWindow);
  const registerRecovered = (...args) => {
    const result = registerWindow(...args);
    if (result) markWindowSweepChanged();
    return result;
  };
  const recover = entry => recoverPendingCreation(entry, { readInventory, readRegistry, getBrowserTargets, registerWindow: registerRecovered, registerPendingWindow, unregisterWindow, recordClosed, closeDiaWindow, closeTarget, getWindowForTarget });
  // The seed is normally closed right after creation, so its CDP window ID must
  // be read while it is live. The create succeeds without it, so this lookup
  // never starts a Dia restart and never waits out the caller's own deadline.
  // With otherIds, the seed must be proven alone in its window: one shared
  // window or one unanswered lookup, all under the same limit, gives no ID.
  const readSeedWindowId = async (targetId, otherIds = []) => {
    if (typeof getWindowForTarget !== 'function' || !targetId) return undefined;
    try {
      const call = inventoryCall.getStore(), limit = AbortSignal.timeout(seedLookupMs);
      const signal = call?.signal ? AbortSignal.any([call.signal, limit]) : limit;
      const [seedWindowId, ...others] = await inventoryCall.run({ ...call, signal, noAutoHeal: true }, () =>
        mapLimit([targetId, ...otherIds], LOOKUP_CONCURRENCY, async id => {
          throwIfCancelled();
          const info = await withinCall(getWindowForTarget(id));
          return Number.isSafeInteger(info?.windowId) && info.windowId >= 0 ? info.windowId : undefined;
        }));
      return others.some(id => id === undefined || id === seedWindowId) ? undefined : seedWindowId;
    } catch (_) { throwIfCancelled(); return undefined; }
  };
  return async function createAgentWindow({ profileName, label = "", keepOpen = false, retry = 0, excludeWindowIds = [], initialInventory }) {
    const diagnostics = { profile: profileName, attempts: 0, pollMs: 0, inventoryReadMinMs: 0, inventoryReadMaxMs: 0, beforeWindows: 0, beforeTabs: 0, afterWindows: 0, afterTabs: 0, matchMethod: "none", cleanup: "not_needed", polls: [] };
    const ids = {};
    return observed("windows", "window.create", async () => {
      const counts = inventory => {
        const rows = inventory.flatMap(window => window.profiles.filter(profile => profile.name === profileName).map(profile => ({ window, profile })));
        return { windows: rows.length, tabs: new Set(rows.flatMap(row => row.profile.tabs.map(tab => tab.id))).size };
      };
      // initialInventory is the fresh native read this same tool call already made;
      // the checks after the sweep below still decide whether it can be the baseline.
      let inventory = initialInventory;
      if (!Array.isArray(inventory)) {
        countWindowInventoryRead();
        ({ inventory } = await windowPhase('inventoryWait', () => withinCall(readInventory({ retry: true }))));
      }
      throwIfCancelled();
      const before = counts(inventory);
      Object.assign(diagnostics, { beforeWindows: before.windows, beforeTabs: before.tabs, afterWindows: before.windows, afterTabs: before.tabs });
      let registry = readRegistry();
      const beforeRegistry = JSON.stringify(registry);
      let recoveredPending = false;
      assertProfileNotClosing(profileName, registry);
      let resolved;
      const endRecovery = startWindowPhase('windowPrepare');
      try {
        resolved = resolvePendingWindows ? await withinCall(resolvePendingWindows(inventory, registry, { targets: getBrowserTargets, getWindowForTarget, register: registerRecovered, unregisterPending: unregisterPendingWindow, refreshRegistry: readRegistry })) : { registry };
      } finally { endRecovery(); }
      registry = resolved.registry;
      assertProfileNotClosing(profileName, readRegistry());
      const adopted = claimRecoveredWindow(profileName, inventory.filter(window => !excludeWindowIds.includes(window.id)), { read: readRegistry, register: registerWindow });
      if (adopted) {
        diagnostics.matchMethod = "adopted";
        Object.assign(ids, { windowId: adopted.windowId, targetId: adopted.seedTargetId });
        // Recovery borrows an existing window; only the new tab's creation
        // tracker may clean up on failure, never the recovered page or its peers.
        const creation = { resource: { identity: { windowId: adopted.windowId, seed: adopted.seed, seedTargetId: adopted.seedTargetId } }, close: async () => { throw new Error("Recovered agent window preserved"); } };
        return { windowId: adopted.windowId, seedTargetId: adopted.seedTargetId, swept: [], creation, adopted: true, opened: false,
          closeSeed: () => closeRecoveredSeed(adopted, { targets: getBrowserTargets, closeTarget }) };
      }
      // A pending creation is its creating process's to recover; one left by an
      // earlier turn that died is settled by sweeps, never blocking this create.
      for (const entry of registry.filter(entry => entry.pending && entry.state !== 'abandoned' && sameProcess(entry) && entry.profileName === profileName)) {
        recoveredPending = true;
        let recovery;
        const endPendingRecovery = startWindowPhase('windowPrepare');
        try { recovery = await recover(entry); }
        finally { endPendingRecovery(); }
        if (recovery.state === 'pending') throw new Error(`Unresolved agent window for this session/profile (${recovery.reason}); ${pendingRecoveryHint(entry)}; do not repeat window creation blindly`);
      }
      if (!findDiaProfiles(inventory, profileName).length) throw new Error(`Unknown Dia profile: ${profileName}`);
      let swept;
      let sweepResult;
      const endSweep = startWindowPhase('windowPrepare');
      try {
        sweepResult = await sweepAgentWindows({ windows: inventory, registry, close: closeDiaWindow, targets: getBrowserTargets, closeTarget, register: registerWindow, unregister: unregisterWindow, unregisterPending: unregisterPendingWindow, refreshRegistry: readRegistry, readWindows: async () => (await withinCall(readInventory({ retry: true }))).inventory }).catch(error => {
          const { failureClass, failedStep, errorCode } = sweepFailureMetadata(error, "sweep_windows");
          emit("windows", "windows.sweep", { ok: false, props: { trigger: "create", failures: [failureClass], failedStep, errorCode }, error: { tag: errorTag(error) } });
          return { closed: [], changed: false, complete: false };
        });
      } finally { endSweep(); }
      swept = Array.isArray(sweepResult) ? sweepResult : sweepResult?.closed || [];
      if (swept.length || sweepResult?.changed) markWindowSweepChanged();
      throwIfCancelled();
      registry = readRegistry();
      assertProfileNotClosing(profileName, registry);
      const pendingEntry = registry.find(entry => entry.pending && entry.state !== 'abandoned' && sameProcess(entry) && entry.profileName === profileName);
      if (pendingEntry) throw new Error(`Unresolved agent window for this session/profile; ${pendingRecoveryHint(pendingEntry)}; do not repeat window creation blindly`);
      // Only a completed, unchanged sweep proves that the pre-create baseline
      // still applies. Registry changes during recovery also invalidate it.
      if (swept.length || sweepResult?.complete !== true || sweepResult.changed !== false || sweepResult.inventoryRefreshed || recoveredPending || JSON.stringify(registry) !== beforeRegistry) {
        countWindowInventoryRead();
        inventory = (await windowPhase('inventoryWait', () => withinCall(readInventory({ retry: true })))).inventory;
      }
      const baseline = counts(inventory);
      Object.assign(diagnostics, { beforeWindows: baseline.windows, beforeTabs: baseline.tabs, afterWindows: baseline.windows, afterTabs: baseline.tabs });
      const seed = `about:blank#dia-agent-window-${randomUUID()}`;
      let beforeTargets;
      const endTargets = startWindowPhase('windowPrepare');
      try { beforeTargets = await withinCall(getBrowserTargets()); }
      finally { endTargets(); }
      const seedProfiles = [...new Map(resolveProfileContexts(inventory, beforeTargets).filter(profile => profile.mappingStatus === "mapped").map(profile => [profile.profile, { profile: profile.profile, browserContextId: profile.browserContextId }])).values()];
      const pending = registerPendingWindow(seed, { label, profileName, keepOpen, beforeWindowIds: inventory.map(window => window.id), beforeTabsByWindow: inventory.map(window => ({ id: window.id, tabIds: [...new Set(window.profiles.flatMap(profile => profile.tabs.map(tab => tab.id)))] })), beforeTabIds: [...new Set(inventory.flatMap(window => window.profiles.flatMap(profile => profile.tabs.map(tab => tab.id))))], beforeTargetIds: beforeTargets.map(target => target.targetId), seedProfiles });
      // A pending record this create leaves behind stops counting as one still being
      // identified: other creates would take any window opened since for an agent's.
      const stopIdentifying = reason => {
        const row = readRegistry().find(entry => entry.pending && entry.seed === seed);
        if (row && !row.closing && !row.reason) registerPendingWindow(seed, { ...row, reason });
      };
      const preserveRecovery = () => {
        const recovered = readRegistry().find(entry => !entry.pending && entry.recoveredFromPending && entry.seed === seed && ownerMatches(entry, pending));
        if (recovered) {
          if (!recovered.adopted) registerPendingWindow(seed, { ...recovered, seedTargetId: recovered.seedTargetId || creation.resource.identity.seedTargetId, reason: 'window_already_recovered' });
          creation.resource.borrowed = true;
          Object.assign(creation.resource.identity, { windowId: recovered.windowId, ownership: "recorded as an agent window; recovered window preserved" });
        }
        return recovered;
      };
      let seedClose;
      const closeSeed = () => seedClose ||= (async () => {
        const targetId = creation.resource.identity.seedTargetId;
        const target = (await getBrowserTargets()).find(target => target.targetId === targetId);
        if (creation.resource.borrowed || preserveRecovery()) throw new Error("Recovered agent window preserved");
        if (target && target.url !== seed) throw new Error("Agent seed has navigated; page preserved");
        const result = await observed("tabs", "tab.close", () => closeTarget(targetId), { ids: { targetId } });
        if (result?.success === false) throw new Error("Seed target was not closed");
      })();
      let creationStarted = false;
      let trace;
      let tracingFinished = false;
      const creation = trackCreation(async () => {
        creationStarted = true;
        try {
          trace = await observeTargets({ beforeTargetIds: pending.beforeTargetIds }).catch(() => ({ events: [], stop() {}, unavailable: true }));
          if (tracingFinished) trace.stop();
          return await createWindowTarget(seed);
        }
        catch (error) {
          // Observe the original result even after the tool's outer deadline. An
          // explicit pre-send failure is proof that this seed cannot exist.
          if (error instanceof CdpCommandNotSentError) {
            unregisterPendingWindow(seed);
            creation.resource.identity.ownership = "creation not sent; pending ownership cleared";
          } else {
            // Any other failure can have opened a window that nothing identifies now, also
            // when the caller has long stopped waiting for it.
            stopIdentifying('creation_result_unknown');
          }
          throw error;
        }
      }, {
        kind: "agent window", identity: { seed, ownership: "recorded as an agent window (pending)" },
        identify: result => {
          const identity = { seedTargetId: result.targetId };
          Object.assign(creation.resource.identity, identity);
          registerPendingWindow(seed, { ...pending, ...identity });
          return identity;
        },
        cleanup: async identity => {
          if (creation.resource.recoveryManaged) throw new Error('Pending recovery owns cleanup; no duplicate close was sent');
          if (creation.resource.borrowed || preserveRecovery()) throw new Error("Recovered agent window preserved");
          // The closed-window record goes first: an older snapshot may still list the
          // window, and with no record of it would show it as the user's.
          const forgetClosed = () => { recordClosed({ ...pending, windowId: identity.windowId }); unregisterWindow(identity.windowId); };
          // A cleanup request can stall until this process exits. Record recovery
          // identity before sending it, rather than waiting for a rejection.
          registerPendingWindow(seed, { ...pending, seedTargetId: identity.seedTargetId });
          identity.ownership = "recorded as an agent window (pending)";
          try {
            if (identity.windowId) {
              try {
                const owner = readRegistry().find(entry => !entry.pending && entry.windowId === identity.windowId) || pending;
                // Cancellation can return the caller while the native close is
                // still running. Recovery must stay blocked until it settles.
                let result;
                try {
                  registerWindow(identity.windowId, { ...owner, seed, seedTargetId: identity.seedTargetId, closing: true });
                  registerPendingWindow(seed, { ...pending, seedTargetId: identity.seedTargetId, windowId: identity.windowId, closing: true });
                  result = await observed("windows", "window.close", () => closeDiaWindow(identity.windowId), { ids: { windowId: identity.windowId } });
                } catch (error) {
                  const current = readRegistry().find(entry => !entry.pending && entry.windowId === identity.windowId);
                  if (current?.closing && ownerMatches(current, owner) && current.createdAt === owner.createdAt) registerWindow(identity.windowId, { ...current, closing: false });
                  registerPendingWindow(seed, { ...pending, seedTargetId: identity.seedTargetId, closing: false });
                  throw error;
                }
                if (result?.confirmedAbsent === false) {
                  // Dia still lists it: keep it an agent window for the sweep to close.
                  registerWindow(identity.windowId, { ...owner, seed, seedTargetId: identity.seedTargetId, closing: false });
                  const kept = readRegistry().find(entry => !entry.pending && entry.windowId === identity.windowId);
                  if (kept) requestWindowClose(kept);
                  identity.ownership = "close requested; Dia still lists the window";
                } else forgetClosed();
                unregisterPendingWindow(seed); return;
              }
              catch (error) { if (creation.resource.profileTabStarted) throw error; }
            }
            await closeSeed();
            // Cleanup outlives the caller's deadline; the reader keeps its own
            // bounded scripting timeouts while confirming whether the window survived.
            const remaining = (await inventoryCall.run({ ...inventoryCall.getStore(), signal: undefined }, () => readInventory({ retry: true }))).inventory;
            if (identity.windowId) {
              if (remaining.some(window => window.id === identity.windowId)) {
                registerWindow(identity.windowId, { ...pending, seed, seedTargetId: identity.seedTargetId, recoveredFromPending: true });
                throw new Error("Seed closed but agent window still contains tabs; ownership retained");
              }
              forgetClosed();
            } else if (remaining.some(window => !inventory.some(original => original.id === window.id))) {
              throw new Error("Seed closed but a new window remains; pending ownership retained");
            }
            unregisterPendingWindow(seed);
          } catch (error) {
            if (creation.resource.borrowed || preserveRecovery()) throw error;
            // Another bridge may already have promoted the seed. Restore pending
            // identity so its next sweep rechecks navigation before closing it. The reason
            // says that no create is identifying its window any more.
            registerPendingWindow(seed, { ...pending, seedTargetId: identity.seedTargetId, reason: 'cleanup_failed' });
            identity.ownership = "recorded as an agent window (pending)";
            throw error;
          }
        }
      });
      let created;
      let window;
      let matchedCdpWindowId;
      // This window may cover the user's until keepFocus puts theirs back. The pending
      // record says so to other creates until it goes; this mark takes over before that,
      // and the caller releases it. A create that fails settles it below: a window it could
      // not close may still cover the user's, and its record no longer says so.
      let releaseUnrestored, handedOver = false;
      // Every later claim and cleanup record is built from pending, so the
      // anchor recorded here also survives a failed cleanup.
      const recordAnchor = cdpWindowId => { if (cdpWindowId !== undefined) pending.cdpWindowId = cdpWindowId; };
      try {
        created = await windowPhase('seedOpen', () => creation.result);
        ids.targetId = created.targetId;
        throwIfCancelled();
        // This inventory read is after CDP created the window. Only the read can be
        // retried; closing the sole seed target also closes an unidentified window.
        const endPoll = startWindowPhase('nativePoll');
        try {
          const started = now();
          let lastInventory = inventory;
          let target;
          const entry = { ...pending, seed, seedTargetId: created.targetId };
          for (let attempt = 0; attempt < attempts; attempt++) {
            countWindowPoll();
            if (attempt === 0 && findSeedWindows) {
              // A narrow read accepts only a unique exact seed outside the baseline.
              // Anything else falls through to the full read in this same attempt,
              // so every fallback, diagnosis and error keeps its old path.
              const readStarted = now();
              let found;
              try { found = await withinCall(findSeedWindows()); }
              catch (_) { throwIfCancelled(); }
              const readMs = now() - readStarted;
              throwIfCancelled();
              const matches = found?.stable === true && Array.isArray(found.windows) ? seedMatches(found.windows, entry) : [];
              diagnostics.narrowReadMs = readMs;
              if (matches.length === 1 && matches[0].tab.url === seed) {
                window = matches[0].window;
                lastInventory = found.windows;
                diagnostics.matchMethod = 'exact_seed';
                diagnostics.nativeLookup = 'narrow';
                diagnostics.attempts++;
                diagnostics.inventoryReadMinMs = diagnostics.inventoryReadMaxMs = readMs;
                diagnostics.pollMs = now() - started;
                const after = counts(lastInventory);
                Object.assign(diagnostics, { afterWindows: after.windows, afterTabs: after.tabs });
                diagnostics.polls.push({ readMs, windows: after.windows, tabs: after.tabs });
                break;
              }
            }
            diagnostics.nativeLookup = 'full';
            const readStarted = now();
            try {
              const state = await withinCall(readInventory({ retry: true }));
              lastInventory = state.inventory;
            } finally {
              const readMs = now() - readStarted;
              diagnostics.attempts++;
              diagnostics.inventoryReadMinMs = diagnostics.attempts === 1 ? readMs : Math.min(diagnostics.inventoryReadMinMs, readMs);
              diagnostics.inventoryReadMaxMs = Math.max(diagnostics.inventoryReadMaxMs, readMs);
              diagnostics.pollMs = now() - started;
              const after = counts(lastInventory);
              Object.assign(diagnostics, { afterWindows: after.windows, afterTabs: after.tabs });
              diagnostics.polls.push({ readMs, windows: after.windows, tabs: after.tabs });
            }
            const pages = await withinCall(getBrowserTargets());
            target = pages.find(target => target.targetId === created.targetId);
            const match = await withinCall(matchAgentSeed(lastInventory, entry, pages, getWindowForTarget)).catch(() => ({ matches: [], method: "none" }));
            throwIfCancelled();
            if (match.matches.length === 1) { window = match.matches[0].window; diagnostics.matchMethod = match.method; matchedCdpWindowId = match.cdpWindowId; break; }
            if (now() - started >= pollTimeoutMs || attempt + 1 >= attempts) break;
            await withinCall(wait(Math.min(150 * 2 ** Math.min(attempt, 3), 1000, pollTimeoutMs - (now() - started))));
          }
          diagnostics.pollMs = now() - started;
          if (!window) {
            const latestPages = await withinCall(getBrowserTargets());
            target = latestPages.find(target => target.targetId === created.targetId);
            const newWindows = lastInventory.filter(window => !inventory.some(original => original.id === window.id));
            const seedInExistingWindow = lastInventory.some(window => inventory.some(original => original.id === window.id) && window.profiles.some(profile => profile.tabs.some(tab => tab.url === seed)));
            diagnostics.diagnosis = seedInExistingWindow ? "seed_in_preexisting_window" : newWindows.length === 0 ? "target_without_native_window" : newWindows.length > 1 ? "ambiguous_native_windows" : "unresolved_seed_identity";
            const newTabs = newWindows.flatMap(window => window.profiles.flatMap(profile => profile.tabs.filter(tab => !pending.beforeTabIds?.includes(tab.id))));
            diagnostics.seedSeenAs = newTabs.length !== 1 ? "unknown" : ["", "about:blank", "missing value"].includes(newTabs[0].url ?? "") ? (newTabs[0].url || "empty") : "other";
            diagnostics.seedState = target ? target.url === seed ? "seed" : "navigated" : "gone";
            diagnostics.seedUrl = target?.url;
            diagnostics.seedBrowserContextId = target?.browserContextId;
            diagnostics.targetEvents = trace.events.filter(event => !pending.beforeTargetIds.includes(event.targetId) || event.event !== 'created');
            diagnostics.targetEventsUnavailable = Boolean(trace.unavailable);
            diagnostics.newNativeWindows = newWindows.map(window => ({ windowId: window.id, profiles: window.profiles.map(profile => ({ profile: profile.name, tabs: profile.tabs.map(tab => ({ tabId: tab.id, url: tab.url })) })) }));
            // A baseline window that gained a tab may be the one holding the seed,
            // under a stripped URL too. Its CDP window is the user's, never an anchor.
            const seedMayBeInExistingWindow = lastInventory.some(window => pending.beforeWindowIds?.includes(window.id) &&
              window.profiles.some(profile => profile.tabs.some(tab => !pending.beforeTabIds?.includes(tab.id))));
            // The native list can also miss that tab, so no other live page may share
            // the seed's CDP window. Like matchAgentSeed, only pages have a window.
            if (diagnostics.seedState === 'seed' && !seedMayBeInExistingWindow && Array.isArray(pending.beforeTargetIds)) {
              recordAnchor(await readSeedWindowId(created.targetId, latestPages.filter(page => page.type === 'page' && page.targetId !== created.targetId).map(page => page.targetId)));
            }
            registerPendingWindow(seed, { ...pending, seedTargetId: created.targetId, reason: diagnostics.diagnosis });
            if (diagnostics.seedState === 'gone' && newWindows.length <= 1 && !seedInExistingWindow) {
              diagnostics.cleanup = 'pending_preserved';
              creation.resource.recoveryManaged = true;
              const recovery = await recover({ ...pending, seedTargetId: created.targetId });
              if (recovery.state === 'closed') {
                creation.resource.disposed = true;
                diagnostics.cleanup = 'closed';
                // No initialInventory: that baseline predates the lost window.
                if (retry === 0) return createAgentWindow({ profileName, label, keepOpen, retry: 1, excludeWindowIds });
                throw new Error('Dia lost the seed twice. Both empty agent windows were closed; nothing was retained. The next create can start a fresh window.');
              }
              if (recovery.state === 'abandoned') {
                diagnostics.cleanup = 'pending_preserved';
                throw new Error('Dia lost the seed; no identifiable page was retained. Unidentified windows were preserved for the sweep. The next create can start a fresh window.');
              }
            }
            diagnostics.cleanup = "pending_preserved";
            throw new Error(`Dia opened a new window over CDP, but its native identity could not be resolved (polls=${diagnostics.attempts} pollMs=${Math.round(diagnostics.pollMs)} inventoryWindows=${diagnostics.afterWindows} inventoryTabs=${diagnostics.afterTabs} match=none diagnosis=${diagnostics.diagnosis} seedSeenAs=${JSON.stringify(diagnostics.seedSeenAs)} seedState=${diagnostics.seedState}); recorded as an agent window (pending); ${pendingRecoveryHint({ seed })}; do not repeat window creation blindly`);
          }
          throwIfCancelled();
        } finally { endPoll(); }
        releaseUnrestored = markUnrestored(window.id);
        // Before the ownership check: nothing may await between it and the claim.
        recordAnchor(matchedCdpWindowId ?? await readSeedWindowId(created.targetId));
        const current = readRegistry().find(entry => !entry.pending && entry.windowId === window.id);
        if (current && (!ownerMatches(current, pending) || current.createdAt !== pending.createdAt)) {
          diagnostics.cleanup = "pending_preserved";
          stopIdentifying('ownership_conflict');
          throw new Error("Matched window has conflicting agent ownership; do not repeat window creation blindly");
        }
        if (current?.recoveredFromPending) {
          preserveRecovery();
          diagnostics.cleanup = "recovered_preserved";
          if (current.adopted) throw new Error("Agent window already adopted by a concurrent call; recovered agent window preserved; do not repeat window creation blindly");
          // A peer that promoted this record by its URL had no anchor to record.
          const adopted = claimRecoveredWindow(profileName, [window], { read: readRegistry,
            register: (id, entry) => registerWindow(id, { ...entry, cdpWindowId: entry.cdpWindowId ?? pending.cdpWindowId }) });
          if (!adopted) throw new Error("Recovered agent window could not be claimed; do not repeat window creation blindly");
          diagnostics.matchMethod = "adopted";
          unregisterPendingWindow(seed);
          handedOver = true;
          // Adopted from a peer's recovery, but opened by this very call.
          return { windowId: window.id, seedTargetId: created.targetId, swept, creation, adopted: true, opened: true, releaseUnrestored,
            closeSeed: () => closeRecoveredSeed(adopted, { targets: getBrowserTargets, closeTarget }) };
        }
        ids.windowId = window.id;
        Object.assign(creation.resource.identity, { windowId: window.id });
        registerWindow(window.id, { ...pending, seed, seedTargetId: created.targetId });
        unregisterPendingWindow(seed);
        creation.resource.identity.ownership = "recorded as an agent window";
        handedOver = true;
        return { windowId: window.id, seedTargetId: created.targetId, swept, creation, opened: true, releaseUnrestored, closeSeed };
      } catch (error) {
        diagnostics.targetEvents ||= trace?.events;
        if (creation.resource.disposed) throw error;
        if (!created && (!creationStarted || error instanceof CdpCommandNotSentError)) {
          unregisterPendingWindow(seed);
          throw error;
        }
        if (creation.resource.borrowed || preserveRecovery()) {
          diagnostics.cleanup = "recovered_preserved";
          throw new Error(`${error.message}; recovered agent window preserved; recorded as an agent window; do not repeat window creation blindly`, { cause: error });
        }
        if (diagnostics.cleanup === "pending_preserved") throw error;
        // A send attempt can have created a window even if the response was lost.
        // One still waiting for its response is not given up: a late identity cleans it up,
        // and a late failure gives its record a reason.
        if (!created) {
          diagnostics.cleanup = "pending_preserved";
          throw new Error(`${error.message}; seed=${seed}; recorded as an agent window (pending); do not repeat window creation blindly`, { cause: error });
        }
        diagnostics.cleanup = "failed";
        try { await creation.close(); diagnostics.cleanup = "closed"; }
        catch (_) { throw new Error(`${error.message}; agent window cleanup failed (seedTargetId=${created.targetId}, seed=${seed}); recorded as an agent window (pending); do not repeat window creation blindly`, { cause: error }); }
        throw new Error(`${error.message}; agent window closed`, { cause: error });
      } finally { if (!handedOver) releaseUnrestored?.(diagnostics.cleanup === 'closed' ? undefined : { retainMs: FAILED_RESTORE_MARK_TTL_MS }); tracingFinished = true; trace?.stop(); }
    }, { ids, props: diagnostics });
  };
}
