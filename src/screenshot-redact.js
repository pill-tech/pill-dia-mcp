import { randomUUID } from 'node:crypto';
import { SCREENSHOT_FIELD } from './redact.js';

// A capture is pixels, which redact.js cannot read afterwards, so card, security code, expiry and password fields are
// covered in the page for as long as it takes. Checkout providers draw them as plain text inputs, mostly in iframes of
// another origin. Each such iframe is a DevTools target of its own, reached through a child session on the capture's
// own connection: a second connection would clear emulation when it left (see trackVolatile in cdp.js).
// A field that cannot be covered is never captured: its iframe is hidden, or the capture fails.
const WORLD = 'pill-screenshot-mask';
const MAX_CHILD_SESSIONS = 16, MAX_DEPTH = 3;
const CHILD_STEP_MS = 1500, CHILD_BUDGET_MS = 6000, CLEAR_STEP_MS = 2000;
const PAINT_MS = 250;
// The page takes the mask off by itself if this process dies or loses the tab first. Longer than any capture may run.
const RESTORE_MS = 120_000;
// Hidden, these would look like a checkout with no card form, so the caller is told instead.
const PAYMENT_HOST = /(?:^|\.)(?:stripe\.(?:com|network)|adyen(?:payments)?\.com|braintree(?:gateway|payments|-api)\.com|paypal(?:objects)?\.com|checkout\.com|square(?:up|cdn)\.com|shopifycs\.com|worldpay\.com|cybersource\.com|authorize\.net|cardinalcommerce\.com|klarna\.com|mollie\.com|recurly\.com|spreedly\.com|verygoodvault\.com|basistheory\.com|paddle\.com|chargebee\.com|bluesnap\.com|razorpay\.com)$/;

export function isPaymentHost(url) {
  try { return PAYMENT_HOST.test(new URL(url).hostname.toLowerCase()); } catch { return false; }
}

// Runs in the page, in an isolated world, from its own source text: it can use nothing outside itself. It answers with
// counts only, as a field's value must never leave the page.
export function fieldMask(action, { token, fieldNames, hideNested = false, restoreMs, paintMs }) {
  const MASKED = 'data-pill-screenshot-masked', OPAQUE = 'data-pill-screenshot-masked-opaque', HIDDEN = 'data-pill-screenshot-hidden';
  const masks = globalThis.__pillScreenshotMasks ||= new Map();
  // Repeated ids that no element has: more specific than a page's own !important rule.
  const strong = ':not(#pill_#pill_#pill_)';
  const clear = '-webkit-text-fill-color: transparent !important; text-shadow: none !important;';
  // A page's transition would fade the digits out while they are captured.
  const css = `[${MASKED}="1"]${strong} { -webkit-text-security: disc !important; text-security: disc !important; transition: none !important; }
[${OPAQUE}="1"]${strong} { color: transparent !important; ${clear} -webkit-text-stroke: 0 transparent !important; caret-color: transparent !important; }
[${OPAQUE}="1"]${strong}::selection { color: transparent !important; ${clear} }
[${HIDDEN}="1"]${strong} { visibility: hidden !important; transition: none !important; }`;

  const NO_TEXT = new Set(['hidden', 'button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file', 'range', 'color']);
  const DISCS = new Set(['text', 'search', 'tel', 'url', 'email', 'password', 'number']);
  const AUTOCOMPLETE = new Set(['cc-number', 'cc-csc', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'current-password', 'new-password']);
  const ATTRIBUTES = ['name', 'id', 'placeholder', 'aria-label', 'title', 'data-elements-stable-field-name', 'data-testid'];
  const names = new RegExp(fieldNames, 'i');
  const isNamed = text => {
    if (!text) return false;
    const cut = text.slice(0, 200);
    return names.test(cut) || names.test(cut.replace(/([a-z0-9])([A-Z])/g, '$1_$2')); // creditCardNumber
  };
  const luhn = digits => {
    let sum = 0;
    for (let i = 0; i < digits.length; i++) {
      let n = Number(digits[digits.length - 1 - i]);
      if (i % 2) { n *= 2; if (n > 9) n -= 9; }
      sum += n;
    }
    return sum % 10 === 0;
  };
  const holdsCard = value => (value.match(/\d+(?:[-.\s]{1,3}\d+)*/g) || []).some(run => {
    const groups = run.split(/\D+/);
    for (let i = 0; i < groups.length; i++) {
      for (let j = i, digits = ''; j < groups.length; j++) {
        digits += groups[j];
        if (digits.length > 19) break;
        if (digits.length >= 13 && luhn(digits)) return true;
      }
    }
    return false;
  });
  const isSensitive = field => field.getAttribute('data-pill-vault-masked') === '1' || field.type === 'password'
    || (field.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).some(part => AUTOCOMPLETE.has(part))
    || ATTRIBUTES.some(name => isNamed(field.getAttribute(name)))
    || [...field.labels || []].some(label => isNamed(label.textContent.trim()))
    || (field.localName !== 'select' && holdsCard(field.value));

  const rootsOf = (root, found = []) => {
    found.push(root);
    for (const element of root.querySelectorAll('*')) if (element.shadowRoot instanceof ShadowRoot) rootsOf(element.shadowRoot, found);
    return found;
  };
  const sensitiveFields = root => [...root.querySelectorAll('input, textarea, select')].filter(field => !NO_TEXT.has(field.type) && isSensitive(field));
  const isCovered = field => {
    const style = getComputedStyle(field);
    return (style.webkitTextSecurity === 'disc' && (field.localName === 'textarea' || (field.localName === 'input' && DISCS.has(field.type))))
      || (field.hasAttribute(OPAQUE) && style.webkitTextFillColor === 'rgba(0, 0, 0, 0)');
  };
  const isHidden = frame => getComputedStyle(frame).visibility === 'hidden';

  // A constructed sheet, as a page's Content-Security-Policy would block a <style> element, and report it.
  const cover = (mask, root) => {
    if (mask.roots.has(root)) return;
    mask.roots.add(root);
    root.adoptedStyleSheets = [...root.adoptedStyleSheets, mask.sheet];
  };
  const hide = (mask, frame) => {
    cover(mask, frame.getRootNode());
    mask.frames.add(frame);
    frame.setAttribute(HIDDEN, '1');
    return isHidden(frame);
  };
  const restore = () => {
    const mask = masks.get(token);
    if (!mask) return;
    masks.delete(token);
    clearTimeout(mask.timer);
    for (const root of mask.roots) root.adoptedStyleSheets = [...root.adoptedStyleSheets].filter(sheet => sheet !== mask.sheet);
    // Another server's capture of the same page may still need them.
    const inUse = root => [...root.adoptedStyleSheets || []].some(sheet => sheet.cssRules[0]?.selectorText?.includes(MASKED));
    for (const element of [...mask.fields, ...mask.frames]) {
      if (!inUse(element.getRootNode())) for (const name of [MASKED, OPAQUE, HIDDEN]) element.removeAttribute(name);
    }
  };

  // The second frame starts once the first, which has the mask, was drawn. A page that is not shown draws none until it
  // is captured. Asking it for one anyway can leave Chromium unable to finish that capture, or the ones after it.
  const drawn = state => document.visibilityState === 'hidden' ? { ...state, painted: false } : new Promise(resolve => {
    setTimeout(() => resolve({ ...state, painted: false }), paintMs);
    requestAnimationFrame(() => requestAnimationFrame(() => resolve({ ...state, painted: true })));
  });

  if (action === 'hide') return drawn({ covered: 1, uncovered: masks.has(token) && hide(masks.get(token), this) ? 0 : 1 });

  if (action === 'unmask') {
    const mask = masks.get(token);
    if (!mask) return { uncovered: 1 };
    try {
      // What the page drew, or uncovered, while it was captured.
      const fields = rootsOf(document).flatMap(sensitiveFields).filter(field => field.value && !(mask.fields.has(field) && isCovered(field)));
      const frames = [...mask.frames].filter(frame => frame.isConnected && !isHidden(frame));
      return { uncovered: fields.length + frames.length };
    } finally { restore(); }
  }

  const mask = { sheet: new CSSStyleSheet(), roots: new Set(), fields: new Set(), frames: new Set(), timer: setTimeout(restore, restoreMs) };
  mask.sheet.replaceSync(css);
  masks.set(token, mask);
  let uncovered = 0;
  for (const root of rootsOf(document)) {
    for (const field of sensitiveFields(root)) {
      cover(mask, root);
      mask.fields.add(field);
      field.setAttribute(MASKED, '1');
      if (!isCovered(field)) field.setAttribute(OPAQUE, '1');
      if (!isCovered(field)) uncovered++;
    }
    // Those of another origin. A fenced frame is never named to the caller, so it is hidden at any depth.
    for (const frame of root.querySelectorAll(hideNested ? 'iframe, frame, object, embed, fencedframe' : 'fencedframe')) if (!frame.contentDocument && !hide(mask, frame)) uncovered++;
  }
  const covered = mask.fields.size + mask.frames.size;
  return covered ? drawn({ covered, uncovered }) : { covered, uncovered, painted: true };
}

// Never quotes the page. Its words must not read as a lost connection either (see isStaleCdpError and errorTag).
function unmaskedError(where, cause) {
  return Object.assign(new Error(`No screenshot was taken: the card and password fields in ${where} could not be hidden first, so the image could have shown them. Wait for the page to finish loading and try again, or read it with dia_page_state.`, cause && { cause }),
    { unmasked: true });
}
const isGone = error => error?.cdpProtocolError === true && /No frame (?:for|with) given id|Frame with the given id (?:was not|does not)|Session with given id not found/i.test(error.message);
const isReloaded = error => error?.cdpProtocolError === true && /Cannot find (?:default )?(?:execution )?context|context (?:was|with) (?:destroyed|specified id)|navigated or closed/i.test(error.message);
// What one frame can cause. Anything else (a dialog, a cancelled call, a lost connection) ends the capture as it is.
const isFrameProblem = error => error?.unmasked === true || error?.cdpProtocolError === true || (error?.timeoutMs !== undefined && !error.tag);

async function settleAll(promises) {
  const settled = await Promise.allSettled(promises), failed = settled.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);
  if (failed.length) throw failed.find(error => !isFrameProblem(error)) || failed[0];
  return settled.map(({ value }) => value);
}

const framesOf = tree => tree?.frame?.id ? [{ id: tree.frame.id, url: tree.frame.url }, ...(tree.childFrames || []).flatMap(framesOf)] : [];

function createMask({ send, onEvent, timeoutMs }) {
  const token = randomUUID();
  let deadline; // for all iframe sessions together, from when the page itself is covered
  const top = { id: undefined, depth: 0, frames: [], parent: null, gone: false };
  const children = new Map();
  const stopEvents = onEvent(({ method, params, sessionId }) => {
    if (method === 'Target.attachedToTarget' && params?.targetInfo?.type === 'iframe') {
      const parent = sessionId ? children.get(sessionId) : top;
      if (!parent || children.has(params.sessionId)) return;
      const child = { id: params.sessionId, frameId: params.targetInfo.targetId, url: params.targetInfo.url, parent, depth: parent.depth + 1, frames: [], gone: false, hidden: false, started: false };
      // Chromium does not answer what it still had to do for a session that ended.
      child.left = new Promise((_, reject) => { child.leave = () => { child.gone = true; reject(unmaskedError('a frame')); }; });
      child.left.catch(() => {});
      children.set(child.id, child);
    } else if (method === 'Target.detachedFromTarget') children.get(params?.sessionId)?.leave();
  });

  const command = (session, method, params, { hiding = false } = {}) => {
    if (session === top) return send(method, params, { timeoutMs: hiding ? CLEAR_STEP_MS : timeoutMs });
    const left = hiding ? CHILD_STEP_MS : Math.max(1, Math.min(CHILD_STEP_MS, deadline - performance.now()));
    return Promise.race([send(method, params, { sessionId: session.id, timeoutMs: left }), session.left]);
  };
  const run = async (session, action, where, options) => {
    const reply = await command(session, 'Runtime.callFunctionOn', { functionDeclaration: fieldMask.toString(), ...where,
      arguments: [{ value: action }, { value: { token, fieldNames: SCREENSHOT_FIELD.source, restoreMs: RESTORE_MS, paintMs: PAINT_MS, ...options } }],
      returnByValue: true, awaitPromise: true, silent: true }, { hiding: action === 'hide' });
    const state = reply?.exceptionDetails ? null : reply?.result?.value;
    if (state?.uncovered !== 0) throw unmaskedError('the page');
    return state;
  };
  const attach = (session, autoAttach) => command(session, 'Target.setAutoAttach', { autoAttach, waitForDebuggerOnStart: false, flatten: true, ...(autoAttach ? { filter: [{ type: 'iframe' }] } : {}) });

  async function maskFrame(session, { id }) {
    for (let attempt = 0; ; attempt++) {
      try {
        const world = await command(session, 'Page.createIsolatedWorld', { frameId: id, worldName: WORLD, grantUniveralAccess: false });
        const executionContextId = world?.executionContextId;
        if (!Number.isInteger(executionContextId)) throw unmaskedError('the page');
        const frame = { executionContextId, covered: false };
        session.frames.push(frame); // before it runs: one that is given up on may still have covered fields
        const state = await run(session, 'mask', { executionContextId }, { hideNested: session.depth === MAX_DEPTH });
        frame.covered = true;
        return state;
      } catch (error) {
        if (attempt || !isReloaded(error)) throw error; // it loaded another document meanwhile
      }
    }
  }

  // From the document that holds the iframe, which answers when the iframe's own process does not.
  async function hideFrame(parent, frameId) {
    const { backendNodeId } = await command(parent, 'DOM.getFrameOwner', { frameId }, { hiding: true });
    for (const { executionContextId } of parent.frames) {
      let object;
      try { ({ object } = await command(parent, 'DOM.resolveNode', { backendNodeId, executionContextId }, { hiding: true })); }
      catch (error) { if (error?.cdpProtocolError) continue; throw error; } // not this document's
      if (object?.objectId) return run(parent, 'hide', { objectId: object.objectId });
    }
    throw unmaskedError('a frame');
  }
  async function hideOrFail(parent, { id, url }, error) {
    if (!isFrameProblem(error)) throw error;
    if (isPaymentHost(url)) throw unmaskedError(`the payment frame of ${new URL(url).hostname}`, error);
    try { await hideFrame(parent, id); }
    catch (failure) {
      if (isGone(failure)) return;
      throw isFrameProblem(failure) ? unmaskedError('a frame of the page', failure) : failure;
    }
  }

  async function maskSession(session) {
    const [main, ...nested] = framesOf((await command(session, 'Page.getFrameTree'))?.frameTree);
    if (!main) throw unmaskedError('the page');
    session.url = main.url || session.url;
    const watch = async () => {
      if (session.depth === MAX_DEPTH) return;
      // Off first: Chromium does not name again the iframes a mask that was cut short left attached.
      await settleAll([attach(session, false), attach(session, true)]);
    };
    const [state] = await settleAll([maskFrame(session, main), watch()]);
    await settleAll(nested.map(async frame => {
      try { await maskFrame(session, frame); }
      catch (error) { if (!isGone(error)) await hideOrFail(session, frame, error); }
    }));
    return state;
  }

  let started = 0;
  async function maskChild(child) {
    if (child.gone) return;
    if (child.parent.hidden) { child.hidden = true; return; }
    try {
      if (++started > MAX_CHILD_SESSIONS) throw unmaskedError('a frame');
      await maskSession(child);
    } catch (error) {
      if (child.gone || isGone(error)) return;
      await hideOrFail(child.parent, { id: child.frameId, url: child.url }, error);
      child.hidden = true;
    }
  }

  return {
    async apply() {
      try { await maskSession(top); }
      catch (error) { throw error?.cdpProtocolError === true ? unmaskedError('the page', error) : error; }
      for (;;) {
        deadline ??= performance.now() + CHILD_BUDGET_MS;
        const next = [...children.values()].filter(child => !child.started);
        if (!next.length) return;
        next.sort((a, b) => isPaymentHost(b.url) - isPaymentHost(a.url)); // so that ads never use up their sessions
        await settleAll(next.map(child => { child.started = true; return maskChild(child); }));
      }
    },
    // Whether every field stayed covered until now. Runs whatever became of the capture, or of the call it was for.
    async clear() {
      stopEvents();
      const always = { timeoutMs: CLEAR_STEP_MS, always: true };
      const uncover = async (session, { executionContextId }) => {
        try {
          const reply = await send('Runtime.callFunctionOn', { functionDeclaration: fieldMask.toString(), executionContextId,
            arguments: [{ value: 'unmask' }, { value: { token, fieldNames: SCREENSHOT_FIELD.source } }], returnByValue: true, silent: true }, { ...always, sessionId: session.id });
          return reply?.result?.value?.uncovered === 0;
        } catch (error) { return !isReloaded(error); } // a document that replaced it was not covered
      };
      const asked = [top, ...children.values()].filter(session => !session.gone).flatMap(session => session.frames.map(frame => [frame, uncover(session, frame)]));
      // One that never said it was covered is hidden or was not captured, and may not answer now either.
      const cleared = await Promise.all(asked.filter(([frame]) => frame.covered).map(([, answer]) => answer));
      try { await send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }, always); }
      catch { /* The next mask, or the end of the connection, detaches them. */ }
      return { covered: cleared.every(Boolean), attached: children.size > 0 };
    }
  };
}

// Runs `capture` with the page's card and password fields covered, and gives its result only if they stayed so.
// `page.send(method, params, { sessionId, timeoutMs, always })` sends one command on the capture's own connection
// (`always`: also once the call was cancelled), `page.onEvent(listener)` hands on its events until the function it
// returns is called, and `page.onDetach()` hears that sessions of its iframes ended.
export async function captureMasked(page, capture) {
  for (let attempt = 0; ; attempt++) {
    const mask = createMask(page);
    let result, state;
    try {
      await mask.apply();
      result = await capture();
    } finally {
      state = await mask.clear();
      if (state.attached) page.onDetach?.();
    }
    if (state.covered) return result;
    if (attempt) throw unmaskedError('the page, which kept changing,');
  }
}
