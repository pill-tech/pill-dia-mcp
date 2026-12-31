import { currentOwner, ownerMatches, ownerForPid, sameProcess, entryAlive, pidAlive, ownProcessStartTime, START_SKEW_MS, logicalOwnerOf, withinOrphanGrace, orphanGraceMs, pidOrphanGraceMs } from "./session-owner.js";
import { stateDir } from "./paths.js";
import { seedMatches, matchAgentSeed } from "./window-match.js";
import { withinCall, throwIfCancelled } from "./inventory-context.js";
import { createHash, randomUUID } from "node:crypto";
import { observed, emit, getLogBuild } from "./toollog.js";
import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, rmSync, linkSync, openSync, closeSync, fstatSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Agent windows are Dia windows an MCP process opened for its own work, so agents never
// take over the window the user is using. Ownership is shared across every bridge
// process (any MCP client on this Mac) through one small file per window.
export const WINDOW_STATE_DIR = process.env.DIA_AGENT_WINDOW_DIR || join(stateDir(), "windows");

const safeName = windowId => String(windowId).replace(/[^A-Za-z0-9-]/g, "_");
const registryFile = Symbol("registryFile");
const registryMtime = Symbol('registryMtime');
export const registryLastSeen = entry => entry.lastSeenAt || entry[registryMtime] || entry.createdAt;
const fileIdentity = fd => { const { dev, ino, birthtimeNs } = fstatSync(fd, { bigint: true }); return `${dev}:${ino}:${birthtimeNs}`; };
function readEntry(file) {
  const fd = openSync(file, "r");
  try {
    const raw = JSON.parse(readFileSync(fd, "utf8"));
    // Decode the real claim independently of its legacy recovery signal.
    const entry = raw?.claim && (raw.recoveryMarker || raw.retainedAfterConflict) ? {
      ...raw.claim, ...(raw.recoveryMarker ? { recoveryMarker: true, legacyKeepOpenFile: raw.legacyKeepOpenFile } : { retainedAfterConflict: true })
    } : raw;
    if (entry && typeof entry === "object") {
      Object.defineProperty(entry, registryFile, { value: fileIdentity(fd) });
      Object.defineProperty(entry, registryMtime, { value: new Date(fstatSync(fd).mtimeMs).toISOString() });
    }
    return entry;
  } finally { closeSync(fd); }
}
const optionalEntry = file => { try { return readEntry(file); } catch { return null; } };

// Legacy writers drop unknown fields while promoting pending windows. Keep the
// immutable HTTP and logical owner identity outside their JSON rewrite/unregister paths.
const ownerFile = (entry, dir) => join(dir, `owner-${entry.pending ? `pending-${pendingId(entry.seed)}` : safeName(entry.windowId)}.state`);
function rememberOwner(entry, dir) {
  const file = ownerFile(entry, dir);
  const logicalOwner = logicalOwnerOf(entry.logicalOwner);
  if (!entry.sessionId && !logicalOwner) { rmSync(file, { force: true }); return; }
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify({ pid: entry.pid, createdAt: entry.createdAt, ...(entry.sessionId ? { sessionId: entry.sessionId, daemonStartedAt: entry.daemonStartedAt } : {}),
      ...(logicalOwner ? { logicalOwner } : {}) }), { mode: 0o600 });
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
}
function restoreOwner(entry, dir) {
  if (!entry || (entry.sessionId && logicalOwnerOf(entry.logicalOwner))) return entry;
  const files = [ownerFile(entry, dir)];
  if (!entry.pending && pendingId(entry.seed)) files.push(ownerFile({ pending: true, seed: entry.seed }, dir));
  for (const file of files) {
    const state = optionalEntry(file);
    if (!state || state.pid !== entry.pid || state.createdAt !== entry.createdAt) continue;
    // Fill only what a legacy rewrite dropped; never replace a recorded identity.
    if (entry.sessionId && state.sessionId !== entry.sessionId) continue;
    const logicalOwner = logicalOwnerOf(state.logicalOwner);
    if (!state.sessionId && !logicalOwner) continue;
    if (!entry.sessionId && state.sessionId) Object.assign(entry, { sessionId: state.sessionId, daemonStartedAt: state.daemonStartedAt });
    if (logicalOwner && entry.logicalOwner === undefined) entry.logicalOwner = logicalOwner;
    break;
  }
  return entry;
}

// Lifecycle state belongs to the record its creator wrote. A legacy writer may
// have left out the logical owner; the creator PID and createdAt still pin it.
const lifecycleOwns = (state, entry) => state.createdAt === entry.createdAt && (ownerMatches(state, entry) ||
  (!logicalOwnerOf(state.logicalOwner) && state.pid === entry.pid && (state.sessionId || null) === (entry.sessionId || null)));

export function readRegistry(dir = WINDOW_STATE_DIR, { strict = false } = {}) {
  let names = [];
  try { names = readdirSync(dir).filter(name => name.endsWith(".json")); } catch (error) { if (strict && error.code !== 'ENOENT') throw error; return []; }
  const entries = [];
  for (const name of names) {
    try {
      const entry = restoreOwner(readEntry(join(dir, name)), dir);
      if (Number.isInteger(entry?.pid) && (entry.windowId || (entry.pending === true && pendingId(entry.seed)))) entries.push(entry);
    } catch (error) { if (strict && error.code !== 'ENOENT') throw error; }
  }
  const retained = entries.filter(entry => entry.retainedAfterConflict);
  const observations = optionalEntry(join(dir, 'sweep-schedule'))?.longLivedResults || [];
  const ordinary = entries.filter(entry => !entry.retainedAfterConflict && !entry.recoveryMarker);
  for (const marker of entries.filter(entry => entry.recoveryMarker)) {
    const owner = ordinary.find(entry => !entry.pending && entry.windowId === marker.windowId && ownerMatches(entry, marker) &&
      entry.createdAt === marker.createdAt && (!entry.seed || entry.seed === marker.seed));
    // Only undo our compatibility bit on the exact inode we patched. A real
    // keep-open handoff uses rename and must remain protected in new readers.
    if (owner) Object.assign(owner, { recoveredFromPending: true, seed: owner.seed || marker.seed, seedTargetId: owner.seedTargetId || marker.seedTargetId,
      ...cdpWindowIdOf(validCdpWindowId(owner.cdpWindowId) ?? marker.cdpWindowId),
      ...(marker.legacyKeepOpenFile === owner[registryFile] && !marker.keepOpen ? { keepOpen: false } : {}),
      ...(marker.closing ? { closing: true } : {}), ...(marker.keepOpen ? { keepOpen: true } : {}) });
  }
  for (const marker of retained) {
    const owner = ordinary.find(entry => !entry.pending && entry.windowId === marker.windowId);
    if (owner) owner.keepOpen = true;
    else ordinary.push(marker);
  }
  for (const entry of ordinary) {
    const sighting = optionalEntry(join(dir, `sighting-${safeName(entry.windowId)}.state`));
    if (!entry.pending && sighting?.pid === entry.pid && sighting.createdAt === entry.createdAt) {
      // Observation metadata must not be copied into a renewed ownership claim.
      Object.defineProperty(entry, 'lastSeenAt', { value: sighting.lastSeenAt });
      if (entry.keepOpen) Object.defineProperty(entry, 'tabs', { value: sighting.tabs || [] });
    }
    const request = optionalEntry(join(dir, `close-request-${safeName(entry.windowId)}.state`));
    if (!entry.pending && request?.pid === entry.pid && request.createdAt === entry.createdAt &&
      typeof request.closeRequested === 'string' && Number.isFinite(Date.parse(request.closeRequested))) entry.closeRequested = request.closeRequested;
    const state = optionalEntry(join(dir, `lifecycle-${safeName(entry.windowId)}.state`));
    if (!entry.pending && state && lifecycleOwns(state, entry)) {
      for (const key of ['lastUsedAt', 'lifecycleVersion', 'lifecycleTargets', 'frozen', 'lastFreezeFailure']) {
        if (Object.hasOwn(state, key)) entry[key] = state[key];
      }
    }
    const observation = Array.isArray(observations) && observations.find(row => row.windowId === entry.windowId && row.pid === entry.pid && row.createdAt === entry.createdAt);
    if (observation) entry.longLived = { at: observation.at, hot: observation.hot, cpuPct: observation.cpuPct,
      // Older schedule files predate memory; their windows simply show none.
      ...Object.fromEntries(['rendererCount', 'rssKiB', 'footprintKiB'].filter(key => Number.isSafeInteger(observation[key]) && observation[key] >= 0).map(key => [key, observation[key]])),
      ...(typeof observation.shared === 'boolean' ? { shared: observation.shared } : {}) };
  }
  return ordinary;
}

// An explicit close remains requested even if later activity rewrites ownership
// or lifecycle state. A reused native window ID cannot inherit the old request.
export function requestWindowClose(entry, dir = WINDOW_STATE_DIR) {
  const current = readRegistry(dir).find(row => !row.pending && row.windowId === entry.windowId);
  if (!current || current.pid !== entry.pid || current.createdAt !== entry.createdAt) return null;
  const state = { pid: entry.pid, createdAt: entry.createdAt, closeRequested: current.closeRequested || new Date().toISOString() };
  const file = join(dir, `close-request-${safeName(entry.windowId)}.state`), temp = `${file}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, JSON.stringify(state), { mode: 0o600 }); renameSync(temp, file); }
  finally { rmSync(temp, { force: true }); }
  return state;
}

// Lifecycle writers hold the per-window guard. Freezes and wakes hold it alone, tool calls
// share it. Within a process this read and write are synchronous, so sharing loses nothing;
// two bridges using one window at once can overwrite each other's lifecycleTargets, and a
// tab lost that way is recorded again on its next use. Keeping this separate from
// the owner file avoids overwriting an old bridge's concurrent keep-open handoff.
export function updateWindowLifecycle(entry, patch, dir = WINDOW_STATE_DIR) {
  const current = readRegistry(dir).find(row => !row.pending && row.windowId === entry.windowId);
  if (!current || !ownerMatches(current, entry) || current.createdAt !== entry.createdAt) return null;
  const file = join(dir, `lifecycle-${safeName(entry.windowId)}.state`);
  const previous = optionalEntry(file);
  const logicalOwner = logicalOwnerOf(entry.logicalOwner);
  const { logicalOwner: _previousLogical, ...kept } = previous && lifecycleOwns(previous, entry) ? previous : {};
  const state = { ...kept, ...patch, pid: entry.pid, createdAt: entry.createdAt, ...(entry.sessionId ? { sessionId: entry.sessionId, daemonStartedAt: entry.daemonStartedAt } : {}),
    ...(logicalOwner ? { logicalOwner } : {}) };
  const temp = `${file}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, JSON.stringify(state), { mode: 0o600 }); renameSync(temp, file); }
  finally { rmSync(temp, { force: true }); }
  return state;
}

// The Chromium window ID the creation seed proved. It lets a close find the
// window's own targets after the seed is gone; anything malformed is dropped.
const validCdpWindowId = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const cdpWindowIdOf = value => validCdpWindowId(value) === undefined ? {} : { cdpWindowId: value };

const pendingId = seed => /^about:blank#dia-agent-window-([A-Za-z0-9-]+)$/.exec(seed || "")?.[1];

// Old readers need protection in the owner file itself. Patch only its boolean,
// through an open descriptor: concurrent rename-based writes keep their identity
// and metadata. Equal-width tokens keep the JSON valid during the single write.
function protectLegacyOwner(windowId, dir, publish, accepts = () => true) {
  const file = join(dir, `${safeName(windowId)}.json`);
  for (let attempt = 0; attempt < 8; attempt++) {
    let fd;
    try { fd = openSync(file, "r+"); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
    try {
      const text = readFileSync(fd, "utf8"), owner = restoreOwner(JSON.parse(text), dir), identity = fileIdentity(fd);
      if (owner.windowId !== String(windowId) || !accepts(owner)) return null;
      const published = publish(owner, identity);
      if (!owner.keepOpen) {
        const token = /"keepOpen"\s*:\s*(false)(?=[,\s}])/.exec(text);
        if (!token) throw new Error("Agent window owner has no keepOpen boolean");
        const offset = Buffer.byteLength(text.slice(0, token.index + token[0].lastIndexOf("false")));
        if (writeSync(fd, Buffer.from("true "), 0, 5, offset) !== 5) throw new Error("Agent window protection write incomplete");
      }
      if (optionalEntry(file)?.[registryFile] === identity) return published;
    } finally { closeSync(fd); }
  }
  throw new Error("Agent window ownership kept changing during protection");
}

function writeEntry(name, entry, dir, exclusive = false) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.json`);
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(entry));
  if (exclusive) {
    try { linkSync(tmp, file); }
    catch (error) { if (error.code === "EEXIST") return null; throw error; }
    finally { rmSync(tmp, { force: true }); }
  } else renameSync(tmp, file);
  return entry;
}

// New records carry the owner's process start time, so a recycled PID cannot
// pass for their owner. A record copied from another owner keeps that owner's.
function ownerStart(options, pid, createdAt) {
  if (Object.hasOwn(options, 'ownerStartTime')) return Number.isFinite(options.ownerStartTime) ? options.ownerStartTime : undefined;
  if (pid !== process.pid) return undefined;
  const start = ownProcessStartTime(), created = Date.parse(createdAt);
  // A record older than this process belongs to an earlier holder of the PID.
  return Number.isFinite(start) && !(created < start - START_SKEW_MS) ? start : undefined;
}

export function registerWindow(windowId, options = {}) {
  // A copied legacy owner has an explicit pid and must remain a stdio owner.
  const inherited = Object.hasOwn(options, 'pid') ? {} : currentOwner();
  const { label = "", profileName = "", keepOpen = false, pid = currentOwner().pid, sessionId = inherited.sessionId, daemonStartedAt = inherited.daemonStartedAt, logicalOwner: requestedLogicalOwner = inherited.logicalOwner, createdAt = new Date().toISOString(), bridgeBuild = pid === process.pid ? getLogBuild() : null, recoveredFromPending = false, adopted = false, closing = false, seed = null, seedTargetId = null, cdpWindowId, dir = WINDOW_STATE_DIR, exclusive = false, preserveOwner = false } = options;
  // pid stays the creator's for the window's whole life, also when a later
  // turn of the same logical owner uses it: sidecar files key on it.
  const logicalOwner = logicalOwnerOf(requestedLogicalOwner);
  const entry = { windowId: String(windowId), pid, label, profileName, keepOpen: Boolean(keepOpen), createdAt, ...(sessionId ? { sessionId, daemonStartedAt } : {}), ...(logicalOwner ? { logicalOwner } : {}) };
  const ownerStartTime = ownerStart(options, pid, createdAt);
  if (ownerStartTime !== undefined) entry.ownerStartTime = ownerStartTime;
  if (bridgeBuild) entry.bridgeBuild = bridgeBuild;
  if (seed || seedTargetId) Object.assign(entry, { seed, seedTargetId });
  Object.assign(entry, cdpWindowIdOf(cdpWindowId));
  if (closing) Object.assign(entry, { closing: true, seed, seedTargetId });
  // A recovered page may be an interrupted payment challenge. Only an explicit
  // window close can dispose of it; automatic orphan cleanup must preserve it.
  if (recoveredFromPending) Object.assign(entry, { recoveredFromPending: true, seed, seedTargetId, ...(adopted ? { adopted: true } : {}) });
  // Recovery may add protection to a duplicate claim, but must never replace
  // an owner file another bridge can concurrently mark keepOpen or transfer.
  if (preserveOwner) {
    const markerFile = join(dir, `recovery-${safeName(windowId)}.json`);
    protectLegacyOwner(windowId, dir, (owner, identity) => {
      const previous = optionalEntry(markerFile);
      // An old creator's preserveRecovery() needs a visible recovery record.
      // Its synthetic ID cannot shadow a real owner or be removed by an old
      // sweep's unregisterWindow(); adopted suppresses pending restoration.
      const signal = { ...entry, windowId: `dia-recovery:${windowId}`, keepOpen: true, adopted: true, claim: entry };
      return writeEntry(`recovery-${safeName(windowId)}`, { ...(entry.closing ? entry : signal), recoveryMarker: true,
        ...(!owner.keepOpen || previous?.legacyKeepOpenFile === identity ? { legacyKeepOpenFile: identity } : {}) }, dir);
    }, owner => ownerMatches(owner, entry) && owner.createdAt === createdAt && (!owner.seed || owner.seed === seed));
    return readRegistry(dir).find(owner => !owner.pending && owner.windowId === entry.windowId && ownerMatches(owner, entry) && owner.createdAt === createdAt &&
      owner.recoveredFromPending && owner.seed === seed && (!keepOpen || owner.keepOpen));
  }
  const retained = optionalEntry(join(dir, `retained-${safeName(windowId)}.json`));
  const recovery = restoreOwner(optionalEntry(join(dir, `recovery-${safeName(windowId)}.json`)), dir);
  if (retained?.retainedAfterConflict) entry.keepOpen = true;
  if (recovery?.recoveryMarker) {
    if (ownerMatches(entry, recovery) && entry.createdAt === recovery.createdAt && (!entry.seed || entry.seed === recovery.seed)) {
      Object.assign(entry, { recoveredFromPending: true, seed: recovery.seed, seedTargetId: recovery.seedTargetId,
        ...cdpWindowIdOf(entry.cdpWindowId ?? recovery.cdpWindowId) });
      if (recovery.keepOpen) entry.keepOpen = true;
    } else entry.keepOpen = true;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!exclusive) rememberOwner(entry, dir);
  const written = writeEntry(safeName(windowId), entry, dir, exclusive);
  if (written) rmSync(closedFile(windowId, dir), { force: true });
  if (exclusive && written) rememberOwner(entry, dir);
  return written;
}

// A concurrent pending resolver may install a preserved recovery after expiry's
// registry read. Publishing through link(2) cannot replace that newer claim.
export function registerWindowIfAbsent(windowId, options) {
  return registerWindow(windowId, { ...options, exclusive: true });
}

// Pruning a conflicting claim must not expose an existing record to cleanup.
// This separate, monotonic marker survives concurrent owner-file replacements.
export function retainConflictedWindow(windowId, entry, dir = WINDOW_STATE_DIR) {
  const publish = owner => {
    const claim = { ...owner, pending: false, windowId: String(windowId), keepOpen: true };
    return writeEntry(`retained-${safeName(windowId)}`, { ...(claim.closing ? claim : { claim }), retainedAfterConflict: true }, dir);
  };
  return protectLegacyOwner(windowId, dir, publish) || publish(entry);
}

export function registerPendingWindow(seed, options = {}) {
  const inherited = Object.hasOwn(options, 'pid') ? {} : currentOwner();
  const { label = "", profileName = "", keepOpen = false, pid = currentOwner().pid, sessionId = inherited.sessionId, daemonStartedAt = inherited.daemonStartedAt, logicalOwner: requestedLogicalOwner = inherited.logicalOwner, createdAt = new Date().toISOString(), seedTargetId = null, cdpWindowId, beforeWindowIds, beforeTabsByWindow, beforeTabIds, beforeTargetIds, seedProfiles, closing = false, windowId = null, state = "pending", reason = null, dir = WINDOW_STATE_DIR } = options;
  const id = pendingId(seed);
  if (!id) throw new Error("Invalid agent window seed");
  const ownerStartTime = ownerStart(options, pid, createdAt);
  const logicalOwner = logicalOwnerOf(requestedLogicalOwner);
  const owner = { ...(sessionId ? { sessionId, daemonStartedAt } : {}), ...(ownerStartTime !== undefined ? { ownerStartTime } : {}), ...(logicalOwner ? { logicalOwner } : {}) };
  if (["closed", "adopted"].includes(state)) {
    // Old bridge processes must not mistake history for live pending ownership.
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `creation-${id}.state`), temp = `${file}.${randomUUID()}.tmp`;
    const entry = { pending: true, seed, seedTargetId, ...cdpWindowIdOf(cdpWindowId), pid, ...owner, label, profileName, keepOpen, createdAt, state, reason };
    try { writeFileSync(temp, JSON.stringify(entry), { mode: 0o600 }); renameSync(temp, file); }
    finally { rmSync(temp, { force: true }); }
    unregisterPendingWindow(seed, dir);
    return entry;
  }
  const entry = { pending: true, state, reason, seed, seedTargetId, ...cdpWindowIdOf(cdpWindowId), pid, ...owner, label, profileName, keepOpen: Boolean(keepOpen), createdAt, beforeWindowIds, beforeTabsByWindow, beforeTabIds, beforeTargetIds, seedProfiles, ...(closing ? { closing: true, ...(windowId ? { windowId: String(windowId) } : {}) } : {}) };
  mkdirSync(dir, { recursive: true, mode: 0o700 }); rememberOwner(entry, dir);
  return writeEntry(`pending-${id}`, entry, dir);
}

export function unregisterPendingWindow(seed, dir = WINDOW_STATE_DIR) {
  if (pendingId(seed)) rmSync(ownerFile({ pending: true, seed }, dir), { force: true });
  const id = pendingId(seed);
  if (id) rmSync(join(dir, `pending-${id}.json`), { force: true });
}

function pendingMatch(windows, entry, targets = [], registry = []) {
  // Native cleanup records an already proven window ID. Its tab may have
  // navigated or closed before the bridge died, so URL evidence can be gone.
  return nativePendingMatches(windows, entry, registry) ?? seedMatches(windows, entry, targets);
}

function sameCreation(entry, other, registry) {
  if ((entry.windowId && entry.windowId === other.windowId) || (entry.seed && entry.seed === other.seed)) return true;
  if (Boolean(entry.pending) === Boolean(other.pending) || !ownerMatches(entry, other) || !entry.createdAt ||
    entry.createdAt !== other.createdAt || entry.profileName !== other.profileName) return false;
  const pending = entry.pending ? entry : other, window = entry.pending ? other : entry;
  const siblings = registry.filter(candidate => ownerMatches(candidate, entry) && candidate.createdAt === entry.createdAt && candidate.profileName === entry.profileName);
  return window.windowId && pending.beforeWindowIds && !pending.beforeWindowIds.includes(window.windowId) &&
    siblings.filter(candidate => candidate.pending).length === 1 && siblings.filter(candidate => !candidate.pending).length === 1;
}

function closingSibling(entry, registry) {
  return registry.find(marker => marker.closing && sameCreation(entry, marker, registry));
}

function pendingNativeIds(entry, registry) {
  return entry.windowId ? [entry.windowId] : closingSibling(entry, registry) ?
    registry.filter(candidate => !candidate.pending && sameCreation(entry, candidate, registry)).map(candidate => candidate.windowId) : [];
}

function nativePendingMatches(windows, entry, registry) {
  const ids = pendingNativeIds(entry, registry);
  if (!ids.length) return null;
  if (new Set(ids).size !== 1) return [];
  return windows.filter(window => window.id === ids[0]).map(window => ({ window }));
}

function pendingCandidates(windows, entry, targets = [], registry = []) {
  const matches = pendingMatch(windows, entry, targets, registry);
  if (entry.state === "abandoned" && entry.beforeWindowIds) return windows.filter(window => !entry.beforeWindowIds.includes(window.id));
  return matches.length ? matches.map(match => match.window) : windows.filter(window =>
    (entry.beforeWindowIds && !entry.beforeWindowIds.includes(window.id)) || window.profiles?.some(profile => profile.name === entry.profileName));
}

// Pure matching is also used by classification so a pending entry protects its
// window even before another bridge process has promoted the on-disk record.
function ownership(windows, registry, targets) {
  const byId = new Map(registry.filter(entry => !entry.pending).map(entry => [entry.windowId, entry]));
  const ambiguous = new Set();
  const conflicts = new Set();
  for (const entry of registry.filter(entry => entry.pending)) {
    const matches = pendingMatch(windows, entry, targets, registry);
    if (matches.length === 1) {
      const existing = byId.get(matches[0].window.id);
      if (existing && (!ownerMatches(existing, entry) || existing.createdAt !== entry.createdAt)) conflicts.add(matches[0].window.id);
      else byId.set(matches[0].window.id, existing?.keepOpen ? existing : entry);
    }
    else if (matches.length) for (const match of matches) { ambiguous.add(match.window.id); if (byId.has(match.window.id)) conflicts.add(match.window.id); }
    // An interrupted CDP response may leave no target id yet. Until identity
    // can be proved, profile windows are candidates, never a safe main window.
    else for (const window of pendingCandidates(windows, entry, targets, registry)) ambiguous.add(window.id);
  }
  return { byId, ambiguous, conflicts };
}

export async function resolvePendingWindows(windows, registry, { targets = async () => [], register = registerWindow,
  registerIfAbsent = (id, entry) => register(id, { ...entry, exclusive: true }), unregisterPending = unregisterPendingWindow, promote = true, getWindowForTarget, refreshRegistry = () => registry, ownerAlive = pidAlive } = {}) {
  let pages = [];
  if (promote && registry.some(entry => entry.pending && (!entry.closing || !entryAlive(entry, { alive: ownerAlive, dir: WINDOW_STATE_DIR })) && entry.seedTargetId && !pendingMatch(windows, entry).length)) pages = await targets();
  const result = [];
  for (const entry of registry) {
    if (!entry.pending || entry.state === "abandoned" || (entry.closing && entryAlive(entry, { alive: ownerAlive, dir: WINDOW_STATE_DIR }))) { result.push(entry); continue; }
    // A native cleanup ID is stronger than a URL that another window can copy.
    const nativeMatches = nativePendingMatches(windows, entry, registry);
    const { matches, cdpWindowId: matchedCdpWindowId } = !promote ? { matches: [] } : nativeMatches ? { matches: nativeMatches } :
      await matchAgentSeed(windows, entry, pages, getWindowForTarget).catch(() => ({ matches: [] }));
    throwIfCancelled();
    if (entry.closing && entryAlive(entry, { alive: ownerAlive, dir: WINDOW_STATE_DIR })) { result.push(entry); continue; }
    if (!promote || matches.length !== 1) { result.push(entry); continue; }
    const windowId = matches[0].window.id;
    const fresh = refreshRegistry();
    const current = fresh.find(other => other.pending && other.seed === entry.seed);
    const marker = closingSibling(entry, fresh);
    const freshMatches = nativePendingMatches(windows, current || entry, fresh);
    if ((marker && entryAlive(marker, { alive: ownerAlive, dir: WINDOW_STATE_DIR })) || (freshMatches && (freshMatches.length !== 1 || freshMatches[0].window.id !== windowId))) {
      result.push(current || entry);
      continue;
    }
    const existing = fresh.find(other => !other.pending && other.windowId === windowId);
    const closing = Boolean(marker);
    if (existing && (!ownerMatches(existing, entry) || existing.createdAt !== entry.createdAt || existing.keepOpen !== entry.keepOpen)) { result.push(entry); continue; }
    if (existing?.recoveredFromPending) {
      if (existing.seed !== entry.seed) { result.push(entry); continue; }
      // A sibling call may already have consumed this recovery while matching
      // awaited CDP. Never overwrite its claim with the older pending snapshot.
      const recovered = closing && !existing.closing ? register(windowId, { ...existing, closing: true, preserveOwner: true }) : existing;
      if (!recovered) { result.push(entry); continue; }
      unregisterPending(entry.seed);
      result.push(recovered);
      continue;
    }
    if (!current || !ownerMatches(current, entry) || current.createdAt !== entry.createdAt) { result.push(entry); continue; }
    const recoveredFromPending = true;
    // A recorded creation-time ID wins; otherwise keep the one this match proved.
    const anchor = validCdpWindowId(current.cdpWindowId) === undefined ? cdpWindowIdOf(matchedCdpWindowId) : {};
    // Register first: a crash between the writes leaves duplicate ownership,
    // rather than an agent window that looks like the owner's.
    const promoted = existing ? register(windowId, { ...current, ...anchor, recoveredFromPending, preserveOwner: true }) :
      registerIfAbsent(windowId, { ...current, ...anchor, recoveredFromPending, closing });
    if (!promoted) { result.push(entry); continue; }
    unregisterPending(entry.seed);
    result.push(promoted);
  }
  return { registry: result, targets: pages };
}

export function windowCreationRecords(dir = WINDOW_STATE_DIR) {
  let files;
  try { files = readdirSync(dir); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const history = files.filter(file => /^creation-[A-Za-z0-9-]+\.state$/.test(file)).map(file => optionalEntry(join(dir, file))).filter(Boolean);
  const newestFirst = entries => pendingAgentWindows(entries).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  // The page header keeps a list's first entries: settled history, however new,
  // must never push out a creation that still needs reconciling.
  return [...newestFirst(readRegistry(dir)), ...newestFirst(history)].slice(0, 100);
}

// What a listing shows of a pending record. Anything else stays on disk: its
// logical owner names another conversation, and its pre-create baseline only
// serves seed matching, yet at ~30 windows weighs ~40 KB and would push the whole
// record out of the page header.
const PENDING_LISTING_FIELDS = ["pending", "state", "reason", "seed", "seedTargetId", "cdpWindowId", "pid", "sessionId", "daemonStartedAt", "ownerStartTime",
  "label", "profileName", "keepOpen", "createdAt", "closing", "windowId"];
const listedPending = entry => Object.fromEntries(PENDING_LISTING_FIELDS.filter(key => entry[key] !== undefined).map(key => [key, entry[key]]));

export function pendingAgentWindows(registry, now = Date.now()) {
  return registry.filter(entry => entry.pending).map(entry => ({ ...listedPending(entry), recordId: `pending-${pendingId(entry.seed)}`,
    state: entry.state || "pending", reason: entry.reason || "identity_unresolved", ageMs: Math.max(0, now - Date.parse(entry.createdAt)) }));
}

export function unregisterWindow(windowId, dir = WINDOW_STATE_DIR) {
  const entry = readRegistry(dir).find(row => row.windowId === String(windowId));
  rmSync(ownerFile({ windowId }, dir), { force: true });
  if (pendingId(entry?.seed)) rmSync(ownerFile({ pending: true, seed: entry.seed }, dir), { force: true });
  rmSync(join(dir, `${safeName(windowId)}.json`), { force: true });
  rmSync(join(dir, `retained-${safeName(windowId)}.json`), { force: true });
  rmSync(join(dir, `recovery-${safeName(windowId)}.json`), { force: true });
  rmSync(join(dir, `lifecycle-${safeName(windowId)}.state`), { force: true });
  rmSync(join(dir, `close-request-${safeName(windowId)}.state`), { force: true });
  rmSync(join(dir, `sighting-${safeName(windowId)}.state`), { force: true });
}

export { pidAlive };

// What stays of a window the bridge closed. A snapshot read before the close still lists
// it, and without a record it would look like the user's window, even the main one. Dia
// answers a read within seconds, and a stale snapshot is dated, so minutes are enough.
export const CLOSED_WINDOW_TTL_MS = 600_000;
const closedFile = (windowId, dir) => join(dir, `closed-${safeName(windowId)}.state`);
const CLOSED_FIELDS = ['windowId', 'pid', 'ownerStartTime', 'sessionId', 'daemonStartedAt', 'logicalOwner', 'createdAt', 'profileName', 'label', 'keepOpen'];
const closedRecord = (entry, closedAt) => ({ ...Object.fromEntries(CLOSED_FIELDS.filter(key => entry[key] !== undefined).map(key => [key, entry[key]])), closedAt });
const recentlyClosed = (record, now) => typeof record?.windowId === 'string' && Number.isInteger(record.pid) && Math.abs(now - record.closedAt) < CLOSED_WINDOW_TTL_MS;

export function recordClosedWindow(entry, { dir = WINDOW_STATE_DIR, closedAt = Date.now() } = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = closedFile(entry.windowId, dir), temp = `${file}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, JSON.stringify(closedRecord(entry, closedAt)), { mode: 0o600 }); renameSync(temp, file); }
  finally { rmSync(temp, { force: true }); }
}

export function closedWindowRecords({ dir = WINDOW_STATE_DIR, now = Date.now() } = {}) {
  let names;
  try { names = readdirSync(dir).filter(name => /^closed-[A-Za-z0-9_-]+\.state$/.test(name)); } catch { return new Map(); }
  return new Map(names.map(name => optionalEntry(join(dir, name))).filter(record => recentlyClosed(record, now)).map(record => [record.windowId, record]));
}

// A bridge's view of these records. Without a dir they stay in memory, so test bridges
// that share the suite's state dir never see each other's closed windows.
export function createClosedWindows({ dir = null, now = Date.now } = {}) {
  const memory = new Map();
  return {
    record: entry => { if (dir) recordClosedWindow(entry, { dir, closedAt: now() }); else memory.set(entry.windowId, closedRecord(entry, now())); },
    active: () => dir ? closedWindowRecords({ dir, now: now() }) : new Map([...memory].filter(([, record]) => recentlyClosed(record, now())))
  };
}

// The owner a PID-scoped lookup compares with. An explicit foreign PID never
// inherits this process's logical owner or start time unless one is passed.
const ownerFor = (pid, logicalOwner) => {
  const owner = ownerForPid(pid);
  return logicalOwner === undefined ? owner : { ...owner, logicalOwner };
};

// owner: "this_session" (opened by this MCP process), "other_agent" (another live
// agent session), "orphaned_agent" (its session ended), "user" (not an agent window),
// or "unknown" (a candidate for an unresolved pending entry; never route as main).
// closedWindows: windows the bridge closed (closedWindowRecords), read from dir when only
// that is given. One still listed keeps its agent owner, with closing: true.
export function classifyWindows(windows, registry, { pid = currentOwner().pid, logicalOwner, alive = pidAlive, targets = [], now = Date.now(), logicalGraceMs = orphanGraceMs(),
  dir, closedWindows = dir ? closedWindowRecords({ dir, now }) : new Map() } = {}) {
  const self = ownerFor(pid, logicalOwner);
  const { byId, ambiguous, conflicts } = ownership(windows, registry, targets);
  return windows.map(window => {
    const closed = byId.has(window.id) ? undefined : closedWindows.get(window.id);
    const entry = byId.get(window.id) || closed;
    if (conflicts.has(window.id)) return { ...window, owner: "unknown", ageMs: null };
    if (!entry) return { ...window, owner: ambiguous.has(window.id) ? "unknown" : "user", ageMs: null };
    const owner = ownerMatches(entry, self) ? "this_session" : entryAlive(entry, { alive: alive, dir: WINDOW_STATE_DIR, now, logicalGraceMs }) ? "other_agent" : "orphaned_agent";
    const last = entry.lastUsedAt ?? entry.createdAt;
    const used = typeof last === 'number' ? last : Date.parse(last);
    return { ...window, owner, ageMs: windowAge(entry, now), idleMs: Number.isFinite(used) ? Math.max(0, now - used) : null,
      longLived: entry.longLived || null, label: entry.label || "", agentProfile: entry.profileName || "", keepOpen: Boolean(entry.keepOpen), ownerPid: entry.pid, createdAt: entry.createdAt, ...(entry.recoveredFromPending ? { creationState: entry.adopted ? "adopted" : "pending", creationReason: "seed_identity_resolved" } : {}), ...(entry.closeRequested ? { closeRequested: entry.closeRequested } : {}), ...(closed || closingSibling(entry, registry) ? { closing: true } : {}) };
  });
}

export function windowAge(entry, now = Date.now()) {
  const created = Date.parse(entry.createdAt);
  return Number.isFinite(created) ? Math.max(0, now - created) : null;
}

// Expiry removes ambiguous ownership, never an ambiguous window. Only a unique
// identity may become an ordinary orphan under the dead-session expiry policy.
export async function expireDeadPendingWindows({ windows, registry, targets, getWindowForTarget,
  alive = pidAlive, now = Date.now(), expireMs = Number(process.env.DIA_PENDING_EXPIRE_MS) || 1_800_000,
  refreshRegistry = () => registry, registerIfAbsent = registerWindowIfAbsent, retain = retainConflictedWindow, unregisterPending = unregisterPendingWindow,
  onFailure = () => {}, assertLeader = () => {} }) {
  let pruned = 0;
  for (const entry of registry.filter(entry => entry.pending)) {
    const ageMs = windowAge(entry, now);
    if (entryAlive(entry, { alive: alive, dir: WINDOW_STATE_DIR }) || ageMs === null || ageMs <= expireMs) continue;
    try {
      const pages = await targets();
      const native = nativePendingMatches(windows, entry, registry);
      const { matches, cdpWindowId: matchedCdpWindowId } = native ? { matches: native } : await matchAgentSeed(windows, entry, pages, getWindowForTarget);
      throwIfCancelled();
      assertLeader();
      const fresh = refreshRegistry();
      const current = fresh.find(other => other.pending && other.seed === entry.seed);
      if (!current || !ownerMatches(current, entry) || current.createdAt !== entry.createdAt || entryAlive(current, { alive: alive, dir: WINDOW_STATE_DIR })) continue;
      const conflicting = id => [...registry, ...fresh].some(other => other.pending && other.seed !== entry.seed &&
        pendingCandidates(windows, other, pages, fresh).some(window => window.id === id));
      if (matches.length === 1) {
        const id = matches[0].window.id;
        const existing = fresh.find(other => !other.pending && other.windowId === id);
        // A lost publish race leaves the winner intact. Remove only the dead
        // pending record so the legacy sweep cannot re-promote its stale claim.
        // Use the initial claims too: expiring one record must not make the
        // second half of a conflicting pair look uniquely owned in this pass.
        const anchor = validCdpWindowId(current.cdpWindowId) === undefined ? cdpWindowIdOf(matchedCdpWindowId) : {};
        if (!existing && !conflicting(id)) registerIfAbsent(id, { ...current, ...anchor, closing: false });
      }
      for (const id of new Set(matches.map(match => match.window.id))) {
        const owner = refreshRegistry().find(other => !other.pending && other.windowId === id);
        if (owner && (current.keepOpen || matches.length !== 1 || conflicting(id) || !ownerMatches(owner, entry) || owner.createdAt !== entry.createdAt ||
          (owner.seed && owner.seed !== entry.seed))) retain(id, owner);
      }
      unregisterPending(entry.seed);
      pruned++;
      emit("windows", "windows.pending.expired", { ok: true, props: {
        seedHash: createHash("sha256").update(entry.seed).digest("hex").slice(0, 12),
        profile: entry.profileName, ageMs, candidateCount: pendingCandidates(windows, entry, pages, registry).length
      } });
    } catch (error) { throwIfCancelled(); onFailure(error); }
  }
  return pruned;
}

// Dia lists windows front to back (macOS's own z-order), so windows[0] can still be an
// agent window (right after one is created or focused). The user's window is the
// frontmost one no agent registered, nor one the bridge closed (see classifyWindows).
export function mainWindowId(windows, registry, { targets = [], dir, closedWindows = dir ? closedWindowRecords({ dir }) : new Map() } = {}) {
  const { byId, ambiguous } = ownership(windows, registry, targets);
  return windows.find(window => !byId.has(window.id) && !ambiguous.has(window.id) && !closedWindows.has(window.id))?.id || null;
}

// Close requested windows and windows whose owning session is gone (unless kept open for a human step), and forget entries for windows that no
// longer exist (closed by hand, or Dia restarted with new window IDs).
// Dia repeats a profile's global tabs in several native windows and leaves an
// unloaded empty-URL placeholder after the last page closes. Only tabs unique
// to this window can hold a recovered page, so those must all be blank.
const BLANK_URLS = new Set(["", "about:blank", "missing value"]);
export function blankRecoveredWindow(entry, inventory) {
  const window = inventory.find(window => window.id === entry.windowId);
  if (!window) return false;
  return window.profiles.every(profile => profile.tabs.every(tab =>
    inventory.some(other => other.id !== window.id && other.profiles.some(row => row.tabs.some(peer => peer.id === tab.id))) ||
    (!tab.loading && (BLANK_URLS.has(tab.url ?? "") || (Boolean(entry.seed) && tab.url === entry.seed)))));
}

export async function sweepAgentWindows({ windows, registry, close, targets = async () => [], closeTarget,
  alive = pidAlive, unregister = unregisterWindow, unregisterPending = unregisterPendingWindow,
  register = registerWindow, registerIfAbsent = (id, entry) => register(id, { ...entry, exclusive: true }), requestClose = requestWindowClose,
  refreshRegistry = () => registry, readWindows = async () => windows, now = Date.now(), onFailure = () => {}, assertLeader = () => {}, onClosed = () => {}, recordClosed = () => {}, forgetMissing = true,
  logicalGraceMs = orphanGraceMs(), pidGraceMs = pidOrphanGraceMs() }) {
  // A logical owner's window is held for its next turn (entryAlive); a crashed
  // PID-only bridge gets a short reconnect grace before its window is closed.
  // A bridge closing its own windows on exit never holds them for itself.
  const held = entry => entryAlive(entry, { alive, dir: WINDOW_STATE_DIR, now, logicalGraceMs }) ||
    (!entry.pending && !(currentOwner().closing && sameProcess(entry)) && withinOrphanGrace(entry, { now, logicalGraceMs: 0, pidGraceMs }));
  await reconcileAbandonedClosingWindows({ registry, readWindows, targets, refreshRegistry, unregister, unregisterPending, recordClosed, onFailure, assertLeader });
  assertLeader();
  throwIfCancelled();
  registry = refreshRegistry();
  const live = new Set(windows.map(window => window.id));
  const closed = [];
  const retained = new Set();
  const currentRecord = entry => refreshRegistry().find(current => Boolean(current.pending) === Boolean(entry.pending) &&
    (entry.pending ? current.seed === entry.seed : current.windowId === entry.windowId) &&
    ownerMatches(current, entry) && current.createdAt === entry.createdAt && current.seed === entry.seed && current.seedTargetId === entry.seedTargetId);
  const closingNow = (entry, windowId = entry.windowId) => Boolean(closingSibling({ ...entry, windowId }, refreshRegistry()));
  const pendingConflict = (entry, ids, pages) => {
    const fresh = refreshRegistry();
    return fresh.some(other => !other.pending && ids.includes(other.windowId) && (other.keepOpen || other.closing || entryAlive(other, { alive, dir: WINDOW_STATE_DIR, now, logicalGraceMs }) ||
      !ownerMatches(other, entry) || other.createdAt !== entry.createdAt || other.keepOpen !== entry.keepOpen || (other.seed && other.seed !== entry.seed))) ||
      [...registry, ...fresh].some(other => other.pending && other.seed !== entry.seed &&
        pendingCandidates(windows, other, pages, fresh).some(window => ids.includes(window.id)));
  };
  const publishRecovery = (entry, windowId) => {
    const owner = refreshRegistry().find(other => !other.pending && other.windowId === windowId);
    if (owner && (!ownerMatches(owner, entry) || owner.createdAt !== entry.createdAt || owner.keepOpen !== entry.keepOpen ||
      owner.closing || entryAlive(owner, { alive, dir: WINDOW_STATE_DIR, now, logicalGraceMs }) || (owner.seed && owner.seed !== entry.seed))) return null;
    return owner ? register(windowId, { ...entry, recoveredFromPending: true, preserveOwner: true }) :
      registerIfAbsent(windowId, { ...entry, recoveredFromPending: true });
  };
  const closeSeed = async (entry, target, windowId) => {
    assertLeader();
    // A CDP seed alone cannot identify which resolved owner protects its window
    // when native inventory omitted it. Wait for a unique native match.
    if (!windowId) return;
    const current = currentRecord(entry);
    if (!current || entryAlive(current, { alive, dir: WINDOW_STATE_DIR, now, logicalGraceMs }) || current.keepOpen || closingNow(entry, windowId)) return;
    // Seed closure is not proof of window closure: another tab may have opened
    // while a previous close awaited. Keep ownership until a fresh native read.
    if (entry.pending && windowId && !publishRecovery(entry, windowId)) return;
    const result = await observed("tabs", "tab.close", () => {
      assertLeader();
      const current = currentRecord(entry);
      if (!current || entryAlive(current, { alive, dir: WINDOW_STATE_DIR, now, logicalGraceMs }) || current.keepOpen || closingNow(entry, windowId)) throw new Error("Agent window ownership changed before seed cleanup");
      const owner = refreshRegistry().find(other => !other.pending && other.windowId === windowId);
      if (owner && (owner.keepOpen || entryAlive(owner, { alive, dir: WINDOW_STATE_DIR, now, logicalGraceMs }) || !ownerMatches(owner, entry) || owner.createdAt !== entry.createdAt ||
        (owner.seed && owner.seed !== entry.seed))) throw new Error("Agent window ownership changed before seed cleanup");
      return closeTarget(target.targetId);
    }, { ids: { targetId: target.targetId } });
    if (result?.success === false) throw new Error("Seed target was not closed");
    if (!currentRecord(entry) || closingNow(entry, windowId)) return;
    const remaining = await readWindows();
    if (!currentRecord(entry) || closingNow(entry, windowId)) return;
    if (windowId) {
      if (!remaining.some(window => window.id === windowId)) { closed.push(windowId); onClosed(windowId, entry); unregister(windowId); }
      unregisterPending(entry.seed);
    } else if (!pendingCandidates(remaining, entry).length) {
      unregisterPending(entry.seed);
    }
  };
  // A crash between promotion and pending deletion leaves both records. Pending
  // identity must be reconciled before an older resolved snapshot can close it.
  for (let entry of [...registry.filter(entry => entry.pending), ...registry.filter(entry => !entry.pending)]) {
    assertLeader();
    throwIfCancelled();
    const latest = currentRecord(entry);
    if (!latest) continue;
    entry = latest;
    if (entry.closing || closingNow(entry)) {
      if (entry.windowId) retained.add(entry.windowId);
      else for (const window of pendingCandidates(windows, entry)) retained.add(window.id);
      continue;
    }
    if (entry.pending) {
      for (const window of pendingCandidates(windows, entry)) retained.add(window.id);
      if (entryAlive(entry, { alive, dir: WINDOW_STATE_DIR, now, logicalGraceMs })) continue;
      // Failed target discovery is not evidence that a page is gone.
      let pages;
      try { pages = await targets(); } catch (error) { throwIfCancelled(); onFailure(error); continue; }
      assertLeader();
      const current = currentRecord(entry);
      if (!current) continue;
      entry = current;
      const target = pages.find(target => target.targetId === entry.seedTargetId) || pages.find(target => target.url === entry.seed);
      const matches = pendingMatch(windows, entry, pages);
      // A target with no unique native identity can be one of the omitted
      // registered windows. Keep those claims until identity or expiry settles.
      if (target && matches.length !== 1) for (const owner of refreshRegistry().filter(other => !other.pending && !live.has(other.windowId))) retained.add(owner.windowId);
      if (closingNow(entry, matches[0]?.window.id)) continue;
      for (const window of pendingCandidates(windows, entry, pages)) retained.add(window.id);
      // A pending record is not permission to replace an existing claim, even
      // before expiry. A lost publication race must also leave its winner intact.
      const candidates = matches.length ? matches.map(match => match.window) : pendingCandidates(windows, entry, pages);
      if (pendingConflict(entry, candidates.map(window => window.id), pages)) continue;
      if (target?.url === entry.seed && !entry.keepOpen) {
        if (!closeTarget || matches.length !== 1) continue;
        try { await closeSeed(entry, target, matches[0]?.window.id); } catch (error) { throwIfCancelled(); onFailure(error); continue; }
      } else if (matches.length === 1) {
        // Preserve navigated pages even when their original session has died.
        if (publishRecovery(entry, matches[0].window.id)) unregisterPending(entry.seed);
      } else if (!pendingCandidates(windows, entry, pages).length && !target && now - Date.parse(entry.createdAt) > 10 * 60_000) {
        try {
          const remaining = await readWindows();
          if (currentRecord(entry) && !closingNow(entry) && !pendingCandidates(remaining, entry, pages).length) unregisterPending(entry.seed);
        } catch (error) { throwIfCancelled(); onFailure(error); }
      }
      continue;
    }
    if (retained.has(entry.windowId)) continue;
    // Earlier closures and inventory reads yield to other bridge processes.
    // Re-read ownership immediately before acting on an ordinary snapshot.
    const currentRegistry = refreshRegistry();
    const current = currentRegistry.find(candidate => !candidate.pending && candidate.windowId === entry.windowId);
    if (!current || current.closing || !ownerMatches(current, entry) || current.createdAt !== entry.createdAt || (current.keepOpen && !current.closeRequested)) continue;
    if (!entry.recoveredFromPending && current.recoveredFromPending) continue;
    if (!entry.recoveredFromPending && currentRegistry.some(candidate => candidate.pending && ownerMatches(candidate, entry) && candidate.profileName === entry.profileName)) continue;
    if (!live.has(entry.windowId)) {
      if (!forgetMissing) continue;
      try {
        const remaining = await readWindows();
        if (currentRecord(entry) && !closingNow(entry) && !remaining.some(window => window.id === entry.windowId)) unregister(entry.windowId);
      } catch (error) { throwIfCancelled(); onFailure(error); }
      continue;
    }
    if ((held(entry) || entry.keepOpen) && !current.closeRequested) continue;
    let sweepReason = current.closeRequested ? 'close_requested' : null;
    if (entry.recoveredFromPending && !current.closeRequested) {
      // Recovery is permanent, including when a blank seed is promoted before
      // its creator dies. Later navigation must not turn it into a closeable orphan.
      // A window left holding only blank tabs has no page to preserve (#88:
      // its seed was closed, but Dia kept an empty placeholder tab).
      try {
        const pages = await targets();
        const target = pages.find(target => target.targetId === entry.seedTargetId) || pages.find(target => target.url === entry.seed);
        if (target) {
          if (entry.seed && target.url === entry.seed && closeTarget) await closeSeed(entry, target, entry.windowId);
          continue;
        }
        if (!blankRecoveredWindow(entry, windows)) continue;
        const remaining = await readWindows();
        if (!currentRecord(entry) || closingNow(entry) || !blankRecoveredWindow(entry, remaining)) continue;
      } catch (error) { throwIfCancelled(); onFailure(error); continue; }
      sweepReason = 'recovered_blank';
    }
    let result;
    try { result = await observed("windows", "window.close", () => {
      assertLeader();
      const current = currentRecord(entry);
      if (!current || ((held(current) || current.keepOpen) && !current.closeRequested) || closingNow(entry)) throw new Error("Agent window ownership changed before sweep");
      return close(entry.windowId);
    }, { ids: { windowId: entry.windowId }, props: { route: 'native', inventory: 'fresh', closedTargets: 0, ...(sweepReason ? { sweepReason } : {}) } }); } catch (error) { throwIfCancelled(); onFailure(error); continue; }
    if (result?.confirmedAbsent === false) {
      // Dia still lists it. Its record keeps it an agent window until a later read
      // shows it gone, and the request lets the next sweep close it again.
      try { if (currentRecord(entry)) requestClose(entry); } catch (error) { onFailure(error); }
      continue;
    }
    closed.push(entry.windowId); onClosed(entry.windowId, entry);
    if (currentRecord(entry) && !closingNow(entry)) unregister(entry.windowId);
  }
  return closed;
}

// This session's reusable agent window for a profile (the most recent live one).
// A window this conversation opened in an earlier turn is reused only while it
// is still held for it (within the orphan grace). Past it, this bridge's own
// sweep may be closing it, so a new window is safer than handing that one out.
export function sessionWindowFor(profileName, windows, registry, pid = currentOwner().pid, read = () => registry, logicalOwner,
  { alive = pidAlive, dir = WINDOW_STATE_DIR, now = Date.now(), logicalGraceMs = orphanGraceMs() } = {}) {
  const live = new Set(windows.map(window => window.id));
  const fresh = read(), self = ownerFor(pid, logicalOwner);
  const held = entry => sameProcess(entry, self) || entryAlive(entry, { alive, dir, now, logicalGraceMs });
  return fresh.filter(entry => !entry.pending && !entry.closeRequested && !closingSibling(entry, fresh) && ownerMatches(entry, self) && entry.profileName === profileName && live.has(entry.windowId) && held(entry))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] || null;
}

// Only this process can claim its recovered windows. Keep the fresh read and
// write synchronous so concurrent tool calls cannot both acquire cleanup rights.
export function claimRecoveredWindow(profileName, windows, { read = readRegistry, register = registerWindow, pid = currentOwner().pid, logicalOwner } = {}) {
  const fresh = read(), self = ownerFor(pid, logicalOwner);
  const entry = fresh.find(entry => !entry.pending && !entry.closeRequested && !closingSibling(entry, fresh) && entry.recoveredFromPending && !entry.adopted && ownerMatches(entry, self) && entry.profileName === profileName && windows.some(window => window.id === entry.windowId));
  return entry ? register(entry.windowId, { ...entry, adopted: true }) : null;
}

export async function closeRecoveredSeed(entry, { targets, closeTarget }) {
  throwIfCancelled();
  const target = (await withinCall(targets())).find(target => target.targetId === entry.seedTargetId);
  throwIfCancelled();
  if (target?.url === entry.seed) await observed("tabs", "tab.close", () => closeTarget(target.targetId), { ids: { targetId: target.targetId } });
}

export function assertWindowNotClosing(windowId, registry, { allowOrphan = false, allowRequested = false, ownerAlive = pidAlive } = {}) {
  const entry = registry.find(candidate => candidate.windowId === windowId);
  if (entry?.closeRequested && !allowRequested) throw new Error(`Dia window ${windowId} has a close requested; create a new agent window`);
  const marker = entry && closingSibling(entry, registry);
  if (marker && (!allowOrphan || entryAlive(marker, { alive: ownerAlive, dir: WINDOW_STATE_DIR }))) throw new Error(`Dia window ${windowId} is closing; wait for native cleanup to settle`);
}

export function assertProfileNotClosing(profileName, registry, pid = currentOwner().pid, logicalOwner) {
  const self = ownerFor(pid, logicalOwner);
  // A closing marker blocks only the process still running that close.
  const entry = registry.find(entry => entry.closing && sameProcess(entry, self) && entry.profileName === profileName);
  if (entry) throw new Error(`Dia window for this session/profile is closing; wait for native cleanup to settle${entry.pending ? `; recover with dia_window_close({windowId:"pending-${pendingId(entry.seed)}"})` : ''}`);
}

// A dead bridge cannot finish its cleanup promise. Forget its closing identity
// only when both fresh native and CDP reads prove that the resource is gone.
// recordClosed runs before a claim goes, as an older snapshot may still list the window.
export async function reconcileAbandonedClosingWindows({ registry, readWindows, targets, refreshRegistry = () => registry,
  unregister = unregisterWindow, unregisterPending = unregisterPendingWindow, recordClosed = () => {}, ownerAlive = pidAlive, onFailure = () => {}, assertLeader = () => {} }) {
  const abandoned = registry.filter(entry => closingSibling(entry, registry) && !entryAlive(entry, { alive: ownerAlive, dir: WINDOW_STATE_DIR }));
  if (!abandoned.length) return;
  let native, pages;
  try { [native, pages] = await Promise.all([readWindows(), targets()]); } catch (error) { throwIfCancelled(); onFailure(error); return; }
  throwIfCancelled();
  assertLeader();
  // Legacy resolved records lack seed identity; inspect their pending sibling
  // before removing it. New closing records retain the exact target/window IDs.
  for (const entry of [...abandoned.filter(entry => !entry.pending), ...abandoned.filter(entry => entry.pending)]) {
    const fresh = refreshRegistry();
    const current = fresh.find(candidate => Boolean(candidate.pending) === Boolean(entry.pending) &&
      (entry.pending ? candidate.seed === entry.seed : candidate.windowId === entry.windowId));
    if (!current || !ownerMatches(current, entry) || current.createdAt !== entry.createdAt || entryAlive(current, { alive: ownerAlive, dir: WINDOW_STATE_DIR }) ||
      current.seed !== entry.seed || current.seedTargetId !== entry.seedTargetId) continue;
    const references = current.seedTargetId ? [current] : fresh.filter(candidate => candidate.pending && closingSibling(candidate, fresh) &&
      ownerMatches(candidate, current) && candidate.createdAt === current.createdAt && candidate.profileName === current.profileName);
    const identified = references.length === 1 && references[0].seedTargetId && (current.seedTargetId ||
      (references[0].beforeWindowIds && !references[0].beforeWindowIds.includes(current.windowId) &&
        fresh.filter(candidate => !candidate.pending && closingSibling(candidate, fresh) && ownerMatches(candidate, current) &&
          candidate.createdAt === current.createdAt && candidate.profileName === current.profileName).length === 1));
    const targetPresent = identified ? pages.some(target => target.targetId === references[0].seedTargetId || target.url === references[0].seed) : pages.length > 0;
    if (targetPresent) continue;
    if (!current.pending) {
      if (native.some(window => window.id === current.windowId)) continue;
      recordClosed(current);
      unregister(current.windowId);
    } else {
      // The resolved sibling may already be removed in this pass. Its proven
      // native ID still rules out unrelated windows created after the baseline.
      const nativeIds = pendingNativeIds(current, registry);
      const candidates = nativeIds.length ? native.filter(window => nativeIds.includes(window.id)) : current.beforeWindowIds ?
        native.filter(window => !current.beforeWindowIds.includes(window.id)) : pendingCandidates(native, current, pages);
      if (candidates.length) continue;
      // Without one proven native ID there is no window to name.
      if (new Set(nativeIds).size === 1) recordClosed({ ...current, windowId: nativeIds[0] });
      unregisterPending(current.seed);
    }
  }
}
