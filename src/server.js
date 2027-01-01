import { currentOwner, ownerMatches, sameProcess, ownerContext, ownerIds, entryAlive, logicalOwnerOf } from "./session-owner.js";
import { annotateTools, READ_ONLY_TOOLS } from "./tool-annotations.js";
import { writeCapture } from "./capture-dir.js";
import { isMainModule } from "./main-module.js";
import { checkTargetNavigation, acknowledge, clearOwnerNavigationIntents } from "./navguard.js";
import { createTabHistory, agentWindowAge } from './error-metadata.js';
import { log as defaultLog, instrumentTools, logContext, windowPhase, startWindowPhase, recordFocusGuardRead, markFocusGuardSkipped, setLogTabRef, countWindowInventoryRead, evaluatePhase, emit, observed, safeHost, setLogProfile, setLogTarget, errorProps, getLogOrigin } from "./toollog.js";
import { setImmediate as yieldEventLoop } from "node:timers/promises";
import { creationTimeoutMessage, logCreation as defaultCreationLog } from "./creation.js";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { createWindowSweeper, hasSweepWork } from "./window-sweep.js";
import { createResourceSampler } from "./resource-sample.js";
import { sharedGpuBurstDetector } from "./gpu-burst.js";
import { captureShape, imageSize, base64ImageMeta } from "./tool-telemetry.js";
import { createBridgeActivity } from "./bridge-activity.js";
import { createBridgeShutdown } from './bridge-lifecycle.js';
import { createWindowLifecycle } from "./window-lifecycle.js";
import { captureFreezeBaseline, readFreezeProcessSample } from './process-attribution.js';
import { createAgentWindowFactory } from "./agent-window.js";
import { recreateTab } from './tab-recreate.js';
import { assertMayCloseWindow, closeWindowTargets, emptyAfterTargetClose, isScriptFailure } from './window-close.js';
import { recoverPendingCreation, pendingRecordId } from './pending-creation.js';
import { matchAgentSeed } from './window-match.js';
import { readScriptActivity } from './osascript-inflight.js';
import { completeInventory, recentlyGone } from './gone-windows.js';
import { inventoryCall, inventoryNote, isCachedInventory, isPreparedInventory, readInventory as defaultReadInventory, createMappedStateReader, createWindowSnapshots } from "./inventory.js";
import { inventoryEpoch, isScriptTimeout, throwIfCancelled, withinCall } from "./inventory-context.js";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as cdpDefaults from "./cdp.js";
import { CDP_ENDPOINT, CDP_DOWN_HINT, cdpDownError, fieldPartsError, isCdpDownError, invalidCdpWindowIdError, isBrowserContextScopedCdpMethod, isBrowserWindowScopedCdpMethod, isSessionScopedCdpMethod, mismatchedCdpContextError, mismatchedCdpTargetError, mismatchedCdpWindowError, refusedCdpMethodError, redactedCookieError, redactedNavigationUrlError, refusedNavigationUrlError, resolveProfileContexts, resolveScopedCdpParams, streamedPdfError, usesOwnerCdpSession } from "./cdp.js";
import * as diaDefaults from "./dia.js";
import * as windowsDefaults from "./windows.js";
import * as tabsDefaults from "./tabs.js";
import { dialogHint } from "./page-dialogs.js";
import { historyEnvelope, redactLeftAddress, redactNavigationHistory, redactStart, redactValue, safeErrorMessage } from "./redact.js";
import { loadContextMemory, rememberProfileContexts } from "./context-memory.js";
import { DETAILS, OWNER_FILTERS, pageBytes, pageReuseMs, shapeProfiles, shapeWindows, wantsFull } from "./listing.js";
import { createFocusIntent, createFocusRestore, isFailedRestore, sharedFocusIntent, sharedFocusRestore, FAILED_RESTORE_MARK_TTL_MS } from "./focus-intent.js";

export function createBridge({ owner = currentOwner(), runTool = fn => fn(), sharedResources = false, lazySweeps = false, logger = defaultLog, onToolCall = () => {}, gpuBurst, cdp = {}, dia = {}, windows = {}, tabs = {}, memoryStore, readInventory: readInventorySource = defaultReadInventory, creationLog = defaultCreationLog, sweepOptions = {}, resourceOptions = {}, lifecycleOptions = {}, listPageBytes, listPageReuseMs, toolTimeoutMs = Number(process.env.DIA_TOOL_TIMEOUT_MS) || 90_000,
  focusIntent: injectedFocusIntent, server = new McpServer({ name: "pill-dia-mcp", version: VERSION }) } = {}) {
  // Tests build many bridges with stubbed CDP; a real ps/footprint reader there would
  // only add noise, so they opt in by passing gpuBurst.
  const burst = gpuBurst !== undefined ? gpuBurst : process.env.NODE_TEST_CONTEXT ? null
    : sharedGpuBurstDetector({ dir: sweepOptions.dir || windowsDefaults.WINDOW_STATE_DIR, emit: (name, options) => emit('resources', name, options),
      detach: fn => logContext.run({ write: logger }, () => ownerContext.exit(fn)) });
  const loggedServer = annotateTools(instrumentTools(server, { owner, runTool, write: logger, beforeCall: () => {
    void cdpDefaults.preloadSocketTransport().catch(() => {});
    onToolCall();
  }, afterCall: info => { armSweeps(); burst?.afterTool(info); }, resolveProfile: resolveLogProfile, scriptActivity: readScriptActivity }));
  const { activateTarget, breakTargetHang, closeTargetViaBrowser, callTarget, closeDownloadSubscriptions, releaseDownloadSubscriptions, closeTarget, createWindowTarget, evaluateTarget, getBrowserContexts, getBrowserTargets, getSystemProcessInfo, getWindowForTarget, getVersion, navigateTarget, screenshotTarget, uploadFilesTarget, withStaleRetry } = { ...cdpDefaults, ...cdp };
  const { activateApp, closeDiaTab, closeDiaWindow, createDiaTab, describeDiaProfiles, executeDiaJavascript, findDiaProfileForTab, findDiaProfiles, focusDiaProfile, focusDiaTab, frontmostApp, getDiaActiveProfile, isDiaApp } = { ...diaDefaults, ...dia };
  const { pidAlive, reconcileAbandonedClosingWindows, assertWindowNotClosing, requestWindowClose, claimRecoveredWindow, closeRecoveredSeed, classifyWindows: classifyWith, mainWindowId: mainWindowWith, readRegistry, registerWindow, registerWindowIfAbsent, retainConflictedWindow, registerPendingWindow, unregisterPendingWindow, resolvePendingWindows, pendingAgentWindows, sessionWindowFor, sweepAgentWindows, unregisterWindow } = { ...windowsDefaults, ...windows };
  // Every bridge in the process shares one focus intent per state dir, mirrored to
  // disk for other processes. Unit tests without their own state dir keep an
  // isolated in-memory one: no disk I/O and no cross-talk between parallel tests.
  const focusIntent = injectedFocusIntent || (sweepOptions.dir || !process.env.NODE_TEST_CONTEXT
    ? sharedFocusIntent({ dir: sweepOptions.dir || windowsDefaults.WINDOW_STATE_DIR, alive: sweepOptions.alive || pidAlive })
    : createFocusIntent());
  const focusRestore = sweepOptions.dir || !process.env.NODE_TEST_CONTEXT
    ? sharedFocusRestore({ dir: sweepOptions.dir || windowsDefaults.WINDOW_STATE_DIR, alive: sweepOptions.alive || pidAlive })
    : createFocusRestore();
  // Windows this Mac's bridges closed, so a snapshot from before never lists one as the user's.
  const closedWindows = windowsDefaults.createClosedWindows({ now: sweepOptions.now,
    dir: sweepOptions.dir || (process.env.NODE_TEST_CONTEXT ? null : windowsDefaults.WINDOW_STATE_DIR) });
  const classifyWindows = (inventory, registry, options) => classifyWith(inventory, registry, { closedWindows: closedWindows.active(), ...options });
  const mainWindowId = (inventory, registry, options) => mainWindowWith(inventory, registry, { closedWindows: closedWindows.active(), ...options });
  const recordClosed = entry => { ownWindowSnapshots.forget(entry.windowId); try { closedWindows.record(entry); } catch { /* Best effort: the close itself succeeded. */ } };
  const { createMappedTab: mapTab, pruneTabBindings, tabBindings } = { ...tabsDefaults, ...(owner.sessionId ? { tabBindings: new Map() } : {}), ...tabs };
  const tabHistory = createTabHistory();
  // The narrow create lookup talks to the same Dia as the default inventory reader;
  // a bridge with an injected reader keeps the full-read poll unless it injects this too.
  const findSeedWindows = dia.findDiaSeedWindows || (readInventorySource === defaultReadInventory ? diaDefaults.findDiaSeedWindows : undefined);
  const getWindowInventory = dia.getDiaWindowInventory || (readInventorySource === defaultReadInventory ? diaDefaults.getDiaWindowInventory : undefined);
  const OWN_WINDOW_READ_MS = Math.min(10_000, diaDefaults.OSASCRIPT_TIMEOUT_MS);
  const ownWindowSnapshots = createWindowSnapshots({ read: windowId => getWindowInventory(windowId, { timeoutMs: OWN_WINDOW_READ_MS }),
    fresh: () => readInventorySource.freshSnapshot?.(), stale: () => readInventorySource.staleSnapshot?.() });
  // Real osascript only for a bridge on the real Dia: one with an injected reader or
  // front app restores no Dia window unless it injects this too.
  const restoreDiaFrontWindow = dia.restoreDiaFrontWindow !== undefined ? dia.restoreDiaFrontWindow
    : (readInventorySource === defaultReadInventory && !dia.frontmostApp ? diaDefaults.restoreDiaFrontWindow : undefined);
  let logInventory = [];
  function resolveLogProfile(_tool, args) {
    if (args?.profileName) return { profile: args.profileName, profileSource: 'argument' };
    if (args?.windowId) {
      let registered;
      try { registered = readRegistry().find(window => window.windowId === args.windowId && window.profileName); } catch { /* Try the last inventory instead. */ }
      if (registered) return { profile: registered.profileName, profileSource: 'registry' };
      const window = logInventory.find(window => window.id === args.windowId);
      const names = new Set(window?.profiles.filter(profile => profile.tabs.length).map(profile => profile.name));
      const profile = window?.activeProfile || (names.size === 1 ? [...names][0] : null);
      if (profile) return { profile, profileSource: 'inventory' };
    }
    const binding = args?.tabId ? tabBindings.get(args.tabId) : args?.targetId
      ? [...tabBindings.values()].find(binding => binding.targetId === args.targetId) : null;
    if (binding?.profileName) return { profile: binding.profileName, profileSource: 'binding' };
    if (args?.tabId) {
      const names = new Set(logInventory.flatMap(window => window.profiles).filter(profile => profile.tabs.some(tab => tab.id === args.tabId)).map(profile => profile.name));
      if (names.size === 1) return { profile: [...names][0], profileSource: 'inventory' };
    }
    return null;
  }
  const readFullInventory = async options => {
    const epoch = inventoryEpoch();
    let state;
    try { state = await evaluatePhase('inventoryWait', () => readInventorySource(options)); }
    finally { ownWindowSnapshots.extendCooldown(); }
    if (!isCachedInventory(state)) ownWindowSnapshots.prune(state.inventory, epoch);
    return state;
  };
  const readInventory = async options => {
    let state = await readFullInventory(options);
    if (inventoryCall.getStore()?.tool === 'dia_tab_recreate') return state;
    const creating = inventoryCall.getStore()?.tool === 'dia_window_create';
    // A startup sweep that changed nothing validated this very read: keep it.
    if (await sweeper.inventoryRead(state, { reuseUnchanged: true })) {
      if (creating) countWindowInventoryRead();
      state = await readFullInventory({ ...options, allowStale: false, retry: true });
    }
    if (!isCachedInventory(state)) await lifecycle.inventory(state.inventory);
    logInventory = state.inventory;
    if (!isCachedInventory(state)) tabHistory.inventory(state.inventory);
    // Resolve immediately, before CDP mapping or ownership checks can fail.
    const context = logContext.getStore();
    let identity;
    try { identity = context && resolveLogProfile(context.tool, context.args); } catch { /* Metadata must not affect inventory reads. */ }
    if (identity) setLogProfile(identity.profile, identity.profileSource);
    return state;
  };
  const lifecycle = createWindowLifecycle({ callTarget, bindings: tabBindings, callBrowser: cdp.callBrowser || cdpDefaults.callBrowser, breakTargetHang,
    targetList: cdp.getTargets || cdpDefaults.getTargets, targets: getBrowserTargets, getWindowForTarget, read: readRegistry,
    captureProcesses: captureFreezeBaseline, processSample: readFreezeProcessSample,
    update: (entry, patch) => (windows.updateWindowLifecycle || windowsDefaults.updateWindowLifecycle)(entry, patch, sweepOptions.dir || windowsDefaults.WINDOW_STATE_DIR),
    dir: sweepOptions.dir || windowsDefaults.WINDOW_STATE_DIR, ...lifecycleOptions });
  const resourceSample = createResourceSampler({ dir: sweepOptions.dir || windowsDefaults.WINDOW_STATE_DIR,
    emit: (name, options) => emit('resources', name, options), origin: getLogOrigin(), processInfo: getSystemProcessInfo,
    capture: options => import('./gpu-capture.js').then(module => module.captureGpu({ ...options, dir: sweepOptions.dir || windowsDefaults.WINDOW_STATE_DIR })),
    gpuBurst: burst, intervalMs: sweepOptions.intervalMs, ...resourceOptions });
  const sweeper = createWindowSweeper({ readInventory: readInventorySource, readRegistry, sweepAgentWindows, resourceSample, idleFreeze: lifecycle.freeze,
    close: closeDiaWindow, targets: getBrowserTargets, closeTarget, getWindowForTarget,
    register: registerWindow, registerIfAbsent: registerWindowIfAbsent, retain: retainConflictedWindow, unregister: unregisterWindow, unregisterPending: unregisterPendingWindow, requestClose: requestWindowClose, recordClosed, logger, ...sweepOptions });
  // lazySweeps: an idle bridge (initialize and tools/list only) makes no AppleScript
  // calls and schedules no timer. Sweeps arm once the first tool call has finished;
  // the startup sweep runs only when the registry holds work for it.
  // The registry read (and any ps it needs) runs on a later turn of the event loop,
  // off the first call's reply path, and outside its log and owner context so the
  // timer never keeps that call's context alive.
  let sweepsArmed = !lazySweeps, sweepsStopped = false, armTimer = null;
  function armSweeps() {
    if (sweepsArmed || sweepsStopped) return;
    sweepsArmed = true;
    armTimer = logContext.exit(() => ownerContext.exit(() => setImmediate(() => logContext.exit(() => ownerContext.exit(() => {
      armTimer = null;
      if (sweepsStopped) return;
      let immediate = true;
      try { immediate = hasSweepWork(readRegistry(), { alive: sweepOptions.alive || pidAlive, dir: sweepOptions.dir || windowsDefaults.WINDOW_STATE_DIR,
        now: (sweepOptions.now || Date.now)(), logicalGraceMs: sweepOptions.logicalGraceMs, pidGraceMs: sweepOptions.pidGraceMs }); } catch { /* Sweep as before. */ }
      void Promise.resolve(sweeper.start({ immediate })).catch(() => {});
    })))));
  }
  const stopSweeps = () => {
    sweepsStopped = true;
    if (armTimer) { clearImmediate(armTimer); armTimer = null; }
    return sweeper.stop();
  };
  const createMappedTab = async (profile, url, options) => {
    const created = await mapTab(profile, url, { targets: getBrowserTargets, navigate: navigateTarget, bindings: tabBindings, history: tabHistory, close: closeDiaTab, checkNavigation: (target, binding) => checkTargetNavigation(target, binding, target => callTarget(target, "Page.getNavigationHistory", {}, undefined, { reuseSession: true })), ...options });
    try { await memoryStore?.remember([{ profile, browserContextId: created.browserContextId, mappingStatus: "mapped", mappingSource: "created_tab_binding" }]); }
    catch { /* Persistence must not make a successful creation look retryable. */ }
    return created;
  };

async function windowRegistry(inventory, inventoryStale = false) {
  const result = await resolvePendingWindows(inventory, readRegistry(), { targets: getBrowserTargets, register: registerWindow, unregisterPending: unregisterPendingWindow, getWindowForTarget, refreshRegistry: readRegistry, promote: !inventoryStale });
  if (!inventoryStale) tabsDefaults.observeTabTakeovers(inventory, result.registry, tabBindings);
  return result;
}

// Listing replies are read by agents, not people: no indentation keeps them small.
const COMPACT_JSON_TOOLS = new Set(["dia_profiles", "dia_windows"]);
const LIST_PAGE_BYTES = pageBytes(listPageBytes);
const LIST_PAGE_REUSE_MS = pageReuseMs(listPageReuseMs);
// A cursor page continues its first page's snapshot: it reuses that native read
// while it is recent instead of scanning every window and tab again.
const listingRead = args => wantsFull(args) && typeof args?.cursor === "string" && args.cursor.length ? { pageReuseMs: LIST_PAGE_REUSE_MS } : {};

function textResult(value, compactJson = false) {
  const safe = redactValue(value);
  return { content: [{ type: "text", text: typeof safe === "string" ? safe : JSON.stringify(safe, null, compactJson ? undefined : 2) }] };
}

// The target fields a reply carries. An allowlist, so nothing bulky (faviconUrl) or
// internal (webSocketDebuggerUrl) a target may hold reaches the agent.
const REPLY_TARGET_FIELDS = ["targetId", "type", "title", "url", "browserContextId", "attached", "canAccessOpener", "openerId", "openerFrameId", "subtype"];
const replyTarget = target => Object.fromEntries(REPLY_TARGET_FIELDS.filter(key => target[key] !== undefined).map(key => [key, target[key]]));

// Before anything is looked up or created: no tab may be sent to Dia's debugging endpoint or inspect page.
function assertNavigable(url, tool) {
  const refused = refusedNavigationUrlError(url, { tool });
  if (refused) throw refused;
}

// The same for an address the caller gives, which may be one that a reply had cut.
function assertCallerNavigable(url, tool) {
  assertNavigable(url, tool);
  const redacted = redactedNavigationUrlError(url, { tool });
  if (redacted) throw redacted;
}

function errorResult(error) {
  return { isError: true, content: [{ type: "text", text: safeErrorMessage(error) }] };
}

const TOOL_TIMEOUT_MS = toolTimeoutMs;
const focusAdvisory = {
  externalLinkRoutingRisk: true,
  note: "Dia may now open links from other apps in this window. Check the tab with dia_page_state before acting after a human step."
};
const acknowledgementParam = z.number().int().optional().describe("To act after an outside navigation, pass navigatedOutsideSession.entryId as reported by dia_page_state or dia_screenshot. A navigationChange (history back or forward) blocks nothing and needs no acknowledgement.");

async function guardNavigation(target, { binding, acknowledgeNavigation, mutating = true, timeoutMs } = {}) {
  binding ||= [...tabBindings.values()].find(candidate => candidate.targetId === target.targetId);
  if (!binding) return { blocked: false, bound: false, info: {} };
  const navigation = await checkTargetNavigation(target, binding, target => callTarget(target, "Page.getNavigationHistory", {}, timeoutMs, { reuseSession: true }));
  throwIfCancelled();
  // Where the history says the tab is, for callers that report it; never in info.
  const currentUrl = typeof navigation.currentUrl === "string" ? navigation.currentUrl : null;
  // A copy, as the binding keeps the change itself. `to` stays whole: it is where the tab is, as dia_page_state reports.
  const change = navigation.change && { ...navigation.change, from: redactLeftAddress(navigation.change.from) };
  const passed = { blocked: false, bound: true, currentUrl, info: change?.kind === "history" ? { navigationChange: change } : {} };
  if (acknowledgeNavigation !== undefined) {
    acknowledge(binding, acknowledgeNavigation);
    return passed;
  }
  if (change?.kind === "outside") {
    const { kind, ...navigatedOutsideSession } = change;
    return { blocked: mutating, bound: true, currentUrl, info: { ...(mutating ? {
      actionPerformed: false,
      hint: `Something outside this session navigated this tab (the user, another app or another agent). Read it with dia_page_state or dia_screenshot. To act on it anyway, repeat the call with acknowledgeNavigation: ${change.entryId}.`
    } : {}), navigatedOutsideSession } };
  }
  return passed;
}

// preparedState is the fresh inventory this tool call already read (prepareNativeTab):
// the lookup maps it instead of reading again. Without one, a bound tab reuses a
// recent native snapshot (or reads once); frozen windows still force a fresh read.
async function guardNativeNavigation(tabId, acknowledgeNavigation, timeoutMs, preparedState) {
  const binding = tabBindings.get(tabId);
  if (!binding) return { blocked: false, info: {} };
  const state = await tabTarget({ profileName: binding.profileName, tabId }, isPreparedInventory(preparedState)
    ? { mutation: true, preparedInventory: preparedState } : { reuseInventoryForBoundTab: true });
  return guardNavigation(state.target, { binding, acknowledgeNavigation, timeoutMs });
}

async function safely(fn, label = "Dia tool call") {
  const context = logContext.getStore();
  if (context) context.tabHistory = tabHistory;
  const controller = new AbortController();
  const upstream = context?.signal;
  const cancel = () => controller.abort(upstream.reason);
  if (upstream?.aborted) cancel(); else upstream?.addEventListener("abort", cancel, { once: true });
  const creation = label === "dia_window_create" || label === "dia_tab_create";
  // Read-only tools never restart Dia (no auto-heal) and never launch it (noLaunch).
  const readOnly = READ_ONLY_TOOLS.has(label);
  const call = { tool: label, caller: "tool", noAutoHeal: readOnly || label === "dia_tab_recreate" || label === "dia_tab_close" || context?.args?.breakHang === true, noLaunch: readOnly, stale: null, signal: controller.signal, creations: [], creationLog, deadlineAt: Date.now() + TOOL_TIMEOUT_MS, toolTimeoutMs: TOOL_TIMEOUT_MS, readGuardWait: {}, windowLeases: new Map(), windowReleases: [] };
  if (context) context.creations = call.creations;
  return inventoryCall.run(call, async () => {
    let timer;
    let deadlineHit = false;
    try {
      const running = Promise.resolve().then(fn);
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          deadlineHit = true;
          const error = new Error(`${label} timed out after ${TOOL_TIMEOUT_MS}ms${label === "dia_tab_recreate" ? "; replacement did not complete; no further old-target close will be sent. Inspect the registry for any created replacement before retrying." : creation ? "" : "; the call was abandoned. Re-run dia_profiles with detail \"full\" to refresh tab/target state."}`);
          controller.abort(error);
          reject(error);
        }, TOOL_TIMEOUT_MS);
      });
      const value = await Promise.race([running, deadline]);
      throwIfCancelled();
      const context = logContext.getStore();
      if (context && !context.profile) context.profile = value?.profileName || value?.profile;
      if (context?.args?.tabId) tabHistory.record(context.args.tabId);
      return textResult({ ...inventoryNote(call.stale || {}), ...value, ...(label === "dia_tab_focus" ? focusAdvisory : {}) }, COMPACT_JSON_TOOLS.has(label));
    } catch (error) {
      error = lifecycle.explainError(error);
      if (readOnly && !error?.cdpDown && isCdpDownError(error)) error = cdpDownError(error);
      const context = logContext.getStore();
      if (context) { context.error = error; context.deadlineHit = deadlineHit || error.message?.startsWith(`${label} timed out after`); }
      if (creation && controller.signal.aborted) {
        // Let already-resolved cleanup settle, without granting a stalled cleanup
        // another timeout budget. The hard deadline still bounds the tool reply.
        await Promise.race([Promise.allSettled(call.creations.map(resource => resource.close())), yieldEventLoop()]);
      }
      if (label === "dia_tab_focus") return { isError: true, ...textResult({ error: safeErrorMessage(error), ...focusAdvisory }) };
      return errorResult(creation && controller.signal.aborted ? new Error(creationTimeoutMessage(call, label, TOOL_TIMEOUT_MS)) : error);
    } finally { clearTimeout(timer); upstream?.removeEventListener("abort", cancel); for (const release of call.windowReleases) release(); }
  });
}

// For CDP page tools: if the target socket is stale (tab reloaded/replaced, Dia restarted),
// re-read inventory + targets once and retry. Only connection-phase failures qualify.
function safelyCdp(fn, label) {
  return safely(() => withStaleRetry(fn), label);
}

async function readActiveProfile(windowId) {
  try {
    return { active: await withinCall(getDiaActiveProfile(windowId)) };
  } catch (error) {
    throwIfCancelled();
    return { active: null, activeError: safeErrorMessage(error) };
  }
}

const { readMappedState, tabTarget: resolveTabTarget } = createMappedStateReader({ inventory: readInventory, freshSnapshot: ({ windowId }) => ownWindowSnapshots.newest(windowId), readOwnWindowSnapshot: getWindowInventory && readOwnWindowSnapshot, targets: getBrowserTargets, bindings: tabBindings, history: tabHistory, prune: pruneTabBindings, memoryStore, observe: inventory => tabsDefaults.observeTabTakeovers(inventory, readRegistry(), tabBindings) });

// A window made for this tab after the snapshot was read, as the snapshot would list
// it: only while the registry still holds it as this session's own live window.
function createdWindowRow(windowId, tabId, profileName, inventory) {
  const registry = readRegistry();
  if (!registry.some(entry => !entry.pending && !entry.closing && !entry.closeRequested && !entry.frozen &&
    entry.windowId === windowId && ownerMatches(entry, owner) && entry.profileName === profileName)) return null;
  const window = { id: windowId, profiles: [{ name: profileName, tabs: [{ id: tabId }] }] };
  // A close in progress can be marked on a sibling record of the same creation.
  return classifyWindows([...inventory, window], registry).find(row => row.id === windowId)?.closing ? null : window;
}

async function tabTarget(args, options) {
  const state = await resolveTabTarget(args, options);
  // Only another process saw Dia time out: a read that skips the cooldown may still
  // answer, and falls back to a stale state of this process's own, so it cannot repeat.
  const siblingCooldown = Boolean(state.inventorySiblingCooldown) && !options?.mutation;
  const askDia = () => tabTarget(args, { ...options, reuseInventoryForBoundTab: false, askDespiteSibling: true });
  setLogTarget(state.target);
  let matches = state.inventory.filter(window => window.profiles.some(profile => profile.tabs.some(tab => args.tabId ? tab.id === args.tabId :
    state.profiles.some(row => row.windowId === window.id && row.tabs.some(candidate => candidate.id === tab.id && candidate.targetMatches.some(match => match.targetId === state.target.targetId))))));
  let provenTab, createdWindow;
  if (state.inventoryShared || state.inventoryReused) {
    const bound = [...tabBindings].filter(([tabId, binding]) => binding.targetId === state.target.targetId && (!args.tabId || tabId === args.tabId));
    const ids = new Set(bound.map(([, binding]) => binding.windowId).filter(Boolean));
    if (ids.size === 1) {
      let window = state.inventory.find(window => ids.has(window.id));
      if (!window && state.inventoryReused && bound.length === 1 && bound[0][1].newWindow) {
        window = createdWindow = createdWindowRow([...ids][0], bound[0][0], args.profileName, state.inventory);
      }
      if (!window) return tabTarget(args, { ...options, mutation: true });
      matches = [window];
      if (bound.length === 1) provenTab = bound[0][0];
    }
  }
  if (!args.tabId) {
    // A target's URL can appear in several native windows. Prefer ownership
    // recorded when it was bound or frozen over URL-derived target matches.
    const entries = readRegistry().filter(entry => !entry.pending);
    const proven = state.inventory.filter(window => {
      const refs = [...(entries.find(entry => entry.windowId === window.id)?.lifecycleTargets || []),
        ...[...tabBindings].filter(([, binding]) => binding.windowId === window.id).map(([tabId, binding]) => ({ ...binding, tabId }))];
      const ref = refs.find(ref => ref.targetId === state.target.targetId && window.profiles.some(profile => profile.tabs.some(tab => tab.id === ref.tabId)));
      if (ref) provenTab = ref.tabId;
      return ref || entries.some(entry => entry.windowId === window.id && entry.frozen?.targetIds?.includes(state.target.targetId));
    });
    if (proven.length === 1) matches = proven;
    // A snapshot older than the tab lists it nowhere: its binding still proves it.
    else if (proven.length || state.inventory.some(window => window.profiles.some(profile => profile.tabs.some(tab => tab.id === provenTab)))) provenTab = undefined;
  }
  // Revalidate cached native identity before waking a frozen renderer.
  if ((state.inventoryShared || state.inventoryReused || siblingCooldown) && !options?.mutation && readRegistry().some(entry => entry.frozen &&
    (matches.some(window => window.id === entry.windowId) || entry.frozen.targetIds?.includes(state.target.targetId) ||
      [...tabBindings.values()].some(binding => binding.targetId === state.target.targetId && binding.windowId === entry.windowId)))) {
    return siblingCooldown ? askDia() : tabTarget(args, { ...options, mutation: true });
  }
  if (!state.inventoryStale && matches.length === 1) {
    const window = matches[0];
    const candidates = state.profiles.filter(row => row.windowId === window.id).flatMap(row => row.tabs).filter(tab => tab.targetMatches.some(match => match.targetId === state.target.targetId));
    const tab = args.tabId || provenTab || (candidates.length === 1 ? candidates[0].id : undefined);
    const lease = await touchWindow(window.id, createdWindow ? [...state.inventory, createdWindow] : state.inventory, tab ? { tabId: tab, targetId: state.target.targetId } : undefined, { cached: Boolean(state.inventoryShared || state.inventoryReused) });
    if (lease === 'fresh') return tabTarget(args, { ...options, mutation: true });
  } else if (siblingCooldown && matches.length === 1) {
    // The use still counts, without the tab: this snapshot may place it wrongly. Giving
    // the window up would keep this process from ever idle-freezing it again.
    if (await touchWindow(matches[0].id, state.inventory, undefined, { cached: true }) === 'fresh') return askDia();
  } else if (state.inventoryStale && matches.length === 1) lifecycle.unavailable(matches[0].id);
  return state;
}

async function touchWindow(id, inventory, reference, options) {
  const window = classifyWindows(inventory, readRegistry()).find(window => window.id === id);
  if (window) return lifecycle.touch(window, reference, 'tool', inventory, options);
}

async function touchNative(tabId, inventory) {
  const matches = inventory.filter(window => window.profiles.some(profile => profile.tabs.some(tab => tab.id === tabId)));
  if (matches.length === 1) await touchWindow(matches[0].id, inventory);
}

// Returns the fresh inventory it read, for the rest of the call to reuse, or null
// when it read none (empty registry) or only a cached/failed one.
async function prepareNativeTab(tabId) {
  const entries = readRegistry().filter(entry => !entry.pending);
  if (!entries.length) return null;
  try {
    const state = await readInventory({ retry: true });
    if (!state.inventoryStale) {
      await touchNative(tabId, state.inventory);
      return isPreparedInventory(state) ? state : null;
    }
  } catch { throwIfCancelled(); }
  // Native execution remains a recovery path when inventory is unavailable.
  for (const entry of entries) if (entry.lifecycleTargets?.some(ref => ref.tabId === tabId)) lifecycle.unavailable(entry.windowId);
  return null;
}

// dia_profiles without the debugging endpoint: AppleScript inventory only, no
// context mappings, and never a heal (read-only tools must not restart Dia).
async function inventoryWithoutCdp(read = {}) {
  const state = await readInventory({ allowStale: true, ...read });
  const registry = readRegistry();
  const mainId = mainWindowId(state.inventory, registry, { targets: [] });
  const main = state.inventory.find(window => window.id === mainId);
  return {
    active: main ? { windowId: mainId, profile: main.activeProfile || null, tabId: main.activeTabId || null } : null,
    recentlyGone: recentlyGone(sweepOptions.dir || windowsDefaults.WINDOW_STATE_DIR),
    windows: classifyWindows(state.inventory, registry, { targets: [] }).map(({ profiles, ...window }) => ({ ...window, tabCount: new Set(profiles.flatMap(profile => profile.tabs.map(tab => tab.id))).size })),
    cdp: { endpoint: CDP_ENDPOINT, reachable: false, hint: CDP_DOWN_HINT },
    profiles: resolveProfileContexts(state.inventory, [], tabBindings)
  };
}

async function cdpSummary() {
  try { return { endpoint: CDP_ENDPOINT, reachable: true, version: await getVersion(), browserContexts: await getBrowserContexts() }; }
  catch (error) {
    if (!isCdpDownError(error)) throw error;
    return { endpoint: CDP_ENDPOINT, reachable: false, hint: CDP_DOWN_HINT };
  }
}

const detailParam = z.enum(DETAILS).optional().describe("compact (default): one row per profile or window, with counts. full: the complete listing with tabs, paged; pass the reply's next as cursor for the following page.");
const cursorParam = z.string().max(64).optional().describe("The next value from the previous full page. Implies detail full.");
const profileFilterParam = z.string().min(1).optional().describe("Only this Dia profile, by name as listed");

async function profileListing(read = {}) {
  let state;
  try { state = await readMappedState(read); }
  catch (error) {
    if (!isCdpDownError(error)) throw error;
    return inventoryWithoutCdp(read);
  }
  const { registry, targets } = await windowRegistry(state.inventory, isCachedInventory(state));
  const mainId = mainWindowId(state.inventory, registry, { targets });
  const main = state.inventory.find(window => window.id === mainId);
  // Keep inventory-only reads when it already supplied active state, especially
  // when the scripting timeout forced us to serve the cached inventory.
  const active = main && (main.activeProfile || main.activeTabId || state.inventoryStale)
    ? { active: { windowId: mainId, profile: main.activeProfile || null, tabId: main.activeTabId || null } }
    : main ? await readActiveProfile(mainId) : { active: null };
  return {
    ...active,
    recentlyGone: recentlyGone(sweepOptions.dir || windowsDefaults.WINDOW_STATE_DIR),
    windows: classifyWindows(state.inventory, registry, { targets }).map(({ profiles, ...window }) => ({ ...window, tabCount: new Set(profiles.flatMap(profile => profile.tabs.map(tab => tab.id))).size })),
    cdp: await cdpSummary(),
    profiles: state.profiles
  };
}

loggedServer.tool("dia_profiles", "List Dia profiles: by default one compact row per profile (name, CDP context, window and tab counts) plus the active profile and CDP reachability. detail \"full\" adds every window's tabs and CDP target matches, paged with a next cursor. Read-only: it never launches or restarts Dia. When Dia is not in debug mode, profiles still come back, with cdp.reachable false and no context mappings.", { detail: detailParam, cursor: cursorParam, profile: profileFilterParam }, async (args = {}) => safely(async () => shapeProfiles(await profileListing(listingRead(args)), { detail: args.detail, cursor: args.cursor, profile: args.profile, maxBytes: LIST_PAGE_BYTES }), "dia_profiles"));

// An agent window put in front on purpose is one to put back in front from then on, also
// when its own create failed to put it behind the user's. The focus names the window it
// raised; windowId is from a read before it, which a moved tab can outdate.
const focusOnPurpose = (windowId, focus) => focusIntent.run(async () => {
  const result = await focus();
  if (result?.focused === true) focusRestore.clear(result.windowId ?? windowId);
  return result;
});

loggedServer.tool("dia_profile_focus", "Switch the user's main Dia window to a profile and bring Dia to the front. Foregrounding; only for steps the user asked to see. focused is checked against the frontmost macOS app: it is true only when Dia is in front with this window as its front window. If focused is not true (see warning and frontmostApp), do not send desktop keystrokes or clicks.", { profileName: z.string().min(1), windowId: z.string().min(1).optional() }, async ({ profileName, windowId }) => safely(async () => {
  const { inventory } = await readInventory({ retry: true });
  const { registry, targets } = await windowRegistry(inventory);
  const id = windowId || mainWindowId(inventory, registry, { targets });
  if (!id) throw new Error("No identifiable user main window");
  await touchWindow(id, inventory);
  return focusOnPurpose(id, () => focusDiaProfile(profileName, id));
}, "dia_profile_focus"));

loggedServer.tool("dia_tab_focus", "Focus a Dia tab (in any window, including agent windows) and bring Dia and its window to the front. Foregrounding: use only when a step needs real focus or the user (OAuth approval, 2FA, payment confirmation). To read a page's URL or text, use dia_page_state instead. focused is checked against the frontmost macOS app: it is true only when Dia is in front, the tab's window is its front window and the tab is selected. If focused is not true (see warning and frontmostApp), do not send desktop keystrokes or clicks. Dia may now open links from other apps in this window; check dia_page_state before acting after a human step.", { tabId: z.string().min(1) }, async ({ tabId }) => safely(async () => {
  const { inventory } = await readInventory({ retry: true });
  throwIfCancelled();
  await touchNative(tabId, inventory);
  const profiles = new Set(inventory.flatMap(window => window.profiles).filter(profile => profile.tabs.some(tab => tab.id === tabId)).map(profile => profile.name));
  if (profiles.size === 1) setLogProfile([...profiles][0]);
  const props = {}; // Logged only: how the activation retry went, also when the focus then fails.
  return observed("tabs", "tab.focus", () => focusOnPurpose(inventory.find(window => window.profiles.some(profile => profile.tabs.some(tab => tab.id === tabId)))?.id, () => focusDiaTab(tabId, { onRetry: retry => { props.retry = retry; } })), { ids: { tabId }, props }); }, "dia_tab_focus"));

loggedServer.tool("dia_tab_execute", "Execute JavaScript through Dia's supported AppleScript tab API. Prefer dia_evaluate for background CDP execution when the tab maps cleanly.", { tabId: z.string().min(1), javascript: z.string(), acknowledgeNavigation: acknowledgementParam }, async ({ tabId, javascript, acknowledgeNavigation }) => safely(async () => {
  const prepared = await prepareNativeTab(tabId);
  const guard = await guardNativeNavigation(tabId, acknowledgeNavigation, undefined, prepared);
  if (guard.blocked) return guard.info;
  throwIfCancelled();
  return { ...guard.info, ...await executeDiaJavascript(tabId, javascript) };
}, "dia_tab_execute"));

// Window helpers. Agent windows keep agents out of the window the user is using.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Dia's native tab creation can bring Dia forward. If it took focus from another app,
// give focus straight back so agent work never interrupts the user. If the user was in
// Dia already, a new agent window opens over theirs instead: put theirs back in front.
async function readFrontmost(read) {
  const started = performance.now();
  let app = null;
  try { app = await withinCall(frontmostApp()); } catch (_) { throwIfCancelled(); }
  finally { recordFocusGuardRead(read, performance.now() - started, app ? app.source : 'failed'); }
  return app;
}

// Creates of any bridge that opened, or may have opened, a window over the user's and
// have not put theirs back. A pending record names no window yet, only the ones before
// it. It counts only while its create is identifying the window: one with a reason has
// given up, and would make any window the user opens later look like an agent's. A peer's
// read can turn one into a recovered record before its create marks the window. A create
// marks before its record goes, so the marks are read after the records.
const UNRESTORED_RECORD_MAX_AGE_MS = 30_000;
function unrestoredWindows(windowId) {
  const now = Date.now(), dir = sweepOptions.dir || windowsDefaults.WINDOW_STATE_DIR;
  const recent = readRegistry().filter(entry => (entry.pending ? entry.state === 'pending' && !entry.closing && !entry.reason : entry.recoveredFromPending && !entry.adopted)
    && Math.abs(now - Date.parse(entry.createdAt)) <= UNRESTORED_RECORD_MAX_AGE_MS && entryAlive(entry, { alive: sweepOptions.alive || pidAlive, dir }));
  return { pendingBeforeSets: recent.filter(entry => entry.pending && Array.isArray(entry.beforeWindowIds) && entry.beforeWindowIds.length).map(entry => entry.beforeWindowIds),
    skipWindowIds: [...new Set([windowId, ...recent.filter(entry => !entry.pending).map(entry => entry.windowId), ...focusRestore.snapshot()].map(String))] };
}

async function restoreUserDiaWindow(windowId) {
  const unrestored = unrestoredWindows(windowId);
  const outcome = await withinCall(restoreDiaFrontWindow(windowId, unrestored));
  if (outcome?.reason !== 'agent_not_frontmost' || !outcome.frontWindowId) return outcome;
  // Another create can open its window after the read above and before the script's.
  // Giving up then would leave this window for that create to take for the user's.
  const latest = unrestoredWindows(windowId);
  if (!diaDefaults.isUnrestoredWindow(String(outcome.frontWindowId), latest.skipWindowIds, latest.pendingBeforeSets)) return outcome;
  return withinCall(restoreDiaFrontWindow(windowId, latest));
}

async function keepFocus(fn) {
  let before = null;
  const startedAt = focusIntent.now();
  const endBefore = startWindowPhase('focusGuardBefore');
  try { before = await readFrontmost('before'); }
  finally { endBefore(); }
  throwIfCancelled();
  // fn reports a window it opened as soon as it exists, and waits: the user's Dia window
  // goes back in front before the slow tab creation and navigation, and whatever becomes
  // of them. Best effort, so only cancellation escapes. Answers whether a restore failed,
  // which leaves that window over the user's.
  let diaRestoreAttempted = false, diaRestored = false;
  const onWindowCreated = async ({ windowId }) => {
    if (diaRestoreAttempted || !isDiaApp(before) || typeof restoreDiaFrontWindow !== 'function') return;
    diaRestoreAttempted = true;
    const endAfter = startWindowPhase('focusGuardAfter');
    let restored = false, reason = 'error', failed;
    markFocusGuardSkipped(null);
    try {
      // The cheap front app read comes first: a user who left Dia costs no osascript.
      const after = await readFrontmost('after');
      if (!isDiaApp(after)) reason = 'app_not_frontmost';
      // A running dia_tab_focus or dia_profile_focus is choosing the front window. One
      // that returned has chosen it, and the restore reads that from the live order.
      else if (focusIntent.inFlight ? focusIntent.inFlight() : focusIntent.covers(startedAt)) reason = 'focus_intent';
      else {
        const outcome = await restoreUserDiaWindow(windowId);
        restored = outcome?.restored === true;
        reason = restored ? null : outcome?.reason ?? 'error';
      }
    } catch (_) { throwIfCancelled(); }
    finally {
      diaRestored = restored;
      endAfter();
      failed = isFailedRestore({ restored, reason });
      // A skip is the guard working, not a failure.
      emit('windows', 'window.focus_restore', { kind: 'event', ok: !failed, ids: { windowId }, props: { restored, reason } });
    }
    return { failed };
  };
  // Only a non-Dia front app can lose focus to Dia. The settle gives a steal by the
  // native tab creation time to show before the after-read, so it starts when fn
  // reports that creation; the CDP navigation and seed close after it never
  // activate Dia. Callers that never report it get the check after fn returns.
  let afterCheck;
  const startAfterCheck = () => {
    if (!before || isDiaApp(before) || afterCheck) return;
    markFocusGuardSkipped(null);
    afterCheck = (async () => {
      await withinCall(sleep(250));
      const after = await readFrontmost('after');
      try {
        // A dia_tab_focus or dia_profile_focus that overlapped this create put Dia
        // in front on purpose; restoring the old app would undo it.
        if (isDiaApp(after) && !focusIntent.covers(startedAt)) { throwIfCancelled(); await withinCall(activateApp(before.pid)); return true; }
      } catch (_) { throwIfCancelled(); }
      return false;
    })();
    afterCheck.catch(() => {});
  };
  let result;
  try {
    result = await fn(startAfterCheck, onWindowCreated);
    throwIfCancelled();
    let restored = diaRestored;
    const endAfter = startWindowPhase('focusGuardAfter');
    try {
      if (!before) markFocusGuardSkipped('before_unavailable');
      else if (isDiaApp(before)) { if (!diaRestoreAttempted) markFocusGuardSkipped('dia_frontmost'); }
      else {
        startAfterCheck();
        restored = await afterCheck;
      }
    } finally { endAfter(); }
    throwIfCancelled();
    return { result, focusRestored: restored, frontAppBefore: before?.name || null };
  } catch (error) {
    // A check that already started finishes (and restores at most once) before
    // cleanup, so a failed create never leaves Dia in front.
    if (afterCheck) await afterCheck.catch(() => {});
    markFocusGuardSkipped('create_failed');
    if (error instanceof tabsDefaults.TabNavigationError || !result?.window) throw error;
    try { await result.window.creation.close(); result.window.releaseUnrestored?.(); }
    catch (_) { throw new Error(`${error.message}; agent window cleanup failed (windowId=${result.window.windowId}, seedTargetId=${result.window.seedTargetId}, seed=${result.window.creation.resource.identity.seed}); recorded as an agent window; do not repeat window creation blindly`, { cause: error }); }
    throw new Error(`${error.message}; agent window closed`, { cause: error });
  }
}

const createAgentWindow = createAgentWindowFactory({ readInventory, readRegistry, sweepAgentWindows: options => inventoryCall.getStore()?.tool === "dia_tab_recreate" ? Promise.resolve({ closed: [], changed: false, complete: true }) : sweeper.prepareCreate({ inventory: options.windows }),
  closeDiaWindow, createWindowTarget, closeTarget, getBrowserTargets, getWindowForTarget, resolvePendingWindows, registerWindow, registerPendingWindow, unregisterPendingWindow, unregisterWindow, requestWindowClose, recordClosed,
  markUnrestored: focusRestore.mark, findSeedWindows, observeTargets: cdp.observeWindowTargets || (cdp.createWindowTarget ? undefined : cdpDefaults.observeWindowTargets) });

// Records a tab this call just created in an agent window. The create itself proves
// where the tab is, so this needs no native inventory read.
async function recordCreatedTab(windowId, profileName, { tabId, targetId }) {
  const endRegistry = startWindowPhase('registryWrite');
  try { await touchWindow(windowId, [{ id: windowId, profiles: [{ name: profileName, tabs: [{ id: tabId }] }] }], { tabId, targetId }); }
  finally { endRegistry(); }
}

async function createAgentTab({ profileName, url, label, keepOpen, excludeWindowIds, initialInventory, onNativeCreated, onWindowCreated }) {
  // newWindow is a dia_tab_create phase only; dia_window_create times these steps itself.
  const window = await windowPhase('newWindow', () => createAgentWindow({ profileName, label, keepOpen, excludeWindowIds, initialInventory }));
  let succeeded = false, restoreFailed = false, closed = false;
  try {
    // Not adopted: a peer can recover, and this call adopt, a window this call opened.
    if (window.opened) {
      // A failed restore leaves this window over the user's: another create must still
      // not take it for theirs, for a while. A cancelled one throws, and counts as failed.
      restoreFailed = true;
      try { throwIfCancelled(); restoreFailed = (await onWindowCreated?.({ windowId: window.windowId }))?.failed === true; }
      finally { window.releaseUnrestored?.(restoreFailed ? { retainMs: FAILED_RESTORE_MARK_TTL_MS } : undefined); }
    }
    throwIfCancelled();
    window.creation.resource.profileTabStarted = true;
    const tab = await createMappedTab(profileName, url, { windowId: window.windowId, newWindow: !window.adopted, onNativeCreated, create: (profile, seed) => { assertWindowNotClosing(window.windowId, readRegistry()); return createDiaTab(profile, seed, window.windowId); } });
    throwIfCancelled();
    succeeded = true;
    await recordCreatedTab(window.windowId, profileName, tab);
    return { window, tab };
  } catch (error) {
    if (error instanceof tabsDefaults.TabNavigationError) {
      error.message += `; agent window ${window.windowId} kept open with tab ${error.tabId}`;
      throw error;
    }
    if (window.adopted) throw new Error(`${error.message}; recovered agent window preserved (windowId=${window.windowId}); recorded as an agent window; do not repeat window creation blindly`, { cause: error });
    try { await window.creation.close(); closed = true; }
    catch (_) { throw new Error(`${error.message}; agent window cleanup failed (windowId=${window.windowId}, seedTargetId=${window.seedTargetId}, seed=${window.creation.resource.identity.seed}); recorded as an agent window; do not repeat window creation blindly`, { cause: error }); }
    throw new Error(`${error.message}; agent window closed`, { cause: error });
  } finally {
    if (closed || !restoreFailed) window.releaseUnrestored?.();
    if (!window.adopted || succeeded) {
      const endSeed = startWindowPhase('seedClose');
      try { await window.closeSeed().catch(() => {}); }
      finally { endSeed(); }
    }
  }
}

loggedServer.tool("dia_window_create", "Open a separate Dia agent window behind the user's windows and create a tab for the given profile in it. Use this for agent browsing so the user's own Dia window, tabs and selected profile are never touched. Returns windowId, tabId and targetId; pass tabId to the page tools and close the window with dia_window_close when finished. The window stays behind other apps; call dia_tab_focus only when a step truly needs the user (OAuth approval, 2FA, payment confirmation).", { profileName: z.string().min(1).describe("Dia profile name exactly as dia_profiles lists it, e.g. Work"), url: z.string().url().default("about:blank"), label: z.string().max(80).optional().describe("Short note about the task, shown in dia_windows"), keepOpen: z.boolean().default(false).describe("Keep the window after this session ends (for a hand-off to the user); otherwise it is closed when the session ends, or, for a conversation that keeps its windows across turns, once nobody has used it for a while") }, async ({ profileName, url, label, keepOpen }) => safely(async () => {
  assertCallerNavigable(url, "dia_window_create");
  const { result: created, focusRestored, frontAppBefore } = await keepFocus(async (onNativeCreated, onWindowCreated) => {
    return createAgentTab({ profileName, url, label, keepOpen, onNativeCreated, onWindowCreated });
  });
  return { windowId: created.window.windowId, ...created.tab, agentWindow: true, mayChangeActiveProfile: false, swept: created.window.swept, frontAppBefore, focusRestored };
}, "dia_window_create"));

loggedServer.tool("dia_windows", "List Dia windows with their owner: user (the user's own windows; do not open tabs there), this_session (agent windows this session, or an earlier turn of this conversation, opened), other_agent (another live agent session, or another conversation's window kept for its next turn) or orphaned_agent (session ended and the window is no longer kept); unknown means unresolved pending ownership and is excluded from main-window routing. By default one compact row per window (id, owner, profile, tab count, active tab title; focused: true on the focused window only), under 4 KB: agent windows are kept first (kept rows stay in listing order) and omitted counts windows left out; filter with profile and owner (agent = any agent window). detail \"full\" returns every field plus pendingAgentWindows (unmatched records) and agentWindowCreations, paged with a next cursor. Read-only: it never launches or restarts Dia; when Dia is not in debug mode the list comes from scripting alone, with cdp.reachable false.", { detail: detailParam, cursor: cursorParam, profile: profileFilterParam, owner: z.enum(OWNER_FILTERS).optional().describe("Only windows with this owner; agent matches this_session, other_agent and orphaned_agent") }, async (args = {}) => safely(async () => {
  const state = await readInventory({ allowStale: true, ...listingRead(args) });
  const { inventory } = state;
  let registry, targets, cdp;
  try {
    if (state.inventoryStale) await getBrowserTargets();
    ({ registry, targets } = await windowRegistry(inventory, isCachedInventory(state)));
  } catch (error) {
    if (!isCdpDownError(error)) throw error;
    registry = readRegistry(); targets = [];
    cdp = { endpoint: CDP_ENDPOINT, reachable: false, hint: CDP_DOWN_HINT };
  }
  return shapeWindows({
    ...(cdp ? { cdp } : {}),
    mainWindowId: mainWindowId(inventory, registry, { targets }),
    recentlyGone: recentlyGone(sweepOptions.dir || windowsDefaults.WINDOW_STATE_DIR),
    pendingAgentWindows: pendingAgentWindows(registry),
    agentWindowCreations: windows.windowCreationRecords ? windows.windowCreationRecords() : windows.readRegistry ? pendingAgentWindows(registry) : windowsDefaults.windowCreationRecords()
  }, classifyWindows(inventory, registry, { targets }), { detail: args.detail, cursor: args.cursor, profile: args.profile, owner: args.owner, maxBytes: LIST_PAGE_BYTES });
}, "dia_windows"));

async function windowCloseGuard(windowId, bound, acknowledgeNavigation, strict = false) {
  const acknowledgements = new Set(acknowledgeNavigation === undefined ? [] : Array.isArray(acknowledgeNavigation) ? acknowledgeNavigation : [acknowledgeNavigation]);
  if (!bound.length) return null;
  const pages = await withinCall(getBrowserTargets()), guards = [], blocked = [];
  for (const [tabId, binding] of bound) {
    const target = pages.find(page => page.targetId === binding.targetId) || { targetId: binding.targetId };
    const reportedEntryId = binding.pendingNavigation?.change.entryId;
    const guard = await guardNavigation(target, { binding });
    guards.push({ tabId, binding, reportedEntryId, guard });
  }
  // An unreadable history must not hide a different tab's navigation block.
  // Finish every check before acknowledging or deciding to defer the window.
  let unavailable = false, unavailableOutside = false;
  for (const { tabId, binding, reportedEntryId, guard } of guards) {
    if (strict && binding.navigationCoverage === 'unknown') {
      unavailable = true;
      unavailableOutside ||= binding.pendingNavigation?.change.kind === 'outside';
      continue;
    }
    if (guard.blocked) {
      const entryId = guard.info.navigatedOutsideSession.entryId;
      if (acknowledgements.has(entryId)) acknowledge(binding, entryId);
      else if (reportedEntryId !== undefined && acknowledgements.has(reportedEntryId)) acknowledge(binding, reportedEntryId);
      else blocked.push({ tabId, targetId: binding.targetId, ...guard.info });
    }
  }
  if (!blocked.length) {
    if (unavailableOutside) return { actionPerformed: false, windowId,
      hint: 'Navigation history is unavailable; read the tab again before closing this window.' };
    if (unavailable) throw new Error('Navigation history unavailable during close');
    return null;
  }
  const hint = `Something outside this session navigated a tab in this window (the user, another app or another agent). Read it with dia_page_state or dia_screenshot. To close the window anyway, repeat dia_window_close with acknowledgeNavigation: [${blocked.map(tab => tab.navigatedOutsideSession.entryId).join(", ")}].`;
  return { ...blocked[0], hint, windowId, tabIds: blocked.map(tab => tab.tabId), tabs: blocked.map(tab => ({ ...tab, hint })) };
}

const registryOwner = entry => ownerMatches(entry, owner) ? 'this_session' : entryAlive(entry, { alive: pidAlive, dir: sweepOptions.dir || windowsDefaults.WINDOW_STATE_DIR }) ? 'other_agent' : 'orphaned_agent';
const reusableWindow = (profileName, inventory, registry) => sessionWindowFor(profileName, inventory, registry, owner.pid, readRegistry, undefined, { alive: sweepOptions.alive || pidAlive,
  dir: sweepOptions.dir || windowsDefaults.WINDOW_STATE_DIR, now: (sweepOptions.now || Date.now)(), logicalGraceMs: sweepOptions.logicalGraceMs });
const replacesEntry = (current, entry) => Boolean(current && (!entry || !ownerMatches(current, entry) || current.createdAt !== entry.createdAt));
async function closeWithoutInventory(entry, { force, acknowledgeNavigation, error, inventory = 'failed', nativeInventory } = {}) {
  return inventoryCall.run({ ...inventoryCall.getStore(), noAutoHeal: true }, async () => {
    const owner = registryOwner(entry), windowId = entry.windowId;
    if (owner === 'other_agent' && !force) throw new Error(`Window ${windowId} belongs to another agent session (still running, or kept for that conversation's next turn; opened by pid ${entry.pid}); pass force:true only if that session is finished with it.`);
    const ownershipChanged = () => new Error('Agent window ownership changed before close');
    // A missing record means a sweep or another close removed it; only a
    // different record in its place is a takeover, and that always throws.
    const stillRegistered = () => {
      const current = readRegistry().find(row => !row.pending && row.windowId === windowId);
      if (replacesEntry(current, entry)) throw ownershipChanged();
      assertWindowNotClosing(windowId, readRegistry(), { allowOrphan: true, allowRequested: true });
      return Boolean(current);
    };
    const assertOwner = () => { if (!stillRegistered()) throw ownershipChanged(); };
    const registeredAtStart = stillRegistered();
    setLogProfile(entry.profileName);
    const props = { route: 'cdp', inventory, closedTargets: 0, skippedTargets: [], ...errorProps(error) };
    const confirmPeerClose = async () => {
      const peerResult = await peerClosedWindow(entry);
      if (peerResult) {
        Object.assign(props, { closedBy: peerResult.closedBy, inventory: 'fresh' });
        return peerResult;
      }
      stillRegistered();
      throw new Error(`Agent window ${windowId} is no longer registered and its closure could not be verified while Dia scripting is unavailable; check dia_windows once scripting recovers`);
    };
    return observed('windows', 'window.close', async () => {
      if (!registeredAtStart) return confirmPeerClose();
      let result;
      try {
        // Binding.windowId is recorded at tab creation, so every binding for
        // this window can be guarded without consulting a stale native list.
        if (!force) {
          const blocked = await windowCloseGuard(windowId, [...tabBindings].filter(([, binding]) => binding.windowId === windowId), acknowledgeNavigation, true);
          if (blocked) return blocked;
        }
        // Persist intent before CDP mutations so a tool deadline cannot lose
        // the close request after it has already removed some of the tabs.
        if (!requestWindowClose(entry)) throw new Error('Agent window close request could not be recorded');
        result = await windowPhase('cdpClose', () => closeWindowTargets(entry, { bindings: tabBindings, targets: getBrowserTargets, getWindowForTarget, closeTarget: closeTargetViaBrowser,
          assertOwner, inventory: nativeInventory, window: nativeInventory?.find(window => window.id === windowId), onUnproven: row => props.skippedTargets.push(row), onClosed: () => props.closedTargets++ }));
      } catch (failure) {
        throwIfCancelled();
        if (!force && [...tabBindings.values()].some(binding => binding.windowId === windowId && binding.pendingNavigation?.change.kind === 'outside')) {
          return { actionPerformed: false, windowId, hint: 'Navigation history is unavailable; read the tab again before closing this window.' };
        }
        result = { reason: 'cdp_unavailable' };
      }
      if (!stillRegistered()) return confirmPeerClose();
      if (!requestWindowClose(entry)) {
        if (!stillRegistered()) return confirmPeerClose();
        throw new Error('Agent window close request could not be recorded');
      }
      const counts = { closedTargets: props.closedTargets };
      for (const key of ['knownTargets', 'selectedTargets', 'remainingTargets']) if (result[key] !== undefined) counts[key] = result[key];
      Object.assign(props, counts, { route: 'deferred', reason: result.reason });
      return { windowId, closed: false, closeRequested: true, deferred: true, owner, reason: result.reason,
        ...counts,
        hint: "The sweep will close it when Dia's scripting answers again" };
    }, { ids: { windowId }, props });
  });
}

loggedServer.tool("dia_window_close", "Close a Dia agent window and all of its tabs. Only windows opened by an agent can be closed; the user's own windows are refused. While scripting is busy it may return deferred:true; the window closes on the next sweep.", { windowId: z.string().min(1), force: z.boolean().default(false).describe("Also close another live agent session's window"), acknowledgeNavigation: z.union([z.number().int(), z.array(z.number().int()).min(1)]).optional().describe("To close after an outside navigation, pass the entryId (or a list, one per flagged tab) reported by this tool.") }, async args => safely(() => closeAgentWindow(args), "dia_window_close"));

// Only a fresh, complete native read can show that a window is gone.
const provesAbsence = state => {
  if (!Array.isArray(state?.inventory) || isCachedInventory(state)) return false;
  if (completeInventory(state)) return true;
  // A window or tab that changes mid-read, such as the one being closed, makes the
  // bulk read start over once. The second read is complete but keeps the reason.
  if (state.bulkRetried !== true || state.fallbackReason !== 'identity_changed') return false;
  // Every other check still applies. The reader's flags on the inventory array are
  // non-enumerable, so a spread would lose them; copy the descriptors.
  const flags = Object.getOwnPropertyDescriptors(state.inventory);
  if (state.inventory.fallbackReason === 'identity_changed') flags.fallbackReason = { value: null };
  return completeInventory({ ...state, fallbackReason: null, inventory: Object.defineProperties([], flags) });
};
async function peerClosedWindow(entry) {
  if (!entry) return null;
  throwIfCancelled();
  try {
    const state = await windowPhase('verify', () => withinCall(readInventorySource({ retry: false, allowStale: false })));
    const registry = readRegistry();
    assertWindowNotClosing(entry.windowId, registry, { allowOrphan: true, allowRequested: true });
    const current = registry.find(row => !row.pending && row.windowId === entry.windowId);
    // A missing CDP target alone cannot prove the native window is gone.
    // Never remove a replacement owner's record after an awaited native read.
    if (!provesAbsence(state) || state.inventory.some(window => window.id === entry.windowId) ||
        (current && (current.pid !== entry.pid || current.createdAt !== entry.createdAt))) return null;
    await forgetClosed(entry, Boolean(current));
    return { windowId: entry.windowId, closed: true, owner: registryOwner(entry), closedBy: 'peer_sweep' };
  } catch { throwIfCancelled(); return null; }
}

// A closed window leaves the registry. The closed-window record goes first, so that no
// other bridge's older snapshot can show it as the user's window in between.
async function forgetClosed(entry, registered = true) {
  recordClosed(entry);
  focusRestore.clear(entry.windowId);
  if (registered) unregisterWindow(entry.windowId);
  try { await readInventorySource.forgetWindow?.(entry.windowId); } catch { /* The record above covers it. */ }
}

// Reads one agent window instead of every window and tab. Null when that cannot decide:
// the caller then reads the full inventory, as it does without this reader.
async function readOwnWindow(windowId, { timeoutMs, rethrow = () => false } = {}) {
  const started = Date.now();
  try {
    const [window] = await windowPhase('inventoryWait', () => withinCall(getWindowInventory(windowId, { timeoutMs })));
    ownWindowSnapshots.answered();
    return window?.id === windowId ? window : null;
  } catch (error) {
    throwIfCancelled();
    if (isScriptTimeout(error)) ownWindowSnapshots.logUnanswered({ durationMs: Date.now() - started, error });
    if (rethrow(error)) throw error;
    return null;
  }
}

// A record of this session's own window that nothing is creating, closing or freezing.
const isSettledOwnWindow = (entry, profileName) => Boolean(entry && !entry.pending && !entry.closing && !entry.closeRequested && !entry.recoveredFromPending && !entry.frozen &&
  entry.profileName === profileName && ownerMatches(entry, owner));

// This session's agent window for a new tab, when the registry alone can name it and one
// small read confirms it. Anything unsettled (a pending or recovered creation, a close, a
// frozen window, whose wake needs the full inventory) is left to the full path.
async function ownWindowForTab(profileName, windowId) {
  if (!getWindowInventory) return null;
  const registry = readRegistry();
  if (registry.some(row => ownerMatches(row, owner) && row.profileName === profileName && (row.pending || (row.recoveredFromPending && !row.adopted)))) return null;
  const entry = windowId ? registry.find(row => !row.pending && row.windowId === windowId)
    : reusableWindow(profileName, registry.filter(row => !row.pending).map(row => ({ id: row.windowId })), registry);
  if (!isSettledOwnWindow(entry, profileName)) return null;
  const epoch = inventoryEpoch();
  const window = await readOwnWindow(entry.windowId, { timeoutMs: OWN_WINDOW_READ_MS });
  const readAt = Date.now();
  if (!window || findDiaProfiles([window], profileName).length !== 1) return null;
  const fresh = readRegistry(), current = fresh.find(row => !row.pending && row.windowId === entry.windowId);
  if (!isSettledOwnWindow(current, profileName) || replacesEntry(current, entry)) return null;
  const row = classifyWindows([window], fresh)[0];
  if (row.owner !== 'this_session' || row.closing) return null;
  // cached: a freeze that wins the guard here sends the call to the full path to wake it.
  if (await windowPhase('wake', () => touchWindow(entry.windowId, [window], undefined, { cached: true })) !== true) return null;
  // Before the tab exists, so the first page calls on it need no read of their own.
  ownWindowSnapshots.record({ window, readAt, inventoryEpoch: epoch });
  return current;
}

// The same small read for a tab this process already bound, once its last snapshot is too
// old. The registry must name the window as this session's own settled one before and after
// it, and the read must list the tab there. Null leaves the call to the full inventory.
async function readOwnWindowSnapshot({ windowId, profileName, tabId, binding }) {
  // Any other record of the window (a pending or recovered creation) leaves it unsettled.
  const settledEntry = registry => {
    const rows = registry.filter(row => row.windowId === windowId);
    return rows.length === 1 && isSettledOwnWindow(rows[0], profileName) ? rows[0] : null;
  };
  const entry = settledEntry(readRegistry());
  if (!entry) return null;
  const read = await evaluatePhase('inventoryWait', () => ownWindowSnapshots.refresh(windowId));
  const registry = readRegistry(), current = settledEntry(registry);
  if (current && !replacesEntry(current, entry)) {
    // No full read after a timeout while an earlier one still shows the tab: Dia would
    // only let that one time out as well.
    if (read?.timeout) return ownWindowSnapshots.fallback(read, { windowId, tabId, binding });
    const window = read?.window;
    if (window?.id === windowId && window.profiles.some(profile => profile.name === profileName && profile.tabs.some(tab => tab.id === tabId))) {
      const row = classifyWindows([window], registry)[0];
      if (row.owner === 'this_session' && !row.closing) return ownWindowSnapshots.accept(read);
    }
  } else if (read?.timeout) ownWindowSnapshots.logUnanswered(read);
  ownWindowSnapshots.forget(windowId);
  return null;
}

function takeOverPending(entry) {
  const { pid, ownerStartTime, sessionId, daemonStartedAt, logicalOwner } = owner;
  registerPendingWindow(entry.seed, { ...entry, pid, ownerStartTime: Number.isFinite(ownerStartTime) ? ownerStartTime : undefined,
    sessionId, daemonStartedAt, logicalOwner });
  const current = readRegistry().find(row => row.pending && row.seed === entry.seed);
  if (!current || current.pid !== pid || current.createdAt !== entry.createdAt || current.closing) throw new Error('Pending ownership changed before close');
  return current;
}

async function closeAgentWindow({ windowId, force = false, acknowledgeNavigation, emptyAfter, fullRead = false }) {
  const pending = readRegistry().find(row => row.pending && pendingRecordId(row) === windowId);
  if (pending) {
    // The creating process recovers its own pending record; a later turn of its
    // conversation may take over one whose creator has died.
    if (!sameProcess(pending, owner) && !(ownerMatches(pending, owner) && !entryAlive(pending, { alive: pidAlive, dir: sweepOptions.dir || windowsDefaults.WINDOW_STATE_DIR }))) throw new Error('Pending window recovery belongs to another session');
    if (pending.closing) {
      const inventory = (await withinCall(readInventory({ retry: true }))).inventory;
      if (!pending.windowId || inventory.some(row => row.id === pending.windowId)) throw new Error('Pending window cleanup is still running; no second close or create was sent');
      const pages = await withinCall(getBrowserTargets());
      if (pages.some(row => row.targetId === pending.seedTargetId)) throw new Error('Pending seed still exists; no new window was opened');
      const current = readRegistry().find(row => row.pending && row.seed === pending.seed);
      if (!current?.closing || current.pid !== pending.pid || current.createdAt !== pending.createdAt) throw new Error('Pending ownership changed during verification');
      // Before its claim goes: an older snapshot may still list the window.
      recordClosed(pending);
      unregisterWindow(pending.windowId);
      registerPendingWindow(pending.seed, { ...pending, closing: false, state: 'closed', reason: 'late_cleanup_confirmed' });
      return { recordId: windowId, state: 'closed', reason: 'late_cleanup_confirmed', nextCreateReady: true };
    }
    if (!pending.seedTargetId) throw new Error('Window creation result is still unknown; no safe target to close yet');
    const pages = await withinCall(getBrowserTargets());
    const target = pages.find(row => row.targetId === pending.seedTargetId);
    let current = readRegistry().find(row => row.pending && row.seed === pending.seed);
    if (!current || current.pid !== pending.pid || current.createdAt !== pending.createdAt || current.seedTargetId !== pending.seedTargetId || current.keepOpen !== pending.keepOpen || current.closing) throw new Error('Pending ownership changed before close');
    // A later turn taking over a dead creator's record runs the recovery itself.
    // Stamp the record, and so every cleanup marker copied from it, with this
    // live process; under the dead pid a concurrent sweep would see them as
    // abandoned mid-takeover.
    if (!sameProcess(current, owner)) current = takeOverPending(current);
    if (target) {
      const inventory = (await withinCall(readInventory({ retry: true, allowStale: false }))).inventory;
      const preserveNavigated = async () => {
        // A seed can become a payment challenge. Promote only proven identity
        // so subsequent inspection/close uses the ordinary navigation guards.
        await windowRegistry((await withinCall(readInventory({ retry: true, allowStale: false }))).inventory);
        const recovered = readRegistry().find(row => !row.pending && row.recoveredFromPending && row.seed === current.seed && row.pid === current.pid && row.createdAt === current.createdAt);
        throw new Error(`Agent seed has navigated; page preserved.${recovered ? ` Inspect it before using dia_window_close({windowId:"${recovered.windowId}"}).` : ' Native ownership is unresolved; no target was closed.'}`);
      };
      if (target.url !== current.seed) await preserveNavigated();
      const { matches } = await withinCall(matchAgentSeed(inventory, current, pages, getWindowForTarget));
      const match = matches.length === 1 ? matches[0] : null;
      const fresh = readRegistry();
      const latest = fresh.find(row => row.pending && row.seed === current.seed);
      if (!latest || latest.pid !== current.pid || latest.createdAt !== current.createdAt || latest.seedTargetId !== current.seedTargetId || latest.keepOpen !== current.keepOpen || latest.closing) throw new Error('Pending ownership changed before close');
      const owned = match && classifyWindows(inventory, fresh, { targets: pages }).find(row => row.id === match.window.id);
      if (!current.beforeWindowIds || !match || current.beforeWindowIds.includes(match.window.id) || match.profile?.name !== current.profileName || owned?.owner !== 'this_session' || owned.closing) {
        throw new Error('Pending seed native window ownership is unresolved; no target was closed');
      }
      const latestPages = await withinCall(getBrowserTargets());
      const latestTarget = latestPages.find(row => row.targetId === current.seedTargetId);
      if (latestTarget && latestTarget.url !== current.seed) await preserveNavigated();
      const closingRegistry = readRegistry();
      const beforeClose = closingRegistry.find(row => row.pending && row.seed === current.seed);
      if (!beforeClose || beforeClose.pid !== current.pid || beforeClose.createdAt !== current.createdAt || beforeClose.seedTargetId !== current.seedTargetId || beforeClose.keepOpen !== current.keepOpen || beforeClose.closing) throw new Error('Pending ownership changed before close');
      const closingOwner = classifyWindows(inventory, closingRegistry, { targets: latestPages }).find(row => row.id === match.window.id);
      if (closingOwner?.owner !== 'this_session' || closingOwner.closing) throw new Error('Pending seed native window ownership changed; no target was closed');
      throwIfCancelled();
      if (latestTarget) await withinCall(closeTargetViaBrowser(latestTarget.targetId));
    }
    const recovered = await recoverPendingCreation(current, { readInventory, readRegistry, getBrowserTargets, registerWindow, registerPendingWindow, unregisterWindow, recordClosed, closeDiaWindow, closeTarget: closeTargetViaBrowser, getWindowForTarget });
    if (recovered.state === 'pending') throw new Error(`Pending recovery incomplete (${recovered.reason}); no new window was opened`);
    return { recordId: windowId, ...recovered, nextCreateReady: true };
  }
  let entry = readRegistry().find(row => !row.pending && row.windowId === windowId);
  if (entry) {
    assertWindowNotClosing(windowId, readRegistry(), { allowOrphan: true, allowRequested: true });
    if (registryOwner(entry) === 'other_agent' && !force) throw new Error(`Window ${windowId} belongs to another agent session (still running, or kept for that conversation's next turn; opened by pid ${entry.pid}); pass force:true only if that session is finished with it.`);
  }
  // A settled agent window needs no full inventory to be closed. A frozen one does: its
  // wake must know which tabs it shares with other windows.
  let inventoryState, single = false;
  try {
    const unsettled = !entry || entry.closing || entry.frozen || readRegistry().some(row => row.pending && (row.windowId === windowId || ownerMatches(row, entry)));
    const own = fullRead || emptyAfter || unsettled || !getWindowInventory ? null : await readOwnWindow(windowId, { rethrow: isScriptTimeout });
    single = Boolean(own);
    inventoryState = own ? { inventory: [own] }
      : await windowPhase('inventoryWait', () => readInventory(entry ? { retry: false, allowStale: false } : { retry: true }));
  } catch (error) {
    if (emptyAfter) return { windowId, closed: false, reason: 'inventory_unavailable' };
    if (!entry || !isScriptFailure(error)) throw error;
    return closeWithoutInventory(entry, { force, acknowledgeNavigation, error });
  }
  const { inventory } = inventoryState;
  const { registry, targets } = single ? { registry: readRegistry(), targets: [] } : await windowRegistry(inventory);
  const window = classifyWindows(inventory, registry, { targets }).find(candidate => candidate.id === windowId);
  if (single && !registry.some(row => !row.pending && row.windowId === windowId && !replacesEntry(row, entry))) return closeAgentWindow({ windowId, force, acknowledgeNavigation, fullRead: true });
  if (window) {
    const profiles = new Set(window.profiles.filter(profile => profile.tabs.length).map(profile => profile.name));
    setLogProfile(window.agentProfile || window.activeProfile || (profiles.size === 1 ? [...profiles][0] : undefined));
  }
  const closingRegistry = readRegistry();
  const reconcileOrphans = (snapshot = readRegistry()) => reconcileAbandonedClosingWindows({ registry: snapshot, refreshRegistry: readRegistry,
    readWindows: async () => (await readInventory({ retry: true })).inventory, targets: getBrowserTargets, unregister: unregisterWindow, unregisterPending: unregisterPendingWindow, recordClosed });
  assertWindowNotClosing(windowId, readRegistry(), { allowOrphan: true, allowRequested: true });
  if (!window && emptyAfter) {
    const current = readRegistry().find(row => !row.pending && row.windowId === windowId);
    if (current?.pid !== emptyAfter.entry.pid || current?.createdAt !== emptyAfter.entry.createdAt) return { windowId, closed: false };
    if (provesAbsence(inventoryState)) await forgetClosed(current); else unregisterWindow(windowId);
    return { windowId, closed: true };
  }
  if (!window) {
    await windowPhase('verify', () => reconcileOrphans());
    // A close was already requested and a fresh read shows the window gone, so
    // that request was carried out, whether or not its record is still here.
    const requestedAndGone = Boolean(entry?.closeRequested) && provesAbsence(inventoryState);
    assertWindowNotClosing(windowId, readRegistry(), { allowRequested: requestedAndGone });
    const current = readRegistry().find(row => !row.pending && row.windowId === windowId);
    const replaced = replacesEntry(current, entry);
    if (requestedAndGone && !replaced) {
      await forgetClosed(entry, Boolean(current));
      await observed('windows', 'window.close', async () => {}, { ids: { windowId }, props: { route: 'native', inventory: 'fresh', closedTargets: 0, closedBy: 'peer_sweep' } });
      return { windowId, closed: true, owner: registryOwner(entry), closedBy: 'peer_sweep' };
    }
    if (!replaced) unregisterWindow(windowId);
    throw new Error(`Unknown Dia window: ${windowId}`);
  }
  if (!registry.some(row => row.windowId === windowId) && closedWindows.active().has(windowId)) throw new Error(`Dia window ${windowId} was already closed; Dia may still list it for a moment`);
  // Identity-checked: a recycled owner PID must not hold an abandoned close forever.
  if (window.closing && pidAlive(window.ownerPid, registry.find(row => row.pid === window.ownerPid && row.createdAt === window.createdAt) || { createdAt: window.createdAt })) throw new Error(`Dia window ${windowId} is closing; wait for native cleanup to settle`);
  assertMayCloseWindow(window.owner, windowId, window.ownerPid, { force });
  entry ||= registry.find(row => !row.pending && row.windowId === windowId);
  if (!emptyAfter && await touchWindow(windowId, inventory, undefined, { cached: single }) === 'fresh') {
    return closeAgentWindow({ windowId, force, acknowledgeNavigation, fullRead: true });
  }
  if (!force && !emptyAfter) {
    const tabIds = new Set(window.profiles.flatMap(profile => profile.tabs.map(tab => tab.id)));
    const bound = [...tabBindings].filter(([tabId]) => tabIds.has(tabId));
    const blocked = await windowCloseGuard(windowId, bound, acknowledgeNavigation);
    if (blocked) return blocked;
  }
  if (emptyAfter) {
    // The read above began after the old target closed, so it already decides.
    const current = readRegistry().find(row => !row.pending && row.windowId === windowId);
    if (isCachedInventory(inventoryState) || current?.pid !== emptyAfter.entry.pid || current?.createdAt !== emptyAfter.entry.createdAt ||
      !emptyAfterTargetClose(window, inventory, current, emptyAfter.old)) return { windowId, closed: false };
  }
  throwIfCancelled();
  const closeProps = { route: 'native', inventory: 'fresh', closedTargets: 0 };
  let peerResult, closeResult;
  try { closeResult = await observed("windows", "window.close", async () => {
    if (emptyAfter) {
      const current = readRegistry().find(row => !row.pending && row.windowId === windowId);
      if (current?.pid !== emptyAfter.entry.pid || current?.createdAt !== emptyAfter.entry.createdAt) throw new Error('Agent window ownership changed before empty-window close');
    }
    assertWindowNotClosing(windowId, readRegistry(), { allowOrphan: true, allowRequested: true });
    try { return await windowPhase('nativeClose', () => closeDiaWindow(windowId)); }
    catch (error) {
      peerResult = await peerClosedWindow(entry);
      if (!peerResult) throw error;
      closeProps.closedBy = peerResult.closedBy;
    }
  }, { ids: { windowId }, props: closeProps }); }
  catch (error) {
    if (emptyAfter) return { windowId, closed: false, reason: 'close_unavailable' };
    if (!entry || !isScriptFailure(error)) throw error;
    return closeWithoutInventory(entry, { force, acknowledgeNavigation, error, inventory: 'fresh', nativeInventory: single ? undefined : inventory });
  }
  if (peerResult) return peerResult;
  if (closeResult?.confirmedAbsent === false) {
    // Still listed: without its record it would pass for the user's window. The request
    // keeps it an agent window that later sweeps close or, once it is gone, forget.
    if (!entry || !requestWindowClose(entry)) {
      // Its record went or changed hands during the close, so nothing asks a sweep to finish it.
      if (emptyAfter) return { windowId, closed: false, reason: 'window_still_listed' };
      const peer = await peerClosedWindow(entry);
      if (peer) return peer;
      throw new Error(`Dia was told to close window ${windowId} but still listed it, and no later close could be recorded because its agent record is gone or changed; check dia_windows`);
    }
    return { windowId, closed: false, closeRequested: true, deferred: true, owner: window.owner, reason: 'window_still_listed',
      hint: 'Dia was told to close it but still lists it; the sweep will confirm or close it' };
  }
  if (entry) await forgetClosed(entry); else { focusRestore.clear(windowId); unregisterWindow(windowId); }
  await windowPhase('verify', () => reconcileOrphans(closingRegistry));
  return { windowId, closed: true, owner: window.owner };
}


loggedServer.tool("dia_tab_create", "Create a new Dia tab in a selected profile. By default the tab goes into this session's agent window for that profile (created behind the user's windows if needed), never into the user's window. Pass windowId to target a specific agent window, or target:\"main\" only when the user explicitly wants the tab in their own window.", { profileName: z.string().min(1), url: z.string().url().default("about:blank"), windowId: z.string().min(1).optional(), target: z.enum(["agent", "main"]).default("agent").describe("agent (default): this session's agent window; main: the user's own window (foregrounds Dia and may change its selected profile)") }, async ({ profileName, url, windowId, target }) => safely(async () => {
  assertCallerNavigable(url, "dia_tab_create");
  const createTabIn = async (windowId, isAgent, onNativeCreated) => {
    assertWindowNotClosing(windowId, readRegistry());
    try { return await createMappedTab(profileName, url, { windowId, onNativeCreated, create: (profile, seed) => { assertWindowNotClosing(windowId, readRegistry()); return createDiaTab(profile, seed, windowId); } }); }
    catch (error) {
      if (isAgent && error instanceof tabsDefaults.TabNavigationError) error.message += `; agent window ${windowId} kept open with tab ${error.tabId}`;
      throw error;
    }
  };
  const own = windowId || target === "agent" ? await ownWindowForTab(profileName, windowId) : null;
  if (own) {
    setLogTabRef(agentWindowAge(own));
    const { result, focusRestored } = await keepFocus(onNativeCreated => createTabIn(own.windowId, true, onNativeCreated));
    await recordCreatedTab(own.windowId, profileName, result);
    return { windowId: own.windowId, ...result, agentWindow: true, mayChangeActiveProfile: false, newWindow: false, focusRestored };
  }
  const initialState = await windowPhase('inventoryWait', () => readInventory({ retry: true }));
  const { inventory } = initialState;
  const endLookup = startWindowPhase('profileLookup');
  const { registry, targets } = await windowRegistry(inventory);
  let recovered;
  if (!windowId && target === "agent") {
    recovered = claimRecoveredWindow(profileName, inventory, { read: readRegistry, register: registerWindow });
    const existing = recovered || reusableWindow(profileName, inventory, registry);
    if (!existing) {
      endLookup();
      setLogTabRef({ tabSeen: false, tabAgeBucket: 'never_seen', tabAgeSource: 'new_window' });
      const { result: created, focusRestored } = await keepFocus(async (onNativeCreated, onWindowCreated) => {
        return createAgentTab({ profileName, url, label: "", initialInventory: isPreparedInventory(initialState) ? inventory : undefined, onNativeCreated, onWindowCreated });
      });
      return { windowId: created.window.windowId, ...created.tab, agentWindow: true, mayChangeActiveProfile: false, newWindow: true, focusRestored };
    }
    windowId = existing.windowId;
  }
  if (!windowId) windowId = mainWindowId(inventory, registry, { targets });
  if (!windowId) throw new Error("No identifiable user main window");
  const selected = classifyWindows(inventory, registry, { targets }).find(window => window.id === windowId);
  if (selected?.owner === "unknown") throw new Error("Window has unresolved pending agent ownership");
  if (selected?.closing && !registry.some(entry => entry.windowId === windowId)) throw new Error(`Dia window ${windowId} was already closed; create a new agent window`);
  assertWindowNotClosing(windowId, readRegistry());
  setLogTabRef(agentWindowAge(registry.find(entry => !entry.pending && entry.windowId === windowId)));
  endLookup();
  await windowPhase('wake', () => touchWindow(windowId, inventory));
  const endMatch = startWindowPhase('profileLookup');
  const matches = findDiaProfiles(inventory.filter(window => window.id === windowId), profileName);
  endMatch();
  if (matches.length !== 1) throw new Error(`Expected exactly one Dia profile named ${profileName} in window ${windowId}, found ${matches.length}: ${describeDiaProfiles(matches)}`);
  const isAgent = registry.some(entry => entry.windowId === windowId);
  const run = onNativeCreated => createTabIn(windowId, isAgent, onNativeCreated);
  if (isAgent) {
    const entry = registry.find(entry => entry.windowId === windowId);
    recovered ||= windowPhase('profileLookup', () => claimRecoveredWindow(entry.profileName, inventory.filter(window => window.id === windowId), { read: readRegistry, register: registerWindow }));
    const { result, focusRestored } = await keepFocus(run);
    // The wake above already holds this window's lease; only the new tab is left to record.
    await recordCreatedTab(windowId, profileName, result);
    if (recovered) await windowPhase('seedClose', () => closeRecoveredSeed(recovered, { targets: getBrowserTargets, closeTarget }).catch(() => {}));
    return { windowId, ...result, agentWindow: true, mayChangeActiveProfile: false, newWindow: false, focusRestored };
  }
  const { active: activeBefore } = await windowPhase('activeProfile', () => readActiveProfile(windowId));
  const created = await run();
  const { active: activeAfter } = await windowPhase('activeProfile', () => readActiveProfile(windowId));
  return { windowId, ...created, agentWindow: false, activeBefore, activeAfter,
    mayChangeActiveProfile: activeBefore?.profile && activeAfter?.profile ? activeBefore.profile !== activeAfter.profile : null };
}, "dia_tab_create"));

loggedServer.tool("dia_tab_recreate", "Explicitly replace a hung or unwakeable saved tab at the same URL. Only this session's or an orphaned agent window is allowed. Creates a verified tab in your own agent window and returns new ids to rebind. closeOld defaults true; the old tab is kept if the replacement fails. Page/form state is not copied. Never run this automatically.", {
  tabId: z.string().min(1).optional(), targetId: z.string().min(1).optional(),
  profile: z.string().min(1).optional(), closeOld: z.boolean().default(true), label: z.string().max(80).optional()
}, async args => safely(() => recreateTab(args, {
  targets: getBrowserTargets, inventory: readInventorySource, readRegistry, classify: classifyWindows, bindings: tabBindings, history: tabHistory,
  getWindowForTarget, assertNotClosing: assertWindowNotClosing, closeTarget: (id, options) => closeTargetViaBrowser(id, { ...options, waitForDestroyed: true }),
  create: async ({ profileName, url, keepOpen, label, oldWindowId, initialInventory }) => {
    assertNavigable(url, "dia_tab_recreate");
    let inventory = initialInventory;
    if (!Array.isArray(inventory)) {
      const state = await withinCall(readInventorySource({ retry: true, allowStale: false }));
      if (!isPreparedInventory(state)) throw new Error('Fresh inventory is required to place the replacement tab');
      inventory = state.inventory;
    }
    const registry = readRegistry();
    const own = classifyWindows(inventory, registry).filter(window => window.owner === 'this_session' && window.id !== oldWindowId);
    // A hung renderer can also wedge sibling tabs. Prefer another own window,
    // or create one, so the old window can be retired after verification.
    const existing = reusableWindow(profileName, own, registry);
    if (!existing) {
      const { result } = await keepFocus((onNativeCreated, onWindowCreated) => createAgentTab({ profileName, url, keepOpen, label, excludeWindowIds: [oldWindowId], initialInventory: inventory, onNativeCreated, onWindowCreated }));
      return { ...result.tab, windowId: result.window.windowId, keepOpen };
    }
    assertWindowNotClosing(existing.windowId, readRegistry());
    if (keepOpen && !existing.keepOpen) registerWindow(existing.windowId, { ...existing, keepOpen: true });
    // Wake and lease an idle-frozen sibling window before the new tab goes into it.
    await touchWindow(existing.windowId, inventory);
    const { result } = await keepFocus(onNativeCreated => createMappedTab(profileName, url, { windowId: existing.windowId, onNativeCreated,
      create: (profile, seed) => { assertWindowNotClosing(existing.windowId, readRegistry()); return createDiaTab(profile, seed, existing.windowId); } }));
    await recordCreatedTab(existing.windowId, profileName, result);
    return { ...result, windowId: existing.windowId, keepOpen: keepOpen || Boolean(existing.keepOpen) };
  },
  check: async replacement => {
    const target = (await withinCall(getBrowserTargets())).find(page => page.targetId === replacement.targetId);
    if (!target) throw new Error('Replacement target is gone');
    const loaded = await withinCall(callTarget(target, 'Runtime.evaluate', {
      expression: 'document.readyState === "complete" ? true : new Promise(resolve => addEventListener("load", () => resolve(true), {once:true}))',
      awaitPromise: true, returnByValue: true
    }));
    if (loaded.exceptionDetails || loaded.result?.value !== true) throw new Error('Replacement did not load');
    const probe = await withinCall(callTarget(target, 'Runtime.evaluate', { expression: '1', returnByValue: true }));
    if (probe.exceptionDetails || probe.result?.value !== 1) throw new Error('Replacement did not answer');
  },
  closeEmptyWindow: (entry, old) => closeAgentWindow({ windowId: entry.windowId, emptyAfter: { entry, old } })
}), 'dia_tab_recreate'));

function assertOwnTarget(state, tabId) {
  if (isCachedInventory(state)) throw new Error("Fresh inventory is required to recover or close a hung tab");
  const owners = classifyWindows(state.inventory, readRegistry(), { targets: state.targetInfos });
  const matches = owners.filter(window => window.profiles.some(profile => profile.tabs.some(tab =>
    tabId ? tab.id === tabId : state.profiles.some(row => row.windowId === window.id && row.tabs.some(candidate =>
      candidate.id === tab.id && candidate.targetMatches.some(match => match.targetId === state.target.targetId))))));
  if (!matches.length || matches.some(window => window.owner !== "this_session")) {
    throw new Error("Hung-tab recovery and browser-level closure require a tab in this session's own agent window");
  }
  for (const window of matches) assertWindowNotClosing(window.id, readRegistry());
  const binding = [...tabBindings.values()].find(candidate => candidate.targetId === state.target.targetId);
  if (binding?.pendingNavigation?.change.kind === "outside") {
    throw new Error("Outside navigation is still pending; read the tab and acknowledgeNavigation before recovering or closing it");
  }
}

loggedServer.tool("dia_tab_close", "Close an exact Dia tab or page target. CDP target closure is background; native Dia tab closure uses the supported app API and may affect visible app state.", { profileName: z.string().min(1), tabId: z.string().min(1).optional(), targetId: z.string().min(1).optional(), acknowledgeNavigation: acknowledgementParam }, async ({ profileName, tabId, targetId, acknowledgeNavigation }) => safely(async () => {
  // One native inventory read serves the whole close. The recovery path below
  // reads again: the attempted close may have changed native state.
  const prepared = tabId ? await prepareNativeTab(tabId) : null;
  let closeAttempted = false;
  try {
    if (!tabId && !targetId) throw new Error("Provide tabId or targetId");
    if (tabId && targetId) {
      const state = await tabTarget({ profileName, tabId, targetId }, { mutation: true, ...(prepared ? { preparedInventory: prepared } : {}) });
      const guard = await guardNavigation(state.target, { acknowledgeNavigation, timeoutMs: 2000 });
      if (guard.blocked) return guard.info;
      throwIfCancelled();
      closeAttempted = true;
      const closed = await observed("tabs", "tab.close", () => closeTarget(targetId), { ids: { targetId, tabId } });
      return { ...guard.info, profileName, diaTabId: state.tab.id, targetId, route: "background_cdp", ...closed };
    }
    if (targetId) {
      const state = await tabTarget({ profileName, targetId }, { mutation: true });
      const guard = await guardNavigation(state.target, { acknowledgeNavigation, timeoutMs: 2000 });
      if (guard.blocked) return guard.info;
      throwIfCancelled();
      closeAttempted = true;
      return { ...guard.info, profileName, route: "background_cdp", ...await observed("tabs", "tab.close", () => closeTarget(targetId), { ids: { targetId } }) };
    }
    const state = prepared || await readInventory({ retry: true });
    findDiaProfileForTab(state.inventory, profileName, tabId);
    const guard = await guardNativeNavigation(tabId, acknowledgeNavigation, 2000, state);
    if (guard.blocked) return guard.info;
    throwIfCancelled();
    closeAttempted = true;
    return { ...guard.info, profileName, route: "native_tab_close", ...(await observed("tabs", "tab.close", () => closeDiaTab(tabId), { ids: { tabId } })) };
  } catch (error) {
    throwIfCancelled();
    if (!closeAttempted) throw error;
    if (!['renderer_unresponsive', 'cdp_unreachable'].includes(error.tag) && !/timed out|deadline/i.test(error.message)) throw error;
    const state = await tabTarget({ profileName, tabId, targetId }, { mutation: true });
    const guard = await guardNavigation(state.target, { acknowledgeNavigation, timeoutMs: 2000 });
    if (guard.blocked) return guard.info;
    assertOwnTarget(state, tabId);
    throwIfCancelled();
    const closed = await observed("tabs", "tab.close", () => closeTargetViaBrowser(state.target.targetId), {
      ids: { targetId: state.target.targetId, tabId }, props: { via: "target_close" }
    });
    return { ...guard.info, profileName, route: "target_close", ...closed };
  }
}, "dia_tab_close"));

loggedServer.tool("dia_tab_activate", "Make a tab the selected tab inside its own Dia window without bringing Dia forward. In an agent window this keeps the tab visible (unthrottled) while other apps stay in front. Use it before interactive work on a tab that is not the newest in its agent window.", { profileName: z.string().min(1), tabId: z.string().optional(), targetId: z.string().optional() }, async ({ profileName, tabId, targetId }) => safely(async () => {
  const state = await tabTarget({ profileName, tabId, targetId }, { mutation: true });
  return { profileName, diaTabId: state.tab?.id || null, ...(await observed("tabs", "tab.activate", () => activateTarget(state.target.targetId), { ids: { targetId: state.target.targetId } })) };
}, "dia_tab_activate"));

loggedServer.tool("dia_navigate", "Navigate an exact page in a selected Dia profile in the background. Dia's own debugging endpoint (127.0.0.1:9222 by default, under any loopback name) and the chrome://inspect page are refused, here and in dia_cdp Page.navigate, dia_window_create, dia_tab_create and dia_tab_recreate, as they control every profile; other local ports are fine.", { profileName: z.string().min(1), tabId: z.string().optional(), targetId: z.string().optional(), url: z.string().url(), acknowledgeNavigation: acknowledgementParam }, async ({ profileName, tabId, targetId, url, acknowledgeNavigation }) => safelyCdp(async () => {
  assertCallerNavigable(url, "dia_navigate");
  const state = await tabTarget({ profileName, tabId, targetId }, { reuseInventoryForBoundTab: true });
  const guard = await guardNavigation(state.target, { acknowledgeNavigation });
  if (guard.blocked) return guard.info;
  throwIfCancelled();
  const result = await navigateTarget(state.target, url);
  return { ...guard.info, profileName, tabId: state.tab?.id || null, targetId: state.target.targetId, url, result };
}, "dia_navigate"));

loggedServer.tool("dia_page_state", "Read an exact Dia page's current URL, title, and basic document state in the background. On a browser error page (such as ERR_CONNECTION_REFUSED), url is the address the tab tried to load, with isErrorPage:true and documentUrl holding the error page's own address. Set breakHang:true to explicitly stop scripts on a hung tab in your own agent window and probe it; returns recovered:true without repeating the interrupted action. While the page shows a JavaScript dialog (alert, confirm, prompt, beforeunload), pendingDialog gives its type and message instead of the page text; answer it with dia_cdp Page.handleJavaScriptDialog, as breakHang cannot end it.", { profileName: z.string().min(1), tabId: z.string().optional(), targetId: z.string().optional(), breakHang: z.boolean().default(false), acknowledgeNavigation: acknowledgementParam }, async ({ profileName, tabId, targetId, breakHang, acknowledgeNavigation }) => safelyCdp(async () => {
  const state = await tabTarget({ profileName, tabId, targetId }, { mutation: breakHang, reuseInventoryForBoundTab: !breakHang });
  if (breakHang) {
    const guard = await guardNavigation(state.target, { acknowledgeNavigation, timeoutMs: 2000 });
    if (guard.blocked) return guard.info;
    assertOwnTarget(state, tabId);
    throwIfCancelled();
    return { profileName, targetId: state.target.targetId, ...await breakTargetHang(state.target) };
  }
  const guard = await guardNavigation(state.target, { mutating: false });
  throwIfCancelled();
  let result;
  try { result = await evaluateTarget(state.target, PAGE_STATE); }
  catch (error) {
    throwIfCancelled();
    if (error?.tag !== "modal_dialog") throw error;
    // The page cannot answer, but what it is showing is its state.
    return { ...guard.info, profileName, diaTabId: state.tab?.id || null, target: replyTarget(state.target),
      result: { url: guard.currentUrl || state.target.url, title: state.target.title }, pendingDialog: error.dialog, hint: dialogHint(error.dialog) };
  }
  return { ...guard.info, profileName, diaTabId: state.tab?.id || null, target: replyTarget(state.target), result: await withNavigationUrl(withPageText(result.result?.value ?? result), state.target, guard) };
}, "dia_page_state"));

// The page's text is cut to PAGE_TEXT characters after it is redacted, so the page sends some more than that.
const PAGE_TEXT = 20_000, PAGE_TEXT_SPARE = 10_000;
const PAGE_STATE = `({url: location.href, title: document.title, readyState: document.readyState, text: document.body ? document.body.innerText.slice(0, ${PAGE_TEXT + PAGE_TEXT_SPARE}) : ''})`;
const withPageText = doc => typeof doc?.text === "string" ? { ...doc, text: redactStart(doc.text, PAGE_TEXT, PAGE_TEXT_SPARE) } : doc;

// A failed load commits Chromium's error page, whose location.href is
// chrome-error://chromewebdata/. The navigation entry and the target list keep
// the address the tab tried to load, so report that one. Read-only: one history
// read at most, and only after the page itself answered.
async function withNavigationUrl(doc, target, guard) {
  if (!doc || typeof doc !== "object" || typeof doc.url !== "string") return doc;
  const errorPage = doc.url.startsWith("chrome-error://");
  if (doc.url && !errorPage) return doc;
  const usable = url => typeof url === "string" && url !== "" && !url.startsWith("chrome-error://") ? url : null;
  let url = usable(guard.currentUrl);
  if (!url && !guard.bound) {
    try {
      const history = await withinCall(callTarget(target, "Page.getNavigationHistory", {}, 2000, { reuseSession: true }));
      url = usable(history?.entries?.[history.currentIndex]?.url);
    } catch (_) { throwIfCancelled(); }
  }
  url ||= usable(target?.url);
  return { ...doc, url: url || doc.url, ...(url ? { documentUrl: doc.url } : {}), ...(errorPage ? { isErrorPage: true } : {}) };
}

loggedServer.tool("dia_evaluate", "Evaluate arbitrary JavaScript in an exact Dia page target in the background. Broad page access is intentional. A 30 s timeout does not cancel the script; on evaluate_pending, read globalThis.__diaEval[callId] or reconcile server-side before retrying.", { profileName: z.string().min(1), tabId: z.string().optional(), targetId: z.string().optional(), expression: z.string(), awaitPromise: z.boolean().default(true), returnByValue: z.boolean().default(true), acknowledgeNavigation: acknowledgementParam }, async ({ profileName, tabId, targetId, expression, awaitPromise, returnByValue, acknowledgeNavigation }) => safelyCdp(async () => {
  const { state, guard } = await evaluatePhase('tabLookup', async () => {
    const state = await tabTarget({ profileName, tabId, targetId }, { reuseInventoryForBoundTab: true });
    return { state, guard: await guardNavigation(state.target, { acknowledgeNavigation }) };
  });
  if (guard.blocked) return guard.info;
  throwIfCancelled();
  const result = await evaluateTarget(state.target, expression, awaitPromise, returnByValue, { measurePhases: true });
  return { ...guard.info, profileName, diaTabId: state.tab?.id || null, target: replyTarget(state.target), result };
}, "dia_evaluate"));

loggedServer.tool("dia_cdp", "Send an arbitrary Chrome DevTools Protocol command to an exact Dia page target and get its reply. Broad CDP access is intentional. Tab overrides (Emulation.*, Network.*, injected scripts) stay on the tab across calls until you clear them or the tab closes, the MCP session ends or the server exits; Browser.* permission and download overrides and Storage.overrideQuotaForOrigin apply to a whole profile until reset or their connection ends (tab close, session end, server exit); Storage.overrideQuotaForOrigin acts on the tab's own profile. Browser.* permission and download commands work only when the tab is in Chromium's default (last used) profile or a context listed by Target.getBrowserContexts, and are sent with that browserContextId; Chromium cannot address other Dia profiles, so they are refused there. If the default profile changes while a permission override is active, closing the connection may not reset it, and Browser.resetPermissions is refused until that profile is the default again. Storage.getCookies, setCookies and clearCookies are always refused, as they could use another profile's cookies: use Network.getAllCookies, setCookies, setCookie, deleteCookies and clearBrowserCookies, which act on the tab's own profile. Replies show [redacted] for the value of a cookie named like a secret (session_token) and •••• for a number that looks like a card's, and setCookie and setCookies refuse a value holding either. All Target.* commands are refused, as they reach tabs of every profile: use dia_profiles, dia_windows, dia_page_state, dia_tab_* and dia_window_*. Browser.* is limited to the permission and download commands above, getWindowForTarget, getVersion, and getWindowBounds, setWindowBounds and setContentsSize, whose params.windowId must be the selected tab's own (from Browser.getWindowForTarget). Also refused, as they reach the whole browser or this Mac: Tracing.*, SystemInfo.*, Tethering.*, PWA.*, Memory.simulatePressureNotification, Memory.setPressureNotificationsSuppressed and Memory.getBrowserSamplingProfile, and Page.navigate to Dia's own debugging endpoint or chrome://inspect. Memory.prepareForLeakDetection and Memory.getDOMCountersForLeakDetection are refused because they crash the tab. Page.captureScreenshot and Page.printToPDF cover card and password fields first; LayerTree.*, Cast.*, HeadlessExperimental.*, Page.startScreenRecording, Page.stopScreenRecording and Page.getAnnotatedPageContent are refused as they would show them, and so is Page.printToPDF with transferMode ReturnAsStream, and when it would hold a secret: one in the page's title, or in its address with displayHeaderFooter or without a title. DOMSnapshot.*, DOM.getFlattenedDocument, Page.captureSnapshot and Accessibility.* (but enable and disable) are refused, as their replies can hold what is in card and password fields: read text with dia_evaluate. So are DOM.getNodesForSubtreeByStyle with pierce, and DOM.getNodeForLocation and DOM.performSearch with includeUserAgentShadowDOM, and CSS.takeComputedStyleUpdates and DOM.pushNodeByPathToFrontend always, as they give the ids of the nodes inside a field. params.browserContextId and params.targetId can be left out; for any method, one that is not the selected tab's own is refused. Clearing an override reverts it. Enabled domains (Network.enable, DOM.getDocument...) stay on until disabled. Input.dispatchMouseEvent and Input.dispatchTouchEvent sequences keep their state across calls, and a mouse drag stays inside the page (dragCancelled: true in the result means nothing was dropped). Refused, as there is no event stream: commands that pause the page until an event is answered (Fetch.*, Network.setRequestInterception, Security.setOverrideCertificateErrors) and Input.setInterceptDrags; also Input.emulateTouchFromMouseEvent (use Input.dispatchTouchEvent). A JavaScript dialog (alert, confirm, prompt, beforeunload) stops the page: calls then fail with modal_dialog, which quotes it, until you answer it with Page.handleJavaScriptDialog, params {accept, promptText}.", { profileName: z.string().min(1), tabId: z.string().optional(), targetId: z.string().optional(), method: z.string().min(1), params: z.record(z.string(), z.unknown()).default({}), acknowledgeNavigation: acknowledgementParam }, async ({ profileName, tabId, targetId, method, params, acknowledgeNavigation }) => safelyCdp(async () => {
  const refused = refusedCdpMethodError(method);
  if (refused) throw refused;
  if (method === "Page.navigate") assertCallerNavigable(params?.url, "dia_cdp");
  const refusedParams = streamedPdfError(method, params) || fieldPartsError(method, params);
  if (refusedParams) throw refusedParams;
  const redactedCookie = redactedCookieError(method, params);
  if (redactedCookie) throw redactedCookie;
  const state = await tabTarget({ profileName, tabId, targetId }, { reuseInventoryForBoundTab: true });
  const mismatch = mismatchedCdpContextError(method, params, state.target, { profileName }) || mismatchedCdpTargetError(method, params, state.target, { profileName }) || invalidCdpWindowIdError(method, params);
  if (mismatch) throw mismatch;
  if (isBrowserWindowScopedCdpMethod(method)) {
    // Before guardNavigation: a refused call must not use up acknowledgeNavigation.
    const ownWindow = await withinCall(getWindowForTarget(state.target.targetId));
    throwIfCancelled();
    const foreign = mismatchedCdpWindowError(method, params, ownWindow, { profileName });
    if (foreign) throw foreign;
  }
  const guard = await guardNavigation(state.target, { acknowledgeNavigation, mutating: method !== "Page.getNavigationHistory" });
  if (guard.blocked) return guard.info;
  throwIfCancelled();
  let sentParams = params;
  if (isBrowserContextScopedCdpMethod(method)) {
    const contexts = await withinCall(getBrowserContexts());
    throwIfCancelled();
    sentParams = resolveScopedCdpParams(method, params, state.target, contexts, { profileName });
  }
  if (method !== "Page.captureScreenshot") {
    // Page.navigate keeps callTarget's download and navigation path.
    const options = isSessionScopedCdpMethod(method) ? { persistSession: true } : usesOwnerCdpSession(method) ? { useOwnerSession: true } : undefined;
    const reply = await callTarget(state.target, method, sentParams, undefined, options);
    const history = method === "Page.getNavigationHistory", target = replyTarget(state.target);
    const envelope = history ? historyEnvelope(guard.info, target, reply) : { info: guard.info, target };
    return { ...envelope.info, profileName, diaTabId: state.tab?.id || null, target: envelope.target, method, result: history ? redactNavigationHistory(reply) : reply };
  }
  // Raw captures can allocate beyond-viewport GPU surfaces (#93: +1.35 GiB each);
  // log their shape like dia_screenshot's, never their params or image data.
  const started = performance.now(), shape = { captureRoute: "dia_cdp", ...captureShape(params) };
  try {
    const result = await callTarget(state.target, method, params, undefined, { useOwnerSession: true });
    emit("cdp", "page.screenshot", { kind: "perf", ok: true, durationMs: performance.now() - started, props: { host: safeHost(state.target.url), ...shape, ...base64ImageMeta(result?.data) }, ids: { targetId: state.target.targetId } });
    return { ...guard.info, profileName, diaTabId: state.tab?.id || null, target: replyTarget(state.target), method, result };
  } catch (error) {
    emit("cdp", "page.screenshot", { ok: false, durationMs: performance.now() - started, ids: { targetId: state.target.targetId }, props: { bytes: 0, host: safeHost(state.target.url), ...shape, ...errorProps(error) }, error });
    throw error;
  }
}, "dia_cdp"));

loggedServer.tool("dia_screenshot", "Capture an exact Dia page in the background and return the path of a private temporary PNG/JPEG file (0600, removed after an hour or when the server exits). Card and password fields show as dots.", { profileName: z.string().min(1), tabId: z.string().optional(), targetId: z.string().optional(), format: z.enum(["png", "jpeg"]).default("png"), quality: z.number().int().min(0).max(100).optional() }, async ({ profileName, tabId, targetId, format, quality }) => safelyCdp(async () => {
  const state = await tabTarget({ profileName, tabId, targetId }, { reuseInventoryForBoundTab: true });
  const guard = await guardNavigation(state.target, { mutating: false });
  throwIfCancelled();
  const transferStarted = performance.now();
  const shape = { captureRoute: "dia_screenshot", ...captureShape({ format, quality: format === "jpeg" ? quality : undefined }) };
  try {
    const data = await screenshotTarget(state.target, format, quality);
    const image = Buffer.from(data, "base64");
    const path = await writeCapture(image, format);
    emit("cdp", "page.screenshot", { kind: "perf", ok: true, durationMs: performance.now() - transferStarted, props: { host: safeHost(state.target.url), bytes: image.length, ...shape, ...imageSize(image) }, ids: { targetId: state.target.targetId } });
    return { ...guard.info, profileName, diaTabId: state.tab?.id || null, targetId: state.target.targetId, path, format };
  } catch (error) {
    emit("cdp", "page.screenshot", { ok: false, durationMs: performance.now() - transferStarted, ids: { targetId: state.target.targetId }, props: { bytes: 0, host: safeHost(state.target.url), ...shape, ...errorProps(error) }, error });
    throw error;
  }
}, "dia_screenshot"));

loggedServer.tool("dia_upload", "Set files on an exact input[type=file] in a selected Dia page in the background. Paths must be absolute local regular files.", { profileName: z.string().min(1), tabId: z.string().optional(), targetId: z.string().optional(), selector: z.string().min(1), paths: z.array(z.string().min(1)).min(1), acknowledgeNavigation: acknowledgementParam }, async ({ profileName, tabId, targetId, selector, paths, acknowledgeNavigation }) => safelyCdp(async () => {
  const state = await tabTarget({ profileName, tabId, targetId }, { reuseInventoryForBoundTab: true });
  const guard = await guardNavigation(state.target, { acknowledgeNavigation });
  if (guard.blocked) return guard.info;
  throwIfCancelled();
  const result = await uploadFilesTarget(state.target, selector, paths);
  return { ...guard.info, profileName, diaTabId: state.tab?.id || null, targetId: state.target.targetId, selector, paths, result };
}, "dia_upload"));

// Close this session's agent windows when the MCP process ends (session closed or
// reconnected). keepOpen windows stay for the user. Windows of crashed sessions are
// swept after a bridge's first tool call, periodically, and before creating another window.
// A window with a logical owner (DIA_OWNER_ID or PILL_THREAD_ID) outlives this turn's
// bridge: its owner's next turn reuses it, and the orphan grace bounds how long it waits.
// Only an explicit close request still closes it here. In-flight records (a pending
// creation or a closing marker) are this process's own to settle, named or not.
const closesOnExit = entry => !logicalOwnerOf(entry.logicalOwner) || Boolean(entry.closeRequested);
const ownOnExit = entry => !entry.keepOpen && (entry.pending || entry.closing ? sameProcess(entry, owner) : ownerMatches(entry, owner) && closesOnExit(entry));
// Every window of this owner can hold a tab the user navigated, including named
// windows that stay open: those are marked keepOpen so no later sweep closes them.
const keepCandidate = entry => !entry.pending && ownerMatches(entry, owner) && !entry.keepOpen && !entry.closeRequested && entry.windowId;
const boundKeepCandidates = () => {
  const ids = new Set([...tabBindings.values()].map(binding => binding.windowId).filter(Boolean));
  return ids.size > 0 && readRegistry().some(entry => keepCandidate(entry) && ids.has(entry.windowId));
};
let cleanedUp = false;
async function keepOutsideNavigationWindows(inventory) {
  const controller = new AbortController();
  // Leave the rest of the hard five-second exit budget for the ordinary sweep.
  const timer = setTimeout(() => controller.abort(new Error("Shutdown navigation check timed out")), 2_000);
  try {
    await logContext.run({ write: logger }, () => inventoryCall.run({ signal: controller.signal }, async () => {
      const own = readRegistry().filter(keepCandidate);
      const boundWindows = own.map(entry => {
        const window = inventory.find(window => window.id === entry.windowId);
        const tabIds = new Set(window?.profiles.flatMap(profile => profile.tabs.map(tab => tab.id)) || []);
        return { entry, bindings: [...tabBindings].filter(([tabId, binding]) => tabIds.has(tabId) || binding.windowId === entry.windowId).map(([, binding]) => binding) };
      }).filter(window => window.bindings.length);
      if (!boundWindows.length) return;
      const pages = await withinCall(getBrowserTargets());
      for (const { entry, bindings } of boundWindows) {
        const outside = [];
        for (const binding of bindings) {
          const target = pages.find(page => page.targetId === binding.targetId) || { targetId: binding.targetId };
          await checkTargetNavigation(target, binding, target => callTarget(target, "Page.getNavigationHistory", {}, undefined, { reuseSession: true }));
          throwIfCancelled();
          if (binding.pendingNavigation?.change.kind === "outside") outside.push(binding.pendingNavigation.change);
        }
        if (!outside.length) continue;
        const current = readRegistry().find(candidate => candidate.windowId === entry.windowId && ownerMatches(candidate, entry) && candidate.createdAt === entry.createdAt);
        if (!current || current.keepOpen) continue;
        registerWindow(entry.windowId, { ...current, keepOpen: true });
        emit("windows", "window.kept_after_outside_navigation", { ok: true, ids: { windowId: entry.windowId },
          props: { tabCount: outside.length, toHosts: [...new Set(outside.map(change => safeHost(change.to)).filter(Boolean))] } });
      }
    }));
  } catch (_) {
    // Failed history discovery must not stall the existing shutdown cleanup.
  } finally { clearTimeout(timer); }
}
async function finishOwnClose(error, inventory = 'failed') {
  await keepOutsideNavigationWindows([]);
  for (const entry of readRegistry().filter(entry => !entry.pending && ownOnExit(entry))) {
    try {
      if (isScriptFailure(error)) await closeWithoutInventory(entry, { error, inventory });
      else requestWindowClose(entry);
    } catch { try { requestWindowClose(entry); } catch {} }
  }
}
async function closeOwnWindows() {
  if (cleanedUp) return;
  cleanedUp = true;
  try {
    await stopSweeps();
    await (sharedResources ? releaseDownloadSubscriptions(owner) : closeDownloadSubscriptions());
    const own = readRegistry().filter(ownOnExit);
    if (!own.length) {
      // Named windows stay open; check their bound tabs from the bindings alone
      // (no AppleScript read) so a page the user navigated is kept for good.
      if (boundKeepCandidates()) await keepOutsideNavigationWindows([]);
      return;
    }
    // Shutdown must reconcile pending duplicates before closing ordinary records,
    // just like the cross-session sweep. A navigated seed may be in either form.
    try {
      const { inventory } = await readInventory({ retry: true });
      await keepOutsideNavigationWindows(inventory);
      const failures = [];
      await sweepAgentWindows({ windows: inventory, registry: readRegistry().filter(ownOnExit), close: closeDiaWindow,
        targets: getBrowserTargets, closeTarget, alive: pidAlive, onFailure: error => failures.push(error),
        register: registerWindow, unregister: unregisterWindow, unregisterPending: unregisterPendingWindow, requestClose: requestWindowClose,
        onClosed: (windowId, entry) => recordClosed({ ...entry, windowId }), recordClosed,
        refreshRegistry: () => readRegistry().filter(ownOnExit), readWindows: async () => (await readInventory({ retry: true })).inventory });
      if (failures.length) await finishOwnClose(failures[0], 'fresh');
    } catch (error) { await finishOwnClose(error); }
  } finally { clearOwnerNavigationIntents(owner); }
}
function deferOwnWindows() {
  for (const entry of readRegistry().filter(entry => !entry.pending && ownerMatches(entry, owner) && !entry.keepOpen && !entry.closing)) {
    try {
      if (!entry.closeRequested && [...tabBindings.values()].some(binding => binding.windowId === entry.windowId && binding.pendingNavigation?.change.kind === 'outside')) {
        registerWindow(entry.windowId, { ...entry, keepOpen: true }); continue;
      }
      if (!ownOnExit(entry)) continue;
      if (requestWindowClose(entry)) emit('windows', 'window.close', { ok: true, ids: { windowId: entry.windowId },
        props: { route: 'deferred', inventory: 'failed', closedTargets: 0, reason: 'shutdown' } });
    } catch { /* The existing exit deadline must stay bounded even if state is unavailable. */ }
  }
}
return { server, closeOwnWindows: () => ownerContext.run({ ...owner, closing: true }, closeOwnWindows), deferOwnWindows: () => ownerContext.run({ ...owner, closing: true }, deferOwnWindows), startSweeps: sweeper.start, stopSweeps, armSweeps };
}

export const VERSION = "0.1.17";

// Runs the stdio MCP server until stdin closes or a signal arrives.
export async function main() {
  const activity = createBridgeActivity({ dir: windowsDefaults.WINDOW_STATE_DIR });
  process.on('exit', () => activity.close());
  // Sweeps start after the first tool call, not at boot (lazySweeps).
  const { server, closeOwnWindows, deferOwnWindows, stopSweeps } = createBridge({ lazySweeps: true, onToolCall: () => activity.markUsed(), memoryStore: { load: loadContextMemory, remember: rememberProfileContexts } });
  const shutdown = createBridgeShutdown({ stopSweeps, closeOwnWindows, deferOwnWindows });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => shutdown(signal));
  process.stdin.on("end", () => shutdown('stdin_end'));
  await server.connect(new StdioServerTransport());
}

if (isMainModule(import.meta.url, "server")) await main();
