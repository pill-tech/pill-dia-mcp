import { redactText } from './redact.js';

// JavaScript dialogs (alert, confirm, prompt, beforeunload). While one is open the page runs
// nothing: Chromium holds back every command that needs its renderer and runs those later,
// once the dialog is answered, and Runtime.terminateExecution cannot end it. Chromium reports
// a dialog to, and takes its answer from, only the sessions that had sent Page.enable before
// it opened, so each socket that may have is watched, and the answer goes to one that was told.
export const HANDLE_DIALOG = 'Page.handleJavaScriptDialog';
// A reply already on its way when the dialog opens arrives on another socket than the event.
export const DIALOG_GRACE_MS = 250;
const TYPES = new Set(['alert', 'confirm', 'prompt', 'beforeunload']);
const TEXT_LIMIT = 500;

const pages = new Map(); // targetId -> { open: Map(socket -> dialog), waiting: Set(callback) }
function pageOf(targetId) {
  if (!pages.has(targetId)) pages.set(targetId, { open: new Map(), waiting: new Set() });
  return pages.get(targetId);
}
// Called with the page's targetId each time its last known dialog is gone.
let ended = () => {};
export const whenDialogsEnd = callback => { ended = callback; };
function forgetDialog(targetId, socket) {
  const open = pages.get(targetId)?.open;
  if (open?.delete(socket) && !open.size) ended(targetId);
}
function prune(targetId) {
  const page = pages.get(targetId);
  if (page && !page.open.size && !page.waiting.size) pages.delete(targetId);
}

// Answered by the browser process, dialog or not (measured on Chromium 161).
const ANSWERED = new Set([HANDLE_DIALOG, 'Page.getNavigationHistory', 'Page.setWebLifecycleState', 'Page.stopLoading', 'Page.bringToFront',
  'Network.getAllCookies']);
export const answersDuringDialog = method => ANSWERED.has(method) || method.startsWith('Browser.');

// Redacted whole, then cut: half a secret is no longer recognised.
function pageText(value) {
  const text = redactText(typeof value === 'string' ? value : '');
  return text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}…` : text;
}

// For the owner of a page socket: hand every message to receive, and call forget when it closes.
export function watchDialogs(socket, targetId) {
  const forget = () => { forgetDialog(targetId, socket); prune(targetId); };
  const receive = event => {
    try {
      // Other messages can hold megabytes (captures): only parse what can be one of these.
      const head = String(event.data).slice(0, 200);
      if (!head.includes('Page.javascriptDialog') && !head.includes('Page.frameNavigated')) return;
      const { method, params } = JSON.parse(event.data);
      if (method === 'Page.javascriptDialogOpening') {
        const type = TYPES.has(params.type) ? params.type : 'alert';
        const page = pageOf(targetId);
        page.open.delete(socket); // so that the newest is last
        page.open.set(socket, { type, message: pageText(params.message), ...(type === 'prompt' ? { defaultPrompt: pageText(params.defaultPrompt) } : {}), url: pageText(params.url) });
        for (const notify of [...page.waiting]) notify();
      } else if (method === 'Page.javascriptDialogClosed' || (method === 'Page.frameNavigated' && !params.frame?.parentId)) forget();
    } catch { /* An event must never affect a command. */ }
  };
  return { receive, forget };
}

export function openDialog(targetId) {
  return [...pages.get(targetId)?.open.values() || []].at(-1) || null;
}

// Runs the callback each time a dialog opens on the page, until the returned function is called.
export function onDialogOpened(targetId, callback) {
  pageOf(targetId).waiting.add(callback);
  return () => { pages.get(targetId)?.waiting.delete(callback); prune(targetId); };
}

// Sends the answer over a socket that was told of the dialog. Null, with nothing sent, when none was.
export async function answerDialog(targetId, send) {
  const shown = [...pages.get(targetId)?.open || []];
  if (!shown.length) return null;
  const forget = entries => {
    const open = pages.get(targetId)?.open;
    // The other sockets hear of it a moment later; a dialog that opened since stays.
    for (const [socket, dialog] of entries) if (open?.get(socket) === dialog) forgetDialog(targetId, socket);
    prune(targetId);
  };
  const [socket] = shown.at(-1);
  try {
    const result = await send(socket);
    forget(shown);
    return { result };
  } catch (error) {
    if (error?.cdpProtocolError && /No dialog is showing/i.test(error.message)) forget(shown.slice(-1));
    throw error;
  }
}

export function dialogHint({ type }) {
  const answer = type === 'alert' ? 'params {"accept": true}' : type === 'prompt' ? 'params {"accept": true, "promptText": "..."} or {"accept": false}' : 'params {"accept": true} or {"accept": false}';
  const effect = type === 'beforeunload' ? ' Accepting leaves the page and drops its unsaved changes.' : type === 'confirm' ? ' Accepting confirms what the page asks.' : '';
  return `Answer it with dia_cdp ${HANDLE_DIALOG}, ${answer}.${effect}`;
}

// The page's words are quoted, as they are the page's and not this server's. The fields that
// classify the error are set here, so that no reader has to guess them from those words.
export function modalDialogError(dialog, method, { sent }) {
  const said = dialog.message ? ` that says ${JSON.stringify(dialog.message)}` : '';
  return Object.assign(new Error(`modal_dialog: the page is showing a JavaScript ${dialog.type} dialog${said} and runs nothing until it is answered. Dia is fine; no restart is needed. ${dialogHint(dialog)} ${sent
    ? `CDP ${method} was already sent, and takes its course once the dialog is answered: do not repeat it.`
    : `CDP ${method} was not sent; repeat it after that.`}`),
  { tag: 'modal_dialog', errorClass: 'modal_dialog', cdpMethod: method, cdpStep: 'command', cdpFailure: 'other', dialog, commandSent: sent });
}
