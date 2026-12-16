import { seedMatches, matchAgentSeed } from "../../src/window-match.js";
import { withinCall, throwIfCancelled } from "../../src/inventory-context.js";
import { createHash, randomUUID } from "node:crypto";
import { observed, emit } from "../../src/toollog.js";
import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, rmSync, linkSync, openSync, closeSync, fstatSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Agent windows are Dia windows an MCP process opened for its own work, so agents never
// take over the window the user is using. Ownership is shared across every bridge
// process (any MCP client on this Mac) through one small file per window.
export const WINDOW_STATE_DIR = process.env.DIA_AGENT_WINDOW_DIR || join(homedir(), ".local", "state", "pill-dia-mcp", "windows");

const safeName = windowId => String(windowId).replace(/[^A-Za-z0-9-]/g, "_");
const registryFile = Symbol("registryFile");
const fileIdentity = fd => { const { dev, ino, birthtimeNs } = fstatSync(fd, { bigint: true }); return `${dev}:${ino}:${birthtimeNs}`; };
function readEntry(file) {
  const fd = openSync(file, "r");
  try {
    const raw = JSON.parse(readFileSync(fd, "utf8"));
    // Decode the real claim independently of its legacy recovery signal.
    const entry = raw?.claim && (raw.recoveryMarker || raw.retainedAfterConflict) ? {
      ...raw.claim, ...(raw.recoveryMarker ? { recoveryMarker: true, legacyKeepOpenFile: raw.legacyKeepOpenFile } : { retainedAfterConflict: true })
    } : raw;
    if (entry && typeof entry === "object") Object.defineProperty(entry, registryFile, { value: fileIdentity(fd) });
    return entry;
  } finally { closeSync(fd); }
}
const optionalEntry = file => { try { return readEntry(file); } catch { return null; } };

export function readRegistry(dir = WINDOW_STATE_DIR) {
  let names = [];
  try { names = readdirSync(dir).filter(name => name.endsWith(".json")); } catch (_) { return []; }
  const entries = [];
  for (const name of names) {
    try {
      const entry = readEntry(join(dir, name));
      if (Number.isInteger(entry?.pid) && (entry.windowId || (entry.pending === true && pendingId(entry.seed)))) entries.push(entry);
    } catch (_) {}
  }
  const retained = entries.filter(entry => entry.retainedAfterConflict);
  const ordinary = entries.filter(entry => !entry.retainedAfterConflict && !entry.recoveryMarker);
  for (const marker of entries.filter(entry => entry.recoveryMarker)) {
    const owner = ordinary.find(entry => !entry.pending && entry.windowId === marker.windowId && entry.pid === marker.pid &&
      entry.createdAt === marker.createdAt && (!entry.seed || entry.seed === marker.seed));
    // Only undo our compatibility bit on the exact inode we patched. A real
    // keep-open handoff uses rename and must remain protected in new readers.
    if (owner) Object.assign(owner, { recoveredFromPending: true, seed: owner.seed || marker.seed, seedTargetId: owner.seedTargetId || marker.seedTargetId,
      ...(marker.legacyKeepOpenFile === owner[registryFile] && !marker.keepOpen ? { keepOpen: false } : {}),
      ...(marker.closing ? { closing: true } : {}), ...(marker.keepOpen ? { keepOpen: true } : {}) });
  }
  for (const marker of retained) {
    const owner = ordinary.find(entry => !entry.pending && entry.windowId === marker.windowId);
    if (owner) owner.keepOpen = true;
    else ordinary.push(marker);
  }
  for (const entry of ordinary) {
    const state = optionalEntry(join(dir, `lifecycle-${safeName(entry.windowId)}.state`));
    if (!entry.pending && state?.pid === entry.pid && state.createdAt === entry.createdAt) {
      for (const key of ['lastUsedAt', 'lifecycleVersion', 'lifecycleTargets', 'frozen']) {
        if (Object.hasOwn(state, key)) entry[key] = state[key];
      }
    }
  }
  return ordinary;
}

// Lifecycle writers use their own per-window guard. Keeping this separate from
// the owner file avoids overwriting an old bridge's concurrent keep-open handoff.
export function updateWindowLifecycle(entry, patch, dir = WINDOW_STATE_DIR) {
  const current = readRegistry(dir).find(row => !row.pending && row.windowId === entry.windowId);
  if (!current || current.pid !== entry.pid || current.createdAt !== entry.createdAt) return null;
  const file = join(dir, `lifecycle-${safeName(entry.windowId)}.state`);
  const previous = optionalEntry(file);
  const state = { ...(previous?.pid === entry.pid && previous.createdAt === entry.createdAt ? previous : {}),
    ...patch, pid: entry.pid, createdAt: entry.createdAt };
  const temp = `${file}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, JSON.stringify(state), { mode: 0o600 }); renameSync(temp, file); }
  finally { rmSync(temp, { force: true }); }
  return state;
}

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
      const text = readFileSync(fd, "utf8"), owner = JSON.parse(text), identity = fileIdentity(fd);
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

export function registerWindow(windowId, { label = "", profileName = "", keepOpen = false, pid = process.pid, createdAt = new Date().toISOString(), recoveredFromPending = false, adopted = false, closing = false, seed = null, seedTargetId = null, dir = WINDOW_STATE_DIR, exclusive = false, preserveOwner = false } = {}) {
  const entry = { windowId: String(windowId), pid, label, profileName, keepOpen: Boolean(keepOpen), createdAt };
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
    }, owner => owner.pid === pid && owner.createdAt === createdAt && (!owner.seed || owner.seed === seed));
    return readRegistry(dir).find(owner => !owner.pending && owner.windowId === entry.windowId && owner.pid === pid && owner.createdAt === createdAt &&
      owner.recoveredFromPending && owner.seed === seed && (!keepOpen || owner.keepOpen));
  }
  const retained = optionalEntry(join(dir, `retained-${safeName(windowId)}.json`));
  const recovery = optionalEntry(join(dir, `recovery-${safeName(windowId)}.json`));
  if (retained?.retainedAfterConflict) entry.keepOpen = true;
  if (recovery?.recoveryMarker) {
    if (entry.pid === recovery.pid && entry.createdAt === recovery.createdAt && (!entry.seed || entry.seed === recovery.seed)) {
      Object.assign(entry, { recoveredFromPending: true, seed: recovery.seed, seedTargetId: recovery.seedTargetId });
      if (recovery.keepOpen) entry.keepOpen = true;
    } else entry.keepOpen = true;
  }
  return writeEntry(safeName(windowId), entry, dir, exclusive);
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

export function registerPendingWindow(seed, { label = "", profileName = "", keepOpen = false, pid = process.pid, createdAt = new Date().toISOString(), seedTargetId = null, beforeWindowIds, beforeTabsByWindow, beforeTabIds, beforeTargetIds, seedProfiles, closing = false, windowId = null, dir = WINDOW_STATE_DIR } = {}) {
  const id = pendingId(seed);
  if (!id) throw new Error("Invalid agent window seed");
  return writeEntry(`pending-${id}`, { pending: true, seed, seedTargetId, pid, label, profileName, keepOpen: Boolean(keepOpen), createdAt, beforeWindowIds, beforeTabsByWindow, beforeTabIds, beforeTargetIds, seedProfiles, ...(closing ? { closing: true, ...(windowId ? { windowId: String(windowId) } : {}) } : {}) }, dir);
}

export function unregisterPendingWindow(seed, dir = WINDOW_STATE_DIR) {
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
  if (Boolean(entry.pending) === Boolean(other.pending) || entry.pid !== other.pid || !entry.createdAt ||
    entry.createdAt !== other.createdAt || entry.profileName !== other.profileName) return false;
  const pending = entry.pending ? entry : other, window = entry.pending ? other : entry;
  const siblings = registry.filter(candidate => candidate.pid === entry.pid && candidate.createdAt === entry.createdAt && candidate.profileName === entry.profileName);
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
      if (existing && (existing.pid !== entry.pid || existing.createdAt !== entry.createdAt)) conflicts.add(matches[0].window.id);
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
  if (promote && registry.some(entry => entry.pending && (!entry.closing || !ownerAlive(entry.pid)) && entry.seedTargetId && !pendingMatch(windows, entry).length)) pages = await targets();
  const result = [];
  for (const entry of registry) {
    if (!entry.pending || (entry.closing && ownerAlive(entry.pid))) { result.push(entry); continue; }
    // A native cleanup ID is stronger than a URL that another window can copy.
    const nativeMatches = nativePendingMatches(windows, entry, registry);
    const { matches } = !promote ? { matches: [] } : nativeMatches ? { matches: nativeMatches } :
      await matchAgentSeed(windows, entry, pages, getWindowForTarget).catch(() => ({ matches: [] }));
    throwIfCancelled();
    if (entry.closing && ownerAlive(entry.pid)) { result.push(entry); continue; }
    if (!promote || matches.length !== 1) { result.push(entry); continue; }
    const windowId = matches[0].window.id;
    const fresh = refreshRegistry();
    const current = fresh.find(other => other.pending && other.seed === entry.seed);
    const marker = closingSibling(entry, fresh);
    const freshMatches = nativePendingMatches(windows, current || entry, fresh);
    if ((marker && ownerAlive(marker.pid)) || (freshMatches && (freshMatches.length !== 1 || freshMatches[0].window.id !== windowId))) {
      result.push(current || entry);
      continue;
    }
    const existing = fresh.find(other => !other.pending && other.windowId === windowId);
    const closing = Boolean(marker);
    if (existing && (existing.pid !== entry.pid || existing.createdAt !== entry.createdAt || existing.keepOpen !== entry.keepOpen)) { result.push(entry); continue; }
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
    if (!current || current.pid !== entry.pid || current.createdAt !== entry.createdAt) { result.push(entry); continue; }
    const recoveredFromPending = true;
    // Register first: a crash between the writes leaves duplicate ownership,
    // rather than an agent window that looks like the owner's.
    const promoted = existing ? register(windowId, { ...current, recoveredFromPending, preserveOwner: true }) :
      registerIfAbsent(windowId, { ...current, recoveredFromPending, closing });
    if (!promoted) { result.push(entry); continue; }
    unregisterPending(entry.seed);
    result.push(promoted);
  }
  return { registry: result, targets: pages };
}

export function pendingAgentWindows(registry, now = Date.now()) {
  return registry.filter(entry => entry.pending).map(entry => ({ ...entry, ageMs: Math.max(0, now - Date.parse(entry.createdAt)) }));
}

export function unregisterWindow(windowId, dir = WINDOW_STATE_DIR) {
  rmSync(join(dir, `${safeName(windowId)}.json`), { force: true });
  rmSync(join(dir, `retained-${safeName(windowId)}.json`), { force: true });
  rmSync(join(dir, `recovery-${safeName(windowId)}.json`), { force: true });
  rmSync(join(dir, `lifecycle-${safeName(windowId)}.state`), { force: true });
}

export function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

// owner: "this_session" (opened by this MCP process), "other_agent" (another live
// agent session), "orphaned_agent" (its session ended), "user" (not an agent window),
// or "unknown" (a candidate for an unresolved pending entry; never route as main).
export function classifyWindows(windows, registry, { pid = process.pid, alive = pidAlive, targets = [], now = Date.now() } = {}) {
  const { byId, ambiguous, conflicts } = ownership(windows, registry, targets);
  return windows.map(window => {
    const entry = byId.get(window.id);
    if (conflicts.has(window.id)) return { ...window, owner: "unknown", ageMs: null };
    if (!entry) return { ...window, owner: ambiguous.has(window.id) ? "unknown" : "user", ageMs: null };
    const owner = entry.pid === pid ? "this_session" : alive(entry.pid) ? "other_agent" : "orphaned_agent";
    return { ...window, owner, ageMs: windowAge(entry, now), label: entry.label || "", agentProfile: entry.profileName || "", keepOpen: Boolean(entry.keepOpen), ownerPid: entry.pid, createdAt: entry.createdAt, ...(closingSibling(entry, registry) ? { closing: true } : {}) };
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
    if (alive(entry.pid) || ageMs === null || ageMs <= expireMs) continue;
    try {
      const pages = await targets();
      const native = nativePendingMatches(windows, entry, registry);
      const { matches } = native ? { matches: native } : await matchAgentSeed(windows, entry, pages, getWindowForTarget);
      throwIfCancelled();
      assertLeader();
      const fresh = refreshRegistry();
      const current = fresh.find(other => other.pending && other.seed === entry.seed);
      if (!current || current.pid !== entry.pid || current.createdAt !== entry.createdAt || alive(current.pid)) continue;
      const conflicting = id => [...registry, ...fresh].some(other => other.pending && other.seed !== entry.seed &&
        pendingCandidates(windows, other, pages, fresh).some(window => window.id === id));
      if (matches.length === 1) {
        const id = matches[0].window.id;
        const existing = fresh.find(other => !other.pending && other.windowId === id);
        // A lost publish race leaves the winner intact. Remove only the dead
        // pending record so the legacy sweep cannot re-promote its stale claim.
        // Use the initial claims too: expiring one record must not make the
        // second half of a conflicting pair look uniquely owned in this pass.
        if (!existing && !conflicting(id)) registerIfAbsent(id, { ...current, closing: false });
      }
      for (const id of new Set(matches.map(match => match.window.id))) {
        const owner = refreshRegistry().find(other => !other.pending && other.windowId === id);
        if (owner && (current.keepOpen || matches.length !== 1 || conflicting(id) || owner.pid !== entry.pid || owner.createdAt !== entry.createdAt ||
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

// Dia lists windows newest-first, not front-to-back, so "first window" can be an agent
// window. The user's window is the first one no agent registered.
export function mainWindowId(windows, registry, { targets = [] } = {}) {
  const { byId, ambiguous } = ownership(windows, registry, targets);
  return windows.find(window => !byId.has(window.id) && !ambiguous.has(window.id))?.id || null;
}

// Close windows whose owning session is gone (unless kept open for a human step) and forget entries for windows that no
// longer exist (closed by hand, or Dia restarted with new window IDs).
export async function sweepAgentWindows({ windows, registry, close, targets = async () => [], closeTarget,
  alive = pidAlive, unregister = unregisterWindow, unregisterPending = unregisterPendingWindow,
  register = registerWindow, registerIfAbsent = (id, entry) => register(id, { ...entry, exclusive: true }),
  refreshRegistry = () => registry, readWindows = async () => windows, now = Date.now(), onFailure = () => {}, assertLeader = () => {}, onClosed = () => {} }) {
  await reconcileAbandonedClosingWindows({ registry, readWindows, targets, refreshRegistry, unregister, unregisterPending, onFailure, assertLeader });
  assertLeader();
  throwIfCancelled();
  registry = refreshRegistry();
  const live = new Set(windows.map(window => window.id));
  const closed = [];
  const retained = new Set();
  const currentRecord = entry => refreshRegistry().find(current => Boolean(current.pending) === Boolean(entry.pending) &&
    (entry.pending ? current.seed === entry.seed : current.windowId === entry.windowId) &&
    current.pid === entry.pid && current.createdAt === entry.createdAt && current.seed === entry.seed && current.seedTargetId === entry.seedTargetId);
  const closingNow = (entry, windowId = entry.windowId) => Boolean(closingSibling({ ...entry, windowId }, refreshRegistry()));
  const pendingConflict = (entry, ids, pages) => {
    const fresh = refreshRegistry();
    return fresh.some(other => !other.pending && ids.includes(other.windowId) && (other.keepOpen || other.closing || alive(other.pid) ||
      other.pid !== entry.pid || other.createdAt !== entry.createdAt || other.keepOpen !== entry.keepOpen || (other.seed && other.seed !== entry.seed))) ||
      [...registry, ...fresh].some(other => other.pending && other.seed !== entry.seed &&
        pendingCandidates(windows, other, pages, fresh).some(window => ids.includes(window.id)));
  };
  const publishRecovery = (entry, windowId) => {
    const owner = refreshRegistry().find(other => !other.pending && other.windowId === windowId);
    if (owner && (owner.pid !== entry.pid || owner.createdAt !== entry.createdAt || owner.keepOpen !== entry.keepOpen ||
      owner.closing || alive(owner.pid) || (owner.seed && owner.seed !== entry.seed))) return null;
    return owner ? register(windowId, { ...entry, recoveredFromPending: true, preserveOwner: true }) :
      registerIfAbsent(windowId, { ...entry, recoveredFromPending: true });
  };
  const closeSeed = async (entry, target, windowId) => {
    assertLeader();
    // A CDP seed alone cannot identify which resolved owner protects its window
    // when native inventory omitted it. Wait for a unique native match.
    if (!windowId) return;
    const current = currentRecord(entry);
    if (!current || alive(current.pid) || current.keepOpen || closingNow(entry, windowId)) return;
    // Seed closure is not proof of window closure: another tab may have opened
    // while a previous close awaited. Keep ownership until a fresh native read.
    if (entry.pending && windowId && !publishRecovery(entry, windowId)) return;
    const result = await observed("tabs", "tab.close", () => {
      assertLeader();
      const current = currentRecord(entry);
      if (!current || alive(current.pid) || current.keepOpen || closingNow(entry, windowId)) throw new Error("Agent window ownership changed before seed cleanup");
      const owner = refreshRegistry().find(other => !other.pending && other.windowId === windowId);
      if (owner && (owner.keepOpen || alive(owner.pid) || owner.pid !== entry.pid || owner.createdAt !== entry.createdAt ||
        (owner.seed && owner.seed !== entry.seed))) throw new Error("Agent window ownership changed before seed cleanup");
      return closeTarget(target.targetId);
    }, { ids: { targetId: target.targetId } });
    if (result?.success === false) throw new Error("Seed target was not closed");
    if (!currentRecord(entry) || closingNow(entry, windowId)) return;
    const remaining = await readWindows();
    if (!currentRecord(entry) || closingNow(entry, windowId)) return;
    if (windowId) {
      if (!remaining.some(window => window.id === windowId)) { unregister(windowId); closed.push(windowId); onClosed(windowId); }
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
      if (alive(entry.pid)) continue;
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
    if (!current || current.closing || current.pid !== entry.pid || current.createdAt !== entry.createdAt || current.keepOpen) continue;
    if (!entry.recoveredFromPending && current.recoveredFromPending) continue;
    if (!entry.recoveredFromPending && currentRegistry.some(candidate => candidate.pending && candidate.pid === entry.pid && candidate.profileName === entry.profileName)) continue;
    if (!live.has(entry.windowId)) {
      try {
        const remaining = await readWindows();
        if (currentRecord(entry) && !closingNow(entry) && !remaining.some(window => window.id === entry.windowId)) unregister(entry.windowId);
      } catch (error) { throwIfCancelled(); onFailure(error); }
      continue;
    }
    if (alive(entry.pid) || entry.keepOpen) continue;
    if (entry.recoveredFromPending) {
      // Recovery is permanent, including when a blank seed is promoted before
      // its creator dies. Later navigation must not turn it into a closeable orphan.
      try {
        const pages = await targets();
        const target = pages.find(target => target.targetId === entry.seedTargetId) || pages.find(target => target.url === entry.seed);
        if (!entry.seed || target?.url !== entry.seed || !closeTarget) continue;
        await closeSeed(entry, target, entry.windowId);
      } catch (error) { throwIfCancelled(); onFailure(error); }
      continue;
    }
    try { await observed("windows", "window.close", () => {
      assertLeader();
      const current = currentRecord(entry);
      if (!current || alive(current.pid) || current.keepOpen || closingNow(entry)) throw new Error("Agent window ownership changed before sweep");
      return close(entry.windowId);
    }, { ids: { windowId: entry.windowId } }); closed.push(entry.windowId); onClosed(entry.windowId); } catch (error) { throwIfCancelled(); onFailure(error); continue; }
    if (currentRecord(entry) && !closingNow(entry)) unregister(entry.windowId);
  }
  return closed;
}

// This session's reusable agent window for a profile (the most recent live one).
export function sessionWindowFor(profileName, windows, registry, pid = process.pid, read = () => registry) {
  const live = new Set(windows.map(window => window.id));
  const fresh = read();
  return fresh.filter(entry => !entry.pending && !closingSibling(entry, fresh) && entry.pid === pid && entry.profileName === profileName && live.has(entry.windowId))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] || null;
}

// Only this process can claim its recovered windows. Keep the fresh read and
// write synchronous so concurrent tool calls cannot both acquire cleanup rights.
export function claimRecoveredWindow(profileName, windows, { read = readRegistry, register = registerWindow, pid = process.pid } = {}) {
  const fresh = read();
  const entry = fresh.find(entry => !entry.pending && !closingSibling(entry, fresh) && entry.recoveredFromPending && !entry.adopted && entry.pid === pid && entry.profileName === profileName && windows.some(window => window.id === entry.windowId));
  return entry ? register(entry.windowId, { ...entry, adopted: true }) : null;
}

export async function closeRecoveredSeed(entry, { targets, closeTarget }) {
  throwIfCancelled();
  const target = (await withinCall(targets())).find(target => target.targetId === entry.seedTargetId);
  throwIfCancelled();
  if (target?.url === entry.seed) await observed("tabs", "tab.close", () => closeTarget(target.targetId), { ids: { targetId: target.targetId } });
}

export function assertWindowNotClosing(windowId, registry, { allowOrphan = false, ownerAlive = pidAlive } = {}) {
  const entry = registry.find(candidate => candidate.windowId === windowId);
  const marker = entry && closingSibling(entry, registry);
  if (marker && (!allowOrphan || ownerAlive(marker.pid))) throw new Error(`Dia window ${windowId} is closing; wait for native cleanup to settle`);
}

export function assertProfileNotClosing(profileName, registry, pid = process.pid) {
  if (registry.some(entry => entry.closing && entry.pid === pid && entry.profileName === profileName)) throw new Error("Dia window for this session/profile is closing; wait for native cleanup to settle");
}

// A dead bridge cannot finish its cleanup promise. Forget its closing identity
// only when both fresh native and CDP reads prove that the resource is gone.
export async function reconcileAbandonedClosingWindows({ registry, readWindows, targets, refreshRegistry = () => registry,
  unregister = unregisterWindow, unregisterPending = unregisterPendingWindow, ownerAlive = pidAlive, onFailure = () => {}, assertLeader = () => {} }) {
  const abandoned = registry.filter(entry => closingSibling(entry, registry) && !ownerAlive(entry.pid));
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
    if (!current || current.pid !== entry.pid || current.createdAt !== entry.createdAt || ownerAlive(current.pid) ||
      current.seed !== entry.seed || current.seedTargetId !== entry.seedTargetId) continue;
    const references = current.seedTargetId ? [current] : fresh.filter(candidate => candidate.pending && closingSibling(candidate, fresh) &&
      candidate.pid === current.pid && candidate.createdAt === current.createdAt && candidate.profileName === current.profileName);
    const identified = references.length === 1 && references[0].seedTargetId && (current.seedTargetId ||
      (references[0].beforeWindowIds && !references[0].beforeWindowIds.includes(current.windowId) &&
        fresh.filter(candidate => !candidate.pending && closingSibling(candidate, fresh) && candidate.pid === current.pid &&
          candidate.createdAt === current.createdAt && candidate.profileName === current.profileName).length === 1));
    const targetPresent = identified ? pages.some(target => target.targetId === references[0].seedTargetId || target.url === references[0].seed) : pages.length > 0;
    if (targetPresent) continue;
    if (!current.pending) {
      if (!native.some(window => window.id === current.windowId)) unregister(current.windowId);
    } else {
      // The resolved sibling may already be removed in this pass. Its proven
      // native ID still rules out unrelated windows created after the baseline.
      const nativeIds = pendingNativeIds(current, registry);
      const candidates = nativeIds.length ? native.filter(window => nativeIds.includes(window.id)) : current.beforeWindowIds ?
        native.filter(window => !current.beforeWindowIds.includes(window.id)) : pendingCandidates(native, current, pages);
      if (!candidates.length) unregisterPending(current.seed);
    }
  }
}
