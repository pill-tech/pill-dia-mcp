import { emit, errorTag, errorProps, setLogProfile, logContext } from "./toollog.js";
import { changesInventory, inventoryCall, logInventory, throwIfCancelled, withinCall } from "./inventory-context.js";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { StringDecoder } from "node:string_decoder";

import { SCRIPT_STEPS, SCRIPT_STEP_MARKER, SCRIPT_CALLERS, JXA_STEP, scriptFailureMetadata, wrappedScriptMetadata, recordInventoryCounts, inventoryCounts } from "./osascript-metadata.js";
import { scriptTracker } from './osascript-inflight.js';
import { BULK_METADATA_MARKER, FALLBACK_REASONS, inventoryFallbackMetadata, automationDeniedMessage, killMetadata, deadlineLagMs } from './osascript-metadata.js';
import { screenLocked } from './screen-lock.js';
import { healCdp } from './cdp.js';

const execFileDefault = promisify(execFile);
// execFile does not forward extra stdio descriptors. A dispatched mutation must
// inherit the flock's open file description so SIGKILL of the bridge cannot
// release leadership while its native child is still running.
export function execFileAsync(file, args, options = {}) {
  const guardFd = inventoryCall.getStore()?.mutationGuardFd;
  if (!Number.isInteger(guardFd)) {
    const pending = execFileDefault(file, args, options);
    // execFile hands its AbortSignal to spawn without killSignal, so an abort only
    // sends SIGTERM (which a wedged or trapping child survives) and cancels
    // execFile's own timeout kill. Deliver the requested killSignal as well.
    const { signal, killSignal } = options;
    if (signal && killSignal && pending.child) {
      const kill = () => { try { pending.child.kill(killSignal); } catch { /* Already exited. */ } };
      if (signal.aborted) kill();
      else {
        signal.addEventListener('abort', kill, { once: true });
        pending.child.once('exit', () => signal.removeEventListener('abort', kill));
      }
    }
    return pending;
  }
  const child = spawn(file, args, { ...options, stdio: ['pipe', 'pipe', 'pipe', guardFd] });
  const chunks = { stdout: [], stderr: [] }, sizes = { stdout: 0, stderr: 0 };
  let failure;
  const pending = new Promise((resolve, reject) => {
    const finish = error => {
      const output = Object.fromEntries(Object.entries(chunks).map(([key, buffers]) => [key, Buffer.concat(buffers).toString('utf8')]));
      if (error) reject(Object.assign(error, output));
      else resolve(output);
    };
    for (const key of ['stdout', 'stderr']) child[key].on('data', chunk => {
      const room = Math.max(0, (options.maxBuffer ?? 1024 * 1024) - sizes[key]);
      if (room) chunks[key].push(chunk.subarray(0, room));
      sizes[key] += chunk.length;
      if (chunk.length > room && !failure) {
        failure = Object.assign(new Error('Native output exceeded maxBuffer'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true });
        child.kill(options.killSignal || 'SIGTERM');
      }
    });
    child.once('error', finish);
    child.once('close', (code, signal) => finish(failure || (code === 0 ? null :
      Object.assign(new Error('Native command failed'), { code, signal, killed: child.killed }))));
  });
  pending.child = child;
  return pending;
}
const DIA_BUNDLE_ID = "company.thebrowser.dia";
const BULK_FALLBACK_MARKER = "DIA_INVENTORY_BULK_TO_WALK";
const PROFILE_MARKER = "DIA_PROFILE_METADATA:";
function consumeProfileMetadata(stderr) {
  if (typeof stderr !== 'string') return stderr;
  return stderr.split('\n').filter(line => {
    if (!line.startsWith(PROFILE_MARKER)) return true;
    try { setLogProfile(JSON.parse(line.slice(PROFILE_MARKER.length))); } catch {}
    return false;
  }).join('\n');
}
// Leaves room for a slow osascript start under host load. Worst case for a read with
// its retry is 2 × 25 s + 2 s, well inside the 90 s tool and sweep deadlines, also after
// queueing behind other bridges' reads (READ_GUARD_WAIT_MS in inventory.js).
export const DEFAULT_OSASCRIPT_TIMEOUT_MS = 25_000;
// Ten minutes, far below setTimeout's 2^31 - 1 ms limit (larger values fire at once).
export const MAX_OSASCRIPT_TIMEOUT_MS = 600_000;
export function osascriptTimeoutMs(env = process.env) {
  const value = Number(env.DIA_OSASCRIPT_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? Math.min(value, MAX_OSASCRIPT_TIMEOUT_MS) : DEFAULT_OSASCRIPT_TIMEOUT_MS;
}
export const OSASCRIPT_TIMEOUT_MS = osascriptTimeoutMs();
// One message for both the deadline and the wrapped failure. It must keep starting
// with "osascript timed out after" (isScriptTimeout, the osascript_timeout tag).
export const osascriptTimeoutMessage = timeoutMs => `osascript timed out after ${timeoutMs}ms (macOS may be slow to start osascript or load Dia's scripting dictionary under heavy load; Dia may be unresponsive or showing a modal dialog; or macOS may be asking whether this app may control Dia: answer that Automation prompt, then retry)`;
export const BULK_RETRY_MAX_FIRST_MS = Number(process.env.DIA_BULK_RETRY_MAX_FIRST_MS) || 5_000;

// The operations of getDiaInventory and getDiaWindowInventory.
const INVENTORY_READ = /^read (profile inventory$|Dia window )/;

// execFile's timeout only sends a signal; its promise still waits for the child's stdio
// to close, which took 1–2.6 s on a loaded Mac (#74). The deadline below rejects at
// timeoutMs itself and kills the child through the AbortSignal, so execute's own
// killSignal applies. osascript shares the bridge's process group, so there is no
// separate group to signal. Leadership tracking still waits for the real exit.
export async function runOsascript(args, maxBuffer, timeoutMs = OSASCRIPT_TIMEOUT_MS, operation = "osascript", execute = execFileAsync, initialStep = "other", tracker = scriptTracker) {
  throwIfCancelled();
  const started = Date.now();
  const controller = new AbortController();
  const signal = inventoryCall.getStore()?.signal;
  let step = SCRIPT_STEPS.has(initialStep) ? initialStep : "other";
  let bulk = ['bulk_read', 'inventory_walk'].includes(step) ? inventoryFallbackMetadata() : null;
  // The deadline rejects before stderr is complete, so remember the marker as it streams.
  let sawBulkFallback = false;
  const consumeMetadata = stderr => {
    const detail = consumeProfileMetadata(stderr);
    if (typeof detail !== 'string') return detail;
    return detail.split('\n').filter(line => {
      if (line.includes(BULK_FALLBACK_MARKER)) sawBulkFallback = true;
      if (line.startsWith(BULK_METADATA_MARKER)) {
        try {
          if (line.length <= 256) {
            const value = JSON.parse(line.slice(BULK_METADATA_MARKER.length));
            if (bulk && (value?.fallbackReason === null || FALLBACK_REASONS.has(value?.fallbackReason))) bulk = inventoryFallbackMetadata(value);
          }
        } catch {}
        return false;
      }
      if (!line.startsWith(SCRIPT_STEP_MARKER)) return true;
      const next = line.slice(SCRIPT_STEP_MARKER.length);
      if (SCRIPT_STEPS.has(next)) step = next;
      return false;
    }).join('\n');
  };
  let timer, warmTimer, dispatch, dispatchedMono, detachMetadata = () => {};
  let cancel;
  const cancelled = new Promise((_, reject) => {
    cancel = () => { controller.abort(signal.reason); reject(signal.reason); };
    signal?.addEventListener("abort", cancel, { once: true });
  });
  let deadlineReject;
  const deadline = new Promise((_, reject) => { deadlineReject = reject; });
  try {
    dispatch = tracker.start();
    const caller = inventoryCall.getStore()?.caller || (logContext.getStore()?.tool ? 'tool' : 'other');
    dispatch.props.caller = SCRIPT_CALLERS.has(caller) ? caller : 'other';
    dispatchedMono = performance.now();
    timer = setTimeout(() => {
      // Reject first: nothing after this line can delay the caller.
      deadlineReject(Object.assign(new Error(osascriptTimeoutMessage(timeoutMs)), { deadline: true }));
      controller.abort();
    }, timeoutMs);
    // A slow call refreshes the lock reading in the background, so its timeout
    // line carries a current value without probing on the failure path.
    if (timeoutMs >= 1000) {
      warmTimer = setTimeout(() => { try { screenLocked.warm?.(); } catch {} }, Math.floor(timeoutMs / 2));
      warmTimer.unref?.();
    }
    const running = execute("osascript", args, { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer, signal: controller.signal });
    // A sweep must retain leadership until the native child exits, even when
    // this wrapper returns its outer deadline before execFile settles.
    const trackMutation = inventoryCall.getStore()?.trackMutation;
    trackMutation?.(running);
    if (trackMutation && running.child?.once) {
      trackMutation(new Promise(resolve => running.child.once('close', resolve)));
    }
    // JXA emits only the resolved profile before execution. Consume it immediately
    // so a hung execute still has identity when the outer deadline returns.
    const context = logContext.getStore(), decoder = new StringDecoder('utf8');
    let pending = '';
    const metadata = chunk => {
      try {
        pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
        const lines = pending.split('\n'); pending = lines.pop().slice(-4096);
        logContext.run(context, () => { for (const line of lines) consumeMetadata(line); });
      } catch {}
    };
    try { running.child?.stderr?.on('data', metadata); } catch {}
    detachMetadata = () => { try { running.child?.stderr?.removeListener('data', metadata); } catch {} };
    const result = await Promise.race([running, deadline, cancelled]);
    const stderr = consumeMetadata(result.stderr);
    emit("osascript", "osascript.call", { kind: "perf", ok: true, durationMs: Date.now() - started, props: { ...dispatch.props, ...bulk, exitCode: 0, step, ...killMetadata() } });
    return { ...result, ...bulk, stderr };
  } catch (error) {
    const rejectedWall = Date.now(), rejectedMono = performance.now();
    // Parse step and bulk metadata, then keep their protocol lines out of the
    // stderr that callers wrap into user-facing messages.
    const cleanedStderr = consumeMetadata(error?.stderr);
    const source = typeof cleanedStderr === 'string' ? Object.create(error, { stderr: { value: cleanedStderr } }) : error;
    // A maxBuffer kill also sets killed; it is an output failure, not a timeout.
    const timedOut = !signal?.aborted && error?.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && (error?.deadline === true || error?.killed || error?.signal === "SIGKILL" || error?.name === "AbortError" || /osascript timed out/.test(error?.message || ""));
    const killPath = signal?.aborted ? 'abort' : timedOut ? 'exec_timeout' : null;
    const kill = killMetadata({ killPath, killLagMs: timedOut ? deadlineLagMs(dispatchedMono, rejectedMono, timeoutMs) : null });
    const metadata = { ...scriptFailureMetadata(source, step, timedOut), ...bulk, ...(timedOut || signal?.aborted ? inventoryCounts() : {}), ...kill };
    // Our deadline does not wait for the killed child, so the signal is the one it was sent.
    if (error?.deadline === true) metadata.signal = 'SIGKILL';
    if (bulk?.nativeCode === -1743) Object.assign(metadata, { ppid: process.ppid, execPath: process.execPath });
    // metadata.signal keeps telemetry to a fixed set. The exit summary still needs the
    // signal a crash really ended with (SIGBUS, SIGILL, SIGTRAP, ...), so keep it apart.
    const exitSignal = typeof error?.signal === 'string' && /^SIG[A-Z0-9]+$/.test(error.signal) ? error.signal : null;
    const failure = signal?.aborted ? signal.reason : timedOut
      ? Object.assign(new Error(osascriptTimeoutMessage(timeoutMs)), { bulkFallback: sawBulkFallback || Boolean(error?.stderr?.includes(BULK_FALLBACK_MARKER)) })
      : error;
    // Lets inventory.read measure the time from this rejection to its own result.
    if (kill.killPath === 'exec_timeout' && failure && typeof failure === 'object') failure.osascriptRejectedAt = rejectedWall;
    if (!signal?.aborted && !timedOut && typeof cleanedStderr === 'string' && failure && typeof failure === 'object') failure.stderr = cleanedStderr;
    // Not enumerable, so it never spreads into logged or wrapped metadata.
    // A caller abort can reject with its own reason object (the cancelled race),
    // so failure === error alone does not exclude one that merely carries a .signal.
    if (!signal?.aborted && failure === error && exitSignal) Object.defineProperty(failure, 'exitSignal', { value: exitSignal, configurable: true, writable: true });
    // An abort reason may be a primitive or null; only an object can carry metadata.
    const annotate = failure && typeof failure === 'object' ? () => Object.assign(failure, metadata) : () => {};
    annotate();
    // execFile's message echoes the entire JXA source, including lookup errors
    // that did not occur. Only stderr describes the native failure.
    const diagnostic = Object.assign(new Error(typeof cleanedStderr === 'string' ? cleanedStderr : failure?.message ?? String(failure)), metadata);
    Object.assign(metadata, errorProps(diagnostic));
    if (metadata.errorClass === 'other') Object.assign(metadata, { errorName: error?.name ?? null, errorCode: error?.code ?? null });
    annotate();
    Object.assign(diagnostic, metadata);
    emit("osascript", "osascript.call", { ok: false, durationMs: Date.now() - started, error: { tag: errorTag(diagnostic) }, props: { ...dispatch?.props, ...metadata } });
    // Callers of an inventory read, full or of one window, log its timeout themselves:
    // they know whether an earlier snapshot answered instead.
    if (timedOut && !INVENTORY_READ.test(operation)) logInventory({ durationMs: Date.now() - started, event: "timeout", recovered: false, ...metadata, causeErrorClass: metadata.errorClass });
    throw failure;
  } finally {
    clearTimeout(timer);
    clearTimeout(warmTimer);
    signal?.removeEventListener("abort", cancel);
    detachMetadata();
    dispatch?.finish();
  }
}

// The same pure zipper runs inside JXA and in Node tests. Validate dimensions so a
// window closing between bulk reads cannot silently attach tabs to the wrong row.
export function zipInventory(raw) {
  const array = (value, length) => {
    if (!Array.isArray(value) || value.length !== length) throw Object.assign(new Error("Inconsistent Dia bulk inventory shape"), { bulkFailure: 'identity_changed' });
    return value;
  };
  const ids = raw.ids;
  array(ids, ids.length);
  for (const key of ["names", "profileNames", "profileIndexes", "tabIds", "titles", "urls", "loading", "activeProfiles", "activeTabs"]) array(raw[key], ids.length);
  // Dia's window index is read-only and reads 0 for every open window. Its
  // windows collection is still ordered front to back, so when every window
  // reads 0 the first one is Dia's front window. Any positive index keeps the
  // exact index 1 check.
  const windowIndexes = raw.windowIndexes;
  const positional = Array.isArray(windowIndexes) && windowIndexes.length === ids.length && windowIndexes.every(index => index === 0);
  return ids.map((id, w) => {
    const names = raw.profileNames[w];
    array(names, names.length);
    for (const key of ["profileIndexes", "tabIds", "titles", "urls", "loading"]) array(raw[key][w], names.length);
    const profiles = names.map((name, p) => {
      const tabs = raw.tabIds[w][p];
      array(tabs, tabs.length);
      for (const key of ["titles", "urls", "loading"]) array(raw[key][w][p], tabs.length);
      return { name: String(name), index: Number(raw.profileIndexes[w][p]), tabs: tabs.map((tabId, t) => {
        const url = raw.urls[w][p][t];
        return { id: String(tabId), title: String(raw.titles[w][p][t]),
          url: url === null || url === undefined || String(url) === "null" ? "" : String(url),
          loading: Boolean(raw.loading[w][p][t]) };
      }) };
    });
    return { id: String(id), name: String(raw.names[w]), activeProfile: String(raw.activeProfiles[w]), activeTabId: String(raw.activeTabs[w]), profiles,
      ...(windowIndexes ? { frontmost: raw.appFrontmost === true && (positional ? w === 0 : Number(windowIndexes[w]) === 1) } : {}) };
  });
}

export const JXA_INVENTORY_WALK = String.raw`
${JXA_STEP}
scriptStep("inventory_walk");
const Dia = Application("${DIA_BUNDLE_ID}");
const appFrontmost = (() => { try { ObjC.import('AppKit'); return ObjC.unwrap($.NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier) === "${DIA_BUNDLE_ID}"; } catch { return false; } })();
const rows = [], windowIndexes = [];
for (const w of Dia.windows()) {
  const profiles = [];
  for (const p of w.profiles()) {
    const tabs = [];
    for (const t of p.tabs()) {
      let url = "";
      try {
        const rawUrl = t.url();
        if (rawUrl !== null && rawUrl !== undefined && String(rawUrl) !== "null") url = String(rawUrl);
      } catch (_) {}
      tabs.push({
        id: String(t.id()),
        title: String(t.title()),
        url,
        loading: Boolean(t.loading())
      });
    }
    profiles.push({ name: String(p.name()), index: Number(p.index()), tabs });
  }
  let activeProfile = "";
  let activeTabId = "";
  try { activeProfile = String(w.activeProfile().name()); } catch (_) {}
  try { activeTabId = String(w.activeTab().id()); } catch (_) {}
  let windowIndex;
  try { windowIndex = Number(w.index()); } catch {}
  windowIndexes.push(windowIndex);
  rows.push({ id: String(w.id()), name: String(w.name()), activeProfile, activeTabId, profiles });
}
// Dia's read-only window index reads 0 for every open window; its windows are
// still listed front to back, so then the first one is Dia's front window.
const positional = windowIndexes.length > 0 && windowIndexes.every(index => index === 0);
const out = rows.map((row, w) => ({
  id: row.id,
  name: row.name,
  ...(Number.isInteger(windowIndexes[w]) ? { frontmost: appFrontmost && (positional ? w === 0 : windowIndexes[w] === 1) } : {}),
  activeProfile: row.activeProfile,
  activeTabId: row.activeTabId,
  profiles: row.profiles
}));
JSON.stringify(out);
`;

export const JXA_INVENTORY = String.raw`
const startedAt = Date.now();
${JXA_STEP}
scriptStep("bulk_read");
const Dia = Application("${DIA_BUNDLE_ID}");
const zipInventory = ${zipInventory.toString()};
let bulkMetadata = { fallbackReason: null, bulkRetried: false, nativeCode: null, bulkFirstMs: null, bulkRetrySkipped: false };
function recordBulkMetadata() {
  console.log(${JSON.stringify(BULK_METADATA_MARKER)} + JSON.stringify(bulkMetadata));
}
function classifyBulkFailure(error) {
  const code = error && error.errorNumber;
  if (code === -1743) return 'automation_denied';
  if ([-1712, -600, -609].indexOf(code) !== -1) return 'native_timeout';
  if (error && error.bulkFailure === 'identity_changed') return 'identity_changed';
  if ([-1700, -1708].indexOf(code) !== -1 || error instanceof TypeError) return 'unsupported_shape';
  return 'native_error';
}
function recordBulkFailure(error, reason, retried) {
  const code = error && error.errorNumber;
  bulkMetadata = { ...bulkMetadata, fallbackReason: reason, bulkRetried: retried,
    nativeCode: Number.isInteger(code) && code >= -2147483648 && code <= 2147483647 ? code : null };
  recordBulkMetadata();
}
function activeValues(W, key, property, count) {
  try {
    const values = W[key][property]();
    if (Array.isArray(values) && values.length === count && values.every(v => v !== null && v !== undefined && !Array.isArray(v))) return values;
  } catch (error) { if (classifyBulkFailure(error) !== 'unsupported_shape') throw error; }
  return W().map(w => {
    try { return String(w[key]()[property]()); }
    catch (error) {
      if ([-1728, -1719].indexOf(error.errorNumber) === -1 && classifyBulkFailure(error) !== 'unsupported_shape') throw error;
      return "";
    }
  });
}
function identity(W) {
  return { ids: W.id(), profileNames: W.profiles.name(), profileIndexes: W.profiles.index(), tabIds: W.profiles.tabs.id() };
}
function readBulk() {
  const W = Dia.windows;
  const before = identity(W);
  const raw = { ...before, names: W.name(), titles: W.profiles.tabs.title(),
    urls: W.profiles.tabs.url(), loading: W.profiles.tabs.loading(),
    activeProfiles: activeValues(W, "activeProfile", "name", before.ids.length),
    activeTabs: activeValues(W, "activeTab", "id", before.ids.length),
    windowIndexes: typeof W.index === 'function' ? W.index() : undefined,
    appFrontmost: (() => { try { ObjC.import('AppKit'); return ObjC.unwrap($.NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier) === "${DIA_BUNDLE_ID}"; } catch { return false; } })()
  };
  // Counts alone miss same-size reordering. Discard the bulk snapshot when any
  // window/profile/tab identity moved while its properties were being collected.
  if (JSON.stringify(before) !== JSON.stringify(identity(W))) throw Object.assign(new Error("Dia collections changed during bulk inventory"), { bulkFailure: 'identity_changed' });
  return { inventory: zipInventory(raw), bulkFallback: false };
}
let result;
for (let attempt = 0; attempt < 2; attempt++) {
  try {
    result = readBulk();
    if (attempt === 0) { bulkMetadata.bulkFirstMs = Date.now() - startedAt; recordBulkMetadata(); }
    break;
  }
  catch (error) {
    if (attempt === 0) bulkMetadata.bulkFirstMs = Date.now() - startedAt;
    const reason = classifyBulkFailure(error);
    bulkMetadata.bulkRetrySkipped = reason === 'identity_changed' && attempt === 0 && bulkMetadata.bulkFirstMs > ${BULK_RETRY_MAX_FIRST_MS};
    const retry = reason === 'identity_changed' && attempt === 0 && !bulkMetadata.bulkRetrySkipped;
    recordBulkFailure(error, reason, retry || attempt > 0);
    if (retry) { delay(0.1); continue; }
    if (reason !== 'unsupported_shape') throw new Error('bulk_failed:' + reason);
    console.log("${BULK_FALLBACK_MARKER}");
    try { result = { inventory: (function () { ${JXA_INVENTORY_WALK.replace('const Dia = Application("' + DIA_BUNDLE_ID + '");', '').replace('JSON.stringify(out);', 'return out;')} })(), bulkFallback: true }; } catch (error) { throw new Error("bulk_to_walk: " + error.message); }
    break;
  }
}
JSON.stringify({ ...result, ...bulkMetadata });
`;

// Dia lists windows front to back (macOS's own z-order), so windows()[0] is Dia's front
// window, which can still be an agent window (right after one is created or focused).
// Callers therefore pass the exact window (normally the user's main window) instead
// of assuming windows()[0].
function jxaActiveProfile(windowId) {
  return String.raw`
const Dia = Application("${DIA_BUNDLE_ID}");
const wanted = ${JSON.stringify(windowId || "")};
const w = wanted ? Dia.windows().find(x => String(x.id()) === wanted) : Dia.windows()[0];
if (!w) throw new Error("Unknown Dia window: " + wanted);
const p = (() => { try { return w.activeProfile(); } catch (_) { return null; } })();
const t = (() => { try { return w.activeTab(); } catch (_) { return null; } })();
JSON.stringify({
  windowId: String(w.id()),
  profile: p ? String(p.name()) : null,
  tabId: t ? String(t.id()) : null
});
`;
}

// Sending Dia an Apple Event launches it when it is not running. Read-only tools and
// background sweeps (inventoryCall.noLaunch) check first and never start Dia.
export const DIA_NOT_RUNNING = "Dia Browser is not running. Open Dia and retry.";
async function defaultDiaRunning() {
  // DIA_ASSUME_RUNNING is a test-only hook for the test suite and
  // scripts/probe-read-only.mjs, which run a stand-in osascript on machines without
  // Dia: "1" skips pgrep and reports Dia running, "0" reports it closed. Never set
  // it in a real install: it hides whether Dia runs from the read-only launch guard.
  if (process.env.DIA_ASSUME_RUNNING === "1") return true;
  if (process.env.DIA_ASSUME_RUNNING === "0") return false;
  try {
    await execFileAsync("pgrep", ["-u", String(process.getuid()), "-x", "Dia"], { timeout: 3000 });
    return true;
  } catch (error) {
    return error?.code !== 1; // 1: no such process; anything else (pgrep missing) is not proof Dia is closed
  }
}
let diaRunningCheck = defaultDiaRunning;
let lastSeenRunning = 0;
export function setDiaRunningCheck(check) {
  const previous = diaRunningCheck;
  diaRunningCheck = check || defaultDiaRunning;
  lastSeenRunning = 0;
  return previous;
}
// A Standard call that finds Dia closed starts it straight into debug mode
// (bin/dia-ensure-debug), so the Apple Event that follows finds it running.
// Otherwise that Apple Event would launch Dia without its debugging port, and the
// first CDP call would quit and relaunch it 20-50 s later. Read-only calls and
// sweeps (noLaunch) and calls that never heal (noAutoHeal) never get here.
let launchInDebugMode = () => healCdp(undefined, { reason: "not_running" });
export function setDiaDebugLaunch(launch) {
  const previous = launchInDebugMode;
  launchInDebugMode = launch;
  return previous;
}
const RUNNING_RECHECK_MS = 30_000;
async function launchClosedDiaInDebugMode(call) {
  if (!call || call.noAutoHeal || process.env.DIA_AUTO_HEAL === "0") return;
  // pgrep is a process spawn: skip it while Dia was seen running moments ago.
  if (performance.now() - lastSeenRunning < RUNNING_RECHECK_MS && lastSeenRunning) return;
  if (await diaRunningCheck()) { lastSeenRunning = performance.now(); return; }
  try { await launchInDebugMode(); lastSeenRunning = performance.now(); }
  // A failed launch holds back only further launches for a minute, never the CDP heal.
  catch { /* The Apple Event still launches Dia; the CDP heal path reports its own failure. */ }
}
export async function assertDiaRunningForReads() {
  const call = inventoryCall.getStore();
  if (!call?.noLaunch) return launchClosedDiaInDebugMode(call);
  if (!(await diaRunningCheck())) throw Object.assign(new Error(DIA_NOT_RUNNING), { tag: "dia_not_running", diaNotRunning: true });
}

function parseJxaJson(stdout, operation) {
  const text = stdout.trim();
  try {
    return JSON.parse(text);
  } catch {
    // The parser's own message quotes a few characters of the output, cut anywhere: a tab's address may be among them.
    throw new Error(`Dia ${operation} returned invalid JSON (${text.length} characters)`);
  }
}

// A non-zero exit's execFile message is "Command failed: osascript ... -e <the whole
// script>" plus raw stderr. When the cleaned stderr says nothing (a crash or an outside
// signal), report the exit itself instead of echoing the script source.
export function scriptFailureDetail(error, detail) {
  if (detail) return detail;
  const message = error?.message || String(error);
  // exitSignal is the raw signal runOsascript saw; signal is limited to the logged set.
  const signal = [error?.exitSignal, error?.signal].find(value => typeof value === 'string' && /^SIG[A-Z0-9]+$/.test(value));
  const exited = typeof error?.stderr === 'string' && (Number.isInteger(error?.code) || typeof error?.signal === 'string' || Boolean(signal));
  if (!exited && !message.startsWith('Command failed:')) return message;
  if (signal) return `osascript was terminated by ${signal} without an error message`;
  if (Number.isInteger(error?.code)) return `osascript exited with code ${error.code} without an error message`;
  return 'osascript failed without an error message';
}

async function runJxa(source, operation, step = "other", timeoutMs = OSASCRIPT_TIMEOUT_MS) {
  await assertDiaRunningForReads();
  try {
    const { stdout, stderr, ...metadata } = await runOsascript(["-l", "JavaScript", "-e", source], 8 * 1024 * 1024, timeoutMs, operation, execFileAsync, step);
    const detail = consumeProfileMetadata(stderr).replaceAll(BULK_FALLBACK_MARKER, "").trim();
    if (detail) throw Object.assign(new Error(detail), { bulkFallback: stderr.includes(BULK_FALLBACK_MARKER) });
    const parsed = parseJxaJson(stdout, operation);
    return step === 'bulk_read' ? Object.assign(parsed, inventoryFallbackMetadata(metadata)) : parsed;
  } catch (error) {
    const detail = scriptFailureDetail(error, consumeProfileMetadata(error?.stderr)?.replaceAll(BULK_FALLBACK_MARKER, "").trim());
    const message = error?.nativeCode === -1743 || error?.errorNumber === -1743 ? automationDeniedMessage(operation) : `Unable to ${operation} through Dia scripting: ${detail}`;
    throw Object.assign(new Error(message), { ...wrappedScriptMetadata(error, step), bulkFallback: Boolean(error?.bulkFallback || error?.stderr?.includes(BULK_FALLBACK_MARKER)) });
  }
}

async function runAppleScript(source, operation, step = "other") {
  await assertDiaRunningForReads();
  try {
    const { stdout, stderr } = await runOsascript(["-e", source], 2 * 1024 * 1024, OSASCRIPT_TIMEOUT_MS, operation, execFileAsync, step);
    if (stderr.trim()) throw new Error(stderr.trim());
    return stdout.trim();
  } catch (error) {
    const detail = scriptFailureDetail(error, error?.stderr?.trim());
    throw Object.assign(new Error(error?.errorNumber === -1743 ? automationDeniedMessage(operation) : `Unable to ${operation} through Dia scripting: ${detail}`), { ...wrappedScriptMetadata(error, step) });
  }
}

export async function getDiaInventory() {
  const { inventory, bulkFallback, ...metadata } = await runJxa(JXA_INVENTORY, "read profile inventory", "bulk_read");
  recordInventoryCounts(inventory);
  Object.defineProperty(inventory, "bulkFallback", { value: bulkFallback });
  for (const [key, value] of Object.entries(inventoryFallbackMetadata(metadata))) Object.defineProperty(inventory, key, { value });
  return inventory;
}

// One window as getDiaInventory lists it, or [] when Dia does not. A few Apple Events for
// the window, whatever else is open. Its tabs may also be in other windows, which only a
// full inventory shows, so this never proves that a tab belongs to this window alone.
export function jxaWindowInventory(windowId) {
  return String.raw`
${JXA_STEP}
scriptStep("find_window");
const Dia = Application("${DIA_BUNDLE_ID}");
const zipInventory = ${zipInventory.toString()};
const wanted = ${JSON.stringify(String(windowId))};
const at = Dia.windows.id().map(String).indexOf(wanted);
const appFrontmost = (() => { try { ObjC.import('AppKit'); return ObjC.unwrap($.NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier) === "${DIA_BUNDLE_ID}"; } catch { return false; } })();
function readWindow() {
  // By id: another window can take this one's place in the list at any time.
  const w = Dia.windows.byId(wanted);
  const identity = () => ({ ids: [String(w.id())], profileNames: [w.profiles.name()], profileIndexes: [w.profiles.index()], tabIds: [w.profiles.tabs.id()] });
  const active = (key, property) => { try { const value = w[key]()[property](); return value === null || value === undefined ? "" : String(value); } catch (_) { return ""; } };
  const before = identity();
  const raw = { ...before, names: [w.name()], titles: [w.profiles.tabs.title()], urls: [w.profiles.tabs.url()], loading: [w.profiles.tabs.loading()],
    activeProfiles: [active("activeProfile", "name")], activeTabs: [active("activeTab", "id")] };
  if (before.ids[0] !== wanted || JSON.stringify(before) !== JSON.stringify(identity())) throw new Error("Dia window changed during its inventory");
  // Dia lists windows front to back, so its front window is the first one.
  return zipInventory(raw).map(row => ({ ...row, frontmost: appFrontmost && at === 0 }));
}
JSON.stringify(at === -1 ? [] : readWindow());
`;
}

export async function getDiaWindowInventory(windowId, { run = runJxa, timeoutMs } = {}) {
  return run(jxaWindowInventory(windowId), `read Dia window ${windowId}`, "find_window", timeoutMs);
}

// The inventory has one profile row per window. A profile open in several windows
// shares native tab IDs, so rows with the same name and an overlapping tab ID are
// one profile. Same-name rows with disjoint tabs stay separate and are reported.
export function findDiaProfiles(inventory, profileName) {
  const rows = inventory.flatMap(window => window.profiles.map(profile => ({ window, profile }))).filter(row => row.profile.name === profileName);
  const clusters = [];
  for (const row of rows) {
    const tabIds = row.profile.tabs.map(tab => tab.id);
    const cluster = clusters.find(candidate => candidate.tabIds.some(id => tabIds.includes(id)));
    if (!cluster) {
      clusters.push({ rows: [row], tabIds: [...tabIds], tabs: [...row.profile.tabs] });
      continue;
    }
    cluster.rows.push(row);
    for (const tab of row.profile.tabs) {
      if (!cluster.tabIds.includes(tab.id)) {
        cluster.tabIds.push(tab.id);
        cluster.tabs.push(tab);
      }
    }
  }
  return clusters.map(cluster => {
    const [first] = cluster.rows;
    return {
      ...first.profile,
      tabs: cluster.tabs,
      windowId: first.window.id,
      windowIds: cluster.rows.map(row => row.window.id)
    };
  });
}

export function describeDiaProfiles(profiles) {
  return profiles.map(profile => `index ${profile.index} in window ${profile.windowId} (${profile.tabs.length} tabs)`).join("; ");
}

export function findDiaProfileForTab(inventory, profileName, tabId) {
  const profiles = findDiaProfiles(inventory, profileName);
  if (!profiles.length) throw new Error(`Unknown Dia profile: ${profileName}`);
  const matches = profiles.filter(profile => profile.tabs.some(tab => tab.id === tabId));
  if (!matches.length) throw new Error(`Unknown tab ${tabId} in Dia profile ${profileName}`);
  if (matches.length !== 1) throw new Error(`Expected exactly one Dia profile named ${profileName}, found ${matches.length}: ${describeDiaProfiles(matches)}`);
  return matches[0];
}

export async function getDiaActiveProfile(windowId, run = runJxa) {
  return run(jxaActiveProfile(windowId), "read active profile", "read_active_profile");
}

// The window-create seed lookup reads only what seed matching uses: window IDs,
// profile names, tab IDs and URLs (no titles, loading or active state). Like the
// bulk inventory, it pairs collections by index, so it reports unstable when the
// window or tab identities moved while it read.
export function jxaSeedLookup() {
  return String.raw`
${JXA_STEP}
scriptStep("poll_window_list");
const Dia = Application("${DIA_BUNDLE_ID}");
const W = Dia.windows;
const text = value => value === null || value === undefined || String(value) === "null" ? "" : String(value);
const ids = W.id().map(String);
const names = W.profiles.name();
const tabIds = W.profiles.tabs.id();
const urls = W.profiles.tabs.url();
const stable = JSON.stringify(ids) === JSON.stringify(W.id().map(String)) && JSON.stringify(tabIds) === JSON.stringify(W.profiles.tabs.id())
  && [names, tabIds, urls].every(list => Array.isArray(list) && list.length === ids.length);
JSON.stringify({ stable, windows: stable ? ids.map((id, w) => ({ id, profiles: (names[w] || []).map((name, p) => ({ name: String(name),
  tabs: ((tabIds[w] || [])[p] || []).map((tabId, t) => ({ id: String(tabId), url: text(((urls[w] || [])[p] || [])[t]) })) })) })) : [] });
`;
}

export async function findDiaSeedWindows(run = runJxa) {
  return run(jxaSeedLookup(), "find agent seed window", "poll_window_list");
}

function quoteAppleScript(value) {
  return `"${String(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n").replaceAll("\r", "\\r")}"`;
}

export async function createDiaTab(profileName, url, windowId) {
  const source = `
tell application id "${DIA_BUNDLE_ID}"
  tell ${windowId ? `window id ${quoteAppleScript(windowId)}` : "first window"}
    set p to profile ${quoteAppleScript(profileName)}
    set t to make new tab at end of tabs of p with properties {URL:${quoteAppleScript(url)}}
    return (id of t as text) & (ASCII character 31) & (title of t as text) & (ASCII character 31) & (URL of t as text)
  end tell
end tell
`;
  const [tabId, title, tabUrl] = (await changesInventory(() => runAppleScript(source, `create tab in profile ${profileName}`, "create_seed"))).split("\x1f");
  return { tabId, title, url: tabUrl, profileName, route: "native_profile_seed", mayChangeActiveProfile: true };
}

function quoteAppleScriptString(value) {
  return JSON.stringify(value);
}

// Dia's focus() selects a tab or profile inside Dia but does not bring Dia in
// front of another app. These lines also raise the window inside Dia and
// activate Dia itself. Every call is guarded: Dia's dictionary may lack one, and
// the lookup tests run this source in a sandbox without ObjC.
//
// A positional specifier (Dia.windows[i]...) names whichever window sits at
// index i when it is used. focus() brings its window forward, an un-minimize can
// reorder windows asynchronously and the user can click another window at any
// time, so a positional specifier can drift onto the user's window. The tab
// lookup therefore anchors its window by id (diaWindowById) before resolving the
// profile and tab under it, and the focus scripts record the window id and
// profile name before focus() (jxaCaptureFocusTarget) and resolve the window
// again by that id after it.
const JXA_WINDOW_BY_ID = `
function diaWindowById(id, fallback) {
  // fallback only stands in for a window whose id could not be read: once an id
  // is known, a window that no longer resolves is gone, not the one at its index.
  if (id === null) return fallback;
  try { const byId = Dia.windows.byId(id); if (byId && String(byId.id()) === id) return byId; } catch (_) {}
  try { const match = Dia.windows().find(x => String(x.id()) === id); if (match) return match; } catch (_) {}
  return null;
}`;

// A window's 1-based front-to-back order inside Dia: 1 is Dia's front window, 0
// a window that is gone, null an order that could not be read. Dia's dictionary
// makes window index read-only and it reads 0 for every open window, so a 0 is
// resolved again from the windows collection, which Dia lists front to back
// (the same order as macOS's own window list): by its bulk id read, else by a
// walk. Without an id there is nothing to find there, so the order is unknown,
// never 0. A positive index (other scripting dictionaries, a future Dia) is
// used as is.
const JXA_WINDOW_ORDER = `
function diaWindowOrder(win, id) {
  let raw;
  try { raw = Number(win.index()); } catch (_) { return null; }
  if (!Number.isInteger(raw) || raw < 0) return null;
  if (raw >= 1) return raw;
  if (id === null) return null;
  try {
    if (typeof Dia.windows.id === "function") {
      const ids = Dia.windows.id();
      if (Array.isArray(ids)) { const pos = ids.findIndex(x => String(x) === id); return pos >= 0 ? pos + 1 : 0; }
    }
  } catch (_) {}
  try {
    const list = Dia.windows();
    let unreadable = false;
    for (let i = 0; i < list.length; i++) {
      try { if (String(list[i].id()) === id) return i + 1; } catch (_) { unreadable = true; }
    }
    return unreadable ? null : 0;
  } catch (_) {}
  return null;
}`;

// Resolves tab wanted under one (id-anchored) window: only at the given profile
// and tab offsets when there are any (the caller's own walk covers a miss), else
// by the window's own bulk [profile][tab] id read, else by walking it. Every
// match is checked by id, since offsets can move.
const JXA_TAB_IN_WINDOW = `
function diaTabIn(win, wanted, pi, ti) {
  const at = (pi, ti) => {
    try { const p = win.profiles[pi], t = p.tabs[ti]; if (String(t.id()) === wanted) return { window: win, profile: p, tab: t }; } catch (_) {}
    return null;
  };
  if (pi !== undefined) return at(pi, ti);
  try {
    const ids = win.profiles.tabs.id();
    if (Array.isArray(ids)) for (let pi = 0; pi < ids.length; pi++) {
      if (!Array.isArray(ids[pi])) continue;
      for (let ti = 0; ti < ids[pi].length; ti++) if (String(ids[pi][ti]) === wanted) { const match = at(pi, ti); if (match) return match; }
    }
  } catch (_) {}
  try {
    const profiles = win.profiles();
    for (let pi = 0; pi < profiles.length; pi++) {
      const tabs = profiles[pi].tabs();
      // Only the specifiers resolved under win count: the walk's own may be positional.
      for (let ti = 0; ti < tabs.length; ti++) if (String(tabs[ti].id()) === wanted) { const match = at(pi, ti); if (match) return match; }
    }
  } catch (_) {}
  return null;
}`;

// Resolves profile wanted under one (id-anchored) window: the window's bulk name
// read gives its offset, else a walk does; only win.profiles[pi] is returned,
// after a name check, never a specifier the walk built.
const JXA_PROFILE_IN_WINDOW = `
function diaProfileIn(win, wanted) {
  const at = pi => { try { const p = win.profiles[pi]; if (String(p.name()) === wanted) return p; } catch (_) {} return null; };
  try {
    const names = win.profiles.name();
    if (Array.isArray(names)) for (let pi = 0; pi < names.length; pi++) if (String(names[pi]) === wanted) { const match = at(pi); if (match) return match; }
  } catch (_) {}
  try {
    const profiles = win.profiles();
    for (let pi = 0; pi < profiles.length; pi++) if (String(profiles[pi].name()) === wanted) { const match = at(pi); if (match) return match; }
  } catch (_) {}
  return null;
}`;

// Records the target window's id and profile name, then un-minimizes the window.
// Un-minimizing can itself reorder Dia's windows; reports whether it did anything
// so the caller can resolve its specifiers again before focus().
function jxaCaptureFocusTarget(windowExpr, profileExpr) {
  return `
let targetWindowId = null;
try { targetWindowId = String(${windowExpr}.id()); } catch (_) {}
const profileName = String(${profileExpr}.name());
let unminimized = false;
try { const win = ${windowExpr}; if (win.minimized()) { win.minimized = false; unminimized = true; } } catch (_) {}
`;
}

// Raises the target window to Dia's front window after Dia is active. Activating
// Dia (asynchronously, in AppKit) can bring Dia's previous front window forward
// again over a window raised before it, so the raise is redone afterwards and
// checked: index = 1 where Dia's dictionary allows it, else focus() again, which
// raises its window inside Dia. Bounded, and a no-op once the window is in front.
// Only a window anchored by its id is raised: without one, a positional specifier
// may already name another window once activation reorders them.
// tabInactiveExpr, when given, reads whether the window's active tab is still not
// the target: a window already in front is then refocused too, never reordered.
// Only Dia's own scripting is used: no System Events, so no Accessibility prompt.
export const FOCUS_RAISE_ATTEMPTS = 3;
export const FOCUS_RAISE_SETTLE_S = 0.05;
function jxaRaiseTarget(refocus, tabInactiveExpr = "") {
  return `
for (let attempt = 0; attempt < ${FOCUS_RAISE_ATTEMPTS}; attempt++) {
  const win = diaWindowById(targetWindowId, null);
  if (!win) break;
  const index = diaWindowOrder(win, targetWindowId);
  // Only a window known to sit behind another is raised: an unreadable order
  // gives nothing to check a raise against.
  if (!Number.isInteger(index) || index < 1) break;
  const needsRaise = index > 1;
  const needsTab = ${tabInactiveExpr || "false"};
  if (!needsRaise && !needsTab) break;
  if (needsRaise) { try { win.index = 1; } catch (_) {} }
  if ((needsRaise && diaWindowOrder(win, targetWindowId) !== 1) || needsTab) { try { ${refocus} } catch (_) {} }
  if (typeof delay === "function") delay(${FOCUS_RAISE_SETTLE_S});
}`;
}

// diaWasFrontmost records whether Dia was already the frontmost app before this
// script touched any window (NSWorkspace, the same no-TCC read as
// jxaFrontmostApp): true or false from a readable bundle id, null when it could
// not be read. Only true lets the caller trust this script's window order
// without a recheck, and only true lets a window whose id could not be read be
// read by position at all. It is read first, before the un-minimize and before
// focus(): Dia's tab and profile focus() bring Dia forward themselves, so a
// read after them reports Dia frontmost even when another app was in front.
function jxaReadDiaWasFrontmost() {
  return `
let appKit = false, diaWasFrontmost = null;
try { if (typeof ObjC !== "undefined") { ObjC.import("AppKit"); appKit = true; } } catch (_) {}
if (appKit) {
  try {
    const before = ObjC.unwrap($.NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier);
    if (typeof before === "string" && before) diaWasFrontmost = before === ${quoteAppleScriptString(DIA_BUNDLE_ID)};
  } catch (_) {}
}`;
}

// Runs after jxaReadDiaWasFrontmost, whose appKit and diaWasFrontmost it uses.
function jxaForegroundDia(windowExpr, refocus, tabCheck = "") {
  return `
let windowId = targetWindowId, windowIndex = null, tabActive = null, diaPid = null, windowUnconfirmed = false;
try { const win = diaWindowById(targetWindowId, null); const order = win ? diaWindowOrder(win, targetWindowId) : null; if (Number.isInteger(order) && order > 1) win.index = 1; } catch (_) {}
try { if (typeof Dia.activate === "function") Dia.activate(); } catch (_) {}
try {
  if (appKit) {
    const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(${quoteAppleScriptString(DIA_BUNDLE_ID)});
    const app = apps && Number(apps.count) > 0 ? apps.objectAtIndex(0) : null;
    if (app && !app.isNil()) {
      diaPid = Number(app.processIdentifier);
      app.activateWithOptions($.NSApplicationActivateIgnoringOtherApps);
    }
  }
} catch (_) {}
${jxaRaiseTarget(refocus, tabCheck ? JXA_TAB_INACTIVE : "")}
${jxaReadFocusTarget(windowExpr, tabCheck, "diaWasFrontmost === true")}`;
}

// windowExpr stands in only for a window whose id could not be read, and it is
// positional: once Dia's activation reorders its windows it may already name
// another window (the user's, at index 1). So it is read only when trusted holds
// (Dia was already frontmost, so this script's activation reordered nothing): a
// best-effort read that a concurrent reorder, like the user clicking a window,
// can still beat. Otherwise the window is left unconfirmed (windowUnconfirmed)
// and the caller fails closed instead of reporting another window's order.
function jxaReadFocusTarget(windowExpr, tabCheck, trusted = "false") {
  return `
const finalWindow = targetWindowId !== null || ${trusted} ? diaWindowById(targetWindowId, ${windowExpr}) : null;
if (finalWindow) {
  try { const index = diaWindowOrder(finalWindow, targetWindowId); if (Number.isInteger(index)) windowIndex = index; } catch (_) {}
  ${tabCheck}
} else if (targetWindowId !== null) {
  // The target window closed mid-focus: it is not Dia's front window, and its tab is not active.
  windowIndex = 0;
  tabActive = false;
} else {
  windowUnconfirmed = true;
}`;
}

const JXA_TAB_ACTIVE_CHECK = 'try { tabActive = String(finalWindow.activeTab().id()) === wanted; } catch (_) {}';
// jxaRaiseTarget's win and the script's wanted tab id. An unreadable active tab is
// not refocused: nothing could tell whether the refocus worked.
const JXA_TAB_INACTIVE = "(function(){ try { return String(win.activeTab().id()) !== wanted; } catch (_) { return false; } })()";

// Run once Dia is confirmed frontmost, when the focus script's window read may
// predate Dia's activation: raises the target window again by id and reads it.
function jxaRecheckFocus(windowId, { prelude = "", findTarget, refocus, tabCheck = "" }) {
  return `
const Dia = Application(${quoteAppleScriptString(DIA_BUNDLE_ID)});
${JXA_WINDOW_BY_ID}
${JXA_WINDOW_ORDER}
${prelude}
const targetWindowId = ${quoteAppleScriptString(windowId)};
// null: not read. Only a target window that is gone reads as 0 (jxaReadFocusTarget).
let windowIndex = null, tabActive = null, windowUnconfirmed = false;
const target = diaWindowById(targetWindowId, null);
const found = target ? ${findTarget} : null;
if (found) {
  ${jxaRaiseTarget(refocus, tabCheck ? JXA_TAB_INACTIVE : "")}
}
${jxaReadFocusTarget("null", tabCheck)}
JSON.stringify({ windowIndex, tabActive });
`;
}

// Leaves the activation retry (~100 ms in) time to land: macOS took up to ~270 ms
// to switch apps after an activation request.
export const FOCUS_VERIFY_TIMEOUT_MS = 1_500;
export const FOCUS_VERIFY_INTERVAL_MS = 50;
export const FOCUS_RETRY_AFTER_POLLS = 2;
// A retry that itself used up that timeout (open can take 2 s) still gets this long to
// land, and at least this many polls.
export const FOCUS_RETRY_GRACE_MS = 300;
export const FOCUS_RETRY_MIN_POLLS = 2;
const focusSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Dia's own report cannot tell whether Dia is in front of other apps, so ask
// macOS. Desktop input sent after focused:true must reach Dia, so focused is
// true only when Dia is the frontmost app, the window is Dia's front window and
// the tab is its window's active tab. frontmost null skips the read (unverified).
// recheck, when given, runs once Dia is frontmost if the focus script's window
// read may be stale, or showed another Dia window in front or another tab active:
// macOS activates Dia after that script returns, and activation can bring Dia's
// previous front window forward again. The script's index 1 is trusted only when Dia was
// already frontmost before it activated Dia (native.diaWasFrontmost true) and
// Dia was in front at the first read here: an activation that may still land is
// rechecked. It raises the target again and returns a fresh
// { windowIndex, tabActive }; frontmost is then read again, so the final answer
// never rests on a read from before the raise. A recheck that fails or returns
// nothing usable leaves the window unconfirmed: not focused. So does a window
// the focus script could not anchor by id while Dia was not already frontmost
// (native.windowUnconfirmed): it skipped the positional read, and with no id
// there is nothing to recheck.
// onRetry(outcome), when given, learns for the log how the activation retry went, once
// polling has ended: "open", "fallback" (AppKit's request, which macOS may ignore),
// "not_running" (nothing was sent) or "none" (no retry was made).
export async function verifyDiaFocus(native, { kind = "tab", frontmost = frontmostApp, activate = activateDiaApp, recheck = null, onRetry, sleep = focusSleep, now = Date.now,
  timeoutMs = FOCUS_VERIFY_TIMEOUT_MS, intervalMs = FOCUS_VERIFY_INTERVAL_MS } = {}) {
  const read = async () => {
    if (!frontmost) return null;
    try { return await withinCall(frontmost()); } catch (_) { throwIfCancelled(); return null; }
  };
  const diaPid = Number.isSafeInteger(native?.diaPid) && native.diaPid > 0 ? native.diaPid : null;
  const start = now();
  let deadline = start + timeoutMs, minPolls = 0;
  let front = await read(), retry = "none", polls = 0;
  while (frontmost && !isDiaApp(front)) {
    if (now() >= deadline && polls >= minPolls) break;
    // macOS activates apps asynchronously, so Dia usually comes forward within a
    // poll or two. Only then pay for one more activation (a subprocess).
    // Under load a single frontmost read can outlast those polls (the JXA
    // fallback takes ~275 ms), so the same wait measured in time also counts.
    const waited = polls >= FOCUS_RETRY_AFTER_POLLS || now() - start >= FOCUS_RETRY_AFTER_POLLS * intervalMs;
    if (retry === "none" && waited && diaPid !== null && activate) {
      let sent = null;
      try { sent = await withinCall(activate(diaPid)); } catch (_) { throwIfCancelled(); }
      retry = sent?.skipped === "not_running" ? "not_running" : sent?.method === "open" ? "open" : "fallback";
      if (retry !== "not_running") {
        deadline = Math.max(deadline, now() + FOCUS_RETRY_GRACE_MS);
        minPolls = polls + FOCUS_RETRY_MIN_POLLS;
      }
    }
    await withinCall(sleep(intervalMs));
    throwIfCancelled();
    front = await read();
    polls++;
  }
  onRetry?.(retry);
  let state = native;
  const nativeIndex = Number.isInteger(native?.windowIndex) ? native.windowIndex : null;
  // polls > 0: Dia came forward only after the focus script read the window order.
  // diaWasFrontmost other than true: Dia's activation by that script may land
  // after its read even when Dia is in front at the first read here.
  // A closed target (index 0) has nothing to raise.
  const windowStale = nativeIndex !== 1 || polls > 0 || native?.diaWasFrontmost !== true;
  const tabUnfocused = kind === "tab" && native?.tabActive === false;
  const stale = windowStale || tabUnfocused;
  if (recheck && isDiaApp(front) && nativeIndex !== null && nativeIndex !== 0 && stale) {
    let again = null;
    try { again = await withinCall(recheck()); } catch (_) { throwIfCancelled(); }
    // A window known by id whose order cannot be read again, or a recheck that
    // failed, is not confirmed in front when the focus script's read may be stale.
    // A recheck made only for the tab keeps that script's trusted window order, and
    // confirms the tab only together with an order it could read: else the tab stays
    // inactive, as already read. An unreadable active tab never replaces that state
    // either: null counts as active below, and would report a tab known to be
    // inactive as focused.
    const unreadIndex = windowStale ? 0 : nativeIndex;
    const orderRead = Number.isInteger(again?.windowIndex);
    state = again && typeof again === "object"
      ? { ...native, windowIndex: orderRead ? again.windowIndex : unreadIndex,
        tabActive: typeof again.tabActive === "boolean" && (orderRead || windowStale) ? again.tabActive : native?.tabActive }
      : { ...native, windowIndex: unreadIndex };
    front = await read();
  }
  const appFrontmost = isDiaApp(front);
  const windowUnconfirmed = native?.windowUnconfirmed === true;
  const windowIndex = Number.isInteger(state?.windowIndex) ? state.windowIndex : null;
  const windowFrontmost = windowUnconfirmed ? false : windowIndex === null ? appFrontmost : appFrontmost && windowIndex === 1;
  const tabActive = kind !== "tab" || state?.tabActive === null || state?.tabActive === undefined ? true : Boolean(state.tabActive);
  const focused = Boolean(appFrontmost && windowFrontmost && tabActive);
  const result = { windowId: typeof native?.windowId === "string" ? native.windowId : null, focused, appFrontmost, windowFrontmost, tabActive,
    frontmostApp: front ? { name: String(front.name || ""), bundleId: String(front.bundleId || "") } : null };
  if (!focused) result.warning = focusWarning({ front, appFrontmost, windowFrontmost, windowUnconfirmed, verified: Boolean(frontmost) });
  return result;
}

function focusWarning({ front, appFrontmost, windowFrontmost, windowUnconfirmed, verified }) {
  const noInput = "Do not send desktop keystrokes or clicks; they would not reach Dia.";
  if (!appFrontmost) {
    if (!verified || !front) return `Could not confirm that Dia is the frontmost app. ${noInput}`;
    return `Dia did not come to the front: ${front.name || front.bundleId || "another app"} is still the frontmost app. ${noInput}`;
  }
  if (windowUnconfirmed) return `Dia is in front, but this window's id could not be read, so it could not be confirmed as Dia's front window. ${noInput}`;
  if (!windowFrontmost) return `Dia is in front, but this window did not become its front window. ${noInput}`;
  return `Dia is in front, but this tab did not become the active tab of its window. ${noInput}`;
}

// Verification reads the real frontmost app only with the real runner or an
// injected reader, so a test runner never reaches native macOS.
function focusVerifier(run, { frontmost, activate } = {}) {
  const real = run === runJxa;
  return { frontmost: frontmost !== undefined ? frontmost : real ? frontmostApp : null, activate: activate !== undefined ? activate : real ? activateDiaApp : null };
}

export async function focusDiaProfile(profileName, windowId, { run = runJxa, frontmost, activate, sleep, now, verifyTimeoutMs } = {}) {
  const source = `
const Dia = Application(${quoteAppleScriptString(DIA_BUNDLE_ID)});
${JXA_STEP}
${JXA_WINDOW_BY_ID}
${JXA_WINDOW_ORDER}
${JXA_PROFILE_IN_WINDOW}
scriptStep("find_window");
const wantedWindow = ${quoteAppleScriptString(windowId || "")};
// The window and the profile under it are anchored by window id, so a reorder
// before focus() cannot move them onto another window.
let w = null;
if (wantedWindow) w = diaWindowById(wantedWindow, null);
else { try { const first = Dia.windows[0]; let id = null; try { id = String(first.id()); } catch (_) {} w = diaWindowById(id, first); } catch (_) {} }
if (!w) throw new Error("Unknown Dia window: " + wantedWindow);
const wanted = ${quoteAppleScriptString(profileName)};
scriptStep("find_profile");
let profile = diaProfileIn(w, wanted);
if (!profile) throw new Error("Unknown Dia profile: " + wanted);
${jxaReadDiaWasFrontmost()}
${jxaCaptureFocusTarget("w", "profile")}
if (unminimized) {
  try { const again = diaWindowById(targetWindowId, null); const match = again && diaProfileIn(again, wanted); if (match) profile = match; } catch (_) {}
}
scriptStep("activate");
profile.focus();
${jxaForegroundDia("w", "profile.focus();")}
JSON.stringify({ profile: profileName, windowId, windowIndex, diaPid, diaWasFrontmost, windowUnconfirmed });
`;
  const native = await changesInventory(() => run(source, `focus profile ${profileName}`, "find_window"));
  const recheck = typeof native?.windowId === "string" ? () => changesInventory(() => run(jxaRecheckFocus(native.windowId, {
    prelude: `${JXA_PROFILE_IN_WINDOW}\nconst wanted = ${quoteAppleScriptString(String(native.profile))};`,
    findTarget: "diaProfileIn(target, wanted)", refocus: "found.focus();" }), `refocus profile ${profileName}`, "refocus")) : null;
  const verified = await verifyDiaFocus(native, { kind: "profile", ...focusVerifier(run, { frontmost, activate }), recheck, sleep, now, timeoutMs: verifyTimeoutMs });
  return { profile: native.profile, ...verified };
}

// Whether a window is an agent window that a create opened over the user's and has not
// put behind it yet: one marked so (skipWindowIds), or one that a create still being
// identified did not list before it opened its own (pendingBeforeSets). Also runs
// inside the restore script, so it may use nothing from this module.
export function isUnrestoredWindow(id, skipWindowIds, pendingBeforeSets) {
  return skipWindowIds.includes(id) || pendingBeforeSets.some(before => !before.includes(id));
}

// Puts the user's Dia window back over an agent window that a create opened on top of
// it. Dia opens a background CDP window behind other apps, but in front of its own
// windows when Dia is already the frontmost app.
//
// The target is read from Dia's live order, never remembered from before the create:
// the first window behind every unrestored agent window. An agent window the user is
// looking at is a valid target; a minimized window stays minimized. A user who has
// moved on is left alone: nothing is focused once another window is in front, or
// another app, which is read last because the reads before it take time.
// focus() goes to the tab (else the profile) the window already shows, so neither
// changes. Dia's own scripting and NSWorkspace only: no System Events.
export const RESTORE_FRONT_WINDOW_TIMEOUT_MS = 5_000;
export async function restoreDiaFrontWindow(agentWindowId, { skipWindowIds = [], pendingBeforeSets = [], timeoutMs = RESTORE_FRONT_WINDOW_TIMEOUT_MS, run = runJxa } = {}) {
  const skip = [...new Set([agentWindowId, ...skipWindowIds].map(String))];
  const source = `
const Dia = Application(${quoteAppleScriptString(DIA_BUNDLE_ID)});
${JXA_WINDOW_BY_ID}
const isUnrestoredWindow = ${isUnrestoredWindow.toString()};
const isUnrestored = id => isUnrestoredWindow(id, ${JSON.stringify(skip)}, ${JSON.stringify(pendingBeforeSets.map(before => before.map(String)))});
const frontId = ids => ids.length ? ids[0] : null;
function restoreFront() {
  const ids = Dia.windows.id().map(String);
  const currentFront = frontId(ids);
  const stop = (reason, frontWindowId = currentFront) => ({ restored: false, reason, frontWindowId, restoredWindowId: null });
  if (!currentFront || !isUnrestored(currentFront)) return stop("agent_not_frontmost");
  let target = null, targetId = null, sawMinimized = false;
  for (const id of ids) {
    if (isUnrestored(id)) continue;
    const win = diaWindowById(id, null);
    if (!win) continue;
    let minimized;
    // A window that cannot say has closed since the list was read.
    try { minimized = Boolean(win.minimized()); } catch (_) { continue; }
    if (minimized) { sawMinimized = true; continue; }
    target = win; targetId = id;
    break;
  }
  if (!target) return stop(sawMinimized ? "previous_minimized" : "previous_missing");
  ${jxaReadDiaWasFrontmost()}
  if (diaWasFrontmost !== true) return stop("app_not_frontmost", null);
  let focused = false;
  try { target.activeTab().focus(); focused = true; } catch (_) {}
  if (!focused) { try { target.activeProfile().focus(); focused = true; } catch (_) {} }
  if (!focused) return stop("focus_failed");
  // AppKit can commit the new order a moment after focus() returns.
  let afterFront = frontId(Dia.windows.id().map(String));
  for (let attempt = 0; attempt < ${FOCUS_RAISE_ATTEMPTS} && afterFront !== targetId; attempt++) {
    if (typeof delay === "function") delay(${FOCUS_RAISE_SETTLE_S});
    afterFront = frontId(Dia.windows.id().map(String));
  }
  if (afterFront !== targetId) return stop("not_raised", afterFront);
  return { restored: true, reason: null, frontWindowId: afterFront, restoredWindowId: targetId };
}
JSON.stringify(restoreFront());
`;
  return changesInventory(() => run(source, "restore Dia front window", "refocus", timeoutMs));
}

function diaTabLookupJxa(wantedExpr) {
  return `
${JXA_STEP}
scriptStep("find_tab");
const wanted = ${wantedExpr};
let found = null;
let position = null;
let bulkRead = false;
// A walk match whose window id was read but no longer resolves to that tab: the
// windows changed under the lookup, which is worth a retry, not a gone tab.
let anchoredMiss = false;
try {
  scriptStep("bulk_read");
  const ids = Dia.windows.profiles.tabs.id();
  // Dia returns [window][profile][tab], including empty collections. Other shapes
  // cannot safely identify collection offsets; use the dictionary walk below.
  if (!Array.isArray(ids) || !ids.every(w => Array.isArray(w) && w.every(p => Array.isArray(p) && p.every(id => !Array.isArray(id))))) throw new Error("Unexpected Dia bulk tab id shape");
  bulkRead = true;
  lookup: for (let wi = 0; wi < ids.length; wi++) {
    for (let pi = 0; pi < ids[wi].length; pi++) {
      for (let ti = 0; ti < ids[wi][pi].length; ti++) {
        if (String(ids[wi][pi][ti]) === wanted) {
          position = [wi, pi, ti];
          break lookup;
        }
      }
    }
  }
} catch (_) {}
scriptStep("find_tab");
if (bulkRead && !position) throw new Error("Unknown Dia tab: " + wanted);
// Anchor the window by id before resolving the profile and tab under it, so a
// window reorder after this lookup cannot move found onto another window. A tab
// or window may also move between the bulk read and resolving its offsets.
const anchored = w => { let id = null; try { id = String(w.id()); } catch (_) {} return diaWindowById(id, w); };
if (position) {
  try {
    const [wi, pi, ti] = position;
    const anchor = anchored(Dia.windows[wi]);
    if (anchor) found = diaTabIn(anchor, wanted, pi, ti);
  } catch (_) {}
}
if (!found) {
  try {
    walk: for (const w of Dia.windows()) {
      const profiles = w.profiles();
      for (let pi = 0; pi < profiles.length; pi++) {
        const tabs = profiles[pi].tabs();
        for (let ti = 0; ti < tabs.length; ti++) {
          if (String(tabs[ti].id()) === wanted) {
            let id = null;
            try { id = String(w.id()); } catch (_) {}
            // Without a usable window id the walk's own specifiers are the best there is.
            if (id === null) { found = { window: w, profile: profiles[pi], tab: tabs[ti] }; break walk; }
            // With one, never fall back to the walk's specifiers once the anchored window
            // misses or is gone: they may already name another window. Keep walking instead.
            const anchor = diaWindowById(id, null);
            // The window closed: its captured tabs are stale, so move on to the next window.
            if (!anchor) { anchoredMiss = true; continue walk; }
            found = diaTabIn(anchor, wanted, pi, ti) || diaTabIn(anchor, wanted);
            if (found) break walk;
            anchoredMiss = true;
          }
        }
      }
    }
  } catch (error) {
    // After a miss the windows changed under the walk, so its snapshot of
    // Dia.windows() and their tabs can run past the end: that is the same race.
    // Only those index errors are; Dia quitting (-600) or an AppleEvent timeout
    // (-1712) mid-walk keeps its own error.
    if (!anchoredMiss || !error || [-1719, -1728].indexOf(error.errorNumber) === -1) throw error;
  }
}
// The retry message deliberately avoids toollog's tab_not_found pattern.
if (!found && anchoredMiss) throw new Error("Dia windows changed during lookup for tab " + wanted + "; retry");
if (!found) throw new Error("Unknown Dia tab: " + wanted);
// Hoisted helpers, declared after the lookup so its bulk path reads top to bottom.
${JXA_WINDOW_BY_ID}
${JXA_TAB_IN_WINDOW}
`;
}

export async function focusDiaTab(tabId, { run = runJxa, frontmost, activate, onRetry, sleep, now, verifyTimeoutMs } = {}) {
  const source = `
const Dia = Application(${quoteAppleScriptString(DIA_BUNDLE_ID)});
${diaTabLookupJxa(quoteAppleScriptString(tabId))}
${JXA_WINDOW_ORDER}
${jxaReadDiaWasFrontmost()}
${jxaCaptureFocusTarget("found.window", "found.profile")}
if (unminimized) {
  try { const again = diaWindowById(targetWindowId, null); const match = again && diaTabIn(again, wanted); if (match) found = match; } catch (_) {}
}
scriptStep("activate");
found.tab.focus();
${jxaForegroundDia("found.window", "found.tab.focus();", JXA_TAB_ACTIVE_CHECK)}
JSON.stringify({ tabId: wanted, profile: profileName, windowId, windowIndex, tabActive, diaPid, diaWasFrontmost, windowUnconfirmed });
`;
  const native = await changesInventory(() => run(source, `focus tab ${tabId}`, "find_tab"));
  const recheck = typeof native?.windowId === "string" ? () => changesInventory(() => run(jxaRecheckFocus(native.windowId, {
    prelude: `${JXA_TAB_IN_WINDOW}\nconst wanted = ${quoteAppleScriptString(String(native.tabId))};`,
    findTarget: "diaTabIn(target, wanted)", refocus: "found.tab.focus();", tabCheck: JXA_TAB_ACTIVE_CHECK }), `refocus tab ${tabId}`, "refocus")) : null;
  const verified = await verifyDiaFocus(native, { kind: "tab", ...focusVerifier(run, { frontmost, activate }), recheck, onRetry, sleep, now, timeoutMs: verifyTimeoutMs });
  return { tabId: native.tabId, profile: native.profile, ...verified };
}

export async function closeDiaTab(tabId, { run = runJxa } = {}) {
  const source = `
const Dia = Application(${quoteAppleScriptString(DIA_BUNDLE_ID)});
${diaTabLookupJxa(quoteAppleScriptString(tabId))}
const profileName = String(found.profile.name());
const title = String(found.tab.title());
let url = "";
try { url = String(found.tab.url()); } catch (_) {}
scriptStep("close");
found.tab.close();
JSON.stringify({ tabId: wanted, profileName, title, url, closed: true, route: "native_tab_close" });
`;
  return changesInventory(() => run(source, `close Dia tab ${tabId}`, "find_tab"));
}

export async function executeDiaJavascript(tabId, javascript, { run = runJxa } = {}) {
  const source = `
const Dia = Application(${quoteAppleScriptString(DIA_BUNDLE_ID)});
${diaTabLookupJxa(quoteAppleScriptString(tabId))}
const code = ${quoteAppleScriptString(javascript)};
const profileName = String(found.profile.name());
console.log(${JSON.stringify(PROFILE_MARKER)} + JSON.stringify(profileName));
let response;
scriptStep("execute");
try { response = { tabId: wanted, result: String(found.tab.execute({ javascript: code })) }; }
catch (error) { response = { error: String(error.message || error) }; }
JSON.stringify({ profileName, response });
`;
  const { profileName, response } = await run(source, `execute JavaScript in Dia tab ${tabId}`, "find_tab");
  // Capture identity before surfacing execution failures; no extra inventory read.
  setLogProfile(profileName);
  if (response.error !== undefined) throw new Error(`Unable to execute JavaScript in Dia tab ${tabId} through Dia scripting: ${response.error}`);
  return response;
}

// confirmedAbsent: whether Dia no longer lists the window, asked in the same script after a
// short settle for its closing animation. null when Dia never said: the close itself
// succeeded, so that never makes it look failed. Asked as membership of the listed ids,
// because Dia's windows do not answer AppleScript's "exists" (-1708).
export async function closeDiaWindow(windowId, { run = runJxa } = {}) {
  const source = `
const Dia = Application(${quoteAppleScriptString(DIA_BUNDLE_ID)});
const wanted = ${quoteAppleScriptString(String(windowId))};
Dia.windows.byId(wanted).close();
let confirmedAbsent = null;
for (let read = 0; read < 6 && confirmedAbsent !== true; read++) {
  if (read) delay(0.1);
  // A failed read says nothing, so the last answer stands.
  try { confirmedAbsent = !Dia.windows.id().map(String).includes(wanted); } catch (_) {}
}
JSON.stringify({ confirmedAbsent });
`;
  const result = await changesInventory(() => run(source, `close Dia window ${windowId}`, "close"));
  return { windowId, closed: true, confirmedAbsent: typeof result?.confirmedAbsent === "boolean" ? result.confirmedAbsent : null };
}

// Fallback window creation through Dia's dictionary. The CDP route is preferred
// because Chromium shows that window without activating it.
export async function makeDiaWindow() {
  const windowId = await changesInventory(() => runAppleScript(`tell application id "${DIA_BUNDLE_ID}"
  set w to make new window
  return id of w
end tell`, "create Dia window", "create_window"));
  return { windowId };
}

// Which app is in front. Native Dia calls (profile tab creation) occasionally bring Dia
// forward, so callers snapshot this first and restore it afterwards.
const LSAPPINFO = "/usr/bin/lsappinfo";
const LSAPPINFO_TIMEOUT_MS = 2_000;
const ASN_PATTERN = /^ASN:0x[0-9a-f]+-0x[0-9a-f]+:$/i;

// The focus guard's read. lsappinfo asks LaunchServices for the same front
// application NSWorkspace reports, without osascript, JXA or the AppKit bridge
// (~35 ms vs ~275 ms p50 locally, and the JXA start-up is what grows under load;
// #78 measurement). It needs two calls, so the info row must still carry
// "(in front)"; otherwise, or on any failure, the JXA read decides.
export async function frontmostApp({ execute = execFileDefault, jxa = jxaFrontmostApp } = {}) {
  throwIfCancelled();
  try {
    const options = { timeout: LSAPPINFO_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 64 * 1024 };
    const asn = String((await execute(LSAPPINFO, ["front"], options)).stdout).trim();
    if (ASN_PATTERN.test(asn)) {
      const app = parseLsappinfoFront((await execute(LSAPPINFO, ["info", "-only", "name", "-only", "bundleID", "-only", "pid", asn], options)).stdout);
      if (app) return { ...app, source: "lsappinfo" };
    }
  } catch (_) { throwIfCancelled(); }
  return { ...await jxa(), source: "jxa" };
}

export function parseLsappinfoFront(text) {
  if (typeof text !== "string") return null;
  const header = /^\s*(?:"(.*)"|\[ NULL \])\s+ASN:0x[0-9a-f]+-0x[0-9a-f]+:\s*\(in front\)/im.exec(text);
  const pid = Number(/^\s*pid = (\d+)\b/m.exec(text)?.[1]);
  if (!header || !Number.isSafeInteger(pid) || pid <= 0) return null;
  return { pid, bundleId: /^\s*bundleID="([^"]*)"/m.exec(text)?.[1] ?? "", name: header[1] ?? "" };
}

async function jxaFrontmostApp() {
  const source = String.raw`
ObjC.import("AppKit");
const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
JSON.stringify({ pid: Number(app.processIdentifier), bundleId: ObjC.unwrap(app.bundleIdentifier) || "", name: ObjC.unwrap(app.localizedName) || "" });
`;
  return runJxa(source, "read frontmost app", "read_frontmost_app");
}

export async function activateApp(pid) {
  const source = String.raw`
ObjC.import("AppKit");
const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${Number(pid)});
JSON.stringify({ activated: Boolean(app && !app.isNil() && app.activateWithOptions($.NSApplicationActivateIgnoringOtherApps)) });
`;
  return runJxa(source, `activate app ${pid}`, "activate");
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === "EPERM"; }
}

// Brings a running Dia forward through LaunchServices. macOS can ignore
// activateApp's NSRunningApplication request while another app holds focus, but
// honours open(1), which needs no Automation or Accessibility permission. open
// would also launch a Dia that has quit, without its debug port, so a dead pid is
// skipped. activateApp stays the fallback when open itself fails.
export const OPEN_ACTIVATE_TIMEOUT_MS = 2_000;
export async function activateDiaApp(pid, { execute = execFileAsync, fallback = activateApp, alive = isPidAlive, timeoutMs = OPEN_ACTIVATE_TIMEOUT_MS } = {}) {
  throwIfCancelled();
  if (!alive(pid)) return { activated: false, skipped: "not_running" };
  try {
    await withinCall(execute("/usr/bin/open", ["-b", DIA_BUNDLE_ID], { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 64 * 1024, signal: inventoryCall.getStore()?.signal }));
    return { activated: true, method: "open" };
  } catch (_) {
    throwIfCancelled();
    return await fallback(pid);
  }
}

export function isDiaApp(app) {
  return app?.bundleId === DIA_BUNDLE_ID;
}
