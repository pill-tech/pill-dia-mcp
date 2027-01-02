import { randomUUID } from 'node:crypto';
import { SCREENSHOT_FIELD } from './redact.js';

// A capture is pixels, which redact.js cannot read afterwards, so card, security code, expiry and password fields are
// covered in the page for as long as it takes. Checkout providers draw them as plain text inputs, mostly in iframes of
// another origin. Each such iframe is a DevTools target of its own, reached through a child session on the capture's
// own connection: a second connection would clear emulation when it left (see trackVolatile in cdp.js).
// A field that cannot be covered, or whose cover is not known to have been drawn, is never captured: its iframe is
// hidden, or the capture fails.
const WORLD = 'pill-screenshot-mask';
const MAX_CHILD_SESSIONS = 16, MAX_DEPTH = 3;
const CHILD_STEP_MS = 1500, CHILD_BUDGET_MS = 6000, CLEAR_STEP_MS = 2000;
// How long a document may take to draw its cover. A busy one draws only between its tasks.
const PAINT_MS = 4000, CHILD_PAINT_MS = 2500;
// How long the page may take, in all, to tell whether an iframe is in view, before its cover is waited for after all.
const VIEW_MS = 500, VIEW_STEP_MS = 50; // with less than the second left, it is not asked any more
const MAX_CAPTURES = 3;
// The page takes the mask off by itself if this process dies or loses the tab first. Longer than any capture may run.
const RESTORE_MS = 120_000;
// Hidden, these would look like a checkout with no card form, so the caller is told instead.
const PAYMENT_HOST = /(?:^|\.)(?:stripe\.(?:com|network)|adyen(?:payments)?\.com|braintree(?:gateway|payments|-api)\.com|paypal(?:objects)?\.com|checkout\.com|square(?:up|cdn)\.com|shopifycs\.com|worldpay\.com|cybersource\.com|authorize\.net|cardinalcommerce\.com|klarna\.com|mollie\.com|recurly\.com|spreedly\.com|verygoodvault\.com|basistheory\.com|paddle\.com|chargebee\.com|bluesnap\.com|razorpay\.com)$/;

export function isPaymentHost(url) {
  try { return PAYMENT_HOST.test(new URL(url).hostname.toLowerCase()); } catch { return false; }
}

// Runs in the page, in an isolated world, from its own source text: it can use nothing outside itself. It answers with
// counts only, as a field's value must never leave the page, and for a PDF with the page's address and title, which
// Chromium puts in it. `emulated`: the caller set the page's media type, so printing does not change it.
export function fieldMask(action, { token, fieldNames, restoreMs, paintMs, deadline, whetherShown = false, beyondViewport = false, print = false, emulated = false }) {
  const MASKED = 'data-pill-screenshot-masked', OPAQUE = 'data-pill-screenshot-masked-opaque', HIDDEN = 'data-pill-screenshot-hidden', PINNED = 'data-pill-screenshot-style';
  const masks = globalThis.__pillScreenshotMasks ||= new Map();
  // Repeated ids that no element has: more specific than a page's own !important rule.
  const strong = `:not(${`#pill_${token}`.repeat(3)})`;
  const clear = '-webkit-text-fill-color: transparent !important; text-shadow: none !important;';
  // A page's transition would fade the digits out while they are captured.
  const css = `[${MASKED}="1"]${strong} { -webkit-text-security: disc !important; text-security: disc !important; transition: none !important; }
[${OPAQUE}="1"]${strong} { color: transparent !important; ${clear} -webkit-text-stroke: 0 transparent !important; caret-color: transparent !important; }
[${OPAQUE}="1"]${strong}::selection { color: transparent !important; ${clear} }
[${HIDDEN}]${strong} { transition: none !important; }
[${HIDDEN}="1"]${strong} { visibility: hidden !important; }`;

  const FIELDS = 'input, textarea, select', FRAMES = 'iframe, frame, object, embed, fencedframe';
  const NO_TEXT = new Set(['hidden', 'button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file', 'range', 'color']);
  const DISCS = new Set(['text', 'search', 'tel', 'url', 'email', 'password', 'number']);
  const AUTOCOMPLETE = new Set(['cc-number', 'cc-csc', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'current-password', 'new-password']);
  const ATTRIBUTES = ['name', 'id', 'placeholder', 'aria-label', 'title', 'data-elements-stable-field-name', 'data-testid'];
  const names = new RegExp(fieldNames, 'i');
  const isNamed = text => {
    if (!text) return false;
    const cut = text.slice(0, 200);
    return names.test(cut) || names.test(cut.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/([a-z0-9])([A-Z])/g, '$1_$2')); // CVVCode, creditCardNumber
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
    || (field.getAttribute('aria-labelledby') || '').split(/\s+/).some(id => id && isNamed(field.getRootNode().getElementById?.(id)?.textContent.trim()))
    || (field.localName !== 'select' && holdsCard(field.value));

  const rootsOf = (root, found = []) => {
    found.push(root);
    for (const element of root.querySelectorAll('*')) if (element.shadowRoot instanceof ShadowRoot) rootsOf(element.shadowRoot, found);
    return found;
  };
  const sensitiveFields = root => [...root.querySelectorAll(FIELDS)].filter(field => !NO_TEXT.has(field.type) && isSensitive(field));
  const isHidden = element => getComputedStyle(element).visibility === 'hidden';
  const canHaveDots = field => field.localName === 'textarea' || (field.localName === 'input' && DISCS.has(field.type));
  // A PDF keeps the digits of text that is drawn transparent, to be selected and copied, so there the field goes instead.
  // That another server's screenshot made the text transparent is not enough either.
  const isCovered = field => {
    const style = getComputedStyle(field);
    return (field.hasAttribute(HIDDEN) && isHidden(field)) || (style.webkitTextSecurity === 'disc' && canHaveDots(field))
      // An inline !important style still wins over the rules above.
      || (!print && field.hasAttribute(OPAQUE) && style.webkitTextFillColor === 'rgba(0, 0, 0, 0)' && style.textShadow === 'none'
        && (style.webkitTextStrokeWidth === '0px' || style.webkitTextStrokeColor === 'rgba(0, 0, 0, 0)'));
  };
  // No one is told when the page drops or changes a style sheet, also this one's, so for a PDF the cover is in the element's
  // own style too. There it wins over any rule of the page's, and the observer is told when it goes. What the page had there
  // is kept in an attribute, as another server may be the last to put it back, and here, as the page can change that one.
  const DOTS = ['-webkit-text-security', 'disc'], GONE = ['visibility', 'hidden'];
  const hasPin = (element, [name, value]) => element.style.getPropertyValue(name) === value && element.style.getPropertyPriority(name) === 'important';
  const isPinned = element => hasPin(element, GONE) || (canHaveDots(element) && hasPin(element, DOTS));
  const keptStyle = (mask, element) => {
    try {
      const kept = JSON.parse(element.getAttribute(PINNED));
      if (kept?.was && typeof kept.was === 'object') return kept;
    } catch { /* The page wrote it. */ }
    return mask?.styles.get(element);
  };
  const pin = (mask, element, [name, value]) => {
    if (hasPin(element, [name, value])) return;
    const kept = keptStyle(mask, element) || { bare: !element.hasAttribute('style'), was: {} };
    mask.styles.set(element, kept);
    kept.was[name] ||= [element.style.getPropertyValue(name), element.style.getPropertyPriority(name)];
    element.setAttribute(PINNED, JSON.stringify(kept));
    element.style.setProperty(name, value, 'important');
  };
  const unpin = (mask, element) => {
    const kept = keptStyle(mask, element);
    if (!kept) return;
    for (const [name, value] of [DOTS, GONE]) {
      if (!Array.isArray(kept.was[name]) || !hasPin(element, [name, value])) continue;
      if (kept.was[name][0]) element.style.setProperty(name, ...kept.was[name]);
      else element.style.removeProperty(name);
    }
    if (kept.bare && !element.getAttribute('style')) element.removeAttribute('style');
  };
  const coverField = (mask, field) => {
    cover(mask, field.getRootNode());
    mask.fields.add(field);
    field.setAttribute(MASKED, '1');
    if (print && canHaveDots(field)) pin(mask, field, DOTS);
    if (isCovered(field)) return true;
    if (print) { field.setAttribute(HIDDEN, '1'); pin(mask, field, GONE); }
    else field.setAttribute(OPAQUE, '1');
    return isCovered(field);
  };

  const hasSheet = (mask, root) => [...root.adoptedStyleSheets].includes(mask.sheet);
  // A constructed sheet, as a page's Content-Security-Policy would block a <style> element, and report it.
  const cover = (mask, root) => {
    // What was taken out of the page has no style sheets. One that the page dropped is put back.
    if (!('adoptedStyleSheets' in root) || hasSheet(mask, root)) return;
    root.adoptedStyleSheets = [...root.adoptedStyleSheets, mask.sheet];
    mask.roots.add(root);
  };
  const hide = (mask, frame) => {
    const wasKnown = mask.frames.has(frame), wasHidden = frame.hasAttribute(HIDDEN); // maybe by another server's capture
    cover(mask, frame.getRootNode());
    mask.frames.add(frame);
    frame.setAttribute(HIDDEN, '1');
    if (print) pin(mask, frame, GONE);
    if (isHidden(frame)) return true;
    if (print) return false; // no PDF is made then
    // The page's own style wins. The caller may have its cover drawn instead, so 'unmask' must not expect it to be hidden.
    if (!wasKnown) mask.frames.delete(frame);
    if (!wasHidden) frame.removeAttribute(HIDDEN);
    return false;
  };
  // What `ask` tells of a frame as the page has it, though it is hidden here or for another server's capture, which still
  // needs that: it is hidden again at once, before anything can be drawn. Its own transition stays off meanwhile, or it
  // would only begin to show. For a PDF, it is hidden in its own style too.
  const asPageHasIt = (frame, ask) => {
    const before = frame.getAttribute(HIDDEN), wasPinned = hasPin(frame, GONE);
    frame.setAttribute(HIDDEN, '0');
    if (wasPinned) unpin(masks.get(token), frame);
    try { return ask(); }
    finally {
      if (wasPinned && !hasPin(frame, GONE)) frame.style.setProperty(...GONE, 'important');
      if (before === null) frame.removeAttribute(HIDDEN); else frame.setAttribute(HIDDEN, before);
    }
  };
  const restore = () => {
    const mask = masks.get(token);
    if (!mask) return;
    masks.delete(token);
    clearTimeout(mask.timer);
    mask.observer.disconnect();
    for (const { observer } of mask.left) observer.disconnect();
    mask.media?.removeEventListener('change', mask.onPrint);
    for (const name of ['beforeprint', 'afterprint']) window.removeEventListener(name, mask.onPrint);
    // Another server's capture of the same page may still need them.
    const inUse = root => [...root.adoptedStyleSheets || []].some(sheet => sheet !== mask.sheet && sheet.cssRules[0]?.selectorText?.includes(MASKED));
    // Nor may that one know all that was covered here, so the last to leave puts back what any of them pinned.
    const pinned = [...mask.roots].flatMap(root => [...root.querySelectorAll(`[${PINNED}]`)]);
    const done = [...new Set([...mask.fields, ...mask.frames, ...pinned])].filter(element => !inUse(element.getRootNode()));
    for (const element of done) unpin(mask, element);
    // Shown while its own transition is still off. It would run otherwise, and one with a delay would keep the iframe out
    // of the next image as well.
    const hidden = done.filter(element => mask.frames.has(element) || element.hasAttribute(HIDDEN));
    for (const element of hidden) element.setAttribute(HIDDEN, '0');
    for (const element of hidden) isHidden(element); // has the style worked out
    for (const root of mask.roots) root.adoptedStyleSheets = [...root.adoptedStyleSheets].filter(sheet => sheet !== mask.sheet);
    if (mask.pulse) document.adoptedStyleSheets = [...document.adoptedStyleSheets].filter(sheet => sheet !== mask.pulse);
    for (const element of done) for (const name of [MASKED, OPAQUE, HIDDEN, PINNED]) element.removeAttribute(name);
  };

  // A PDF has the title, and the address in its header or footer, as they are while it is made.
  const noteAddress = mask => {
    const now = [location.href, document.title];
    if (window === top && !mask.addresses.some(seen => seen.every((text, i) => text === now[i]))) mask.addresses.push(now);
  };

  // Chromium finishes the capture of a tab in the background only once it draws again after it was asked, which a page
  // that was just drawn may never do. So a dot is animated meanwhile, too faint to change a pixel of the image. That makes a
  // capture that never ends much rarer, but does not rule it out. Without any opacity, or in a transparent color, the dot
  // would not be drawn at all. An !important rule overrides an animation, so the opacity has none, and the dot is taken
  // out again where a rule of the page's own gives it another.
  const pulse = () => {
    const free = ['::after', '::before'].find(name => ['none', 'normal'].includes(getComputedStyle(document.documentElement, name).content));
    if (!free) return undefined;
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`@keyframes pill_${token} { from { opacity: 0.0002; } to { opacity: 0.0015; } }
:root${strong}${free} { all: initial; content: "" !important; display: block !important; visibility: visible !important; position: fixed !important; inset: auto 0 0 auto !important; width: 2px !important; height: 2px !important;
  background: #000 !important; pointer-events: none !important; z-index: 2147483647 !important; animation: pill_${token} 0.5s linear infinite !important; }`);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    if (Number(getComputedStyle(document.documentElement, free).opacity) < 0.002) return sheet;
    document.adoptedStyleSheets = [...document.adoptedStyleSheets].filter(other => other !== sheet);
    return undefined;
  };

  // Whether what is covered now was drawn. An animation frame only says that Chromium began to: one that is slow to draw,
  // as after a tab in the background is woken, is captured as it was before. Chromium names an element it was asked to time
  // only after it handed on the frame that first shows it, so a mark is put in the page, too faint to change a pixel. It
  // keeps changing, as Chromium may tell of a frame only with a later one. A page that is not shown draws nothing. Asking it
  // for a frame anyway can leave Chromium unable to finish its capture, or the ones after it, so this waits until it is shown.
  if (action === 'drawn') return new Promise(resolve => {
    const mark = document.createElementNS('http://www.w3.org/1999/xhtml', 'span');
    let ended = false;
    const end = painted => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', start);
      observer.disconnect();
      mark.remove();
      resolve({ uncovered: 0, painted });
    };
    const observer = new PerformanceObserver(list => { if (list.getEntries().some(({ element }) => element === mark)) end(true); });
    const change = faint => {
      if (ended) return;
      mark.style.setProperty('opacity', faint ? '0.0005' : '0.0015', 'important');
      requestAnimationFrame(() => change(!faint));
    };
    const start = () => {
      if (document.visibilityState === 'hidden') return;
      document.removeEventListener('visibilitychange', start);
      observer.observe({ type: 'element' });
      mark.setAttribute('elementtiming', 'pill-screenshot');
      mark.setAttribute('aria-hidden', 'true');
      mark.textContent = '.';
      mark.style.cssText = 'all: initial !important; position: fixed !important; inset: 0 auto auto 0 !important; font: 16px monospace !important; color: #000 !important; pointer-events: none !important; z-index: 2147483647 !important;';
      change(true);
      document.documentElement.append(mark);
    };
    const timer = setTimeout(end, paintMs, false);
    document.addEventListener('visibilitychange', start);
    start();
  });

  if (action === 'pulse') {
    const mask = masks.get(token);
    if (mask) mask.pulse = pulse();
    return { uncovered: 0 };
  }

  // 'leaveOut' hides an iframe only if it is not in view, and in the same step, so that it cannot come into view between.
  if (action === 'hide' || action === 'leaveOut') {
    const always = action === 'hide';
    if (!this.isConnected) return { covered: 0, uncovered: 0, shown: !always };
    if (this.ownerDocument !== document) return { wrongDocument: true, uncovered: 0 }; // its own document must hide it
    const hideThis = () => ({ covered: 1, uncovered: masks.has(token) && hide(masks.get(token), this) ? 0 : 1 });
    // One without opacity may be about to fade in, and is drawn meanwhile, so it is not left out early.
    const isShown = () => this.checkVisibility({ opacityProperty: always, visibilityProperty: true });
    // Before it is hidden here. Another server's capture may have hidden it, or an answer that was not waited for.
    const isVisible = this.hasAttribute(HIDDEN) ? asPageHasIt(this, isShown) : isShown();
    const state = always ? hideThis() : undefined;
    if (always && !whetherShown) return state;
    const hasSize = () => { const { width, height } = this.getBoundingClientRect(); return width > 0 && height > 0; };
    // One that is not in view is watched until it is uncovered. If it comes into view, the image may have an empty place
    // where the page shows it. Nothing tells of one that had no size, or that the page did not show, so 'unmask' asks.
    const left = { frame: this, seen: false, hadSize: hasSize(), hasSize, isVisible, isShown };
    const watch = () => { const mask = masks.get(token); if (mask) mask.left.push(left); else left.observer.disconnect(); };
    // The caller no longer waits, and has the cover drawn instead, which an iframe that is hidden now would not be.
    const isLate = () => !always && Date.now() > deadline;
    return new Promise(resolve => {
      let answered = false, timer;
      const answer = inView => {
        if (answered) return;
        answered = true;
        clearTimeout(timer);
        const shown = inView || isLate();
        const reply = { ...state || (shown ? { covered: 0, uncovered: 0 } : hideThis()), shown };
        if (shown || reply.uncovered) left.observer.disconnect(); else watch();
        resolve(reply);
      };
      left.note = entries => { if (answered && entries.some(({ isIntersecting }) => isIntersecting)) left.seen = true; };
      // Whether the image would have had it: not when it is scrolled away, has no size, or is in a closed part of the page.
      // One at the very edge, or without a size in view, may be about to be shown, so it is not left out early either.
      left.observer = new IntersectionObserver(entries => {
        left.note(entries);
        const { isIntersecting, intersectionRect: { width, height } } = entries.at(-1);
        answer(always ? width > 0 && height > 0 : isIntersecting);
      }, { threshold: [0, 1e-7], ...beyondViewport ? { rootMargin: '1000000px' } : {} }); // the second tells when an edge becomes more
      left.observer.observe(this);
      if (isVisible && !isLate()) timer = setTimeout(answer, paintMs, true);
      else answer(false);
    });
  }

  if (action === 'unmask') {
    const mask = masks.get(token);
    if (!mask) return { uncovered: 1, lost: true };
    try {
      if (print) noteAddress(mask);
      // What the page added, drew or uncovered while it was captured, also if it took it out again. A frame put back in
      // the page loads its document again.
      mask.note(mask.observer.takeRecords());
      const roots = rootsOf(document), added = [...mask.added].flatMap(element => [...rootsOf(element), ...element.shadowRoot instanceof ShadowRoot ? rootsOf(element.shadowRoot) : []]);
      const fields = new Set(roots.flatMap(sensitiveFields).filter(field => field.value && !(mask.fields.has(field) && isCovered(field))));
      const others = [...mask.added, ...added.flatMap(root => [...root.querySelectorAll(`${FIELDS}, ${FRAMES}`)])];
      for (const field of others) if (field.matches(FIELDS) && !NO_TEXT.has(field.type) && field.value && !mask.fields.has(field) && isSensitive(field)) fields.add(field);
      const frames = new Set([...mask.frames].filter(frame => frame.isConnected && !isHidden(frame)));
      for (const frame of roots.flatMap(root => [...root.querySelectorAll(FRAMES)])) if (!mask.known.has(frame)) frames.add(frame);
      for (const frame of others) if (frame.matches(FRAMES)) frames.add(frame);
      for (const left of mask.left) {
        const { frame, observer, hadSize, hasSize, isVisible, isShown } = left;
        left.note(observer.takeRecords());
        if (!frame.isConnected || !(left.seen || (!hadSize && hasSize()))) continue;
        if (isVisible || asPageHasIt(frame, isShown)) frames.add(frame);
      }
      if (!print) return { uncovered: fields.size + frames.size };
      // Chromium prints the page's own document whatever else it prints, so one that was not told of it was not checked.
      const told = mask.printed || (mask.announced && (emulated || mask.wasPrint)), checked = window !== top || told;
      const kept = !mask.shownInPrint && checked && [...mask.roots].every(root => hasSheet(mask, root));
      // Once a field was seen to show, nothing is checked anymore. Where the media did not change, as with a type that another
      // server set, the last check never came. Either way the page may have taken a field out since. A page that was told of
      // both was checked until the end, and may well take out after it what it had added for the print.
      const unchecked = mask.announced && !told;
      const taken = mask.taken || (unchecked && mask.gone) || ((mask.shownInPrint || unchecked) && [...mask.fields].some(field => !field.isConnected && field.value));
      // An iframe that was not told is let through above, but not with a field that was gone.
      return { uncovered: fields.size + frames.size + (kept && !taken ? 0 : 1), shownInPrint: mask.shownInPrint, taken, addresses: mask.addresses };
    } finally { restore(); }
  }

  const note = records => { for (const { addedNodes } of records) for (const node of addedNodes) if (node.nodeType === Node.ELEMENT_NODE) mask.added.add(node); };
  const mask = { sheet: new CSSStyleSheet(), roots: new Set(), fields: new Set(), frames: new Set(), known: new Set(), added: new Set(), left: [], styles: new Map(), addresses: [], shownInPrint: false, taken: false, gone: false,
    note, observer: new MutationObserver(records => { note(records); if (print) mask.onChange(); }), timer: setTimeout(restore, restoreMs) };
  mask.sheet.replaceSync(css);
  masks.set(token, mask);
  const observe = root => mask.observer.observe(root, { childList: true, subtree: true, ...(print ? { attributes: true, characterData: true } : {}) });
  if (print) {
    noteAddress(mask);
    // What the page does before it is printed can add, change or take out fields. Chromium first sends beforeprint, then
    // tells of the change of media once the rules for print hold, and then lays the page out for the PDF. With a media type
    // of the caller's own, the media does not change.
    // `again`: after a change the page made once it was checked. Then a field that lost its cover is not covered anew, as
    // the page could undo that forever.
    const check = (again, missed) => {
      try {
        noteAddress(mask);
        const roots = rootsOf(document);
        for (const field of mask.fields) {
          // One that was taken out may have left what it held as text. If not `missed`, the check that is still to come tells,
          // and `gone` counts only if that never came: the page may have put the field back by then.
          if (!field.isConnected) { if (field.value) { if (missed) mask.shownInPrint = mask.taken = true; else mask.gone = true; } }
          else if (!(again ? isPinned(field) && isCovered(field) : coverField(mask, field))) mask.shownInPrint = true;
        }
        for (const field of roots.flatMap(sensitiveFields)) if (!mask.fields.has(field) && !coverField(mask, field)) mask.shownInPrint = true;
        for (const frame of mask.frames) if (frame.isConnected && !(again ? isPinned(frame) && isHidden(frame) : hide(mask, frame))) mask.shownInPrint = true;
        roots.forEach(observe);
        note(mask.observer.takeRecords()); // its own changes, and the page's that were just checked
        return true;
      } catch { mask.shownInPrint = true; return false; }
    };
    mask.media = matchMedia('print');
    mask.wasPrint = mask.media.matches;
    mask.onPrint = ({ type, isTrusted, timeStamp }) => {
      if (!isTrusted) return; // the page's own, which says nothing of a print
      if (type === 'afterprint') {
        mask.printing = false;
        // Found only once the PDF was laid out, as the page put back what it changed.
        if (mask.shownAt > timeStamp) mask.shownInPrint = mask.taken = false;
      } else if (type === 'beforeprint') {
        mask.printing = true;
        mask.announced = check(false, true);
      } else if ((mask.printing = mask.media.matches)) mask.printed = check(false, true);
    };
    // Runs after each of the page's own listeners, also one that is told of the print after this was. Not before the check
    // that is still to come once the media changed, nor after the print, when the page may put back what it changed. Chromium
    // tells the listeners of a window in the order they were added, capturing or not, so the page's may be told of the end
    // before this is: then only the time shows that it was over. Where the media does not change, no other check comes.
    mask.onChange = () => {
      const changed = mask.media.matches !== mask.wasPrint;
      if (!mask.printing || mask.shownInPrint || !(changed ? mask.printed : mask.announced && !mask.printed)) return;
      check(true, changed || emulated || mask.wasPrint);
      // The clock is coarse, so this waits for its next step (0.1 ms): a time that is the same as the end's is not after it.
      if (mask.shownInPrint) for (let i = 0, now = performance.now(); i < 1e5 && (mask.shownAt = performance.now()) === now; i++);
    };
    mask.media.addEventListener('change', mask.onPrint);
    for (const name of ['beforeprint', 'afterprint']) window.addEventListener(name, mask.onPrint);
  }
  let uncovered = 0;
  for (const root of rootsOf(document)) {
    observe(root);
    for (const field of sensitiveFields(root)) if (!coverField(mask, field)) uncovered++;
    for (const frame of root.querySelectorAll(FRAMES)) {
      mask.known.add(frame);
      // It is never named to the caller, who hides or covers the others.
      if (frame.localName === 'fencedframe' && !hide(mask, frame)) uncovered++;
    }
  }
  return { covered: mask.fields.size + mask.frames.size, uncovered, asleep: document.visibilityState === 'hidden', ...(print ? { addresses: mask.addresses } : {}) };
}

// Never quotes the page. Its words must not read as a lost connection either (see isStaleCdpError and errorTag).
function unmaskedError(print, where, cause, advice = 'Wait for the page to finish loading and try again, or read it with dia_page_state') {
  return Object.assign(new Error(`${print ? 'No PDF was made' : 'No screenshot was taken'}: the card and password fields in ${where} could not be hidden first, so the ${print ? 'PDF' : 'image'} could have shown them. ${advice}.`, cause && { cause }),
    { unmasked: true });
}
const SHOWN_IN_PRINT = 'the page, whose own script shows, changes or takes them out when it is printed,';
const shownInPrintError = () => unmaskedError(true, SHOWN_IN_PRINT, undefined, 'Trying again will not help, as the page does that each time. Take a screenshot instead, or read it with dia_page_state');
// The documents that are neither printed nor captured again until they are loaded anew. A page that puts the text of its
// field in its place as it is printed puts the field back once it is told that the print is over. Chromium
// tells it when it next draws the page, so late for a busy one, and never for a tab in the background. Until then the digits are
// text like any other, which the next PDF or image would have: no field is left to cover. `taken`: whether the page was seen to
// do that, or did not tell, as it was too busy or a dialog held it. Each document is kept by itself, also when another one in its
// frame did so after it. Chromium 151 and 161 load a printed page anew when the tab goes back to it, but call that "support
// pending": they show any other page again as it was left, with the same ids. Another server, or this one once it is started
// again, does not know them: whatever it could leave in the page to tell, the page could see and take out.
const uncoverable = new Map(); // `documentKey` to { taken, targetId }
const documentKey = (frameId, loaderId) => JSON.stringify([frameId, loaderId]);
// They go with their tab. No connection is open to tell when a frame goes, and one that a list lacks can come back: that of a
// page which Chromium keeps to go back to is in none meanwhile. To be called before all targets are asked for, and what it gives
// with the ids of those there are: a tab that came since then is not missed in a list that was made before it.
export function refusedInClosedTabs() {
  const known = new Set([...uncoverable.values()].map(({ targetId }) => targetId));
  return targetIds => {
    const open = new Set(targetIds);
    for (const [key, { targetId }] of uncoverable) if (targetId !== undefined && known.has(targetId) && !open.has(targetId)) uncoverable.delete(key);
  };
}
const uncoverableError = (print, taken) => Object.assign(taken
  ? unmaskedError(print, print ? SHOWN_IN_PRINT : 'the page, whose own script took them out when it was printed,', undefined, `The page may hold them as text now, so load it again before you capture it${print ? '. Another PDF will not help, as the page does that each time: take a screenshot then' : ''}`)
  : unmaskedError(print, 'the page, which did not answer in time once it was printed,', undefined, 'Load the page again and try again'), { uncoverable: true });
const isGone = error => error?.cdpProtocolError === true && /No frame (?:for|with) given id|Frame with the given id (?:was not|does not)|Session with given id not found/i.test(error.message);
const isReloaded = error => error?.cdpProtocolError === true && /Cannot find (?:default )?(?:execution )?context|context (?:was|with) (?:destroyed|specified id)|navigated or closed/i.test(error.message);
// What one frame can cause. Anything else (a dialog, a cancelled call, a lost connection) ends the capture as it is.
const isFrameProblem = error => error?.unmasked === true || error?.cdpProtocolError === true || (error?.timeoutMs !== undefined && !error.tag);

async function settleAll(promises) {
  const settled = await Promise.allSettled(promises), failed = settled.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);
  if (failed.length) throw failed.find(error => !isFrameProblem(error)) || failed[0];
  return settled.map(({ value }) => value);
}

const framesOf = (tree, parentId) => tree?.frame?.id
  ? [{ id: tree.frame.id, loaderId: tree.frame.loaderId, url: tree.frame.url, parentId }, ...(tree.childFrames || []).flatMap(child => framesOf(child, tree.frame.id))] : [];

function createMask({ send, onEvent, targetId, timeoutMs, holdUntilRun, refusedAddress, beyondViewport = false, focusEmulated = false, print = false, emulated = false }) {
  const refusal = (...args) => unmaskedError(print, ...args);
  const token = randomUUID();
  let deadline; // for all iframe sessions together, from when the page itself is covered
  let shownInPrint = false, mustLoad; // as `uncoverable` has it, when this print put a document there
  let secret; // why it refuses the PDF, if the page's address or title does
  let asleep = false, awake = false, filmed; // whether this mask started a screencast, once it tried to
  // A session's `frames` are the documents its process holds, `hidden` the ids of those its page hides.
  const top = { id: undefined, depth: 0, frames: [], hidden: new Set(), parent: null, gone: false, out: false };
  const children = new Map();
  const stopEvents = onEvent(({ method, params, sessionId }) => {
    if (method === 'Target.attachedToTarget' && params?.targetInfo?.type === 'iframe') {
      const parent = sessionId ? children.get(sessionId) : top;
      if (!parent || children.has(params.sessionId)) return;
      const child = { id: params.sessionId, frameId: params.targetInfo.targetId, url: params.targetInfo.url, parent, depth: parent.depth + 1, frames: [], hidden: new Set(), gone: false, out: false, started: false };
      // Chromium does not answer what it still had to do for a session that ended.
      child.left = new Promise((_, reject) => { child.leave = () => { child.gone = true; reject(refusal('a frame')); }; });
      child.left.catch(() => {});
      children.set(child.id, child);
    } else if (method === 'Target.detachedFromTarget') children.get(params?.sessionId)?.leave();
  });
  // In an iframe that is hidden, so nothing in it can be in the image.
  const isOut = session => session !== null && (session.out || isOut(session.parent));
  const isFrameOut = (session, id) => {
    for (let at = id; at; at = session.frames.find(frame => frame.id === at)?.parentId) if (session.hidden.has(at)) return true;
    return isOut(session);
  };

  // `optional`: when the page does not answer in time, that says nothing about the tab.
  const command = (session, method, params, { ms, optional } = {}) => {
    if (session === top) return send(method, params, { timeoutMs: Math.min(timeoutMs, ms ?? Infinity), optional });
    return Promise.race([send(method, params, { sessionId: session.id, timeoutMs: ms ?? Math.max(1, Math.min(CHILD_STEP_MS, deadline - performance.now())) }), session.left]);
  };
  const run = async (session, action, where, options, ms, optional) => {
    const reply = await command(session, 'Runtime.callFunctionOn', { functionDeclaration: fieldMask.toString(), ...where,
      arguments: [{ value: action }, { value: { token, fieldNames: SCREENSHOT_FIELD.source, print, emulated, ...options } }],
      returnByValue: true, awaitPromise: true, silent: true }, { ms, optional });
    const state = reply?.exceptionDetails ? null : reply?.result?.value;
    if (state?.uncovered !== 0) throw refusal('the page');
    return state;
  };
  const attach = (session, autoAttach) => command(session, 'Target.setAutoAttach', { autoAttach, waitForDebuggerOnStart: false, flatten: true, ...(autoAttach ? { filter: [{ type: 'iframe' }] } : {}) });

  const refusedIn = addresses => Array.isArray(addresses) ? addresses.map(address => refusedAddress?.(...address)).find(Boolean) : undefined;
  async function maskFrame(session, { id, loaderId, url, parentId }) {
    const refuseKnown = () => {
      const known = uncoverable.get(documentKey(id, loaderId));
      if (known) throw uncoverableError(print, known.taken);
    };
    for (let attempt = 0; ; attempt++) {
      try {
        refuseKnown();
        const world = await command(session, 'Page.createIsolatedWorld', { frameId: id, worldName: WORLD, grantUniveralAccess: false });
        const executionContextId = world?.executionContextId;
        if (!Number.isInteger(executionContextId)) throw refusal('the page');
        // The frame may have loaded another document since it was listed, and then that is the one this world is in. For as long
        // as the world answers, its document is the one named now: what that does as it is printed must be held against it.
        if (print || attempt) {
          const now = framesOf((await command(session, 'Page.getFrameTree'))?.frameTree).find(frame => frame.id === id);
          if (now) loaderId = now.loaderId; // one that is gone has no world either
          refuseKnown();
        }
        const frame = { id, loaderId, url, parentId, executionContextId, covered: false, undrawn: false };
        session.frames.push(frame); // before it runs: one that is given up on may still have covered fields
        const state = await run(session, 'mask', { executionContextId }, { restoreMs: RESTORE_MS });
        frame.covered = true;
        frame.undrawn = state.covered > 0;
        if (session === top && state.asleep) asleep = true;
        const refused = print && session === top && id === session.main && refusedIn(state.addresses);
        if (refused) throw refused;
        return;
      } catch (error) {
        if (attempt || !isReloaded(error)) throw error; // it loaded another document meanwhile
      }
    }
  }

  // From the document that holds the iframe, which answers when the iframe's own process does not. Whether it is shown.
  async function hideFrame(parent, frameId, whetherShown, action = 'hide') {
    const optional = action === 'leaveOut', until = performance.now() + Math.min(timeoutMs, VIEW_MS), step = parent === top ? CLEAR_STEP_MS : CHILD_STEP_MS;
    const limit = () => {
      if (!optional) return step;
      const ms = until - performance.now();
      if (ms < VIEW_STEP_MS) throw refusal('a frame');
      return ms;
    };
    const { backendNodeId } = await command(parent, 'DOM.getFrameOwner', { frameId }, { ms: limit(), optional });
    for (const frame of parent.frames.filter(({ covered }) => covered)) {
      const { executionContextId } = frame;
      let object;
      try { ({ object } = await command(parent, 'DOM.resolveNode', { backendNodeId, executionContextId }, { ms: limit(), optional })); }
      catch (error) { if (error?.cdpProtocolError) continue; throw error; } // not this document's
      if (!object?.objectId) continue;
      // The page has half of it, so that its answer is still waited for. After that it must not hide the iframe any more.
      const ms = limit();
      const state = await run(parent, action, { objectId: object.objectId }, { whetherShown, beyondViewport, paintMs: ms / 2, ...optional ? { deadline: Date.now() + ms / 2 } : {} }, ms, optional);
      if (state.wrongDocument) continue; // Chromium hands a node to any document of the same process
      if (optional && state.shown !== false) return true; // not hidden
      parent.hidden.add(frameId);
      frame.undrawn = true;
      return state.shown !== false;
    }
    throw refusal('a frame');
  }
  async function hideOrFail(parent, { id, url }, error) {
    if (!isFrameProblem(error)) throw error;
    const payment = isPaymentHost(url);
    let shown;
    if (payment) await wake(); // or its page cannot tell
    try { shown = await hideFrame(parent, id, payment); }
    catch (failure) {
      if (isGone(failure)) return;
      if (!isFrameProblem(failure)) throw failure;
      if (!payment) throw refusal('a frame of the page', failure);
      shown = true;
    }
    // Chromium does not draw one that is scrolled away, however long the caller waits.
    if (payment && shown) throw refusal(`the payment frame of ${new URL(url).hostname}`, error, error.uncoverable ? 'Load the page again before you capture it, as that frame may hold them as text since it was printed' : beyondViewport && !print ? 'Scroll that frame into view and try again, or read it with dia_page_state' : undefined);
  }

  async function maskSession(session) {
    const [main, ...nested] = framesOf((await command(session, 'Page.getFrameTree'))?.frameTree);
    if (!main) throw refusal('the page');
    session.url = main.url || session.url;
    session.main = main.id;
    // Off first: Chromium does not name again the iframes a mask that was cut short left attached.
    await settleAll([maskFrame(session, main), attach(session, false), attach(session, true)]);
    // A document before those in it, as it is the one that can hide them.
    for (let within = [main.id], left = nested; left.length;) {
      const next = left.filter(({ parentId }) => within.includes(parentId));
      left = left.filter(frame => !next.includes(frame));
      within = next.map(({ id }) => id);
      await settleAll(next.map(async frame => {
        if (isFrameOut(session, frame.parentId)) return;
        try { await maskFrame(session, frame); }
        catch (error) { if (!isGone(error)) await hideOrFail(session, frame, error); }
      }));
    }
  }

  let started = 0;
  async function hideChild(child, error) {
    if (child.gone || isGone(error)) return;
    await hideOrFail(child.parent, { id: child.frameId, url: child.url }, error);
    child.out = true;
  }
  async function maskChild(child) {
    if (child.gone || isOut(child)) return;
    try {
      // Those nested too deep are only attached to be told of, also ones that load late or that no script can find.
      if (child.depth > MAX_DEPTH || ++started > MAX_CHILD_SESSIONS) throw refusal('a frame');
      await maskSession(child);
    } catch (error) { await hideChild(child, error); }
  }
  async function maskChildren() {
    for (;;) {
      deadline ??= performance.now() + CHILD_BUDGET_MS;
      const next = [...children.values()].filter(child => !child.started);
      if (!next.length) return;
      next.sort((a, b) => isPaymentHost(b.url) - isPaymentHost(a.url)); // so that ads never use up their sessions
      await settleAll(next.map(child => { child.started = true; return maskChild(child); }));
    }
  }

  // A tab in the background draws nothing until it is told that it is in front, which no one sees.
  async function wake() {
    if (!asleep || awake) return;
    awake = true;
    try { await command(top, 'Emulation.setFocusEmulationEnabled', { enabled: true }); }
    catch (error) { if (!isFrameProblem(error)) throw error; } // so nothing will be drawn
  }
  // For a tab in the background, Chromium does not tell what was drawn, or hands it on only once a second, unless something
  // films it. Of so many frames it sends none, so no pixel of the page leaves it. A caller's own screencast does as well.
  async function film() {
    if (filmed !== undefined) return;
    filmed = true; // before it is known, so that clear() ends one that is given up on
    try { await command(top, 'Page.startScreencast', { format: 'jpeg', maxWidth: 64, maxHeight: 64, everyNthFrame: 0x7fffffff }, { ms: CLEAR_STEP_MS }); }
    catch (error) {
      if (!isFrameProblem(error)) throw error;
      if (error.cdpProtocolError) filmed = false;
    }
  }
  // Chromium does not draw an iframe of another site that is scrolled away, so waiting for its cover to be drawn would only
  // hold up the image. Whether the frame is out of view, and hidden for it. The page itself is asked, about its own iframe
  // that holds the frame: an iframe's process may not know yet where it is. Not where the image holds more than the tab
  // shows. Without an answer, the cover is waited for, as it is for one that is scrolled away only within an iframe of
  // another site that is in view itself.
  const leftOut = new Map(); // by the id of the page's iframe, asked about once
  async function leaveOut(session, { id }) {
    let outer = session;
    while (outer.depth > 1) outer = outer.parent;
    const frameId = outer === top ? id : outer.frameId;
    if (beyondViewport || frameId === top.main) return false;
    if (!leftOut.has(frameId)) leftOut.set(frameId, (async () => {
      try { if (await hideFrame(top, frameId, true, 'leaveOut')) return false; }
      catch (error) { if (!isFrameProblem(error)) throw error; return false; }
      return true;
    })());
    const isLeftOut = await leftOut.get(frameId);
    if (isLeftOut && outer !== top) outer.out = true; // also a later session of the same iframe
    return isLeftOut;
  }
  // Chromium captures what a document drew last, and a busy one may not have drawn since it was covered.
  async function drawFrame(session, frame) {
    frame.undrawn = false;
    if (await leaveOut(session, frame)) return;
    const ms = session === top ? PAINT_MS : CHILD_PAINT_MS;
    try {
      const { painted } = await run(session, 'drawn', { executionContextId: frame.executionContextId }, { paintMs: Math.min(timeoutMs, ms) }, ms + 500);
      if (!painted) throw refusal(session === top ? 'the page, which was too busy to draw,' : 'a frame');
    } catch (error) {
      if (session.gone || isGone(error) || isReloaded(error)) return; // clear() finds what replaced it
      if (frame.id !== session.main) await hideOrFail(session, { id: frame.id, url: frame.url }, error);
      else if (session === top) throw error;
      else await hideChild(session, error);
    }
  }

  // See pulse in fieldMask. Without it the image comes less often, but what comes is as covered.
  async function keepDrawing() {
    const { executionContextId } = top.frames.findLast(({ id, covered }) => covered && id === top.main);
    try { await run(top, 'pulse', { executionContextId }, {}, CLEAR_STEP_MS); }
    catch (error) { if (!isFrameProblem(error)) throw error; }
  }

  // Whether each document that may be in the image is one that was covered, and still was.
  async function verify(always, captured) {
    const sessions = [top, ...children.values()].filter(session => !session.gone);
    const ask = async (session, method, params) => {
      try { return { reply: await Promise.race([send(method, params, { ...always, sessionId: session.id }), ...session === top ? [] : [session.left]]) }; }
      catch (error) { return { error }; }
    };
    const read = await Promise.all(sessions.map(async session => {
      const answers = session.frames.map(async frame => {
        const { reply, error } = await ask(session, 'Runtime.callFunctionOn', { functionDeclaration: fieldMask.toString(), executionContextId: frame.executionContextId,
          arguments: [{ value: 'unmask' }, { value: { token, fieldNames: SCREENSHOT_FIELD.source, print, emulated } }], returnByValue: true, silent: true });
        const state = reply?.result?.value;
        if (state?.shownInPrint) shownInPrint = true;
        // Without an answer, whatever kept it from one, it is not known what the page did. Before the print it did nothing.
        const unknown = captured && (!state || state.lost) && !isGone(error) && !isReloaded(error);
        if (print && frame.covered && !isFrameOut(session, frame.id) && (state?.taken || unknown)) {
          mustLoad = { taken: mustLoad?.taken || state?.taken === true };
          // The document that is there now, as the next try will find it.
          const current = (await listed).find(({ id }) => id === frame.id);
          uncoverable.set(documentKey(frame.id, current?.loaderId ?? frame.loaderId), { taken: state?.taken === true, targetId });
        }
        let kept = frame.covered && state?.uncovered === 0;
        if (print && session === top && frame.id === top.main) {
          secret ||= refusedIn(state?.addresses);
          kept &&= Array.isArray(state.addresses) && state.addresses.length > 0;
        }
        return { frame, kept };
      });
      // One that is hidden was not captured, and may not answer now either.
      if (isOut(session)) return true;
      const listed = ask(session, 'Page.getFrameTree').then(({ reply }) => framesOf(reply?.frameTree));
      const [now, ...frames] = await Promise.all([listed,
        ...answers.filter((_, i) => session.frames[i].covered && !isFrameOut(session, session.frames[i].id))]);
      if (session.gone) return true; // looked for below
      session.now = now;
      const out = new Set(session.hidden);
      for (const { id, parentId } of now) if (out.has(parentId)) out.add(id);
      return now.length > 0 && now.every(({ id, loaderId }) => out.has(id) || frames.some(({ frame, kept }) => kept && frame.id === id && frame.loaderId === loaderId));
    }));
    if (!read.every(Boolean)) return false;
    // An iframe whose session ended was taken out of the page, or shows another document that must have been covered.
    const left = [...children.values()].filter(child => child.gone && !child.parent.gone && !isOut(child));
    const covered = await Promise.all(left.map(async ({ parent, frameId }) => {
      if (parent.now.some(({ id }) => id === frameId) || [...children.values()].some(child => !child.gone && child.frameId === frameId)) return true;
      const { error } = await ask(parent, 'DOM.getFrameOwner', { frameId });
      return error !== undefined && isGone(error);
    }));
    return covered.every(Boolean);
  }

  return {
    async apply() {
      try {
        await maskSession(top);
        for (;;) {
          await maskChildren();
          if (print) return; // a PDF is drawn from what the page holds now, whatever is on screen
          const undrawn = [top, ...children.values()].filter(session => !session.gone).flatMap(session => session.frames.filter(frame => frame.undrawn && !isFrameOut(session, frame.id)).map(frame => [session, frame]));
          if (!undrawn.length) break;
          await wake();
          await film();
          await settleAll(undrawn.map(([session, frame]) => drawFrame(session, frame)));
        }
        if (asleep || focusEmulated) await keepDrawing(); // one the caller had told that it is in front may be in the background
      } catch (error) { throw error?.cdpProtocolError === true ? refusal('the page', error) : error; }
    },
    // Whether every field stayed covered until now. Runs whatever became of the capture, or of the call it was for.
    // `captured`: whether it was asked for at all.
    async clear(captured) {
      const always = { timeoutMs: CLEAR_STEP_MS, always: true };
      let covered = false, clean = true;
      try { covered = await verify(always, captured); } catch { /* Not known to be covered. */ }
      const undo = async (method, params) => { try { await send(method, params, always); } catch { clean = false; } };
      if (awake) await undo('Emulation.setFocusEmulationEnabled', { enabled: false });
      // While a dialog holds the page, it is not uncovered yet, and the image that was given up on still has to be drawn.
      const finish = async () => {
        if (filmed) await undo('Page.stopScreencast', {});
        await undo('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true });
      };
      const held = holdUntilRun?.(finish);
      if (held) clean = false;
      else await finish();
      stopEvents();
      // One that came up to now may have been in the image, and was not covered.
      if ([...children.values()].some(child => !child.started && !isOut(child))) covered = false;
      return { covered, clean, held, attached: children.size > 0, shownInPrint, mustLoad, secret };
    }
  };
}

// Runs `capture` with the page's card and password fields covered, and gives its result only if they stayed so.
// `page.send(method, params, { sessionId, timeoutMs, always, optional })` sends one command on the capture's own connection
// (`always`: also once the call was cancelled, or while a dialog holds the page; `optional`: a timeout is not looked
// into), `page.onEvent(listener)` hands on its events until the function it returns is called, `page.targetId` is the id of
// its tab, with which what is known of its documents goes (see refusedInClosedTabs), `page.beyondViewport` says
// that the image may hold more than the tab shows, `page.print` that it is a PDF, `page.emulated` that the caller set its
// media type, `page.refusedAddress(url, title)` gives the error to refuse a PDF with, if one of them may not be in it,
// `page.focusEmulated` that the caller had the page believe that it is in front, `page.holdUntilRun(finish)` runs
// `finish` once a dialog that holds the page is answered, and gives the error that tells of it, or false when there is
// none, `page.onDetach()` hears that sessions of its iframes ended, and `page.onUnclean()` that the connection was not
// left as it was.
export async function captureMasked(page, capture) {
  for (let attempt = 1; ; attempt++) {
    const mask = createMask(page);
    let result, state, captured = false;
    try {
      await mask.apply();
      captured = true;
      result = await capture();
    } finally {
      state = await mask.clear(captured);
      if (state.attached) page.onDetach?.();
      if (!state.clean) page.onUnclean?.();
    }
    if (state.secret) throw state.secret;
    if (state.covered) return result;
    // That clean-up may run at any time from now, and would end what the next try relies on to hear of new iframes.
    if (state.held) throw state.held instanceof Error ? state.held : unmaskedError(page.print, 'the page');
    if (attempt === MAX_CAPTURES) throw state.mustLoad ? uncoverableError(page.print, state.mustLoad.taken) : state.shownInPrint ? shownInPrintError() : unmaskedError(page.print, 'the page, which kept changing,');
  }
}
