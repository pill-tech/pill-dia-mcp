import { cdpFailure } from './cdp-metadata.js';
import { diagnoseCdpFailure, applyCdpDiagnosis } from './cdp-diagnostics.js';
import { captureEvaluate, settledEvaluateExpression } from './evaluate-result.js';
import { randomUUID } from 'node:crypto';
import { frozenWakeError } from './wake-recovery.js';
import { DIALOG_GRACE_MS, HANDLE_DIALOG, answerDialog, answersDuringDialog, modalDialogError, onDialogOpened, openDialog, watchDialogs, whenDialogsEnd } from './page-dialogs.js';
import { currentOwner, ownerContext } from "./session-owner.js";
import { recordNavigationIntent } from "./navguard.js";
import { navigationMetadata, tabLookupError } from './error-metadata.js';
import { normalizeTabUrl as normalizeUrl } from "./tab-url.js";
import { heldMask, redactTargetAddress, redactText } from "./redact.js";
import { captureMasked, refusedInClosedTabs } from "./screenshot-redact.js";
export { normalizeTabUrl } from "./tab-url.js";
import { emit, observed, safeHost, safeFileExtension, recordDownloadNavigation, recordCdpCancel, logContext, setLogTarget, errorProps, errorTag, startEvaluatePhase, recordEvaluateResult } from "./toollog.js";
import { changesInventory, inventoryCall, markInventoryChanged, throwIfCancelled, withinCall } from "./inventory-context.js";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { access, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { URL, fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";

const execFileAsync = promisify(execFile);

// DIA_CDP_ENDPOINT wins; otherwise the loopback port from DIA_CDP_PORT (the same variable
// bin/dia-ensure-debug launches Dia with), default 9222.
export const CDP_PORT = (() => { const port = Number(process.env.DIA_CDP_PORT); return Number.isInteger(port) && port > 0 && port < 65536 ? port : 9222; })();
const DEFAULT_CDP_ENDPOINT = process.env.DIA_CDP_ENDPOINT || `http://127.0.0.1:${CDP_PORT}`;
export const CDP_ENDPOINT = DEFAULT_CDP_ENDPOINT;
const endpointPort = (() => { try { const url = new URL(DEFAULT_CDP_ENDPOINT); return Number(url.port) || (url.protocol === "https:" ? 443 : 80); } catch { return CDP_PORT; } })();
export const CDP_DOWN_HINT = "Dia isn't in debug mode; a Standard call or `pill-dia-mcp --ensure-debug` enables it.";
// Read-only tools never restart Dia: an unreachable endpoint becomes this error instead.
export function cdpDownError(cause) {
  return Object.assign(new Error(`Dia's debugging endpoint (${DEFAULT_CDP_ENDPOINT}) is not reachable. ${CDP_DOWN_HINT}`), { tag: "cdp_unreachable", cdpDown: true, cause });
}
const HTTP_TIMEOUT_MS = Number(process.env.DIA_CDP_HTTP_TIMEOUT_MS) || 5_000;
const SOCKET_OPEN_TIMEOUT_MS = Number(process.env.DIA_CDP_OPEN_TIMEOUT_MS) || 5_000;
const CALL_TIMEOUT_MS = Number(process.env.DIA_CDP_CALL_TIMEOUT_MS) || 30_000;

const pageSockets = new WeakMap();
const pendingCommands = new WeakMap();
const lastSuccess = new Map();
const retainedEvaluates = new Map();

// Most bridges never win a sweep or serve a tool. Keep the transport's Node
// networking modules out of those processes; synchronous loading preserves the
// socket factory contract and installs listeners before any open/error event.
const require = createRequire(import.meta.url);
export const socketTransport = { create: url => new (require("ws"))(url) };
const SOCKET_OPEN = 1, SOCKET_CLOSED = 3;
// A tool can load the transport while its native inventory read is in flight.
// Sweeps still load synchronously on first socket use without warming idle peers.
export const preloadSocketTransport = () => import("ws");

// Only connection-phase failures count as stale: the command was never sent, so a
// single retry with freshly resolved targets cannot run a side effect twice.
export function isStaleCdpError(error) {
  // A session closed on purpose (tab closed, MCP session ended, server exit) must
  // never be reopened by a retry. A refusal is final, whatever method or profile name it quotes,
  // and so is a dialog, whatever the page wrote in it.
  if (error?.tag === 'cdp_method_refused' || error?.tag === 'modal_dialog') return false;
  if (error?.scriptDispatched || error?.tag === 'evaluate_pending' || error?.tag === 'session_closed') return false;
  const text = String(error?.message || error);
  return /Unable to open|Timed out opening|socket closed before open|socket not open|ECONNREFUSED|ECONNRESET|fetch failed|has no WebSocket debugger URL|Unknown CDP page target/i.test(text);
}

// Only transport code that has not attempted send may prove a mutation absent.
// Connection-looking messages can also arrive after a command has run.
export class CdpCommandNotSentError extends Error {
  constructor(method, cause) {
    super(`CDP ${method} was not sent: ${cause.message}`, { cause });
    this.name = "CdpCommandNotSentError";
  }
}

export function withDeadline(promise, timeoutMs, label) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms; the call was abandoned. Re-run dia_profiles with detail "full" to refresh tab/target state.`)), timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

export async function withStaleRetry(fn) {
  throwIfCancelled();
  try {
    return await fn();
  } catch (error) {
    throwIfCancelled();
    if (!isStaleCdpError(error)) throw error;
    return observed("cdp", "cdp.reconnect", fn, { props: { reason: "stale_socket" } });
  }
}

function httpCallerSignal(options) {
  const signals = [options.signal, inventoryCall.getStore()?.signal].filter(Boolean);
  return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
}

async function fetchWithTimeoutRaw(url, options = {}, timeoutMs = HTTP_TIMEOUT_MS, consume = response => response) {
  const caller = options.signal;
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: caller ? AbortSignal.any([caller, timeout]) : timeout });
    return await consume(response);
  } catch (error) {
    if (caller?.aborted) throw caller.reason;
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new Error(`Timed out after ${timeoutMs}ms fetching ${url}`);
    }
    throw error;
  }
}

// A body cut short can hold half of a secret that redaction then no longer recognises (`user:pass` without its @), so it
// is redacted whole, then cut.
const errorBody = text => redactText(text).slice(0, 500);

async function fetchJsonRaw(url, options = {}, timeoutMs = HTTP_TIMEOUT_MS) {
  return fetchWithTimeoutRaw(url, options, timeoutMs, async response => {
    const text = await response.text();
    if (!response.ok) throw new Error(`CDP HTTP ${response.status} from ${url}: ${errorBody(text)}`);
    try { return JSON.parse(text); }
    // The parser's own message quotes a few characters of the body, cut anywhere.
    catch { throw new Error(`CDP returned invalid JSON from ${url} (${text.length} characters)`); }
  });
}

// What /json/version answered a diagnostic read. As above, the parser's own message stays out.
const versionJson = response => response.json().catch(error => {
  throw error?.name === "SyntaxError" ? new Error(`CDP returned invalid JSON from ${DEFAULT_CDP_ENDPOINT}/json/version`) : error;
});

function httpStep(url) {
  const path = new URL(url).pathname;
  return path === '/json/version' ? 'version_fetch' : path === '/json/list' ? 'target_list' : 'command';
}
async function observeHttp(url, timeoutMs, fn, { signal } = {}) {
  const step = httpStep(url);
  return observed('cdp', step === 'command' ? 'cdp.command' : `cdp.${step}`, async () => {
    try { return await fn(); }
    catch (cause) {
      // A caller may cancel with a timeout-shaped reason. Only this fetch's
      // own deadline describes CDP responsiveness.
      const cancelled = signal?.aborted && cause === signal.reason;
      // Classify before diagnosis: it annotates the shared abort reason in place.
      if (cancelled) recordCdpCancel(step, signal.reason);
      const error = !cancelled && ['TimeoutError', 'AbortError'].includes(cause?.name)
        ? new Error(`Timed out after ${timeoutMs}ms fetching ${url}`, { cause }) : cause;
      throw await diagnoseCdpFailure(error, step, url, timeoutMs, { cancelled });
    }
  });
}
export async function fetchWithTimeout(url, options = {}, timeoutMs = HTTP_TIMEOUT_MS, consume = response => response) {
  const signal = httpCallerSignal(options);
  return observeHttp(url, timeoutMs, () => fetchWithTimeoutRaw(url, { ...options, signal }, timeoutMs, consume), { signal });
}
export async function fetchJson(url, options = {}, timeoutMs = HTTP_TIMEOUT_MS) {
  const signal = httpCallerSignal(options);
  return observeHttp(url, timeoutMs, () => fetchJsonRaw(url, { ...options, signal }, timeoutMs), { signal });
}

// Auto-heal: if the CDP endpoint refuses connections (Dia launched without
// --remote-debugging-port, or not running), run bin/dia-ensure-debug once, which
// gracefully quits Dia (tabs restore) and relaunches it in debug mode, then retry.
const ENSURE_SCRIPT = process.env.DIA_ENSURE_SCRIPT || fileURLToPath(new URL("../bin/dia-ensure-debug", import.meta.url));
const AUTO_HEAL = process.env.DIA_AUTO_HEAL !== "0";
const HEAL_TIMEOUT_MS = Number(process.env.DIA_HEAL_TIMEOUT_MS) || 75_000;
const HEAL_COOLDOWN_MS = 60_000;
let healing = null;
// Two cooldowns: a failed relaunch of a running Dia (port_down) holds back every heal,
// while a failed launch of a closed Dia (not_running) holds back only more launches.
let lastHealFailedAt = 0, lastLaunchFailedAt = 0;

export function isCdpDownError(error) {
  if (error?.cdpDown) return true;
  if (error?.tag === 'modal_dialog') return false; // it quotes the page
  return /fetch failed|ECONNREFUSED|ECONNRESET/i.test(String(error?.message || error) + String(error?.cause?.code || ""));
}

export function healCdp(execute = execFileAsync, { reason = "port_down" } = {}) {
  if (healing) return healing;
  if (Date.now() - lastHealFailedAt < HEAL_COOLDOWN_MS || (reason === "not_running" && Date.now() - lastLaunchFailedAt < HEAL_COOLDOWN_MS)) {
    return Promise.reject(new Error("Dia CDP is unreachable and a relaunch in debug mode failed under a minute ago. Run `pill-dia-mcp --ensure-debug` or check ~/Library/Logs/pill-dia-mcp-debug.log."));
  }
  healing = observed("cdp", "cdp.heal", () => execute(ENSURE_SCRIPT, ["--mode", "heal"], { timeout: HEAL_TIMEOUT_MS, killSignal: "SIGKILL" }), { props: { reason } })
    .catch(error => {
      // Starting a closed Dia ahead of its first Apple Event (not_running) is
      // opportunistic: a slow cold start must still leave the next real heal free to run.
      if (reason === "not_running") lastLaunchFailedAt = Date.now(); else lastHealFailedAt = Date.now();
      const detail = String(error?.stderr || error?.message || error).trim().split("\n").slice(-2).join(" | ");
      throw new Error(`Dia CDP (${DEFAULT_CDP_ENDPOINT}) was unreachable and relaunching Dia in debug mode did not fix it: ${detail}`);
    })
    .finally(() => { healing = null; });
  return healing;
}

async function fetchCdpJson(path) {
  try {
    return await fetchJson(`${DEFAULT_CDP_ENDPOINT}${path}`);
  } catch (error) {
    if (isCdpDownError(error)) emit("cdp", "cdp.port_down", { ok: false, props: { port: endpointPort }, error: { tag: "cdp_unreachable" } });
    if (!AUTO_HEAL || inventoryCall.getStore()?.noAutoHeal || !isCdpDownError(error)) throw error;
    await healCdp();
    return observed("cdp", "cdp.reconnect", () => fetchJson(`${DEFAULT_CDP_ENDPOINT}${path}`), { props: { reason: "port_down" } });
  }
}

export async function getVersion() {
  return fetchCdpJson("/json/version");
}

export async function getTargets() {
  return fetchCdpJson("/json/list");
}

const downloadSubscriptions = new Map();
const DOWNLOAD_SETUP_TIMEOUT_MS = 1000;
const downloadOwnerKey = owner => `${owner.pid}:${owner.daemonStartedAt || ''}:${owner.sessionId || ''}`;

async function ensureDownloadSubscription(target) {
  const context = logContext.getStore();
  const attribution = context ? { write: context.write, callId: context.callId, tool: context.tool, profile: context.profile, sessionIds: context.sessionIds } : undefined;
  let entry = downloadSubscriptions.get(target.targetId);
  if (entry && entry.endpoint !== target.webSocketDebuggerUrl) entry.close();
  entry = downloadSubscriptions.get(target.targetId);
  if (entry) { entry.owners.set(downloadOwnerKey(currentOwner()), currentOwner()); entry.owner = currentOwner(); entry.context = attribution; return withinCall(entry.ready); }
  const downloads = new Map();
  entry = { owner: currentOwner(), owners: new Map([[downloadOwnerKey(currentOwner()), currentOwner()]]), endpoint: target.webSocketDebuggerUrl, context: attribution, close: () => {}, ready: null };
  downloadSubscriptions.set(target.targetId, entry);
  entry.ready = inventoryCall.run({ ...inventoryCall.getStore(), ...(currentOwner().sessionId ? { signal: undefined, noAutoHeal: true } : {}) }, async () => {
    let socket, dialogs;
    const finish = (guid, info, ok, tag) => {
      ownerContext.run(info.owner, () => logContext.run(info.context, () => emit('transfer', 'transfer.download', {
        kind: ok ? 'perf' : 'error', ok, durationMs: performance.now() - info.started,
        ids: { targetId: target.targetId }, props: { bytes: info.bytes, host: info.host },
        ...(!ok ? { error: { tag } } : {})
      })));
      downloads.delete(guid);
    };
    const onMessage = event => {
      dialogs.receive(event);
      try {
        const message = JSON.parse(event.data), params = message.params;
        if (message.method === 'Page.downloadWillBegin') {
          // Page events are scoped to this exact target, including redirects to
          // a different host. No global download policy or directory is changed.
          if (entry.navigation) {
            entry.navigation.downloadStarted = true;
            entry.navigation.fileExtension = safeFileExtension(params.suggestedFilename) || safeFileExtension(params.url);
            entry.navigation.notify?.();
          }
          if (downloads.size >= 1000) { const [guid, info] = downloads.entries().next().value; finish(guid, info, false, 'operation_failed'); }
          downloads.set(params.guid, { started: performance.now(), host: safeHost(params.url), bytes: 0, context: entry.navigation?.context || entry.context, owner: entry.navigation?.owner || entry.owner });
        } else if (message.method === 'Page.downloadProgress') {
          const info = downloads.get(params.guid); if (!info) return;
          if (Number.isFinite(params.receivedBytes)) info.bytes = params.receivedBytes;
          if (params.state === 'completed' || params.state === 'canceled') finish(params.guid, info, params.state === 'completed', 'operation_failed');
        }
      } catch { /* A telemetry event must never affect a browser command. */ }
    };
    const dispose = (tag = 'cdp_unreachable') => {
      try {
        if (downloadSubscriptions.get(target.targetId) === entry) downloadSubscriptions.delete(target.targetId);
        socket?.removeEventListener('message', onMessage);
        socket?.removeEventListener('close', onClose);
        socket?.removeEventListener('error', onClose);
        dialogs?.forget();
        for (const [guid, info] of downloads) finish(guid, info, false, tag);
        if (socket) closeSocket(socket);
      } catch { /* Shutdown and logging are best effort. */ }
    };
    const onClose = () => dispose();
    entry.close = () => dispose('operation_failed');
    try {
      // A dedicated Page session enables download events without changing download
      // policy, and remains subscribed after the command socket returns/closes.
      socket = await openSocket(target.webSocketDebuggerUrl, 'download events', DOWNLOAD_SETUP_TIMEOUT_MS);
      entry.socket = socket;
      pageSockets.set(socket, target);
      // Shutdown can race connection setup; never retain a late subscription.
      if (downloadSubscriptions.get(target.targetId) !== entry) { closeSocket(socket); return; }
      dialogs = watchDialogs(socket, target.targetId);
      socket.addEventListener('message', onMessage);
      socket.addEventListener('close', onClose);
      socket.addEventListener('error', onClose);
      await cdpCall(socket, 'Page.enable', {}, DOWNLOAD_SETUP_TIMEOUT_MS);
    } catch {
      dispose();
      // Unsupported Page events or a failed observer must not fail the tool.
    }
  });
  return withinCall(entry.ready);
}

// Process shutdown: every observer, retained evaluate and connection held for a dialog. Takes no argument, so it
// stays safe as a bare callback (node:test passes its context to after hooks). Settles
// once no page is left mid-drag (see leaveDrag), within 500 ms.
export function closeDownloadSubscriptions() {
  for (const entry of downloadSubscriptions.values()) entry.close();
  for (const entry of retainedEvaluates.values()) entry.close();
  closeCdpSessions(() => true);
  // Last, so that no session is left to restore overrides on. Chromium drops what these still had to run, and the
  // page uncovers its fields by itself.
  for (const socket of heldSockets) destroySocket(socket);
  heldSockets.clear();
  return Promise.all(leaving);
}

// HTTP session close: an observer outlives the session while a peer still uses it.
// Retained evaluates belong to no session, so only process shutdown ends them.
// The session's own dia_cdp sessions close with it, reverting their overrides.
export function releaseDownloadSubscriptions(owner) {
  for (const entry of downloadSubscriptions.values()) {
    entry.owners.delete(downloadOwnerKey(owner));
    if (!entry.owners.size) entry.close();
  }
  closeCdpSessions(entry => entry.ownerKey === downloadOwnerKey(owner));
  return Promise.all(leaving);
}

// Chromium keeps emulation and network overrides, injected scripts, granted
// permissions and DOM node ids only while the DevTools session that set them stays
// attached: closing that socket reverts them. dia_cdp sends these commands over one
// long-lived socket per (owner, tab), kept apart from the download observer, so a
// later dia_evaluate, dia_screenshot or dia_navigate sees them. It closes when the
// tab, the MCP session or the process ends, or when the socket itself drops.
const SESSION_DOMAINS = new Set(['Emulation', 'Network', 'Overlay', 'CSS', 'DOM', 'Accessibility', 'Animation', 'Audits', 'Log', 'Performance',
  'DeviceOrientation', 'WebAuthn']);
const SESSION_METHODS = new Set([
  'Page.enable', 'Page.disable',
  'Page.addScriptToEvaluateOnNewDocument', 'Page.removeScriptToEvaluateOnNewDocument', 'Page.setBypassCSP', 'Page.setLifecycleEventsEnabled',
  'Page.setDownloadBehavior', 'Page.setFontFamilies', 'Page.setFontSizes', 'Page.setWebLifecycleState', 'Page.setInterceptFileChooserDialog',
  'Browser.grantPermissions', 'Browser.setPermission', 'Browser.resetPermissions', 'Browser.setDownloadBehavior',
  'Security.setIgnoreCertificateErrors', 'Input.setIgnoreInputEvents',
  // A press, its moves and its release, or a touch sequence, is state of one session
  // (see sendMouseEvent). Key and text input is not, so it stays on transient sockets.
  'Input.dispatchMouseEvent', 'Input.dispatchDragEvent', 'Input.cancelDragging', 'Input.dispatchTouchEvent',
  'Runtime.addBinding', 'Runtime.removeBinding', 'Storage.overrideQuotaForOrigin'
]);
export function isSessionScopedCdpMethod(method) {
  if (typeof method !== 'string') return false;
  const dot = method.indexOf('.');
  return SESSION_METHODS.has(method) || (dot > 0 && SESSION_DOMAINS.has(method.slice(0, dot)));
}

// captureScreenshot reads emulation from the DevTools session it arrives on: on another
// connection it ignores this owner's device metrics and, with a clip, lays the page out
// without them. printToPDF and getLayoutMetrics see page-wide state; on the session they
// spare the page a detach (see trackVolatile). All borrow the owner's session when one is
// open and never open one, so they stay out of isSessionScopedCdpMethod.
const OWNER_SESSION_METHODS = new Set(['Page.captureScreenshot', 'Page.printToPDF', 'Page.getLayoutMetrics']);
export function usesOwnerCdpSession(method) {
  return OWNER_SESSION_METHODS.has(method);
}

const refusedCdpError = (method, message) => Object.assign(new Error(`dia_cdp refuses ${method}: ${message}`), { tag: 'cdp_method_refused', errorClass: 'cdp_method_refused' });

// dia_cdp answers one command at a time and never reads events. Request interception
// and certificate-error overrides pause the page until an event is answered, which
// would leave the tab stuck, so they are refused before any connection opens. So does
// Input.setInterceptDrags: Chromium reports the page's drag only as an event, and the page
// ignores all input until that drag is ended (cancelDragging does not end one it did not
// start). Input.emulateTouchFromMouseEvent sends the page mouse events that Chromium's own
// drag handling never sees, so a drag they start would become a macOS one (see sendMouseEvent).
// The Storage cookie commands have no form that is sure to stay in the tab's profile: without
// a browserContextId Chromium 159 runs them on its default (last used) profile, and a tab's
// connection rejects one. Target.* works on the whole browser, whichever tab it is sent to:
// it lists, opens, attaches to and closes tabs of every profile, past the window ownership
// checks of the dia_tab_* and dia_window_* tools. All of it is refused, future commands too.
// So is Tracing.*: a tab's trace holds the addresses and titles of other profiles' tabs, and
// Chromium runs one trace at a time, so it also blocks this server's own GPU capture.
// SystemInfo.* and most of the listed Memory.* commands read or change what every profile
// shares, Tethering.* and PWA.* what the whole Mac does. The two leak
// detection commands of Memory.* crash the tab itself.
// The rest show the page as it is, past what covers its card and password fields in a capture
// (see sendCapture): LayerTree.* draws a layer of the page into an image, for ids that are easy
// to guess, a screen recording is a video of it, Cast.* mirrors it to another screen, and
// HeadlessExperimental.* draws a frame of it. Page.getAnnotatedPageContent holds what was typed
// into its fields, as base64 that redact.js cannot read.
// Four more hold it as text, where redact.js cannot tell which text is a field's: DOMSnapshot.* gives
// each string as a number in a table, apart from the field it is of; Accessibility.* gives a field's text
// again in nodes below it, which can be asked for alone, and no node has its name or type attribute;
// DOM.getFlattenedDocument lists that text apart from the shadow root that tells it is a field's (redactValue
// cuts it from DOM.getDocument and DOM.describeNode, where it is inside); and Page.captureSnapshot breaks
// the lines of its MHTML anywhere, also within a value, iframes included.
// Accessibility.enable and disable return nothing, so they stay.
// And two give the ids of the nodes inside a field, whatever their params (see FIELD_PART_FLAGS for those that do with an
// option): a path can go through the root of a field, and the style updates are of every node, those inside included.
const PROFILE_COOKIE_METHODS = new Set(['Storage.getCookies', 'Storage.setCookies', 'Storage.clearCookies']);
const TARGET_HINTS = new Map([
  ['Target.createTarget', 'Chromium can open the new tab in the last used profile instead of the selected tab\'s, and newer versions reject browserContextId here. Use dia_tab_create or dia_window_create.'],
  ['Target.closeTarget', 'it can close a tab of any profile or window. Use dia_tab_close or dia_window_close.'],
  ['Target.activateTarget', 'it can activate a tab of any profile or window. Use dia_tab_activate or dia_tab_focus.'],
  ...['Target.getTargets', 'Target.getTargetInfo', 'Target.getBrowserContexts'].map(method => [method, 'it reads across every profile. Use dia_profiles, dia_windows or dia_page_state.'])
]);
const TARGET_HINT = 'Target.* commands act on the whole browser, across profiles, or need an event stream, so they are refused to keep profiles isolated and window ownership intact. Use dia_profiles, dia_windows, dia_page_state, or the dia_tab_* and dia_window_* tools.';
const TRACING_HINT = 'it records the whole browser, other profiles\' addresses and titles included, and blocks every other trace until it ends. To measure one page, use Performance.enable and Performance.getMetrics, or performance.* in dia_evaluate.';
const SYSTEM_INFO_HINT = 'it describes the browser and this Mac, not the selected tab. Use dia_profiles, dia_windows or dia_page_state.';
const TETHERING_HINT = 'it opens network ports on this Mac, outside the selected tab. Run a local server or tunnel outside Dia instead.';
const PWA_HINT = 'it installs, opens or removes web apps on this Mac, outside the selected tab. Open the app\'s address with dia_tab_create or dia_window_create instead.';
const PRESSURE_HINT = 'it applies to processes every profile shares. Use HeapProfiler.collectGarbage to free the selected page\'s memory.';
const LEAK_DETECTION_HINT = 'it crashes the tab. To look for leaks, use HeapProfiler.collectGarbage and then Memory.getDOMCounters.';
const REFUSED_MEMORY_HINTS = new Map([
  ['Memory.simulatePressureNotification', PRESSURE_HINT], ['Memory.setPressureNotificationsSuppressed', PRESSURE_HINT],
  ['Memory.prepareForLeakDetection', LEAK_DETECTION_HINT], ['Memory.getDOMCountersForLeakDetection', LEAK_DETECTION_HINT],
  ['Memory.getBrowserSamplingProfile', 'it profiles the browser process every profile shares. Use Memory.getAllTimeSamplingProfile for the selected page.']
]);
const PICTURE_HINT = 'its picture of the page would show card and password fields as they are. Use dia_screenshot, or Page.captureScreenshot or Page.printToPDF here, which cover them first.';
const PICTURE_DOMAINS = ['LayerTree.', 'Cast.', 'HeadlessExperimental.'], PICTURE_METHODS = new Set(['Page.startScreenRecording', 'Page.stopScreenRecording']);
const TEXT_HINT = 'its reply can hold what is in card and password fields, in a form it could not be reliably cut from. Use dia_evaluate to read only what you need, such as document.body.innerText, which leaves out what fields hold.';
const ACCESSIBILITY_SWITCHES = new Set(['Accessibility.enable', 'Accessibility.disable']);
const FIELD_TEXT_METHODS = new Set(['Page.captureSnapshot', 'DOM.getFlattenedDocument']);
const holdsFieldText = method => method.startsWith('DOMSnapshot.') || FIELD_TEXT_METHODS.has(method) || (method.startsWith('Accessibility.') && !ACCESSIBILITY_SWITCHES.has(method));
const FIELD_PART_HINTS = new Map([
  ['CSS.takeComputedStyleUpdates', 'Use CSS.getComputedStyleForNode for the style of a node.'],
  ['DOM.pushNodeByPathToFrontend', 'Use DOM.querySelector to find a node.']
]);
export function refusedCdpMethodError(method) {
  if (typeof method !== 'string') return null;
  const refused = message => refusedCdpError(method, message);
  if (method === 'Input.setInterceptDrags') return refused('there is no event stream to answer an intercepted drag, so the tab would ignore all input. To drag, send Input.dispatchMouseEvent mousePressed, mouseMoved and mouseReleased: the drag stays inside the page.');
  if (method === 'Input.emulateTouchFromMouseEvent') return refused('a drag it starts would become a macOS drag and block Dia. Use Input.dispatchTouchEvent for touch or Input.dispatchMouseEvent for the mouse.');
  if (PROFILE_COOKIE_METHODS.has(method)) return refused('on a tab Chromium rejects browserContextId for it and without one can use the cookies of its default profile instead. Use Network.getAllCookies, Network.setCookies, Network.setCookie, Network.deleteCookies or Network.clearBrowserCookies: they act on the tab\'s own profile.');
  if (method.startsWith('Target.')) return refused(TARGET_HINTS.get(method) || TARGET_HINT);
  if (method.startsWith('Browser.') && !ALLOWED_BROWSER_METHODS.has(method)) return refused(BROWSER_HINTS.get(method) || BROWSER_HINT);
  if (method.startsWith('Tracing.')) return refused(TRACING_HINT);
  if (method.startsWith('SystemInfo.')) return refused(SYSTEM_INFO_HINT);
  if (method.startsWith('Tethering.')) return refused(TETHERING_HINT);
  if (method.startsWith('PWA.')) return refused(PWA_HINT);
  if (PICTURE_DOMAINS.some(domain => method.startsWith(domain)) || PICTURE_METHODS.has(method)) return refused(PICTURE_HINT);
  if (method === 'Page.getAnnotatedPageContent') return refused('its reply is encoded, so what card and password fields hold could not be cut from it. Use dia_page_state to read the page.');
  if (holdsFieldText(method)) return refused(TEXT_HINT);
  if (FIELD_PART_HINTS.has(method)) return refused(`its reply can lead to what is in card and password fields, by the ids of the nodes inside them. ${FIELD_PART_HINTS.get(method)}`);
  if (REFUSED_MEMORY_HINTS.has(method)) return refused(REFUSED_MEMORY_HINTS.get(method));
  if (!method.startsWith('Fetch.') && method !== 'Network.setRequestInterception' && method !== 'Security.setOverrideCertificateErrors') return null;
  return refused('it sends one command and returns its reply, with no event stream to answer paused requests or certificate errors, so the tab would stall. To block requests use Network.setBlockedURLs, to add headers Network.setExtraHTTPHeaders, and to accept bad certificates Security.setIgnoreCertificateErrors.');
}

// Chromium numbers its streams 1, 2, 3, and any connection to the tab can read one by its number: also a PDF that turns
// out to show a field that was not covered, which is never handed on.
export function streamedPdfError(method, params) {
  if (method !== 'Page.printToPDF' || [undefined, 'ReturnAsBase64'].includes(params?.transferMode)) return null;
  return refusedCdpError(method, 'a PDF is only handed on once its card and password fields are known to have been covered, and a stream could be read before that. Leave transferMode out: the reply then holds the PDF as base64.');
}

// With these set, a command also gives the ids of the nodes inside a field, without the root that tells redact.js what they
// are, so the next command could read what was typed by one. A search with it even tells whether a text was typed.
const FIELD_PART_FLAGS = new Map([['DOM.getNodesForSubtreeByStyle', 'pierce'], ['DOM.getNodeForLocation', 'includeUserAgentShadowDOM'], ['DOM.performSearch', 'includeUserAgentShadowDOM']]);
export function fieldPartsError(method, params) {
  const flag = FIELD_PART_FLAGS.get(method);
  if (!flag || [undefined, false].includes(params?.[flag])) return null;
  return refusedCdpError(method, `with ${flag} its reply can lead to what is in card and password fields. Leave ${flag} out: the reply then holds the page's own nodes only.`);
}

// These act on a whole browser context (profile). Without browserContextId Chromium
// runs them on its default profile, whichever tab they were sent to, and it finds an id
// only among the contexts Target.getBrowserContexts lists: another regular Dia profile
// can be reached neither way. The other commands with that fallback are refused outright
// (see refusedCdpMethodError).
export const BROWSER_CONTEXT_SCOPED_METHODS = new Set(['Browser.grantPermissions', 'Browser.setPermission', 'Browser.resetPermissions',
  'Browser.setDownloadBehavior', 'Browser.cancelDownload']);
export function isBrowserContextScopedCdpMethod(method) {
  return BROWSER_CONTEXT_SCOPED_METHODS.has(method);
}

// These act on whichever window params.windowId names, of any profile. dia_cdp lets them
// name only the selected tab's own window (see mismatchedCdpWindowError).
export const BROWSER_WINDOW_SCOPED_METHODS = new Set(['Browser.getWindowBounds', 'Browser.setWindowBounds', 'Browser.setContentsSize']);
export function isBrowserWindowScopedCdpMethod(method) {
  return BROWSER_WINDOW_SCOPED_METHODS.has(method);
}

// The rest of Browser.* works on the whole browser from any tab: it closes or crashes Dia,
// drives its interface or reads its process-wide state. Only what can be held to the
// selected tab's profile, window or target is allowed, and the version, which is the same
// everywhere. Commands Chromium adds later are refused until they are listed here.
const ALLOWED_BROWSER_METHODS = new Set([...BROWSER_CONTEXT_SCOPED_METHODS, ...BROWSER_WINDOW_SCOPED_METHODS, 'Browser.getWindowForTarget', 'Browser.getVersion']);
const BROWSER_HINTS = new Map([
  ['Browser.close', 'it quits Dia, with the windows of every profile. Use dia_tab_close or dia_window_close.'],
  ['Browser.crash', 'it crashes Dia, with the windows of every profile. Use dia_tab_close or dia_window_close.'],
  ['Browser.crashGpuProcess', 'it crashes the GPU process every profile shares. Use dia_tab_close or dia_window_close to get rid of a page.'],
  ['Browser.setDockTile', 'it changes Dia\'s macOS Dock tile, which every profile shares.']
]);
const BROWSER_HINT = `dia_cdp allows only the Browser.* commands that stay in the selected tab's profile, window or target, to keep profiles isolated and prevent browser-wide side effects: ${[...ALLOWED_BROWSER_METHODS].join(', ')}.`;

const nonEmptyId = value => typeof value === 'string' && value.trim() ? value : null;

// A dia_cdp call may name only its own tab's browserContextId, whatever the method:
// any other id would act on a profile the caller did not select.
export function mismatchedCdpContextError(method, params, target, { profileName } = {}) {
  const requested = params?.browserContextId;
  if (requested === undefined) return null;
  if (typeof requested !== 'string' || !requested.trim()) return refusedCdpError(method, 'params.browserContextId must be a non-empty string. Leave it out to use the selected tab.');
  if (requested === nonEmptyId(target?.browserContextId)) return null;
  return refusedCdpError(method, `params.browserContextId does not match the profile of the selected tab (${profileName}).`);
}

// Nor may it name another tab: Browser.getWindowForTarget, for one, answers for a tab of
// any profile.
export function mismatchedCdpTargetError(method, params, target, { profileName } = {}) {
  const requested = params?.targetId;
  if (requested === undefined) return null;
  if (typeof requested !== 'string' || !requested.trim()) return refusedCdpError(method, 'params.targetId must be a non-empty string. Leave it out to use the selected tab.');
  if (requested === nonEmptyId(target?.targetId)) return null;
  return refusedCdpError(method, `params.targetId does not match the selected tab (${profileName}).`);
}

// Window ids are small integers that are easy to guess, so a window-scoped command must name
// the selected tab's own. The shape is checked before the tab's window is looked up.
export function invalidCdpWindowIdError(method, params) {
  if (!isBrowserWindowScopedCdpMethod(method) || Number.isSafeInteger(params?.windowId)) return null;
  return refusedCdpError(method, 'params.windowId must be the integer windowId of the selected tab (from Browser.getWindowForTarget).');
}

// ownWindow is the reply of Browser.getWindowForTarget for the selected tab, or its windowId.
export function mismatchedCdpWindowError(method, params, ownWindow, { profileName } = {}) {
  if (!isBrowserWindowScopedCdpMethod(method)) return null;
  const invalid = invalidCdpWindowIdError(method, params);
  if (invalid) return invalid;
  const ownWindowId = typeof ownWindow === 'number' ? ownWindow : ownWindow?.windowId;
  if (Number.isSafeInteger(ownWindowId) && params.windowId === ownWindowId) return null;
  return refusedCdpError(method, `params.windowId does not match the window of the selected tab (${profileName}).`);
}

// Dia's debugging endpoint lists and controls the tabs of every profile, and a page opened
// from it could read and use it. Chromium's own inspect page does the same with a click, for
// any port a person has added there. No tool may take a tab to either. URL() has already
// turned the other spellings of an IPv4 address (2130706433, 0x7f.1, 127.1) into the dotted one.
const LOOPBACK_HOST = /^(?:127(?:\.\d+){3}|0\.0\.0\.0|(?:.+\.)?localhost|\[::1?\]|\[::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0)\])$/;
const VIEW_SOURCE_DEPTH = 8; // Chromium shows a blank page from the second level on.
function hostAndPort(url) {
  const host = url.hostname.toLowerCase();
  let end = host.length;
  while (end > 0 && host.charCodeAt(end - 1) === 46) end--; // Trailing dots. /\.+$/ is quadratic on a host with many others.
  return { host: host.slice(0, end), port: Number(url.port) || (['https:', 'wss:'].includes(url.protocol) ? 443 : 80) };
}
export function refusedNavigationUrlError(url, { endpoint = DEFAULT_CDP_ENDPOINT, tool = 'dia_navigate' } = {}) {
  if (typeof url !== 'string') return null;
  // Never quotes the address: its path and query are the caller's.
  const refused = message => Object.assign(new Error(`${tool} refuses this address: ${message}`), { tag: 'cdp_method_refused', errorClass: 'cdp_method_refused' });
  // As URL parsers do: leading spaces and control characters, and any tab or newline, do not count.
  const trimmed = text => text.replace(/^[\0-\x20]+/, '');
  let address = trimmed(url.replace(/[\t\n\r]/g, ''));
  for (let depth = 0; /^view-source:/i.test(address); depth++) {
    if (depth === VIEW_SOURCE_DEPTH) return refused('it has too many view-source: prefixes.');
    address = trimmed(address.slice('view-source:'.length));
  }
  // Chromium reads the host of a chrome: address by the rules of http: ones, and drops the user
  // and the port, even an invalid one: chrome:inspect and chrome://x@%69nspect:99999 are the
  // inspect page too. URL() does neither, so it is given the host alone, as an http: one.
  const internal = address.match(/^(?:chrome|dia):[\\/]*([^\\/?#]*)/i)?.[1];
  let page, own;
  try { page = new URL(internal === undefined ? address : `http://${internal.slice(internal.lastIndexOf('@') + 1).split(':', 1)[0]}`); }
  catch { return null; } // Chromium loads no invalid URL either.
  const asked = hostAndPort(page);
  if (internal !== undefined) return asked.host === 'inspect' ? refused('it is the browser\'s inspect page, which lists and controls the tabs of every profile. Use dia_profiles, dia_windows or dia_page_state to read tabs.') : null;
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(page.protocol)) return null;
  try { own = new URL(endpoint); } catch { own = new URL(`http://127.0.0.1:${CDP_PORT}`); }
  const debug = hostAndPort(own);
  // Dia itself resolves the address, and bin/dia-ensure-debug starts it on loopback at
  // CDP_PORT, so loopback is refused there too when the endpoint is set to another address.
  if (!(asked.port === debug.port && asked.host === debug.host) && !(LOOPBACK_HOST.test(asked.host) && [debug.port, CDP_PORT].includes(asked.port))) return null;
  return refused('it is Dia\'s own debugging endpoint, which lists and controls the tabs of every profile. Use dia_profiles, dia_windows or dia_page_state to read tabs; other local ports are fine.');
}

// An address copied from a tool's reply has [redacted] where its secret was, or bullets where a number looked like a
// card's, and would open a broken page or send that text as the credential. For addresses a caller gives: a page's own may
// hold the text, so dia_tab_recreate does not ask.
const maskedWhat = mask => mask.includes('•') ? 'a number that looked like card details' : 'a secret';
export function redactedNavigationUrlError(url, { tool = 'dia_navigate' } = {}) {
  const mask = typeof url === 'string' ? heldMask(url) : null;
  if (!mask) return null;
  return Object.assign(new Error(`${tool} refuses this address: it holds ${mask}, which replaced ${maskedWhat(mask)} in an earlier reply, so it is not the real address. Use the original address, or act on the tab that already has it open by its tabId. If the address really holds that text, write ${mask.includes('•') ? 'each • as %E2%80%A2' : 'its brackets as %5B and %5D'}.`),
    { tag: 'cdp_method_refused', errorClass: 'cdp_method_refused' });
}

// The same for cookies: a reply hides the value of one named like a secret (`session_token`), and a number in any that
// looks like a card's, as 1 in 10 timestamps in milliseconds does (`_fbp`). Written back, it would replace the real one
// and could sign the person out.
export function redactedCookieError(method, params) {
  const cookies = method === 'Network.setCookie' ? [params] : method === 'Network.setCookies' && Array.isArray(params?.cookies) ? params.cookies : [];
  const mask = cookies.map(cookie => typeof cookie?.value === 'string' ? heldMask(cookie.value) : null).find(Boolean);
  if (!mask) return null;
  return refusedCdpError(method, `a cookie value holds ${mask}, which replaced ${maskedWhat(mask)} in an earlier reply, so it would overwrite the real cookie. Send only cookies whose real value you have; the others are still in the profile.`);
}

// The params to send for a command of the selected tab, given the reply of
// Target.getBrowserContexts, or a refusal when a context-scoped command cannot be
// proven to stay in that tab's profile. Never changes the caller's object.
export function resolveScopedCdpParams(method, params, target, contexts, { profileName } = {}) {
  const mismatch = mismatchedCdpContextError(method, params, target, { profileName }) || mismatchedCdpTargetError(method, params, target, { profileName });
  if (mismatch) throw mismatch;
  if (!isBrowserContextScopedCdpMethod(method)) return params;
  const contextId = nonEmptyId(target?.browserContextId);
  const listed = Array.isArray(contexts?.browserContextIds) && contexts.browserContextIds.includes(contextId);
  // Always named, the default profile too: the default can change before the command
  // arrives, or before its connection closes and resets what it set. Chromium then
  // refuses a named profile it no longer finds, but would run an unnamed one elsewhere.
  if (contextId && (listed || contextId === nonEmptyId(contexts?.defaultBrowserContextId))) return { ...params, browserContextId: contextId };
  throw refusedCdpError(method, `Chromium supports it only in its default profile or a context listed by Target.getBrowserContexts, and ${profileName} is not known to be either. Without browserContextId it would act on the default profile instead, so it is refused to keep profiles isolated.`);
}

const cdpSessions = new Map();
const cdpSessionKey = (owner, targetId) => `${downloadOwnerKey(owner)}\0${targetId}`;
// Closing a tab or an MCP session, or server exit, is explicit: a command that was
// waiting on that session must not reopen one. Evicting a dropped socket is not.
function closeCdpSessions(match, { explicit = true } = {}) {
  for (const entry of [...cdpSessions.values()]) if (match(entry)) entry.close({ explicit });
}

// Blink clears some emulation overrides on the whole page whenever any DevTools
// session detaches from it (InspectorEmulationAgent::disable), even one that never
// set them: the transient sockets dia_evaluate and others use. They are the emulated
// media type, the default background color, the OS text scale, ad highlighting (the
// overlay agent's disable()) and the navigator platform (disable() resets the user
// agent and navigator overrides). The session remembers the ones it set and sends them
// again after such a detach and before the next command that uses another socket.
// setEmulatedMedia replaces both the media type (missing means none) and the
// session's media features on every call, so a media type is re-sent together with
// the features of the same call; a call without one leaves nothing to restore,
// since Blink keeps the session's features through other sessions' detaches.
const VOLATILE_REAPPLY_TIMEOUT_MS = 2000;
const NAVIGATOR_PLATFORM_METHODS = ['Emulation.setUserAgentOverride', 'Network.setUserAgentOverride', 'Emulation.setNavigatorOverrides'];
function trackVolatile(entry, method, params) {
  const p = params || {};
  if (method === 'Emulation.setFocusEmulationEnabled') entry.focusEmulated = p.enabled === true; // see sendCapture
  else if (method === 'Emulation.setEmulatedMedia') {
    if (typeof p.media === 'string' && p.media !== '') {
      entry.volatile.set(method, { media: p.media, ...(Array.isArray(p.features) ? { features: structuredClone(p.features) } : {}) });
    } else entry.volatile.delete(method);
  } else if (method === 'Emulation.setDefaultBackgroundColorOverride') {
    if (p.color != null) entry.volatile.set(method, { color: structuredClone(p.color) }); else entry.volatile.delete(method);
  } else if (method === 'Emulation.setEmulatedOSTextScale') {
    if (p.scale != null) entry.volatile.set(method, { scale: p.scale }); else entry.volatile.delete(method);
  } else if (NAVIGATOR_PLATFORM_METHODS.includes(method)) {
    // All three set the same per-session navigator platform; the latest call wins.
    for (const other of NAVIGATOR_PLATFORM_METHODS) entry.volatile.delete(other);
    if (typeof p.platform === 'string' && p.platform !== '') entry.volatile.set(method, structuredClone(p));
  } else if (method === 'Overlay.setShowAdHighlights') {
    if (p.show === true) entry.volatile.set(method, { show: true }); else entry.volatile.delete(method);
  }
}

// While a caller's own command for an override is in flight, the tracked value is the one it
// replaces: a restore sent behind it would undo it. Callers count it from before the send
// until its reply is tracked.
const volatileGroup = method => NAVIGATOR_PLATFORM_METHODS.includes(method) ? 'navigator platform' : method;
function volatileChanging(entry, method) {
  const group = volatileGroup(method), { changing } = entry;
  changing.set(group, (changing.get(group) || 0) + 1);
  return () => { if (changing.get(group) > 1) changing.set(group, changing.get(group) - 1); else changing.delete(group); };
}

function reapplyVolatile(entry) {
  if (!entry?.volatileDirty || entry.closed || !entry.volatile.size) return Promise.resolve();
  if (entry.reapplying) return entry.reapplying;
  entry.volatileDirty = false;
  // Shared by concurrent callers and run outside any one caller's signal.
  entry.reapplying = inventoryCall.run({ ...inventoryCall.getStore(), signal: undefined }, async () => {
    try {
      // Snapshot the methods only: a newer override or a clear that lands while an
      // earlier one is restored must win over this pass.
      for (const method of [...entry.volatile.keys()]) {
        if (entry.closed || entry.socket?.readyState !== SOCKET_OPEN) return;
        if (!entry.volatile.has(method)) continue;
        // Skipped, not done: that command can still fail, so the next restore tries again.
        if (entry.changing.has(volatileGroup(method))) { entry.volatileDirty = true; continue; }
        const params = entry.volatile.get(method);
        // One override the page refuses must not keep the others from coming back.
        try { await cdpCall(entry.socket, method, params, VOLATILE_REAPPLY_TIMEOUT_MS, { closeOnAbort: false, diagnoseFailure: false }); }
        catch { /* Best effort: the remaining overrides are still restored. */ }
      }
    } catch { /* Best effort: a closed tab or session has nothing left to restore. */ }
    // Reset on the promise: a pass that sends nothing ends before it is stored above.
  }).finally(() => { entry.reapplying = null; });
  return entry.reapplying;
}

// Another socket on this page detached: every session holding volatile overrides
// on it is marked and restored in the background, after the current close settles.
// The mark stays set, so the next command over another socket restores them again
// in case Chromium processed the detach after that background pass.
function noteTargetDetach(targetId, { passes = 1 } = {}) {
  const marked = [];
  for (const entry of cdpSessions.values()) {
    if (entry.targetId !== targetId || entry.closed || !entry.volatile.size) continue;
    entry.volatileDirty = true;
    marked.push(entry);
  }
  if (!marked.length) return;
  queueMicrotask(() => {
    for (const entry of marked) {
      void (async () => {
        for (let pass = 0; pass < passes; pass++) {
          await reapplyVolatile(entry);
          if (!entry.closed && entry.volatile.size) entry.volatileDirty = true;
        }
      })();
    }
  });
}
// Overrides are not restored during a dialog, as the page would run that too early: it acts on
// a connection that came and went meanwhile only after every command it held back (measured on
// Chromium 161). The first pass can still count as held back, so a second follows its replies.
whenDialogsEnd(targetId => noteTargetDetach(targetId, { passes: 2 }));

// Before a command over another socket, or a capture over the session itself: restore
// the current owner's overrides on this tab if a socket detached since they were sent.
async function restoreVolatile(target) {
  const entry = cdpSessions.get(cdpSessionKey(currentOwner(), target.targetId));
  if (!entry || (!entry.volatileDirty && !entry.reapplying)) return;
  // A background pass in flight finishes first, so the two never interleave.
  if (entry.reapplying) await withinCall(entry.reapplying);
  await withinCall(reapplyVolatile(entry));
}

const PAGE_SOCKET_PATH = /\/devtools\/page\/([^/?#]+)/;
const sessionSockets = new WeakSet(), detachNoted = new WeakSet();
function pageSocketTargetId(socket) {
  if (sessionSockets.has(socket)) return null;
  const target = pageSockets.get(socket);
  if (target?.targetId) return target.targetId;
  const match = PAGE_SOCKET_PATH.exec(String(socket?.url || ''));
  return match ? decodeURIComponent(match[1]) : null;
}

// A recreated target, or a socket that dropped without its close event. A listing that
// omits the address proves neither.
const sessionReplaced = (entry, target) => Boolean((target.webSocketDebuggerUrl && entry.endpoint !== target.webSocketDebuggerUrl) ||
  (entry.socket && entry.socket.readyState !== SOCKET_OPEN));

function ensureCdpSession(target) {
  const owner = currentOwner(), key = cdpSessionKey(owner, target.targetId);
  let entry = cdpSessions.get(key);
  if (entry && sessionReplaced(entry, target)) entry.close();
  entry = cdpSessions.get(key);
  if (entry) return entry;
  let socket, dialogs;
  entry = { ownerKey: downloadOwnerKey(owner), targetId: target.targetId, endpoint: target.webSocketDebuggerUrl, socket: null, ready: null,
    closed: false, explicitlyClosed: false, volatile: new Map(), volatileDirty: false, reapplying: null, changing: new Map(),
    mouse: { down: false, moved: false, at: null, guard: null, queue: undefined } };
  const onClose = () => entry.close();
  entry.close = ({ explicit = false } = {}) => {
    if (entry.closed) return;
    entry.closed = true;
    entry.explicitlyClosed = explicit;
    entry.volatile.clear();
    if (cdpSessions.get(key) === entry) cdpSessions.delete(key);
    if (socket) {
      socket.removeEventListener('close', onClose); socket.removeEventListener('error', onClose);
      socket.removeEventListener('message', dialogs.receive);
      dialogs.forget();
      const drop = () => destroySocket(socket);
      const { down, moved, at, guard } = entry.mouse; // a guard still up may cover a drag the page has not ended
      if (((down && moved) || guard) && socket.readyState === SOCKET_OPEN) void leaveDrag(socket, at || guard?.at).then(drop);
      else drop();
    }
  };
  cdpSessions.set(key, entry);
  // Concurrent callers share one open. It runs outside the first caller's signal, so
  // that caller's cancellation cannot fail a peer waiting on the same session.
  entry.ready = inventoryCall.run({ ...inventoryCall.getStore(), signal: undefined }, async () => {
    if (!target.webSocketDebuggerUrl) throw await diagnoseCdpFailure(new Error(`Target ${target.targetId} has no WebSocket debugger URL`), "ws_open", DEFAULT_CDP_ENDPOINT);
    const opened = await openFreshSocket(target.webSocketDebuggerUrl, `target ${target.targetId}`);
    // The tab or session closed while connecting: never retain a late socket.
    if (entry.closed) {
      destroySocket(opened);
      const error = new CdpCommandNotSentError('session open', new Error('Target closed (session closed while connecting)'));
      throw entry.explicitlyClosed ? Object.assign(error, { tag: 'session_closed' }) : error;
    }
    socket = opened;
    sessionSockets.add(socket);
    pageSockets.set(socket, target);
    socket.addEventListener('close', onClose);
    socket.addEventListener('error', onClose);
    dialogs = watchDialogs(socket, target.targetId); // it hears of them once dia_cdp sends Page.enable
    socket.addEventListener('message', dialogs.receive);
    entry.socket = socket;
    return socket;
  });
  entry.ready.catch(() => entry.close());
  return entry;
}

// Closed on purpose while the command waited: no caller may retry it, not even as a
// failed connection.
function amendSessionError(entry, error) {
  if (entry.explicitlyClosed && (!error.tag || isStaleCdpError(error))) error.tag = 'session_closed';
  if (!error.errorClass) {
    const metadata = navigationMetadata(error);
    if (metadata.errorClass === 'target_closed') Object.assign(error, { ...metadata, step: 'tab_lookup' });
  }
  return error;
}

// Chromium keeps a drag that Input.dispatchMouseEvent starts inside the page only while the
// session that sent mousePressed is attached and has not sent mouseReleased (DragController
// in content/browser/devtools/protocol/input_handler.cc). Any other drag goes to macOS, whose
// modal drag loop waits for a real mouse button: it blocks Dia's main thread, and with it
// every Apple Event, until someone presses Escape. The page starts a drag over its own IPC,
// which can arrive after the reply to the move that caused it, so a release sent at once
// would let it through. Around such a release, and for a drag without a press on this
// session, setInterceptDrags catches the late drag and dragCancel ends it in the page.
// Chromium tells only the frame under the pointer that a drag ended. When that is another
// process than the frame it started in, the latter keeps ignoring all input, so every
// release after a move also ends the drag where it began. dragCancel is not free: Chromium
// tells every DevTools session on the page that its drag ended (DragEnded), another owner's
// included, and runs the hover hit test again at the press point. So two drags at once in
// different frames of one tab are not supported.
const DRAG_STEP_TIMEOUT_MS = 2000;
const dragCancel = at => ['Input.dispatchDragEvent', { type: 'dragCancel', ...at, data: { items: [], dragOperationsMask: 0 } }];

// A session closing mid-drag: a page left there ignores all input, the user's too, until
// it is reloaded. Chromium drops commands still unanswered when the socket goes.
const leaving = new Set();
function leaveDrag(socket, at) {
  const options = { closeOnAbort: false, diagnoseFailure: false, duringDialog: true };
  const left = inventoryCall.run({ ...inventoryCall.getStore(), signal: undefined }, () => Promise.allSettled([
    cdpCall(socket, 'Input.cancelDragging', {}, 500, options), cdpCall(socket, ...dragCancel(at), 500, options)])).finally(() => leaving.delete(left));
  leaving.add(left);
  return left;
}

async function sendMouseEvent(entry, socket, params, timeoutMs, send) {
  const { mouse } = entry, method = 'Input.dispatchMouseEvent';
  // In call order: a release must not overtake the reply to a move.
  const previous = mouse.queue, { tail, release } = queueBehind(previous);
  mouse.queue = tail;
  const step = (name, args) => send(name, args, DRAG_STEP_TIMEOUT_MS, { diagnoseFailure: false });
  // Replies and StartDragging share the frame's IPC channel, so once this answers, a drag
  // the page has started is known to the session. False when the page does not answer.
  const flush = () => gotReply(step('Runtime.evaluate', { expression: '0' }));
  try {
    if (previous) await withinCall(previous);
    // Before any of the steps around the event, which would be refused one by one.
    const dialog = openDialog(entry.targetId);
    if (dialog) throw modalDialogError(dialog, method, { sent: false });
    const held = (params?.button && params.button !== 'none') || params?.buttons > 0;
    if (params?.type === 'mousePressed') {
      const previousAt = mouse.at;
      mouse.at = { x: params.x, y: params.y }; // before the send: a press whose reply is lost may still have landed
      let result;
      try { result = await send(method, params, timeoutMs); }
      catch (error) {
        if (error?.cdpProtocolError === true) mouse.at = previousAt; // refused: it never landed
        else guardNewPress(mouse);
        throw error;
      }
      mouse.down = true;
      await mouse.guard?.release();
      guardNewPress(mouse); // still up, as Chromium did not confirm
      return result;
    }
    if (params?.type === 'mouseMoved') {
      if (mouse.down) mouse.moved = true;
      else if (held) await guardDrags(entry, socket, params, step);
      return await send(method, params, timeoutMs);
    }
    if (params?.type !== 'mouseReleased' || (mouse.down && !mouse.moved && !mouse.guard)) {
      const result = await send(method, params, timeoutMs);
      if (params?.type === 'mouseReleased') Object.assign(mouse, { down: false, at: null });
      return result;
    }
    if (mouse.down) await flush(); // so that the release drops what was dragged
    const guard = await guardDrags(entry, socket, params, step);
    const result = await send(method, params, timeoutMs);
    Object.assign(mouse, { down: false, moved: false });
    // A page that does not answer may still start its drag, or still be in it: stay guarded
    // until the next press. The button is up, so a caller that gives up now must not leave
    // the page half-way: these steps have their own timeouts and ignore its signal.
    await inventoryCall.run({ ...inventoryCall.getStore(), signal: undefined }, async () => {
      if (await flush() && await guard.endDrag()) await guard.release();
    });
    const { cancelled } = guard;
    guard.cancelled = false; // reported once: a guard still up may serve another release
    return cancelled ? { ...result, dragCancelled: true } : result;
  } catch (error) {
    // A dialog stopped a step before the event, so the event is what was not sent and is to be
    // repeated: the caller did not send the step, and dia_cdp refuses it.
    if (error?.tag === 'modal_dialog' && error.cdpMethod !== method) throw modalDialogError(error.dialog, method, { sent: false });
    // The release that opened a dialog did land: the button is up.
    if (params?.type === 'mouseReleased' && error?.tag === 'modal_dialog' && error.commandSent && error.cdpMethod === method) {
      Object.assign(mouse, { down: false, moved: false, at: mouse.guard ? mouse.at : null });
    }
    throw error;
  } finally { release(); }
}

// A guard still up from an earlier gesture guards this press's drag from here on: what it
// ended, and where, was the earlier one's.
function guardNewPress({ guard, at }) {
  if (guard) Object.assign(guard, { at, cancelled: false, ending: null });
}

// Whether Chromium replied to a step at all: a refusal is a reply, a timeout or a lost socket is not.
async function gotReply(step) {
  try { await step; return true; }
  catch (error) { throwIfCancelled(); return error?.cdpProtocolError === true; }
}

// One place in a queue: the tail settles once everything before it and this place did.
function queueBehind(previous) {
  let release;
  const turn = new Promise(resolve => { release = resolve; });
  return { tail: Promise.all([previous, turn]).then(() => {}), release };
}

async function guardDrags(entry, socket, { x, y }, step) {
  const { mouse } = entry;
  if (mouse.guard) return mouse.guard;
  // dragCancel is routed by position: the press is inside the frame that drags.
  const at = mouse.at || { x, y };
  // Resolves to whether the newest cancel was answered; an unanswered one is sent again next
  // time. A drag can also be caught after the caller gave up, so its signal never applies.
  const endDrag = () => {
    if (guard.ending) return guard.ending;
    const ending = inventoryCall.run({ ...inventoryCall.getStore(), signal: undefined }, () => gotReply(step(...dragCancel(guard.at)))).then(ok => {
      if (guard.ending !== ending) return guard.ending ?? false;
      if (!ok) guard.ending = null;
      return ok;
    });
    return guard.ending = ending;
  };
  const guard = { at, cancelled: false, ending: null, endDrag, release: async () => {
    await guard.ending;
    try { await step('Input.setInterceptDrags', { enabled: false }); } catch { return; } // still guarded
    socket.removeEventListener('message', onMessage);
    if (mouse.guard === guard) Object.assign(mouse, { guard: null, at: mouse.down ? mouse.at : null });
  } };
  const onMessage = event => {
    try { if (JSON.parse(event.data).method !== 'Input.dragIntercepted') return; } catch { return; }
    guard.cancelled = true;
    guard.ending = null; // a new drag, whatever was ended before
    void guard.endDrag();
  };
  socket.addEventListener('message', onMessage);
  mouse.guard = guard;
  try { await step('Input.setInterceptDrags', { enabled: true }); }
  catch (error) { socket.removeEventListener('message', onMessage); mouse.guard = null; throw error; }
  return guard;
}

async function callCdpSession(target, method, params, timeoutMs) {
  setLogTarget(target);
  for (let attempt = 0; ; attempt++) {
    const entry = ensureCdpSession(target);
    let socket, changed;
    try {
      socket = await withinCall(entry.ready);
      pageSockets.set(socket, target); // a timeout reports the page the tab shows now
      if (method.startsWith('Input.dispatch')) {
        // As on a transient socket: a click may start a download, or run under emulation.
        await ensureDownloadSubscription(target);
        await restoreVolatile(target);
      }
      // One aborted or expired command must not drop the session's other overrides.
      const send = (name, args, ms, options) => cdpCall(socket, name, args, ms, { closeOnAbort: false, ...options });
      changed = volatileChanging(entry, method);
      const result = method === 'Input.dispatchMouseEvent' ? await sendMouseEvent(entry, socket, params, timeoutMs, send) : await send(method, params, timeoutMs);
      if (!entry.closed) trackVolatile(entry, method, params);
      return result;
    } catch (error) {
      // The page runs a command that a dialog interrupted once the dialog ends, and the caller
      // is told not to repeat it. After a timeout nobody knows, so the old value stays tracked.
      if (error?.tag === 'modal_dialog' && error.commandSent && !entry.closed) trackVolatile(entry, method, params);
      throwIfCancelled();
      // A socket that dropped before the command went out never sent it: evict it and
      // retry once. A tab or MCP session closed on purpose meanwhile stays closed.
      if (error instanceof CdpCommandNotSentError && socket && socket.readyState !== SOCKET_OPEN && !entry.explicitlyClosed) {
        closeCdpSessions(candidate => candidate === entry, { explicit: false });
        if (attempt === 0) continue;
      }
      throw amendSessionError(entry, error);
    } finally { changed?.(); }
  }
}

// Runs one command on the session this owner already has on the tab, open or still
// connecting. Returns null, with nothing sent, when there is none or it dropped: its
// overrides went with it, so the caller's transient socket sees the same page.
async function callOwnerSession(target, method, params, timeoutMs, track) {
  const entry = cdpSessions.get(cdpSessionKey(currentOwner(), target.targetId));
  if (!entry || entry.closed) return null;
  if (sessionReplaced(entry, target)) { entry.close(); return null; }
  setLogTarget(target);
  let socket;
  try {
    socket = await withinCall(entry.ready);
    pageSockets.set(socket, target);
    await restoreVolatile(target);
    if (entry.closed) {
      if (!entry.explicitlyClosed) return null;
      throw new CdpCommandNotSentError(method, new Error('Target closed (session closed before the command)'));
    }
    // One aborted or expired capture must not drop the session's overrides.
    return { result: CAPTURE_METHODS.has(method) ? await sendCapture(socket, target, method, params, timeoutMs, track, entry)
      : await cdpCall(socket, method, params, timeoutMs, { closeOnAbort: false, track }) };
  } catch (error) {
    throwIfCancelled();
    if (error instanceof CdpCommandNotSentError && socket?.readyState !== SOCKET_OPEN && !entry.explicitlyClosed) {
      entry.close();
      return null;
    }
    throw amendSessionError(entry, error);
  }
}

async function writeEvaluateResult(socket, capture, reply, { duringDialog = false } = {}) {
  if (!capture?.available) return;
  try {
    await cdpCall(socket, 'Runtime.evaluate', { expression: settledEvaluateExpression(capture.callId, reply), awaitPromise: false, returnByValue: true }, 2000, { diagnoseFailure: false, duringDialog });
  } catch { /* Retention failure must not change the original CDP result. */ }
}

function retainEvaluate(socket, id, capture) {
  // Only native CDP awaits the result, so retention adds no promise hooks.
  while (retainedEvaluates.size >= 20) retainedEvaluates.values().next().value.close();
  let timer;
  const close = () => {
    clearTimeout(timer);
    socket.removeEventListener('message', receive);
    socket.removeEventListener('close', close);
    socket.removeEventListener('error', close);
    retainedEvaluates.delete(socket);
    pooledSockets.delete(socket);
    destroySocket(socket);
  };
  const receive = event => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.id !== id) return;
    socket.removeEventListener('message', receive);
    // Another dialog may have opened as the script ended. The page then holds the write and
    // runs it once that one is answered, even if this socket has closed by then.
    void writeEvaluateResult(socket, capture, message.error ? { error: true } : message.result, { duringDialog: true }).finally(close);
  };
  retainedEvaluates.set(socket, { close });
  socket.addEventListener('message', receive);
  socket.addEventListener('close', close);
  socket.addEventListener('error', close);
  timer = setTimeout(close, 10 * 60_000);
  timer.unref?.();
}

async function openFreshSocket(url, label, timeoutMs = SOCKET_OPEN_TIMEOUT_MS, { diagnoseFailure = true } = {}) {
  return observed("cdp", "cdp.connect", async () => {
    throwIfCancelled();
    const signal = inventoryCall.getStore()?.signal;
    let socket;
    try {
      if (!url) throw new Error(`${label} has no WebSocket debugger URL`);
      socket = socketTransport.create(url);
      await new Promise((resolve, reject) => {
        const done = (fn, value) => {
          clearTimeout(timeout);
          signal?.removeEventListener("abort", onAbort);
          socket.removeEventListener("open", onOpen);
          socket.removeEventListener("error", onError);
          socket.removeEventListener("close", onClose);
          fn(value);
        };
        const onOpen = () => done(resolve);
        const onError = (event) => done(reject, new Error(`Unable to open ${label}${event?.error?.message ? `: ${event.error.message}` : ""}`, { cause: event?.error }));
        const onClose = () => done(reject, new Error(`Unable to open ${label}: socket closed before open`));
        const onAbort = () => done(reject, signal.reason);
        const timeout = setTimeout(() => done(reject, new Error(`Timed out opening ${label} after ${timeoutMs}ms`)), timeoutMs);
        socket.addEventListener("open", onOpen);
        socket.addEventListener("error", onError);
        socket.addEventListener("close", onClose);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    } catch (error) {
      if (socket) closeSocket(socket);
      if (signal?.aborted && error === signal.reason) throw error;
      if (!diagnoseFailure) { error.cdpStep ||= 'ws_open'; error.cdpFailure ||= cdpFailure(error); throw error; }
      throw await diagnoseCdpFailure(error, "ws_open", url, timeoutMs);
    }
    return socket;
  });
}

async function openBrowserSocket() {
  const version = await getVersion();
  if (!version.webSocketDebuggerUrl) {
    throw await diagnoseCdpFailure(new Error("Dia CDP endpoint did not provide a browser WebSocket URL"), "ws_open", DEFAULT_CDP_ENDPOINT);
  }
  return openSocket(version.webSocketDebuggerUrl, "Dia CDP WebSocket");
}

// A command given up on still runs in Chromium until its late reply or the socket's end.
function whenAnswered(socket, id, answered) {
  const stop = () => {
    socket.removeEventListener('message', receive);
    socket.removeEventListener('close', stop);
    socket.removeEventListener('error', stop);
    answered();
  };
  const receive = event => { try { if (JSON.parse(event.data).id === id) stop(); } catch { /* Not a reply. */ } };
  socket.addEventListener('message', receive);
  socket.addEventListener('close', stop);
  socket.addEventListener('error', stop);
}

export async function cdpCall(socket, method, params = {}, timeoutMs = CALL_TIMEOUT_MS, { closeOnAbort = true, diagnoseFailure = true, duringDialog = false, leftToDialog = false, evaluateCapture, track, sessionId } = {}) {
  const signal = inventoryCall.getStore()?.signal;
  if (signal?.aborted) { if (closeOnAbort) await closeSocket(socket); throw signal.reason; }
  const id = (cdpCall.nextId = (cdpCall.nextId || 0) + 1);
  const target = pageSockets.get(socket);
  let scriptDispatched = false, answered = () => {};
  if (track) track.answered = new Promise(resolve => { answered = resolve; });
  pendingCommands.set(socket, (pendingCommands.get(socket) || 0) + 1);
  return new Promise((resolve, reject) => {
    let settled = false, dialogTimer, stopDialogs = () => {};
    const finish = (fn, value, { unanswered = false } = {}) => {
      if (settled) return;
      settled = true;
      if (track && unanswered) whenAnswered(socket, id, answered); else answered();
      pendingCommands.set(socket, pendingCommands.get(socket) - 1);
      clearTimeout(timeout);
      clearTimeout(dialogTimer);
      stopDialogs();
      signal?.removeEventListener("abort", onAbort);
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("close", onClose);
      socket.removeEventListener("error", onError);
      fn(value);
    };
    const timeout = setTimeout(() => {
      const error = Object.assign(new Error(`Timed out after ${timeoutMs}ms waiting for CDP ${method}`), { cdpMethod: method, timeoutMs,
        ...(method === 'Runtime.evaluate' ? { scriptDispatched, evaluateCapture, awaitPromise: params.awaitPromise === true } : {}) });
      if (scriptDispatched && evaluateCapture?.available && params.awaitPromise) retainEvaluate(socket, id, evaluateCapture);
      // Detach the expired command before probing; a late reply must not turn an
      // ambiguous mutation into a success or cause the command to be replayed.
      finish(value => {
        if (target && diagnoseFailure) void diagnoseCdpFailure(value, 'command', socket.url || DEFAULT_CDP_ENDPOINT, timeoutMs, { classify: false })
          .then(error => classifyPageTimeout(target, error)).then(reject, reject);
        else reject(value);
      }, error, { unanswered: true });
    }, timeoutMs);
    const onClose = () => finish(reject, new Error(`CDP ${method}: Target closed (socket closed before a response)`));
    const onError = (event) => finish(reject, new Error(`CDP ${method}: Target closed (socket error${event?.error?.message ? `: ${event.error.message}` : ""})`));
    const onAbort = () => {
      finish(reject, signal.reason, { unanswered: true });
      if (closeOnAbort) void closeSocket(socket);
    };
    const onMessage = (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch (_) { return; }
      if (message.id !== id) return;
      if (message.error) finish(reject, Object.assign(new Error(`CDP ${method}: ${message.error.message || JSON.stringify(message.error)}`), { cdpProtocolError: true }));
      else {
        if (target) {
          lastSuccess.delete(target.targetId);
          lastSuccess.set(target.targetId, Date.now());
          if (lastSuccess.size > 1000) lastSuccess.delete(lastSuccess.keys().next().value);
        }
        finish(resolve, message.result);
      }
    };
    socket.addEventListener("message", onMessage);
    socket.addEventListener("close", onClose);
    socket.addEventListener("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (socket.readyState !== SOCKET_OPEN) {
      finish(reject, new CdpCommandNotSentError(method, new Error("Target closed (socket not open)")));
      return;
    }
    if (target && !duringDialog && !answersDuringDialog(method)) {
      // Chromium would keep the command and run it once the dialog is answered, long after
      // the caller was told that it failed. duringDialog is for this server's own clean-up,
      // which no caller was told of and which is still wanted then.
      // leftToDialog is for such clean-up that others wait behind: it is sent all the same,
      // but its reply is waited for no longer than any other command's.
      const dialog = openDialog(target.targetId);
      if (dialog && !leftToDialog) { finish(reject, modalDialogError(dialog, method, { sent: false })); return; }
      const giveUpSoon = () => {
        clearTimeout(dialogTimer);
        dialogTimer = setTimeout(() => {
          const dialog = openDialog(target.targetId);
          if (!dialog) return; // answered meanwhile
          const error = modalDialogError(dialog, method, { sent: true });
          if (method === 'Runtime.evaluate') {
            error.scriptDispatched = true;
            if (evaluateCapture?.available && params.awaitPromise) {
              retainEvaluate(socket, id, evaluateCapture);
              error.message += ` Then read its late result: globalThis.__diaEval?.[${JSON.stringify(evaluateCapture.callId)}]`;
            } else error.message += ' Its late result is not kept; read the page to see what it did.';
          }
          finish(reject, error, { unanswered: true });
        }, DIALOG_GRACE_MS);
      };
      stopDialogs = onDialogOpened(target.targetId, giveUpSoon);
      if (dialog) giveUpSoon();
    }
    let message;
    try { message = JSON.stringify({ id, method, params, sessionId }); }
    catch (error) { finish(reject, new CdpCommandNotSentError(method, error)); return; }
    try {
      socket.send(message);
      if (method === 'Runtime.evaluate') scriptDispatched = true;
    } catch (error) {
      finish(reject, error);
    }
  }).catch(async error => {
    // The tool's cancellation owns cleanup and its error identity. Diagnostic
    // probes here would delay transport teardown behind that shared deadline.
    if (!diagnoseFailure || signal?.aborted && error === signal.reason) throw error;
    await diagnoseCdpFailure(error, 'command', socket.url || DEFAULT_CDP_ENDPOINT, timeoutMs);
    if (!target || error.cdpFailure !== 'timeout') emit('cdp', 'cdp.command', { ok: false,
      props: { ...errorProps(error), cdpMethod: method }, error });
    throw error;
  });
}

const idleSockets = new Map(), pooledSockets = new WeakMap();
export async function openSocket(url, label, timeoutMs = SOCKET_OPEN_TIMEOUT_MS, options = {}) {
  if (!currentOwner().sessionId || label === 'download events') return openFreshSocket(url, label, timeoutMs, options);
  let socket;
  for (const [candidate, entry] of idleSockets) if (entry.url === url) {
    idleSockets.delete(candidate); clearTimeout(entry.timer);
    if (candidate.readyState === 1) { socket = candidate; break; }
    destroySocket(candidate);
  }
  socket ||= await openFreshSocket(url, label, timeoutMs, options);
  pooledSockets.set(socket, { url, borrowed: true });
  return socket;
}
function closeSocket(socket) {
  const pooled = pooledSockets.get(socket);
  if (!pooled) return destroySocket(socket);
  if (!pooled.borrowed) return;
  pooled.borrowed = false;
  // A cancelled call destroys its exclusive lease; it never interrupts a peer.
  // A sibling branch can fail before its CDP command settles. Destroy that
  // lease now so its cancellation listener can never reach a later borrower.
  if (socket.readyState !== 1 || pendingCommands.get(socket) > 0 || inventoryCall.getStore()?.signal?.aborted) { pooledSockets.delete(socket); return destroySocket(socket); }
  const timer = setTimeout(() => { idleSockets.delete(socket); pooledSockets.delete(socket); destroySocket(socket); }, 30_000);
  timer.unref(); idleSockets.set(socket, { url: pooled.url, timer });
  while (idleSockets.size > 8) {
    const [oldest, entry] = idleSockets.entries().next().value;
    clearTimeout(entry.timer); idleSockets.delete(oldest); pooledSockets.delete(oldest); destroySocket(oldest);
  }
}
function destroySocket(socket) {
  // Any other socket leaving a page detaches a DevTools session there (see noteTargetDetach).
  if (!detachNoted.has(socket)) {
    const targetId = pageSocketTargetId(socket);
    if (targetId) { detachNoted.add(socket); noteTargetDetach(targetId); }
  }
  if (socket.readyState === SOCKET_CLOSED) return;
  // CDP sockets are disposable. A graceful close can wait forever for a stuck
  // browser's handshake; terminate destroys the transport, including during open.
  const ignoreError = () => {};
  const closed = () => {
    socket.removeEventListener("error", ignoreError);
    socket.removeEventListener("close", closed);
  };
  socket.addEventListener("error", ignoreError);
  socket.addEventListener("close", closed, { once: true });
  try { socket.terminate(); }
  catch { closed(); }
}

export async function getBrowserContexts() {
  const socket = await openBrowserSocket();
  try {
    return await cdpCall(socket, "Target.getBrowserContexts");
  } finally {
    await closeSocket(socket);
  }
}

// Sampling must never trigger browser recovery. One shared deadline includes
// HTTP body consumption, socket setup and the optional browser command.
export async function getSystemProcessInfo({ signal } = {}) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('Process info deadline')), 3000);
  let socket;
  try {
    return await inventoryCall.run({ ...inventoryCall.getStore(), signal: controller.signal, noAutoHeal: true }, async () => {
      const version = await observeHttp(`${DEFAULT_CDP_ENDPOINT}/json/version`, 3000, async () => {
        const response = await fetch(`${DEFAULT_CDP_ENDPOINT}/json/version`, { signal: controller.signal });
        if (!response.ok) throw new Error('Process info unavailable');
        return await versionJson(response);
      }, { signal });
      throwIfCancelled();
      socket = await openSocket(version.webSocketDebuggerUrl, 'Dia process info', 3000);
      return await cdpCall(socket, 'SystemInfo.getProcessInfo', {}, 3000);
    });
  } finally {
    clearTimeout(timer); signal?.removeEventListener('abort', abort);
    if (socket) await closeSocket(socket);
  }
}

// Diagnostic callers get only a browser socket and cannot invoke recovery.
export async function withBrowserDiagnostics(operation, { signal, step = (_name, run) => run() } = {}) {
  return inventoryCall.run({ ...inventoryCall.getStore(), signal, noAutoHeal: true }, async () => {
    const socket = await step('browser.connect', async () => {
      throwIfCancelled();
      const deadline = AbortSignal.timeout(2000);
      const fetchSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const version = await observeHttp(`${DEFAULT_CDP_ENDPOINT}/json/version`, 2000, async () => {
        const response = await fetch(`${DEFAULT_CDP_ENDPOINT}/json/version`, { signal: fetchSignal });
        if (!response.ok) throw new Error('Browser diagnostics unavailable');
        return await versionJson(response);
      }, { signal });
      if (!/\/devtools\/browser\//.test(version.webSocketDebuggerUrl || '')) throw new Error('Browser socket unavailable');
      return openSocket(version.webSocketDebuggerUrl, 'Dia browser diagnostics', 2000);
    }, { retry: true });
    const allowed = new Set(['Target.getTargets', 'SystemInfo.getProcessInfo', 'Browser.getWindowForTarget', 'Tracing.start', 'Tracing.end', 'IO.read', 'IO.close']);
    try {
      return await operation({
        call(method, params = {}) {
          if (!allowed.has(method)) throw new Error('Non-diagnostic CDP method');
          return cdpCall(socket, method, params, 2000, { closeOnAbort: false, diagnoseFailure: false });
        },
        onMessage(listener) {
          const receive = event => { try { listener(JSON.parse(event.data)); } catch { /* Ignore unrelated malformed events. */ } };
          socket.addEventListener('message', receive);
          return () => socket.removeEventListener('message', receive);
        },
        // Keep cancellation cleanup on the same browser connection, with the
        // caller's remaining finalization budget rather than a fresh deadline.
        cleanup(method, params = {}, timeoutMs = 500) {
          if (!['Tracing.end', 'IO.close'].includes(method)) throw new Error('Non-cleanup CDP method');
          return inventoryCall.run({ ...inventoryCall.getStore(), signal: undefined }, () => cdpCall(socket, method, params, Math.max(1, Math.min(500, timeoutMs)), { diagnoseFailure: false }));
        }
      });
    } finally { closeSocket(socket); }
  });
}

export async function getWindowForTarget(targetId) {
  const socket = await openBrowserSocket();
  try { return await cdpCall(socket, "Browser.getWindowForTarget", { targetId }); }
  finally { await closeSocket(socket); }
}

export async function getBrowserTargets() {
  const forgetClosed = refusedInClosedTabs();
  const socket = await openBrowserSocket();
  try {
    const [result, listedTargets] = await Promise.all([
      cdpCall(socket, "Target.getTargets"),
      getTargets()
    ]);
    if (result.targetInfos?.length) forgetClosed(result.targetInfos.map(({ targetId }) => targetId));
    const listedById = new Map(listedTargets.map(target => [target.id, target]));
    // Take only the socket URL from /json/list: its rows also carry faviconUrl,
    // often a data: URI of tens of kilobytes.
    return (result.targetInfos || []).map(target => ({
      ...target,
      targetId: target.targetId,
      webSocketDebuggerUrl: listedById.get(target.targetId)?.webSocketDebuggerUrl
    }));
  } finally {
    await closeSocket(socket);
  }
}

// Observe short-lived replacement/crashed targets that polling can never see.
// The browser subscription lives only for this one creation attempt.
export async function observeWindowTargets({ beforeTargetIds = [] } = {}) {
  const socket = await openBrowserSocket();
  const events = [], known = new Map();
  const before = new Set(beforeTargetIds);
  const receive = message => {
    let event;
    try { event = JSON.parse(message.data); } catch { return; }
    const kind = { 'Target.targetCreated': 'created', 'Target.targetDestroyed': 'destroyed', 'Target.targetInfoChanged': 'changed', 'Target.targetCrashed': 'crashed' }[event.method];
    if (!kind) return;
    const info = event.params?.targetInfo || known.get(event.params?.targetId) || { targetId: event.params?.targetId };
    const { targetId, url, browserContextId, openerId, type } = info;
    if (typeof targetId !== 'string') return;
    known.set(targetId, { targetId, url, browserContextId, openerId, type });
    if (kind === 'created' && before.has(targetId)) return;
    if (events.length < 128) events.push({ event: kind, targetId, url, browserContextId, openerId, type });
  };
  const stop = () => { socket.removeEventListener('message', receive); closeSocket(socket); };
  socket.addEventListener('message', receive);
  try { await cdpCall(socket, 'Target.setDiscoverTargets', { discover: true }, 2000); }
  catch (error) { stop(); throw error; }
  return { events, stop };
}

export function resolveProfileContexts(inventory, targetInfos, bindings = new Map(), memory = {}) {
  const pages = targetInfos.filter(target => target.type === "page");
  const rows = inventory.flatMap(window => window.profiles.map(profile => ({ windowId: window.id, ...profile })));
  const owners = new Map();
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.name)) groups.set(row.name, { urls: new Set(), bound: new Set(), evidence: new Map() });
    const group = groups.get(row.name);
    for (const tab of row.tabs) {
      const binding = bindings.get(tab.id);
      const target = binding?.profileName === row.name && pages.find(t => t.targetId === binding.targetId && (t.browserContextId || "default") === binding.browserContextId);
      if (target) group.bound.add(target.browserContextId || "default");
      // Blank/new tabs, titles and URL prefixes cannot establish profile identity.
      if (!/^(https?|file):/.test(tab.url || "")) continue;
      const url = normalizeUrl(tab.url);
      group.urls.add(url);
      if (!owners.has(url)) owners.set(url, new Set());
      owners.get(url).add(row.name);
    }
  }
  const contextUrls = new Map();
  for (const page of pages) {
    const url = normalizeUrl(page.url);
    if (!contextUrls.has(url)) contextUrls.set(url, new Set());
    contextUrls.get(url).add(page.browserContextId || "default");
  }
  for (const group of groups.values()) {
    for (const url of group.urls) {
      const contexts = contextUrls.get(url);
      // A URL must belong to just one native profile AND one live context.
      if (owners.get(url).size !== 1 || contexts?.size !== 1) continue;
      const [context] = contexts;
      group.evidence.set(context, (group.evidence.get(context) || 0) + 1);
    }
    const candidates = group.bound.size ? group.bound : new Set(group.evidence.keys());
    group.context = candidates.size === 1 ? [...candidates][0] : null;
  }
  // Do not make independent guesses that assign the same context to two profiles.
  const claims = new Map();
  for (const group of groups.values()) {
    if (!group.context) continue;
    if (!claims.has(group.context)) claims.set(group.context, []);
    claims.get(group.context).push(group);
  }
  for (const claimants of claims.values()) {
    if (claimants.length < 2) continue;
    const bound = claimants.filter(group => group.bound.size === 1);
    for (const group of claimants) {
      if (bound.length !== 1 || group !== bound[0]) group.context = null;
    }
  }
  // Memory cannot settle conflicting live evidence, or steal a context from it.
  const liveContexts = new Set(pages.map(page => page.browserContextId || "default"));
  const reserved = new Set([...groups.values()].flatMap(group => [...group.bound, ...group.evidence.keys()]));
  const rememberedClaims = new Map();
  for (const [name, group] of groups) {
    if (group.bound.size || group.evidence.size) continue;
    const context = Object.hasOwn(memory, name) ? memory[name]?.browserContextId : null;
    if (typeof context !== "string" || !liveContexts.has(context) || reserved.has(context)) continue;
    if (!rememberedClaims.has(context)) rememberedClaims.set(context, []);
    rememberedClaims.get(context).push(group);
  }
  for (const [context, claimants] of rememberedClaims) {
    if (claimants.length !== 1) continue;
    claimants[0].context = context;
    claimants[0].remembered = true;
  }
  return rows.map(row => {
    const group = groups.get(row.name);
    return {
      windowId: row.windowId, profile: row.name, index: row.index, tabCount: row.tabs.length,
      browserContextId: group.context,
      mappingStatus: group.context ? "mapped" : "unresolved",
      mappingSource: group.context ? (group.remembered ? "remembered" : group.bound.size ? "created_tab_binding" : "exclusive_url") : null,
      evidence: Object.fromEntries(group.evidence),
      tabs: row.tabs.map(tab => ({ ...tab, targetMatches: pages.filter(target =>
        group.context && (target.browserContextId || "default") === group.context &&
        (bindings.get(tab.id)?.targetId === target.targetId || (tab.url && normalizeUrl(target.url) === normalizeUrl(tab.url)))
      ).map(target => ({ targetId: target.targetId, browserContextId: target.browserContextId || "default", url: target.url, title: target.title })) }))
    };
  });
}

// Native inventory has one row per window, not one row per logical profile.
// Merge the tabs only after all rows agree on a mapped context. Keeping the full
// union lets resolveTabTarget detect duplicate URLs across windows as well.
export function resolvePageProfile(profiles, profileName) {
  const matches = profiles.filter(profile => profile.profile === profileName);
  if (!matches.length) throw new Error(`Unknown Dia profile: ${profileName}`);
  const contexts = new Set(matches.map(profile => profile.browserContextId));
  if (contexts.size !== 1 || matches.some(profile => profile.mappingStatus !== "mapped" || !profile.browserContextId)) {
    const detail = matches.map(profile => `window ${profile.windowId} (context ${profile.browserContextId || "unmapped"})`).join(", ");
    throw new Error(`Dia profile ${profileName} could not be mapped to a unique CDP browser context: ${detail}. Refresh profile inventory and resolve duplicate or missing tabs first; run dia_tab_create for this profile once to bind it.`);
  }
  const tabs = new Map();
  for (const profile of matches) {
    for (const tab of profile.tabs) {
      const previous = tabs.get(tab.id);
      if (previous && previous.url !== tab.url) {
        throw new Error(`Tab ${tab.id} in Dia profile ${profileName} has conflicting URLs across windows. Refresh profile inventory first.`);
      }
      tabs.set(tab.id, tab);
    }
  }
  return { ...matches[0], tabs: [...tabs.values()], tabCount: tabs.size };
}

export function resolveTabTarget({ profile, targetInfos, tabId, targetId, bindings = new Map(), history }) {
  const pages = targetInfos.filter(target => target.type === "page" && (target.browserContextId || "default") === profile.browserContextId);
  const tab = tabId ? profile.tabs.find(candidate => candidate.id === tabId) : null;
  if (tabId && !tab) throw tabLookupError(`Unknown tab ${tabId} in Dia profile ${profile.profile}`, 'unknown_tab_id');
  const binding = bindings.get(tabId);
  const bound = binding?.profileName === profile.profile && pages.find(target => target.targetId === binding.targetId && (target.browserContextId || "default") === binding.browserContextId);
  if (binding?.profileName === profile.profile && !bound) throw tabLookupError(`Bound CDP target for tab ${tabId} is gone`, 'target_closed');
  let candidates = [];
  if (tab) {
    candidates = bound ? [bound] : pages.filter(target => tab.url && target.url === tab.url);
    if (!candidates.length) candidates = pages.filter(target => tab.url && normalizeUrl(target.url) === normalizeUrl(tab.url));
  }
  if (targetId) {
    const target = pages.find(candidate => candidate.targetId === targetId);
    if (!target) throw tabLookupError(`Target ${targetId} is not in Dia profile ${profile.profile}`);
    if (tab && !candidates.some(candidate => candidate.targetId === targetId)) throw new Error(`Target ${targetId} does not match tab ${tabId}`);
    return { tab, target };
  }
  if (!tabId) throw new Error("Provide tabId or targetId");
  const unresolved = `Tab ${tabId} in profile ${profile.profile} does not resolve to exactly one CDP page target`;
  // First, also for tabs that share a URL: without a page there is no targetId to give.
  if (!candidates.length) throw tabLookupError(unresolved, history?.failureClass(tabId) || 'target_not_found');
  // One live target can still belong to either of two native tabs if one is
  // dormant. A unique CDP match alone is not enough to distinguish those tabs.
  if (!bound && profile.tabs.some(other => other.id !== tabId && other.url && normalizeUrl(other.url) === normalizeUrl(tab.url))) {
    throw new Error(`Tab ${tabId} in profile ${profile.profile} shares its URL with another native tab; provide targetId to disambiguate`);
  }
  if (candidates.length !== 1) throw new Error(unresolved);
  return { tab, target: candidates[0] };
}

export function resolveTarget({ targetInfos, browserContextId, targetId }) {
  const pages = targetInfos.filter(target => target.type === "page");
  const target = targetId ? pages.find(candidate => candidate.targetId === targetId) : pages.find(candidate => (candidate.browserContextId || "default") === browserContextId);
  if (!target) {
    throw tabLookupError(targetId ? `Unknown CDP page target: ${targetId}` : `No page target found for browser context: ${browserContextId}`);
  }
  return target;
}

async function openTargetSocket(target) {
  if (!target.webSocketDebuggerUrl) throw await diagnoseCdpFailure(new Error(`Target ${target.targetId} has no WebSocket debugger URL`), "ws_open", DEFAULT_CDP_ENDPOINT);
  setLogTarget(target);
  const socket = await openSocket(target.webSocketDebuggerUrl, `target ${target.targetId}`);
  pageSockets.set(socket, target);
  return socket;
}

// Fresh transport, no observer setup or wake/heal hooks, and one budget shared
// by connect and evaluate. An expired original command cannot answer this probe.
async function probePage(target) {
  const started = performance.now();
  let socket, connected = false;
  try {
    socket = await openSocket(target.webSocketDebuggerUrl, 'page liveness probe', 2000, { diagnoseFailure: false });
    connected = true;
    const remaining = 2000 - (performance.now() - started);
    if (remaining <= 0) return { ok: false, ms: performance.now() - started, outcome: 'timeout' };
    const result = await cdpCall(socket, 'Runtime.evaluate', { expression: '1', awaitPromise: false, returnByValue: true }, remaining, { diagnoseFailure: false });
    return { ok: result.result?.value === 1 && !result.exceptionDetails, ms: performance.now() - started,
      outcome: result.result?.value === 1 && !result.exceptionDetails ? 'answered' : 'unreachable' };
  } catch (error) {
    throwIfCancelled();
    return { ok: false, ms: performance.now() - started, outcome: connected && /Timed out/.test(error.message) ? 'timeout' : 'unreachable' };
  } finally { if (socket) closeSocket(socket); }
}

async function classifyPageTimeout(target, error) {
  error.targetId = target.targetId;
  error.lastSuccessAgeMs = lastSuccess.has(target.targetId) ? Date.now() - lastSuccess.get(target.targetId) : null;
  error.livenessProbe = { ok: false, ms: 0, outcome: 'skipped' };
  let listed;
  try {
    const targets = await fetchJson(`${DEFAULT_CDP_ENDPOINT}/json/list`, {}, 2000);
    if (!Array.isArray(targets)) throw new Error("Invalid target list");
    listed = targets.find(page => (page.id || page.targetId) === target.targetId);
    error.tag = listed ? "renderer_unresponsive" : "tab_not_found";
  } catch { error.tag = "cdp_unreachable"; }
  throwIfCancelled();
  const frozenForMs = inventoryCall.getStore()?.frozenWakeFailures?.get(target.targetId);
  if (error.tag === 'renderer_unresponsive' && frozenForMs !== undefined) {
    error.tag = 'frozen_wake_failed';
    error.frozenForMs = frozenForMs;
    error.message = frozenWakeError(frozenForMs, error).message;
  } else {
    if (error.tag === 'renderer_unresponsive' && error.cdpMethod === 'Runtime.evaluate' && target.type === 'page') {
      error.livenessProbe = await probePage({ ...target, webSocketDebuggerUrl: listed.webSocketDebuggerUrl || target.webSocketDebuggerUrl });
      if (error.livenessProbe.outcome === 'answered') error.tag = 'evaluate_pending';
      else if (error.livenessProbe.outcome === 'unreachable') {
        try {
          const targets = await fetchJson(`${DEFAULT_CDP_ENDPOINT}/json/list`, {}, 2000);
          error.tag = Array.isArray(targets) && !targets.some(page => (page.id || page.targetId) === target.targetId) ? 'tab_not_found' : 'cdp_unreachable';
        } catch { error.tag = 'cdp_unreachable'; }
      }
    }
    if (error.tag === 'evaluate_pending') error.message += `; evaluate_pending: the page is responsive, but your script${error.awaitPromise ? "'s promise did not settle" : ' did not return'} within ${error.timeoutMs / 1000} s. It keeps running in the page. No restart needed.`;
    else if (error.tag === 'renderer_unresponsive') error.message += "; renderer_unresponsive: this page is not responding while Dia is fine. No restart is needed. Use dia_tab_recreate in your own agent window and rebind. For a busy script, use dia_page_state with breakHang:true, then dia_tab_close.";
    else if (error.tag === 'cdp_unreachable') error.message += '; Dia CDP is unreachable';
  }
  if (error.scriptDispatched) {
    error.message += '; The script was already dispatched. Any request it made (fetch/POST) may have reached the server and may still complete; side effects may have happened. Reconcile server state or read the late result before you retry.';
    const callId = error.evaluateCapture?.callId || logContext.getStore()?.callId;
    if (callId) {
      error.message += ` CallId: ${callId}.`;
      if (error.evaluateCapture?.available) error.message += ` Read late result: globalThis.__diaEval?.[${JSON.stringify(callId)}]`;
      else error.message += ' Late-result capture unavailable for this script; reconcile server-side.';
    }
  }
  applyCdpDiagnosis(error);
  emit("cdp", "cdp.command", { ok: false, ids: { targetId: target.targetId }, props: {
    ...errorProps(error), host: safeHost(target.url), cdpMethod: error.cdpMethod, timeoutMs: error.timeoutMs, lastSuccessAgeMs: error.lastSuccessAgeMs
  }, error });
  return error;
}

export async function breakTargetHang(target, { probe = true } = {}) {
  // Opt-in only: terminating execution may interrupt a form submit or checkout.
  // Reuse an already attached session: a new inspector session can itself wait
  // for the busy renderer before it dispatches terminateExecution.
  const socket = downloadSubscriptions.get(target.targetId)?.socket;
  if (socket?.readyState === SOCKET_OPEN) {
    await cdpCall(socket, "Runtime.terminateExecution", {}, 2000);
  } else {
    await callTarget(target, "Runtime.terminateExecution", {}, 2000);
  }
  if (!probe) return { terminated: true };
  const result = await callTarget(target, "Runtime.evaluate", { expression: "1", returnByValue: true }, 2000);
  if (result.exceptionDetails || result.result?.value !== 1) throw new Error("Page did not answer the recovery probe");
  emit("cdp", "cdp.command", { kind: "perf", ok: true, ids: { targetId: target.targetId }, props: { host: safeHost(target.url), cdpMethod: "Runtime.terminateExecution", recovered: true } });
  return { recovered: true };
}

export async function closeTargetViaBrowser(targetId, { waitForDestroyed = false, authorize } = {}) {
  // Browser-level command, independent of the page's blocked renderer session.
  const version = await fetchJson(`${DEFAULT_CDP_ENDPOINT}/json/version`, {}, 2000);
  const socket = await openSocket(version.webSocketDebuggerUrl, "Dia browser close", 2000);
  let stopWaiting = () => {};
  try {
    let destroyed;
    if (waitForDestroyed) {
      // The close acknowledgement precedes target destruction, especially for
      // busy renderers. Subscribe before sending so a fast close cannot race us.
      const signal = inventoryCall.getStore()?.signal;
      destroyed = new Promise((resolve, reject) => {
        const finish = error => { stopWaiting(); error ? reject(error) : resolve(); };
        const receive = event => {
          let message;
          try { message = JSON.parse(event.data); } catch { return; }
          if (message.method === 'Target.targetDestroyed' && message.params?.targetId === targetId) finish();
        };
        const abort = () => finish(signal.reason);
        const timer = setTimeout(() => finish(new Error('Old target close acknowledged but destruction was not confirmed')), 5000);
        stopWaiting = () => { clearTimeout(timer); socket.removeEventListener('message', receive); signal?.removeEventListener('abort', abort); };
        socket.addEventListener('message', receive);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      });
      destroyed.catch(() => {});
      await cdpCall(socket, 'Target.setDiscoverTargets', { discover: true }, 2000);
    }
    if (authorize) {
      // Connection/discovery can take seconds. Refresh on this ready socket,
      // then authorize synchronously with no await before the destructive send.
      const location = await cdpCall(socket, 'Browser.getWindowForTarget', { targetId }, 2000);
      const { targetInfos = [] } = await cdpCall(socket, 'Target.getTargets', {}, 2000);
      const authorized = authorize(targetInfos, location);
      if (authorized?.then) throw new Error('Browser close authorization must be synchronous');
    }
    const result = await cdpCall(socket, "Target.closeTarget", { targetId }, 2000);
    if (!result.success) throw new Error("Browser refused to close target");
    if (destroyed) await destroyed;
    downloadSubscriptions.get(targetId)?.close();
    closeCdpSessions(entry => entry.targetId === targetId);
    lastSuccess.delete(targetId);
    return { targetId, closed: true };
  } finally { markInventoryChanged(); stopWaiting(); closeSocket(socket); }
}

export async function callBrowser(method, params = {}, timeoutMs = 2000) {
  const socket = await openBrowserSocket();
  try { return await cdpCall(socket, method, params, timeoutMs); }
  finally { closeSocket(socket); }
}

// persistSession: dia_cdp's session-scoped commands (isSessionScopedCdpMethod), kept
// on the tab's long-lived socket so their effect outlives the call.
// useOwnerSession: captures (usesOwnerCdpSession) that must see this owner's emulation.
// They borrow its session only, never the download observer, which has no overrides.
export function callTarget(target, method, params = {}, timeoutMs = CALL_TIMEOUT_MS, options = {}) {
  if (!CAPTURE_METHODS.has(method)) return sendToTarget(target, method, params, timeoutMs, options);
  return queueCapture(target.targetId, method, timeoutMs, (remainingMs, track) => sendToTarget(target, method, params, remainingMs, { ...options, track }));
}

// The commands that give a picture of the page. Each covers the page's card and password fields first (see sendCapture).
const CAPTURE_METHODS = new Set(['Page.captureScreenshot', 'Page.printToPDF']);

// Chromium applies a capture's clip and scale as temporary emulation and view size, and
// puts back what it found when the capture ends. One that starts meanwhile, clipped or not,
// finds the temporary values and leaves the page with them, so a tab takes one at a time.
// A capture given up on holds its place until Chromium answers it, its socket closes or
// CAPTURE_HOLD_MS pass. One that a dialog interrupted first holds it until the page was
// cleaned up after the dialog, however long that is open (up to HELD_MS, see sendCapture).
const CAPTURE_HOLD_MS = 30_000;
const captureQueues = new Map();
async function queueCapture(targetId, method, timeoutMs, run) {
  const previous = captureQueues.get(targetId), started = performance.now(), track = {};
  const { tail, release } = queueBehind(previous);
  captureQueues.set(targetId, tail);
  void tail.then(() => { if (captureQueues.get(targetId) === tail) captureQueues.delete(targetId); });
  try {
    if (previous) await waitForCapture(targetId, method, previous, timeoutMs);
    return await run(Math.max(1, timeoutMs - (previous ? performance.now() - started : 0)), track);
  } finally {
    if (!track.answered && !track.held) release();
    else void Promise.resolve(track.held).catch(() => {}).then(() => {
      const timer = setTimeout(release, CAPTURE_HOLD_MS);
      timer.unref?.();
      void Promise.resolve(track.answered).then(() => { clearTimeout(timer); release(); });
    });
  }
}
// A dialog can hold the earlier capture for minutes, so the caller is told of it rather than left to time out.
async function waitForCapture(targetId, method, previous, timeoutMs) {
  let timer, dialogTimer, stopDialogs;
  const stopped = new Promise((_, reject) => {
    const check = () => {
      const dialog = openDialog(targetId);
      if (dialog) reject(modalDialogError(dialog, method, { sent: false }));
    };
    timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms waiting for an earlier capture of this tab to finish; CDP ${method} was not sent`)), timeoutMs);
    stopDialogs = onDialogOpened(targetId, () => { clearTimeout(dialogTimer); dialogTimer = setTimeout(check, DIALOG_GRACE_MS); });
    check();
  });
  try { await withinCall(Promise.race([previous, stopped])); }
  finally { clearTimeout(timer); clearTimeout(dialogTimer); stopDialogs(); }
}

// A PDF cannot be redacted, and Chromium puts the page's title in every one, or its address when it has no title, and
// its address in a header or footer.
function refusedPdfAddress(header, url, title) {
  const method = 'Page.printToPDF', cut = redactTargetAddress({ url, title });
  const isCut = (text, shown) => typeof text === 'string' && (shown !== text || redactText(text) !== text);
  if (isCut(title, cut.title)) return refusedCdpError(method, 'the PDF would hold the title of the page, which has what looks like a secret or a card number in it. Use dia_page_state or dia_screenshot.');
  if (!isCut(url, cut.url)) return null;
  if (header) return refusedCdpError(method, 'its header or footer could show the address of the page, which has what looks like a secret or a card number in it. Leave displayHeaderFooter out.');
  if (!title) return refusedCdpError(method, 'the page has no title, so the PDF would be titled with its address, which has what looks like a secret or a card number in it. Use dia_page_state or dia_screenshot.');
  return null;
}

// Every capture, of either tool and on either kind of connection, covers the page's card and password fields first.
// A cancelled call must not close the connection before they are uncovered.
// `entry` is the dia_cdp session it runs on; without one, the connection is its own.
const heldSockets = new Set(); // of its own, until they have cleaned up
const HELD_MS = 120_000, HELD_ANSWER_MS = 2000;
function sendCapture(socket, target, method, params, timeoutMs, track, entry) {
  const print = method === 'Page.printToPDF', dialog = openDialog(target.targetId), cleanups = [];
  if (dialog) throw modalDialogError(dialog, method, { sent: false });
  const header = print && Boolean(params?.displayHeaderFooter), refused = header && refusedPdfAddress(header, target.url, target.title);
  if (refused) throw refused;
  socket.setMaxListeners?.(0); // the frames of a page are masked at the same time, each command with its own listeners
  return captureMasked({
    targetId: target.targetId,
    timeoutMs,
    print,
    beyondViewport: Boolean(print || params?.captureBeyondViewport || params?.clip),
    focusEmulated: entry?.focusEmulated,
    emulated: entry?.volatile.has('Emulation.setEmulatedMedia') === true,
    refusedAddress: (url, title) => refusedPdfAddress(header, url, title),
    send: (name, args, { always = false, optional = false, sessionId, timeoutMs: ms }) => {
      const cleanup = always ? {} : undefined;
      if (cleanup) cleanups.push(cleanup);
      const send = () => cdpCall(socket, name, args, ms, { closeOnAbort: false, diagnoseFailure: !always && !optional && !sessionId, sessionId, leftToDialog: always, track: cleanup });
      return always ? inventoryCall.run({ ...inventoryCall.getStore(), signal: undefined }, send) : send();
    },
    onEvent: listener => {
      const receive = event => {
        // Only parse what can be one of these: a capture's reply holds megabytes.
        if (!String(event.data).slice(0, 200).includes('"Target.')) return;
        try { listener(JSON.parse(event.data)); } catch { /* An event must never affect a command. */ }
      };
      socket.addEventListener('message', receive);
      return () => socket.removeEventListener('message', receive);
    },
    // Chromium runs what it was sent during a dialog once that is answered, but only for a session that is still there.
    holdUntilRun: finish => {
      const open = openDialog(target.targetId);
      if (!open) return false;
      const pause = ms => new Promise(resolve => { setTimeout(resolve, ms).unref?.(); });
      if (!entry) heldSockets.add(socket);
      // One clean-up at a time, should there ever be an earlier one.
      const earlier = track.held;
      const end = track.heldUntil ??= performance.now() + HELD_MS;
      const held = track.held = (async () => {
        await Promise.resolve(earlier).catch(() => {});
        while (openDialog(target.targetId) && socket.readyState === SOCKET_OPEN && performance.now() < end) await pause(100);
        await Promise.race([Promise.all([track, ...cleanups].map(({ answered }) => answered)), pause(HELD_ANSWER_MS)]);
        await finish();
        noteTargetDetach(target.targetId);
        if (track.held === held && heldSockets.delete(socket)) destroySocket(socket);
      })();
      return modalDialogError(open, method, { sent: false }); // one that was taken is not given to the caller
    },
    onDetach: () => noteTargetDetach(target.targetId),
    onUnclean: () => pooledSockets.delete(socket) // closed after this call, never lent to another
  }, () => cdpCall(socket, method, params, timeoutMs, { closeOnAbort: false, track }));
}

async function sendToTarget(target, method, params, timeoutMs, { measurePhases = false, reuseSession = false, persistSession = false, useOwnerSession = false, evaluateCapture, track } = {}) {
  // The tools refuse this before they look anything up; here it holds for every caller.
  const refused = method === 'Page.navigate' ? refusedNavigationUrlError(params?.url) : streamedPdfError(method, params) || fieldPartsError(method, params);
  if (refused) throw refused;
  if (method === HANDLE_DIALOG) {
    setLogTarget(target);
    const answered = await answerDialog(target.targetId, socket => cdpCall(socket, method, params, timeoutMs, { closeOnAbort: false }));
    if (answered) return answered.result;
  }
  if (persistSession) return callCdpSession(target, method, params, timeoutMs);
  if (useOwnerSession) {
    const borrowed = await callOwnerSession(target, method, params, timeoutMs, track);
    if (borrowed) return borrowed.result;
  }
  // A wake or a navigation-history read borrows an already attached socket, the
  // observer first, else this owner's dia_cdp session, rather than attach (and later
  // detach) one more. Keep it available for terminateExecution when an expired
  // lifecycle command cannot make a busy renderer answer.
  if (reuseSession) {
    const observer = downloadSubscriptions.get(target.targetId)?.socket;
    const attached = observer?.readyState === SOCKET_OPEN ? observer : cdpSessions.get(cdpSessionKey(currentOwner(), target.targetId))?.socket;
    if (attached?.readyState === SOCKET_OPEN) {
      pageSockets.set(attached, target);
      return cdpCall(attached, method, params, timeoutMs, { closeOnAbort: false });
    }
  }
  let download;
  const call = async () => {
    // Keep timing on the existing await boundaries: extra Promise wrappers can
    // defer socket teardown past the tool's hard deadline reply.
    const endAttach = measurePhases ? startEvaluatePhase('cdpAttach') : () => {};
    let socket;
    try { socket = await openTargetSocket(target); }
    catch (error) { endAttach(); throw error; }
    const existingObserver = downloadSubscriptions.get(target.targetId);
    let navigation, navigationObserver, endScript;
    try {
      await ensureDownloadSubscription(target);
      // Restore emulation a detached socket cleared, right before this command runs.
      await restoreVolatile(target);
      endAttach();
      if (method === "Page.navigate") {
        recordNavigationIntent(target.targetId, params.url);
        navigationObserver = downloadSubscriptions.get(target.targetId);
        navigation = { downloadStarted: false, owner: currentOwner(), context: logContext.getStore() };
        if (navigationObserver) navigationObserver.navigation = navigation;
      }
      // Timeout classification stays in scriptRun, alongside the expired round trip.
      endScript = measurePhases ? startEvaluatePhase('scriptRun') : () => {};
      const result = CAPTURE_METHODS.has(method) ? await sendCapture(socket, target, method, params, timeoutMs, track)
        : await cdpCall(socket, method, params, timeoutMs, { evaluateCapture, track });
      endScript();
      if (evaluateCapture?.available) await writeEvaluateResult(socket, evaluateCapture, result);
      const abortedNavigation = result.errorText?.replace(/^Navigation failed:\s*/, '') === 'net::ERR_ABORTED';
      if (method === 'Page.navigate' && (result.isDownload === true || navigation.downloadStarted || abortedNavigation)) {
        // Dia can send ERR_ABORTED just before downloadWillBegin on the observer
        // session. Wait for that event once, bounded and cancellable, never retry.
        if (navigationObserver && !navigation.downloadStarted) {
          let timer;
          try {
            await withinCall(new Promise(resolve => {
              navigation.notify = resolve;
              timer = setTimeout(resolve, 500);
            }));
          } finally { clearTimeout(timer); delete navigation.notify; }
        }
        throwIfCancelled();
        download = { errorClass: 'download_navigation', step: 'navigate', downloadStarted: navigation?.downloadStarted === true,
          tabClosedAfter: false, fileExtension: navigation?.fileExtension || safeFileExtension(params.url) };
        if (download.downloadStarted && (!result.errorText || abortedNavigation)) {
          const { errorText: _, ...success } = result;
          return { ...success, downloadStarted: true };
        }
      }
      if (method === "Page.navigate" && result.errorText) throw Object.assign(new Error(`Navigation failed: ${result.errorText}`), navigationMetadata(new Error(result.errorText), 'navigate', result));
      if (download && !download.downloadStarted) throw Object.assign(new Error('Navigation failed: net::ERR_ABORTED'), download);
      return result;
    } catch (error) {
      throwIfCancelled();
      if (evaluateCapture?.available && error.cdpProtocolError) {
        endScript?.();
        await writeEvaluateResult(socket, evaluateCapture, { error: true });
      }
      if (method === HANDLE_DIALOG && error.cdpProtocolError) error.message += '. If the page still does not respond, its dialog opened before this server first used the tab, and only a person can answer it in Dia. dia_navigate, to the same address or another, dismisses it and frees the tab, but loses what was typed into the page: ask first in a person\'s own tab. If the tab is still stuck, the page opened another dialog: repeat it, or go to a different site. In your own agent window, dia_tab_recreate also works.';
      if (!error.errorClass) {
        const metadata = navigationMetadata(error);
        if (method === 'Page.navigate') Object.assign(error, metadata);
        else if (metadata.errorClass === 'target_closed') Object.assign(error, { ...metadata, step: 'tab_lookup' });
      }
      throw error;
    } finally {
      endAttach(); endScript?.();
      const observer = downloadSubscriptions.get(target.targetId);
      if (navigationObserver && navigationObserver.navigation === navigation) delete navigationObserver.navigation;
      if (inventoryCall.getStore()?.signal?.aborted && observer !== existingObserver) {
        observer?.owners.delete(downloadOwnerKey(currentOwner()));
        if (observer && !observer.owners.size) observer.close();
      }
      if (!retainedEvaluates.has(socket) && !heldSockets.has(socket)) await closeSocket(socket);
    }
  };
  // dia_cdp reaches Page.navigate directly as well as through dia_navigate.
  if (method !== 'Page.navigate') return call();
  const started = performance.now();
  let error;
  try { return await call(); }
  catch (failure) { error = failure; throw failure; }
  finally {
    const fields = { kind: error ? 'error' : 'perf', ok: !error, durationMs: performance.now() - started,
      ids: { targetId: target.targetId }, props: { host: safeHost(params.url), ...(error ? errorProps(error) : {}), ...download },
      ...(error ? { error: { tag: errorTag(error) } } : {}) };
    if (download) recordDownloadNavigation({ ...fields, props: { ...fields.props, resultToCaller: error ? 'error' : 'ok' } });
    else emit('tabs', 'tab.navigate', fields);
  }
}

export async function evaluateTarget(target, expression, awaitPromise = true, returnByValue = true, { measurePhases = false } = {}) {
  const callId = logContext.getStore()?.callId || randomUUID();
  const captured = awaitPromise ? captureEvaluate(expression, callId) : null;
  const result = await callTarget(target, "Runtime.evaluate", { expression: captured || expression, awaitPromise, returnByValue, userGesture: true }, CALL_TIMEOUT_MS,
    { measurePhases, evaluateCapture: { callId, available: Boolean(captured) } });
  if (measurePhases) recordEvaluateResult(result);
  return result;
}

export async function attachToTarget(target) {
  const browserSocket = await openBrowserSocket();
  try {
    return await cdpCall(browserSocket, "Target.attachToTarget", { targetId: target.targetId, flatten: true });
  } finally {
    await closeSocket(browserSocket);
  }
}

export async function createTarget({ browserContextId, url }) {
  const refused = refusedNavigationUrlError(url, { tool: 'dia_tab_create' });
  if (refused) throw refused;
  const socket = await openBrowserSocket();
  try {
    return await cdpCall(socket, "Target.createTarget", {
      url,
      browserContextId: browserContextId === "default" ? undefined : browserContextId,
      newWindow: false,
      background: true
    });
  } finally {
    markInventoryChanged();
    await closeSocket(socket);
  }
}

// A new top-level window in Dia's default browser context. While another app is
// frontmost this does not activate Dia. When Dia is already frontmost, the window opens
// at windows()[0], on top of the user's, despite background: true (verified on Dia
// 1.61.0); keepFocus in server.js then restores the previous front window.
export async function createWindowTarget(url) {
  const refused = refusedNavigationUrlError(url, { tool: 'dia_window_create' });
  if (refused) throw refused;
  let socket;
  try { socket = await openBrowserSocket(); }
  catch (error) { throw new CdpCommandNotSentError("Target.createTarget", error); }
  try {
    return await cdpCall(socket, "Target.createTarget", { url, newWindow: true, background: true });
  } finally {
    markInventoryChanged();
    await closeSocket(socket);
  }
}

// Selects the tab inside its own window. In a background agent window this makes the tab
// the visible one there without activating Dia or raising the window.
export async function activateTarget(targetId) {
  return changesInventory(() => fetchWithTimeout(`${DEFAULT_CDP_ENDPOINT}/json/activate/${encodeURIComponent(targetId)}`, {}, HTTP_TIMEOUT_MS, async response => {
    const text = await response.text();
    if (!response.ok) throw new Error(`Unable to activate Dia tab: CDP HTTP ${response.status}: ${errorBody(text)}`);
    return { targetId, result: text };
  }));
}

export async function closeTarget(targetId) {
  return changesInventory(() => fetchWithTimeout(`${DEFAULT_CDP_ENDPOINT}/json/close/${encodeURIComponent(targetId)}`, {}, HTTP_TIMEOUT_MS, async response => {
    const text = await response.text();
    if (!response.ok) throw new Error(`Unable to close Dia tab: CDP HTTP ${response.status}: ${errorBody(text)}`);
    closeCdpSessions(entry => entry.targetId === targetId);
    return { targetId, result: text };
  }));
}

export async function navigateTarget(target, url) {
  return callTarget(target, "Page.navigate", { url });
}

export async function screenshotTarget(target, format = "png", quality) {
  const params = { format };
  if (format === "jpeg" && quality !== undefined) params.quality = quality;
  const result = await callTarget(target, "Page.captureScreenshot", params, undefined, { useOwnerSession: true });
  return result.data;
}

export async function uploadFilesTarget(target, selector, paths) {
  let bytes = 0;
  const started = performance.now();
  try {
  const expression = `(() => {
  const input = document.querySelector(${JSON.stringify(selector)});
  if (!input || input.tagName !== "INPUT" || input.type !== "file") {
    throw new Error("Selector did not resolve to an input[type=file]");
  }
  return { found: true, multiple: input.multiple, name: input.name || "" };
})()`;
  const check = await evaluateTarget(target, expression, true, true);
  if (check.exceptionDetails) throw new Error(`File input lookup failed: ${check.exceptionDetails.text || "unknown exception"}`);
  if (!check.result?.value?.found) throw new Error("File input was not found");

  const socket = await openTargetSocket(target);
  try {
    const evaluated = await cdpCall(socket, "Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(selector)})`, returnByValue: false });
    const objectId = evaluated.result?.objectId;
    if (!objectId) throw new Error("Could not obtain file input object");
    const files = [];
    for (const path of paths) {
      if (!isAbsolute(path)) throw new Error(`Upload path must be absolute: ${path}`);
      const info = await stat(path);
      if (!info.isFile()) throw new Error(`Upload path is not a regular file: ${path}`);
      await access(path, fsConstants.R_OK); // readable, without reading it into memory
      bytes += info.size;
      files.push(path);
    }
    const result = await cdpCall(socket, "DOM.setFileInputFiles", { objectId, files });
    emit("transfer", "transfer.upload", { kind: "perf", ok: true, durationMs: performance.now() - started, ids: { targetId: target.targetId }, props: { bytes, host: safeHost(target.url) } });
    return result;
  } finally {
    await closeSocket(socket);
  }
  } catch (error) {
    emit("transfer", "transfer.upload", { ok: false, durationMs: performance.now() - started, ids: { targetId: target.targetId }, props: { bytes, host: safeHost(target.url) }, error });
    throw error;
  }
}
