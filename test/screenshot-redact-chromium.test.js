// What src/screenshot-redact.js does in a real page. Two captures of the same page that differ only in the digits
// typed into it must be the same image. Needs a Chromium: PILL_TEST_CHROMIUM, or one Playwright or the system has.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { fieldMask } from '../src/screenshot-redact.js';
import { SCREENSHOT_FIELD, redactValue } from '../src/redact.js';
import { ownerContext } from '../src/session-owner.js';

function findChromium() {
  if (process.env.PILL_TEST_CHROMIUM) return process.env.PILL_TEST_CHROMIUM;
  const caches = [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), '.cache/ms-playwright'), '/ms-playwright'].filter(path => path && existsSync(path));
  const bundled = caches.flatMap(cache => readdirSync(cache).filter(name => /^chromium-\d+$/.test(name)).flatMap(name => ['chrome-linux64/chrome', 'chrome-linux/chrome'].map(path => join(cache, name, path))));
  return [...bundled, '/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
}
const chromium = findChromium();
const options = { skip: chromium ? false : 'no Chromium here', timeout: 60_000 };
const hanging = { ...options, timeout: 240_000 }; // see settled

const FIRST = { card: '4111 1111 1111 1111', cvc: '123', month: '2031-04' }, SECOND = { card: '5555 5555 5555 4444', cvc: '987', month: '2038-11' };
const setter = `addEventListener('message', ({ data }) => { if (data === 'stuck') globalThis.stuck = true; if (data.card) { fill(data); for (const frame of document.querySelectorAll('iframe')) frame.contentWindow.postMessage(data, '*'); } });`;
const three = place => `<!doctype html><p></p><script nonce="n">const frame = document.createElement('iframe'); addEventListener('message', ({ data }) => { ${place} });</script>`;
const PAGES = {
  '/checkout': `<!doctype html><title>Checkout</title><style nonce="n">
      input, select { font: 20px monospace; display: block; color: black; transition: color 2s, -webkit-text-fill-color 2s; }
      #vault { -webkit-text-security: disc !important; }
      #hostile { -webkit-text-security: none !important; color: red !important; -webkit-text-fill-color: red !important; }</style>
    <input name="cvc"><input id="hostile" name="card_number"><input id="plain" name="field1"><input type="month" name="expiry"><input type="number" autocomplete="cc-csc">
    <select name="exp_month"><option>2031-04<option>2038-11</select><textarea title="Security code"></textarea><label>Card number <input id="labelled"></label>
    <input id="vault" name="cvv" data-pill-vault-masked="1">
    <input id="name" name="full_name" value="Ada"><div id="host"></div>
    <iframe src="/local" width="300" height="60"></iframe><iframe src="http://pay.test:PORT/card" width="300" height="60"></iframe>
    <script nonce="n">const shadow = host.attachShadow({ mode: 'open' }); shadow.innerHTML = '<input placeholder="Card number">';
      function fill({ card, cvc, month }) {
        for (const field of [hostile, plain, labelled, shadow.querySelector('input')]) field.value = card;
        for (const field of document.querySelectorAll('[name=cvc], [autocomplete=cc-csc], textarea, #vault')) field.value = cvc;
        for (const field of document.querySelectorAll('[type=month], select')) field.value = month;
      } ${setter}</script>`,
  // No field of its own, so that only the iframes' digits can make a difference.
  '/framed': `<!doctype html><iframe src="http://pay.test:PORT/card" width="400" height="120"></iframe><script nonce="n">function fill() {} ${setter}</script>`,
  '/local': `<!doctype html><input name="cardnumber"><script nonce="n">function fill(d) { document.querySelector('input').value = d.card; } ${setter}</script>`,
  '/card': `<!doctype html><input name="cvc" style="font-size:20px"><iframe src="http://bank.test:PORT/bank" width="200" height="30"></iframe><script nonce="n">function fill(d) { document.querySelector('input').value = d.cvc; } ${setter}</script>`,
  '/bank': `<!doctype html><input autocomplete="cc-number"><script nonce="n">function fill(d) { document.querySelector('input').value = d.card; } ${setter}</script>`,
  // Never idle: it draws only between tasks of 300 ms.
  '/busy': `<!doctype html><iframe src="http://pay.test:PORT/spin" width="400" height="120"></iframe><script nonce="n">function fill() {} ${setter}</script>`,
  '/spin': `<!doctype html><input name="cvc" style="font-size:20px"><script nonce="n">function fill(d) { document.querySelector('input').value = d.card; } ${setter}
      setInterval(() => { const start = performance.now(); while (performance.now() - start < 300); }, 0);</script>`,
  // An iframe whose card field is filled from the start, put in the page (again) by mount().
  '/mount': `<!doctype html><div id="place"></div><script nonce="n">function mount(origin) {
      const frame = document.createElement('iframe'); frame.src = origin + '/filled'; frame.width = 400;
      return new Promise(resolve => { frame.onload = () => setTimeout(resolve, 300, 'mounted'); place.replaceChildren(frame); }); }</script>`,
  '/filled': `<!doctype html><input name="cvc"><script nonce="n">document.querySelector('input').value = '${FIRST.card}';</script>`,
  // An iframe of another origin in a frame of the page's own, that stops answering when told to.
  '/outer': `<!doctype html>Order<iframe src="/holder" width="500" height="200"></iframe><script nonce="n">function fill() {} ${setter}</script>`,
  '/holder': `<!doctype html><iframe src="http://pay.test:PORT/stuck" width="400" height="100"></iframe><script nonce="n">function fill() {} ${setter}</script>`,
  '/stuck': `<!doctype html><input name="cvc" style="font-size:20px"><script nonce="n">function fill(d) { document.querySelector('input').value = d.card; if (d.stuck) { top.postMessage('stuck', '*'); setTimeout(() => { for (;;); }, 200); } } ${setter}</script>`,
  // A payment provider's iframe, further down than the tab shows.
  '/below': `<!doctype html>Order<p></p><iframe src="http://live.adyen.com:PORT/stuck" width="400" height="100"></iframe><script nonce="n">document.querySelector('p').style.height = '3000px'; function fill() {} ${setter}</script>`,
  // Slow to draw, each time it is shown again: the blurs are drawn anew.
  '/slow': `<!doctype html><iframe src="http://pay.test:PORT/slowcard" width="860" height="700"></iframe><script nonce="n">function fill() {} ${setter}</script>`,
  '/slowcard': `<!doctype html><style nonce="n">div { position: absolute; inset: 0; filter: blur(24px); background: repeating-conic-gradient(#fee 0 3deg, #eef 0 7deg); } input { position: relative; z-index: 9; background: #fff; font-size: 20px; }</style>
    <input name="cvc">${'<div></div>'.repeat(30)}<script nonce="n">function fill(d) { document.querySelector('input').value = d.card; } ${setter}</script>`,
  // Four sites, each in the one before. The third puts the last where no script finds it, or only once it is told to.
  ...Object.fromEntries(['closed', 'late', 'payment'].flatMap(kind => [[`/deep-${kind}`, 'http://pay.test:PORT/one'], [`/one-${kind}`, 'http://bank.test:PORT/two'], [`/two-${kind}`, 'http://third.test:PORT/three']]
    .map(([path, next]) => [path, `<!doctype html><iframe src="${next}-${kind}" width="500" height="300"></iframe><script nonce="n">addEventListener('message', ({ data }) => frames[0].postMessage(data, '*'));</script>`]))),
  '/three-closed': three("document.querySelector('p').attachShadow({ mode: 'closed' }).append(frame); frame.src = data;"),
  '/three-late': three("if (frame.isConnected) frame.src = data; else document.body.append(frame);"),
  '/three-payment': three("document.body.append(frame); frame.src = data;"),
  // Fields that a PDF could show although an image does not: with text that is drawn transparent, by rules for print alone,
  // and one that is only there while the page is printed.
  '/print': `<!doctype html><style nonce="n">.none { -webkit-text-security: none !important; } @media print { @layer page { #layered { -webkit-text-security: none !important; } } }</style>
    <input id="hostile" name="card_number"><input id="layered" autocomplete="cc-number"><input type="number" name="cvc"><textarea name="cvv"></textarea><select name="exp_month"><option>2031-04<option>2038-11</select><p>Order 42</p><div id="late"></div>
    <script nonce="n">let last; hostile.style.setProperty('-webkit-text-security', 'none', 'important');
      function fill(d) { last = d.card; hostile.value = layered.value = document.querySelector('textarea').value = d.card; document.querySelector('[type=number]').value = d.cvc; document.querySelector('select').value = d.month; } ${setter}
      addEventListener('beforeprint', () => { const field = document.createElement('input'); field.name = 'cvc'; field.value = last; late.replaceChildren(field); });
      addEventListener('afterprint', () => late.replaceChildren());</script>`,
  '/print-framed': `<!doctype html>Order<iframe src="/print" width="600" height="200"></iframe><p></p><iframe src="http://pay.test:PORT/print" width="600" height="200"></iframe><script nonce="n">document.querySelector('p').style.height = '3000px'; function fill() {} ${setter}</script>`,
  // Its rules for print win over any other, so its field cannot be covered there.
  '/print-shown': `<!doctype html><style nonce="n">@media print { @layer page { input { visibility: visible !important; -webkit-text-security: none !important; } } }</style><input name="cvc"><script nonce="n">function fill(d) { document.querySelector('input').value = d.card; } ${setter}</script>`,
  // An iframe that puts the text of its field in its place as it is printed, once it sees that the field was covered.
  ...Object.fromEntries(['', '-back'].flatMap(back => [[`/swap${back}`, `<!doctype html>Order<iframe src="http://pay.test:PORT/swapped${back}" width="400" height="120"></iframe><script nonce="n">function fill() {} ${setter}</script>`],
    [`/swap-deep${back}`, `<!doctype html>Order<iframe src="http://bank.test:PORT/swap${back}" width="500" height="200"></iframe><script nonce="n">function fill() {} ${setter}</script>`],
    [`/swapped${back}`, `<!doctype html><input name="cardnumber"><script nonce="n">const field = document.querySelector('input'), text = document.createTextNode(''); function fill(d) { field.value = d.card; } ${setter}
      const swap = () => { globalThis.changed = (globalThis.changed || 0) + 1; text.data = field.value; field.replaceWith(text); };
      new MutationObserver(() => { if (field.hasAttribute('data-pill-screenshot-masked')) addEventListener('beforeprint', swap); else removeEventListener('beforeprint', swap); }).observe(field, { attributes: true });
      ${back && `addEventListener('afterprint', () => text.replaceWith(field));`}</script>`]])),
  '/list': `<!doctype html><select name="exp_month"><option>2031-04<option>2038-11</select><script nonce="n">function fill(d) { document.querySelector('select').value = d.month; } ${setter}</script>`,
  '/other': `<!doctype html><input name="cvc"><script nonce="n">document.querySelector('input').value = '${SECOND.card}';</script>`,
  // What its fields hold as it loads, and what is typed into them. Only the first is in an MHTML file.
  '/texts': `<!doctype html><p>Order 42</p><input type="password" name="password"><input name="cvc" aria-label="Security code"><input type="password" value="static-hunter-main"><textarea name="note"></textarea><input type="date" name="day">
    <iframe src="http://pay.test:PORT/texts-framed"></iframe>`,
  '/texts-framed': `<!doctype html>${Array.from({ length: 76 }, (_, i) => `<p>${'x'.repeat(i)}</p><input type="password" value="static-hunter-framed">`).join('')}`,
  '/blank': '<!doctype html><title>Other tab</title>'
};

let cdp, child, server, profile, port, base;
before(async () => {
  if (!chromium) return;
  // As strict as a bank's: no inline style or script but the page's own.
  server = createServer((request, response) => {
    if (request.url === '/picture') return setTimeout(() => response.writeHead(404).end(), 300); // slow, and never kept
    response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; frame-src *; img-src 'self'; style-src 'nonce-n'; script-src 'nonce-n'" })
      .end((PAGES[request.url] || '').replaceAll('PORT', base.split(':').at(-1)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://shop.test:${server.address().port}`;
  profile = mkdtempSync(join(tmpdir(), 'pill-dia-chromium-'));
  child = spawn(chromium, ['--headless=new', '--no-sandbox', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--site-per-process', '--window-size=900,900',
    '--host-resolver-rules=MAP *.test 127.0.0.1, MAP live.adyen.com 127.0.0.1', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling', 'about:blank'], { stdio: 'ignore' });
  const file = join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 200 && !(existsSync(file) && (port = readFileSync(file, 'utf8').split('\n')[0])); i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(port, 'Chromium started');
  Object.assign(process.env, { DIA_CDP_PORT: port, DIA_AUTO_HEAL: '0', DIA_CDP_CALL_TIMEOUT_MS: '8000' });
  delete process.env.DIA_CDP_ENDPOINT;
  cdp = await import('../src/cdp.js');
  await drawn();
});
after(async () => {
  await cdp?.closeDownloadSubscriptions();
  server?.close(); server?.closeAllConnections();
  if (child) { const ended = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await ended; }
  if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const list = async () => (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
// Chrome for Testing may draw nothing in its window until its toolbar, a page of its own, is there. A tab opened meanwhile
// can miss that, and then no image of it is finished until 10 s after the start. So its first tab is drawn before any other.
async function drawn() {
  let first;
  for (let i = 0; i < 100 && !(first = (await list()).find(({ type }) => type === 'page')); i++) await sleep(100);
  assert.ok(first, 'Chromium opened its first tab');
  const socket = cdp.socketTransport.create(first.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve); socket.addEventListener('error', reject); });
  try { await cdp.cdpCall(socket, 'Page.captureScreenshot', { format: 'png' }, 30_000); }
  finally { socket.terminate(); }
}
const major = async () => Number((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).Browser.match(/\/(\d+)/)[1]);
const iframes = async () => (await list()).filter(({ type }) => type === 'iframe').length;
// Closed after each test, also one that failed: a busy page would slow down those after it.
const opened = [];
const closeAll = async () => { for (const id of opened.splice(0)) await fetch(`http://127.0.0.1:${port}/json/close/${id}`);
  // An iframe that is stuck goes later than its page. The next page would count it as its own, or share its process.
  for (let i = 0; i < 50 && await iframes(); i++) await sleep(100);
};
afterEach(closeAll);
async function open(path) {
  const expected = await iframes() + ({ '/checkout': 2, '/framed': 2, '/busy': 1, '/outer': 1, '/print-framed': 1, '/below': 1, '/slow': 1, '/texts': 1, '/swap': 1, '/swap-back': 1, '/swap-deep': 2, '/swap-deep-back': 2, '/deep-closed': 3, '/deep-late': 3, '/deep-payment': 3 }[path] || 0); // those of another origin
  const { id } = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(base + path)}`, { method: 'PUT' })).json();
  for (let i = 0; i < 50 && await iframes() < expected; i++) await sleep(100);
  assert.ok(await iframes() >= expected, 'its iframes loaded');
  const listed = (await list()).find(target => target.id === id);
  await sleep(500);
  opened.push(id);
  return { ...listed, targetId: id };
}
const evaluate = async (page, expression) => {
  const { result, exceptionDetails } = await cdp.evaluateTarget(page, expression);
  assert.equal(exceptionDetails, undefined, JSON.stringify(exceptionDetails));
  return result.value;
};
const fill = async (page, values) => {
  await evaluate(page, `postMessage(${JSON.stringify(values)}, '*')`);
  for (let i = 0; values.stuck && !await evaluate(page, 'globalThis.stuck === true'); i++) { assert.ok(i < 100, 'the iframe is stuck'); await sleep(100); }
  await sleep(400);
};
// The same command, past this server's masking: shows that the digits are in the image without it. Chromium may never
// finish that for a tab in the background that draws nothing meanwhile (see pulse in fieldMask), so this one draws too.
const DRAWING = `const sheet = document.pulse = new CSSStyleSheet(); sheet.replaceSync('@keyframes pulse { from { opacity: 0.0002 } to { opacity: 0.0015 } } html::before { content: ""; position: fixed; right: 0; bottom: 0; width: 2px; height: 2px; background: #000; animation: pulse 0.5s infinite; }'); document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]; 1`;
async function rawCapture(page) {
  const socket = cdp.socketTransport.create(page.webSocketDebuggerUrl);
  await new Promise(resolve => socket.addEventListener('open', resolve));
  const run = expression => cdp.cdpCall(socket, 'Runtime.evaluate', { expression: `{ ${expression} }` });
  try {
    await run(DRAWING);
    return (await cdp.cdpCall(socket, 'Page.captureScreenshot', { format: 'png' })).data;
  } finally { await run('document.adoptedStyleSheets = document.adoptedStyleSheets.filter(sheet => sheet !== document.pulse); 1'); socket.terminate(); }
}
// Chromium may still not finish one now and then. It then does finish the next, so more than one in a row is a fault of
// the mask's. What it does finish must be right every time.
let hung = {};
async function settled(capture, what) {
  for (let attempt = 1; ; attempt++) {
    try { const image = await capture(); (hung[what] ||= [0, 0])[0]++; return image; }
    catch (error) { (hung[what] ||= [0, 0])[1]++; if (attempt === 2 || !/Timed out after [\d.]+ms waiting for CDP Page\.captureScreenshot/.test(error.message)) throw error; }
  }
}
beforeEach(() => { hung = {}; });
afterEach(t => { if (Object.keys(hung).length) t.diagnostic(`answered, hung: ${JSON.stringify(hung)}`); });
// Runs `change` right before Chromium is told to take each image, when every field there was then is covered, or before
// each other command that `isStep` picks.
const isCapture = ({ method }) => method === 'Page.captureScreenshot';
async function during(change, capture, isStep = isCapture) {
  const { create } = cdp.socketTransport;
  let images = 0, steps = 0;
  cdp.socketTransport.create = (...args) => {
    const socket = create(...args), send = socket.send.bind(socket);
    socket.send = text => {
      const message = JSON.parse(text);
      if (isCapture(message)) images++;
      if (!isStep(message)) return send(text);
      void change(++steps).finally(() => send(text));
    };
    return socket;
  };
  try { return { image: await capture().catch(error => error), images }; }
  finally { cdp.socketTransport.create = create; }
}
const MARKUP = `document.documentElement.outerHTML + document.adoptedStyleSheets.length + host.shadowRoot.innerHTML + host.shadowRoot.adoptedStyleSheets.length`;

test('digits in the page, its shadow DOM and its iframes are not in the image, and the page is left as it was', options, async () => {
  const page = await open('/checkout');
  await fill(page, FIRST);
  const markup = await evaluate(page, MARKUP), raw = await rawCapture(page), masked = await cdp.screenshotTarget(page);
  assert.equal(await evaluate(page, MARKUP), markup, 'nothing is left in the page');
  assert.equal(await evaluate(page, `document.querySelector('#vault').getAttribute('data-pill-vault-masked') + getComputedStyle(document.querySelector('#vault')).webkitTextSecurity`), '1disc');
  await sleep(2500); // the page's own transition back
  await fill(page, SECOND);
  assert.notEqual(await rawCapture(page), raw, 'the digits show without the mask');
  const again = await cdp.screenshotTarget(page);
  assert.notEqual(masked, raw);
  assert.ok(again === masked, 'other digits, same image');
  // What is not a card field is still in it.
  await evaluate(page, `document.querySelector('#name').value = 'Bob'`);
  assert.notEqual(await cdp.screenshotTarget(page), again);
});

test('the same holds for a tab in the background', hanging, async () => {
  const page = await open('/checkout');
  await fill(page, FIRST);
  await rawCapture(page);
  await open('/blank');
  assert.equal(await evaluate(page, 'document.visibilityState'), 'hidden');
  const first = await settled(() => cdp.screenshotTarget(page), 'masked');
  await fill(page, SECOND);
  const raw = await settled(() => rawCapture(page), 'raw'); // its iframes were last drawn with the digits showing
  const second = await settled(() => cdp.screenshotTarget(page), 'masked');
  assert.ok(second === first, 'other digits, same image');
  assert.notEqual(second, raw);
});

// The page's side alone, in the page's own world.
const inPage = script => `(async () => {
  const fieldMask = ${fieldMask}, options = { token: 'test', fieldNames: ${JSON.stringify(SCREENSHOT_FIELD.source)}, restoreMs: 10000, paintMs: 200 };
  ${script} })()`;

test('a page is asked for a frame only while it is shown', options, async () => {
  const page = await open('/blank');
  const mask = inPage(`let asked = 0;
    window.requestAnimationFrame = () => { asked++; };
    document.body.innerHTML = '<input name="cvc" value="123">';
    const { covered, uncovered, asleep } = fieldMask('mask', options), { painted } = await fieldMask('drawn', options);
    return [asleep, asked, covered, uncovered, painted, fieldMask('unmask', options).uncovered].join();`);
  assert.equal(await evaluate(page, mask), 'false,1,1,0,true,0');
  await open('/blank');
  assert.equal(await evaluate(page, mask), 'true,0,1,0,false,0');
  // Its image is taken as if it was shown, and it is in the background again after.
  await evaluate(page, `document.body.innerHTML = '<input name="cvc" value="123">'`);
  await settled(() => cdp.screenshotTarget(page), 'masked');
  assert.equal(await evaluate(page, 'document.visibilityState + document.hasFocus()'), 'hiddenfalse');
});

test('a page in the background keeps drawing while it is captured, in a place it does not use itself', options, async () => {
  const page = await open('/blank');
  await open('/blank');
  const drawing = own => evaluate(page, inPage(`const sheet = new CSSStyleSheet(); sheet.replaceSync(${JSON.stringify(own)}); document.adoptedStyleSheets = [sheet];
    const names = () => ['::after', '::before'].map(name => getComputedStyle(document.documentElement, name)).map(style => style.animationName + (style.animationName === 'none' ? '' : style.opacity)).join();
    const masked = (fieldMask('mask', options), fieldMask('pulse', options), names()); fieldMask('unmask', options);
    return [masked, names(), document.adoptedStyleSheets.length].join(' ');`));
  // Also where the page turns all animations off.
  assert.equal(await drawing('*, *::before, *::after { animation: none !important; } *::before, *::after { display: none !important; }'), 'pill_test0.0002,none none,none 1');
  assert.equal(await drawing('html::after { content: "x"; }'), 'none,pill_test0.0002 none,none 1');
  assert.equal(await drawing('*::after { opacity: 1 !important; }'), 'none,none none,none 1', 'never to be seen');
  assert.equal(await drawing('html::after, html::before { content: "x"; }'), 'none,none none,none 1');
});

test('what keeps a page in the background drawing is not in its image', hanging, async () => {
  const page = await open('/blank'), front = await cdp.screenshotTarget(page);
  await open('/blank');
  assert.equal(await evaluate(page, 'document.visibilityState'), 'hidden');
  for (let round = 0; round < 4; round++) assert.ok(await settled(() => cdp.screenshotTarget(page), 'masked') === front, 'same image as in front');
});

test('what the page can do to a field, and how fields are named', options, async () => {
  const page = await open('/blank');
  const covered = (html, style = '') => evaluate(page, inPage(`document.body.innerHTML = ${JSON.stringify(html)}; document.querySelector('input').style.cssText = '${style}';
    const state = fieldMask('mask', options); fieldMask('unmask', options); return state.covered + ',' + state.uncovered;`));
  const NO_DISCS = '-webkit-text-security: none !important';
  for (const [style, answer] of [['', '1,0'], [NO_DISCS, '1,0'], [`${NO_DISCS}; text-shadow: 0 0 0 #000 !important`, '1,1'], [`${NO_DISCS}; -webkit-text-stroke: 1px #000 !important`, '1,1'],
    [`${NO_DISCS}; -webkit-text-stroke: 1px transparent !important`, '1,0'], [`${NO_DISCS}; -webkit-text-fill-color: #000 !important`, '1,1']]) {
    assert.equal(await covered('<input name="cvc" value="123">', style), answer, style);
  }
  for (const [html, answer] of [['<input name="CVVCode">', '1,0'], ['<input id="CCExpiry">', '1,0'], ['<b id="a">Pay</b><b id="b">Card number</b><input aria-labelledby="a b">', '1,0'],
    ['<b id="a">Full name</b><input aria-labelledby="a gone">', '0,0'], ['<input name="cvc" id="pill_">', '1,0']]) assert.equal(await covered(html), answer, html);
});

test('what the page adds while it is captured is noticed, also when it is gone again', options, async () => {
  const page = await open('/blank');
  const added = change => evaluate(page, inPage(`document.body.innerHTML = '<p></p><input name="cvc" value="123"><iframe></iframe>';
    const place = document.querySelector('p'), frame = document.querySelector('iframe'), field = document.querySelector('input');
    fieldMask('mask', options); ${change}; return fieldMask('unmask', options).uncovered;`));
  for (const [change, answer] of [['', 0], [`place.innerHTML = '<input name="name" value="Ada"><b>x</b>'`, 0], ['frame.remove(); field.remove()', 0], ['place.append(field)', 0],
    [`place.innerHTML = '<input name="cvc" value="123">'`, 1], [`place.innerHTML = '<input name="cvc" value="123">'; place.innerHTML = ''`, 1],
    [`place.innerHTML = '<b><iframe></iframe></b>'`, 1], [`place.innerHTML = '<iframe></iframe>'; await 0; place.innerHTML = ''`, 1], ['place.append(frame)', 1],
    [`place.attachShadow({ mode: 'open' }).innerHTML = '<iframe></iframe>'`, 1], [`document.querySelector('[name=cvc]').style.cssText = '-webkit-text-security: none !important'`, 1]]) {
    assert.equal(await added(change), answer, change);
  }
});

for (const [kind, origin] of [['the page\'s own origin', 'http://shop.test'], ['another origin', 'http://pay.test']]) {
  test(`an iframe of ${kind} that is put in the page while the image is taken never shows its digits`, options, async () => {
    const page = await open('/mount'), mount = () => evaluate(page, `mount('${origin}:${base.split(':').at(-1)}')`);
    await mount();
    const digits = await rawCapture(page), dots = await cdp.screenshotTarget(page);
    assert.notEqual(digits, dots);
    const once = await during(async n => { if (n === 1) await mount(); }, () => cdp.screenshotTarget(page));
    assert.equal(once.images, 2);
    assert.ok(once.image === dots, 'taken again, with the new one covered');
    const always = await during(mount, () => cdp.screenshotTarget(page));
    assert.equal(always.images, 3);
    assert.match(String(always.image.message), /^No screenshot was taken: .* kept changing/);
  });
}

for (const background of [false, true]) for (const [what, path, script] of [['an iframe', '/busy', ''],
  ['a page', '/blank', `document.body.innerHTML = '<input name="cvc" style="font-size:20px">'; onmessage = ({ data }) => { if (data.card) document.querySelector('input').value = data.card; };
    setInterval(() => { const start = performance.now(); while (performance.now() - start < 300); }, 0); 1`]]) {
  test(`${what} that is always busy never shows its digits, ${background ? 'in the background' : 'in front'}`, hanging, async () => {
    const page = await open(path);
    if (script) await evaluate(page, script);
    const fillBusy = async values => { await fill(page, values); await sleep(1200); };
    // What it looks like in front, where the image without the mask is sure to have what was typed last.
    const digits = [], dots = [];
    for (const values of [FIRST, SECOND]) {
      await fillBusy(values);
      digits.push(await rawCapture(page));
      dots.push(await cdp.screenshotTarget(page));
    }
    assert.notEqual(digits[0], digits[1], 'the digits show without the mask');
    assert.ok(dots[0] === dots[1] && !digits.includes(dots[0]), 'other digits, same image');
    if (background) { await open('/blank'); assert.equal(await evaluate(page, 'document.visibilityState'), 'hidden'); }
    const seen = [];
    for (let round = 0; round < 4; round++) {
      await fillBusy(round % 2 ? SECOND : FIRST);
      if (background) await settled(() => rawCapture(page), 'raw'); // so that it was last drawn with the digits showing
      const image = await settled(() => cdp.screenshotTarget(page), 'masked');
      seen.push(image === dots[0] ? 'dots' : digits.includes(image) ? 'DIGITS' : 'other');
    }
    assert.deepEqual(seen, ['dots', 'dots', 'dots', 'dots']);
  });
}

test('an iframe that does not answer is left out by the frame of the page that holds it', options, async () => {
  const images = [];
  for (const values of [FIRST, SECOND]) {
    const page = await open('/outer');
    await fill(page, values);
    const raw = await rawCapture(page);
    await fill(page, { ...values, stuck: true });
    images.push(raw, await cdp.screenshotTarget(page));
    await closeAll(); // the next one's iframe is of the same site
  }
  const [firstRaw, first, secondRaw, second] = images;
  assert.notEqual(firstRaw, secondRaw, 'the digits show without the mask');
  assert.ok(first !== firstRaw && second !== secondRaw, 'not the digits');
  assert.ok(first === second, 'other digits, same image');
});

test('a payment iframe is left out only where it is not in view, and is refused where it is but cannot be covered', options, async () => {
  const page = await open('/below'), scroll = async y => { await evaluate(page, `scrollTo(0, ${y})`); await sleep(400); };
  const markup = await evaluate(page, 'document.documentElement.outerHTML');
  await fill(page, FIRST);
  const above = await cdp.screenshotTarget(page);
  assert.ok(above === await rawCapture(page), 'nothing in view is changed');
  await scroll(9999);
  const raw = await rawCapture(page), masked = await cdp.screenshotTarget(page);
  await fill(page, SECOND);
  const otherRaw = await rawCapture(page);
  assert.notEqual(otherRaw, raw, 'the digits show without the mask');
  assert.ok(await cdp.screenshotTarget(page) === masked && masked !== raw && masked !== otherRaw, 'other digits, same image');
  await fill(page, { ...SECOND, stuck: true });
  await assert.rejects(cdp.screenshotTarget(page), /^Error: No screenshot was taken: .*the payment frame of live\.adyen\.com/);
  await scroll(0);
  assert.ok(await cdp.screenshotTarget(page) === above);
  assert.equal(await evaluate(page, 'document.documentElement.outerHTML'), markup, 'nothing is left in the page');
});

for (const background of [false, true]) test(`an iframe last drawn with its digits showing is captured with dots, ${background ? 'in the background' : 'in front'}`, hanging, async () => {
  const page = await open('/framed');
  await fill(page, FIRST);
  if (background) { await open('/blank'); assert.equal(await evaluate(page, 'document.visibilityState'), 'hidden'); }
  const take = background ? settled : capture => capture();
  const raws = new Set(), masked = new Set();
  for (let round = 0; round < 6; round++) {
    await fill(page, round % 2 ? SECOND : FIRST);
    raws.add(await take(() => rawCapture(page), 'raw'));
    masked.add(await take(() => cdp.screenshotTarget(page), 'masked'));
  }
  assert.ok(raws.size >= 2, 'the digits show without the mask');
  assert.equal(masked.size, 1, 'other digits, same image');
  assert.ok(!raws.has([...masked][0]));
});

for (const [what, path, script] of [['an iframe', '/slow', ''], ['a page', '/slowcard', '']]) {
  test(`${what} that is slow to draw does not show its digits in the first image after its tab went to the background`, hanging, async t => {
    const front = await open(path), seen = [], known = {};
    await fill(front, FIRST); known[await rawCapture(front)] = 'DIGITS'; known[await cdp.screenshotTarget(front)] = 'dots';
    await fill(front, SECOND); known[await rawCapture(front)] = 'DIGITS';
    assert.equal(Object.keys(known).length, 3, 'the digits show without the mask');
    if (path === '/slow') { await evaluate(front, `document.querySelector('iframe').style.visibility = 'hidden'`); await sleep(500); known[await rawCapture(front)] = 'left out'; }
    await closeAll();
    for (let round = 0; round < 12; round++) {
      const page = await open(path);
      await fill(page, round % 2 ? SECOND : FIRST);
      await rawCapture(page); // so that it was drawn with the digits showing
      await open('/blank');
      assert.equal(await evaluate(page, 'document.visibilityState'), 'hidden');
      try { seen.push(known[await cdp.screenshotTarget(page)] || 'other'); }
      catch (error) { seen.push(/Timed out/.test(error.message) ? 'hung' : /^No screenshot was taken/.test(error.message) ? 'refused' : error.message); }
      await closeAll();
    }
    t.diagnostic(seen.join());
    assert.deepEqual(seen.filter(what => !['dots', 'left out', 'hung', 'refused'].includes(what)), []);
    assert.ok(seen.filter(what => what === 'dots').length > 6, 'and mostly it is captured');
  });
}

for (const kind of ['closed', 'late']) test(`an iframe of a fourth site is left out ${kind === 'late' ? 'when it loads while the image is taken' : 'where no script can find it'}`, options, async () => {
  const raws = [], images = [];
  for (const path of ['/filled', '/other']) {
    const page = await open(`/deep-${kind}`), load = () => evaluate(page, `postMessage('http://fourth.test:${base.split(':').at(-1)}${path}', '*')`).then(() => sleep(800));
    await load();
    if (kind === 'late') { // it is in the page now, and still empty
      const { image, images: taken } = await during(async n => { if (n === 1) await load(); }, () => cdp.screenshotTarget(page));
      assert.equal(taken, 2);
      images.push(image);
    } else images.push(await cdp.screenshotTarget(page));
    raws.push(await rawCapture(page));
    await closeAll();
  }
  assert.notEqual(raws[0], raws[1], 'the digits show without the mask');
  assert.ok(images[0] === images[1] && !raws.includes(images[0]), 'other digits, same image');
});

test('a payment provider\'s iframe within four sites is refused, not left out', options, async () => {
  const page = await open('/deep-payment');
  await evaluate(page, `postMessage('http://live.adyen.com:${base.split(':').at(-1)}/filled', '*')`);
  await sleep(800);
  await assert.rejects(cdp.screenshotTarget(page), /^Error: No screenshot was taken: .*the payment frame of live\.adyen\.com/);
});

for (const kept of [true, false]) test(`a dialog that opens while the image is taken does not leave the page covered or in front, ${kept ? 'on a kept session' : 'on a connection of its own'}`, hanging, async t => {
  const page = await open('/framed'), call = (method, params, options = { persistSession: true }) => ownerContext.run({ sessionId: `dialog-${kept}` }, () => cdp.callTarget(page, method, params, undefined, options));
  await evaluate(page, `{ const own = document.createElement('input'); own.name = 'cvc'; own.value = '123'; document.body.append(own); 1 }`);
  await fill(page, FIRST);
  const inCard = async expression => {
    const card = (await list()).find(({ type, url }) => type === 'iframe' && url.endsWith('/card')), socket = cdp.socketTransport.create(card.webSocketDebuggerUrl);
    await new Promise(resolve => socket.addEventListener('open', resolve));
    try { return (await cdp.cdpCall(socket, 'Runtime.evaluate', { expression, returnByValue: true })).result.value; } finally { socket.terminate(); }
  };
  const covered = `document.querySelectorAll('[data-pill-screenshot-masked]').length + document.adoptedStyleSheets.length`;
  const isDark = `matchMedia('(prefers-color-scheme: dark)').matches`;
  const dots = await cdp.screenshotTarget(page);
  await open('/blank');
  const session = kept ? { useOwnerSession: true } : {};
  const alerted = await during(async n => { if (n === 1) { await evaluate(page, `setTimeout(() => alert('Session expired'), 0); 1`); await sleep(300); } },
    async () => { // the kept session starts in here, or during() would not see what is sent on it
      await call('Page.enable', {}); // told of dialogs, or Chromium answers them itself
      // An override of the caller's on its own session, which the end of any other session of the page undoes.
      await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
      assert.equal(await evaluate(page, isDark), true);
      return call('Page.captureScreenshot', { format: 'png' }, session);
    });
  assert.equal(alerted.images, 1, 'the dialog opened as the image was taken');
  assert.equal(alerted.image.tag, 'modal_dialog', String(alerted.image.message || 'an image'));
  await sleep(3000); // read, then answered
  await call('Page.handleJavaScriptDialog', { accept: true }, {});
  await sleep(500);
  const state = await evaluate(page, `[document.visibilityState, document.hasFocus(), ${covered}].join()`);
  t.diagnostic(`${state} ${await inCard(covered)}`);
  assert.equal(state, 'hidden,false,0');
  assert.equal(await inCard(covered), 0);
  assert.equal(await evaluate(page, isDark), true, 'the override is back');
  const { data } = await call('Page.captureScreenshot', { format: 'png' }, session);
  assert.ok(data === dots);
});

test('a page in the background that the caller had told that it is in front keeps drawing, and still believes it after', hanging, async t => {
  await ownerContext.run({ sessionId: 'focus' }, async () => {
    const page = await open('/framed'), call = (method, params, options) => cdp.callTarget(page, method, params, undefined, options);
    await fill(page, FIRST);
    const dots = await cdp.screenshotTarget(page);
    await open('/blank');
    await call('Emulation.setFocusEmulationEnabled', { enabled: true }, { persistSession: true });
    assert.equal(await evaluate(page, 'document.visibilityState'), 'visible');
    for (let round = 0; round < 6; round++) {
      await fill(page, round % 2 ? SECOND : FIRST);
      assert.ok(await settled(() => cdp.screenshotTarget(page), 'masked') === dots);
    }
    assert.equal(await evaluate(page, 'document.visibilityState + document.adoptedStyleSheets.length'), 'visible0');
  });
});

test('an iframe that its page does not show can be of a payment provider', options, async () => {
  const page = await open('/below');
  await evaluate(page, `document.querySelector('p').style.height = ''; 1`);
  await fill(page, FIRST);
  for (const style of ['visibility: hidden', 'opacity: 0', 'display: none', 'width: 0; height: 0; border: 0']) {
    await evaluate(page, `document.querySelector('iframe').style.cssText = '${style}'; 1`);
    await sleep(300);
    assert.ok(await cdp.screenshotTarget(page).catch(error => { throw new Error(`${style}: ${error.message}`); }) === await rawCapture(page), style);
  }
});

for (const background of [false, true]) test(`a payment iframe further down than the tab shows does not hold up the image, ${background ? 'in the background' : 'in front'}`, hanging, async t => {
  const page = await open('/below'), times = [];
  const markup = await evaluate(page, 'document.documentElement.outerHTML');
  await fill(page, FIRST);
  const above = await cdp.screenshotTarget(page);
  if (background) { await open('/blank'); assert.equal(await evaluate(page, 'document.visibilityState'), 'hidden'); }
  for (let round = 0; round < 5; round++) {
    const image = await settled(() => { times[round] = performance.now(); return cdp.screenshotTarget(page); }, 'masked');
    times[round] = Math.round(performance.now() - times[round]);
    assert.ok(image === above);
  }
  t.diagnostic(`ms: ${times}`);
  assert.ok(times.sort((a, b) => a - b)[2] < 1500, `${times} ms`); // its cover is waited for for 2500 ms
  assert.equal(await evaluate(page, 'document.documentElement.outerHTML'), markup, 'nothing is left in the page');
});

// The image must not have an empty place where the page shows the card form. What moves it does so at a step of the
// capture, and not after some time, so each of these fails every time where that is not noticed.
const afterAsked = () => { let asked = false; return ({ params }) => { const after = asked; asked ||= params?.arguments?.[0]?.value === 'leaveOut'; return after; }; };
const IN_VIEW = `document.querySelector('p').style.height = '0'`, frameStyle = css => `document.querySelector('iframe').style.cssText = '${css}'`;
for (const [what, before, after, background] of [
  ['is scrolled into view', '1', 'scrollTo(0, 9999)'], ['is scrolled into view in the background', '1', 'scrollTo(0, 9999)', true], ['moves up into view', '1', IN_VIEW],
  ['gets its height', `${IN_VIEW}; ${frameStyle('height: 0; border: 0')}`, frameStyle('border: 0')],
  ['is no longer display: none', `${IN_VIEW}; ${frameStyle('display: none')}`, frameStyle('')],
  ['is no longer visibility: hidden', `${IN_VIEW}; ${frameStyle('visibility: hidden')}`, frameStyle('')],
  // Its own transition runs whenever its style changes, so also when it is hidden for the image, or no longer is.
  ['is no longer visibility: hidden, with a transition,', `${IN_VIEW}; ${frameStyle('transition: all .3s; visibility: hidden')}`, frameStyle('transition: all .3s')],
  ['moves up into view, with a transition that starts late,', frameStyle('transition: all .3s .2s'), IN_VIEW],
  ['is in a part of the page that opens', `${IN_VIEW}; { const details = document.createElement('details'), frame = document.querySelector('iframe'); frame.before(details); details.append(frame); }`, `document.querySelector('details').open = true`]
]) for (const [when, step] of [['once it was asked about', afterAsked], ['as the image is taken', () => isCapture]]) {
  test(`a payment iframe that ${what} ${when} is in the image, with dots`, hanging, async () => {
    const images = [], raws = [];
    for (const values of [FIRST, SECOND]) {
      const page = await open('/below'), run = async script => { await evaluate(page, `${script}; 1`); await sleep(300); };
      // It loads again where it is moved to another place in the page.
      await run(before);
      await sleep(700);
      await fill(page, values);
      if (background) { await open('/blank'); assert.equal(await evaluate(page, 'document.visibilityState'), 'hidden'); }
      const image = await settled(async () => {
        const taken = await during(async n => { if (n === 1) await run(after); }, () => cdp.screenshotTarget(page), step());
        if (typeof taken.image !== 'string') throw taken.image;
        return taken.image;
      }, 'masked');
      images.push(image);
      assert.ok(await settled(() => cdp.screenshotTarget(page), 'masked') === image, 'as it is when nothing moves');
      raws.push(await settled(() => rawCapture(page), 'raw'));
      await evaluate(page, `document.querySelector('iframe').style.visibility = 'hidden'; 1`);
      await sleep(300);
      assert.ok(await settled(() => rawCapture(page), 'raw') !== image, 'not an empty place');
      await closeAll();
    }
    assert.notEqual(raws[0], raws[1], 'the digits show without the mask');
    assert.ok(images[0] === images[1] && !raws.includes(images[0]), 'other digits, same image');
  });
}

const isLeaveOut = ({ params }) => params?.arguments?.[0]?.value === 'leaveOut';
for (const [what, before, after] of [
  // The page's own style wins over what hides it, so its cover is waited for after all.
  ['cannot be hidden and is scrolled into view', frameStyle('visibility: visible !important'), 'scrollTo(0, 9999)'],
  // The page gets to the question only after it was given up on, and must not hide the iframe then.
  ['is scrolled into view by a page that was too busy to be asked', '1', `setTimeout(() => { const start = performance.now(); while (performance.now() - start < 900); setTimeout(scrollTo, 100, 0, 9999); }, 0)`]
]) test(`a payment iframe that ${what} is in the image, with dots`, hanging, async () => {
  const images = [];
  for (const values of [FIRST, SECOND]) {
    const page = await open('/below');
    await evaluate(page, `${before}; 1`);
    await fill(page, values);
    const taken = await during(async () => { await evaluate(page, `${after}; 1`); await sleep(50); }, () => cdp.screenshotTarget(page), isLeaveOut);
    assert.equal(typeof taken.image, 'string', String(taken.image?.message));
    assert.equal(taken.images, 1);
    images.push(taken.image);
    assert.ok(await settled(() => cdp.screenshotTarget(page), 'masked') === taken.image, 'as it is when nothing moves');
    assert.ok(await settled(() => rawCapture(page), 'raw') !== taken.image);
    await closeAll();
  }
  assert.ok(images[0] === images[1], 'other digits, same image');
});

test('an iframe is hidden only as long as the image needs it, and only if it is known to be', options, async () => {
  const page = await open('/blank');
  // `frame` is further down than the tab shows. Timers that still run are counted.
  const run = (style, script) => evaluate(page, inPage(`document.body.innerHTML = '<div></div><iframe></iframe>';
    const frame = document.querySelector('iframe'), space = document.querySelector('div'), HIDDEN = 'data-pill-screenshot-hidden', timers = new Set();
    const own = { setTimeout: window.setTimeout, clearTimeout: window.clearTimeout }, later = own.setTimeout.bind(window), stop = own.clearTimeout.bind(window);
    window.setTimeout = (...args) => { const id = later(...args); timers.add(id); return id; };
    window.clearTimeout = id => { timers.delete(id); stop(id); };
    const turn = () => new Promise(resolve => requestAnimationFrame(() => later(resolve, 50)));
    const ask = (action, more) => fieldMask.call(frame, action, { ...options, whetherShown: true, paintMs: 3000, ...more });
    const told = ({ covered, uncovered, shown }) => [covered, uncovered, shown, frame.getAttribute(HIDDEN)].join();
    try {
      space.style.height = '3000px'; frame.style.cssText = '${style}'; await turn();
      fieldMask('mask', options);
      ${script}
    } finally { fieldMask('unmask', options); Object.assign(window, own); }`)); // or the next one takes its sheet for another server's
  const unmask = `[fieldMask('unmask', options).uncovered, frame.getAttribute(HIDDEN)].join()`;
  assert.equal(await run('', `const reply = told(await ask('leaveOut')), left = timers.size; return [reply, left, ${unmask}, timers.size].join(' ');`), '1,0,false,1 1 0, 0', 'no timer but the one that takes the mask off');
  // One that the page's own style shows all the same. That it was tried must not spoil the image.
  const WINS = 'visibility: visible !important';
  assert.equal(await run(WINS, `const reply = told(await ask('leaveOut')); space.style.height = ''; await turn(); return [reply, ${unmask}].join(' ');`), '1,1,false, 0,');
  assert.equal(await run(WINS, `frame.setAttribute(HIDDEN, '1'); return told(await ask('leaveOut'));`), '1,1,false,1', 'what another server set stays');
  // An answer that comes too late.
  for (const style of ['', 'visibility: hidden']) assert.equal(await run(style, `const reply = told(await ask('leaveOut', { deadline: Date.now() - 1 })); space.style.height = ''; await turn(); return [reply, ${unmask}].join(' ');`), '0,0,true, 0,', style);
  assert.equal(await run('', `const reply = ask('leaveOut', { deadline: Date.now() + 100 }), start = performance.now(); while (performance.now() - start < 200); return told(await reply);`), '0,0,true,', 'begun in time');
  // One that is in view and hidden already, by another server or by such an answer: what the page itself does counts.
  for (const [style, shown] of [['visibility: hidden', false], ['', true], ['transition: all .3s .2s', true]]) {
    assert.equal(await run(style, `space.style.height = ''; frame.setAttribute(HIDDEN, '1'); await turn(); return told(await ask('hide'));`), `1,0,${shown},1`, style);
  }
  // Its own transition does not run when it is shown again.
  assert.equal(await run('transition: all .3s .2s', `let ran = 0; frame.addEventListener('transitionrun', () => { ran++; });
    await ask('leaveOut'); await turn(); const reply = ${unmask}, { visibility } = getComputedStyle(frame); await turn(); return [reply, visibility, ran].join(' ');`), '0, visible 0');
});

test('a payment iframe that stays out of view has the image taken once, whatever else the page does', options, async () => {
  const page = await open('/below');
  const { image, images } = await during(n => evaluate(page, `scrollBy(0, 100); ${frameStyle(`margin-top: ${n}px; visibility: hidden`)}; 1`), () => cdp.screenshotTarget(page));
  assert.equal(typeof image, 'string', String(image?.message));
  assert.equal(images, 1);
});

test('a payment iframe further down than the tab shows is not in a full-page image until it is scrolled to, as the error says', options, async () => {
  const page = await open('/below'), whole = () => cdp.callTarget(page, 'Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  await fill(page, FIRST);
  await assert.rejects(whole(), /the payment frame of live\.adyen\.com .* Scroll that frame into view and try again, or read it with dia_page_state\.$/);
  await evaluate(page, 'scrollTo(0, 9999)');
  await sleep(400);
  await whole(); // Chromium leaves out the scroll bar's place in the first one only
  const { data } = await whole();
  await fill(page, SECOND);
  assert.ok((await whole()).data === data, 'other digits, same image');
});

// What a PDF holds, with its streams unpacked, so also text that no one sees. Without what differs between any two.
function contents(data) {
  const bytes = Buffer.from(data, 'base64'), raw = bytes.toString('latin1');
  assert.ok(raw.startsWith('%PDF-'));
  let text = '', from = 0;
  for (let start; (start = raw.indexOf('stream\n', from)) >= 0;) {
    const end = raw.indexOf('endstream', start += 7);
    text += raw.slice(from, start);
    try { text += inflateSync(bytes.subarray(start, end)).toString('latin1'); } catch { text += raw.slice(start, end); }
    from = end + 9;
  }
  // Chromium numbers the tags for screen readers, and with them its objects, otherwise in the first PDF than in later ones,
  // and does not always say which page one is on. None of these lines holds any text.
  return (text + raw.slice(from)).replace(/\nxref\n[^]*$/, '').replace(/\(D:[^)]*\)/g, '').replace(/\/Length \d+/g, '').replace(/\b\d+ 0 (?=obj\b|R\b)/g, '')
    .split('\n').filter(line => !/\/MCID |^EMC$|^\/K |^\/Nums |^\/Pg R$|^\[(?:R ?)+\]$/.test(line)).join('\n');
}
const pdf = async (page, params = {}) => contents((await cdp.callTarget(page, 'Page.printToPDF', params, undefined, { useOwnerSession: true })).data);
async function rawPdf(page) {
  const socket = cdp.socketTransport.create(page.webSocketDebuggerUrl);
  await new Promise(resolve => socket.addEventListener('open', resolve));
  try { return contents((await cdp.cdpCall(socket, 'Page.printToPDF', {})).data); } finally { socket.terminate(); }
}
for (const path of ['/checkout', '/print', '/print-framed', '/busy']) for (const background of [false, true]) {
  test(`digits are nowhere in a PDF of ${path}, ${background ? 'in the background' : 'in front'}`, hanging, async () => {
    const page = await open(path), raws = [], pdfs = [];
    if (background) await open('/blank');
    const markup = await evaluate(page, 'document.documentElement.outerHTML + document.adoptedStyleSheets.length');
    for (const values of [FIRST, SECOND]) {
      await fill(page, values);
      raws.push(await rawPdf(page));
      pdfs.push(await pdf(page) + await pdf(page, { generateTaggedPDF: false }));
      assert.equal(await evaluate(page, 'document.documentElement.outerHTML + document.adoptedStyleSheets.length'), markup, 'nothing is left in the page');
    }
    assert.notEqual(raws[0], raws[1], 'the digits are in it without the mask');
    assert.ok(pdfs[0] === pdfs[1], 'other digits, same PDF');
  });
}

test('an iframe of a fourth site is left out of a PDF', options, async () => {
  const raws = [], pdfs = [];
  for (const path of ['/filled', '/other']) {
    const page = await open('/deep-closed');
    await evaluate(page, `postMessage('http://fourth.test:${base.split(':').at(-1)}${path}', '*')`);
    await sleep(800);
    raws.push(await rawPdf(page));
    pdfs.push(await pdf(page));
    await closeAll();
  }
  assert.notEqual(raws[0], raws[1], 'the digits are in it without the mask');
  assert.ok(pdfs[0] === pdfs[1], 'other digits, same PDF');
});

test('a PDF still has the rest of the page, and only the pages that were asked for', options, async () => {
  const page = await open('/print');
  await fill(page, FIRST);
  const before = await pdf(page);
  await evaluate(page, `document.querySelector('p').textContent = 'Order 97'`);
  assert.notEqual(await pdf(page), before);
  const long = await open('/print-framed');
  await fill(long, FIRST);
  const pages = text => (text.match(/\/Type\s*\/Page\b/g) || []).length;
  assert.ok(pages(await pdf(long)) > 1); assert.equal(pages(await pdf(long, { pageRanges: '1' })), 1);
});

test('a page whose own rules for print win over any other gives a PDF without the digits, and is left as it was', options, async () => {
  const page = await open('/print-shown'), pdfs = [], raws = [];
  for (const values of [FIRST, SECOND]) {
    await fill(page, values);
    raws.push(await rawPdf(page));
    pdfs.push(await pdf(page));
    assert.equal(await evaluate(page, `document.querySelector('input').attributes.length + document.adoptedStyleSheets.length`), 1);
  }
  assert.notEqual(raws[0], raws[1], 'the digits are in it without the mask');
  assert.ok(pdfs[0] === pdfs[1], 'other digits, same PDF');
});

test('a payment iframe that cannot be covered gives no PDF, wherever it is in the page', options, async () => {
  const page = await open('/below');
  await fill(page, FIRST);
  const first = await pdf(page);
  await fill(page, SECOND);
  assert.ok(await pdf(page) === first, 'covered without being scrolled to');
  await fill(page, { ...SECOND, stuck: true });
  await assert.rejects(pdf(page), /^Error: No PDF was made: .*the payment frame of live\.adyen\.com/);
});

// Chromium leaves an empty style attribute where a page takes its own inline style back.
const STATE = `document.documentElement.outerHTML.replaceAll(' style=""', '') + document.adoptedStyleSheets.length`;
// Chromium tells a page that the media changed back only when it next draws it, which may be after the PDF was handed over.
async function isLeftAs(page, before) {
  for (let i = 0; i < 100 && await evaluate(page, STATE) !== before; i++) await sleep(100);
  assert.equal(await evaluate(page, STATE), before, 'nothing is left in the page');
}
// The PDFs of a page that differ only in the digits typed into it must be the same, or refused. Gives how they ended, and how
// often the page counted that it changed something. A page that was refused may not be printed again, so the other digits
// are then typed into a new one.
async function pdfsOf(path, script, params, make = pdf) {
  const made = [], raws = [];
  let page, before, changed = 0;
  const count = async () => { changed += await evaluate(page, 'globalThis.changed || 0'); };
  for (const values of [FIRST, SECOND]) {
    if (!page || !made[0].startsWith('%PDF')) {
      if (page) await count();
      page = await open(path);
      await evaluate(page, `{ ${script} } 1`);
      before = await evaluate(page, STATE);
    }
    await fill(page, values);
    raws.push(await rawPdf(page));
    await isLeftAs(page, before);
    made.push(await make(page, params).catch(error => error.message));
    await isLeftAs(page, before);
  }
  await count();
  assert.ok(made[0] === made[1], 'other digits, same PDF');
  return { text: made[0], showsDigits: raws[0] !== raws[1], page, changed };
}
const CHANGES = /^No PDF was made: the card and password fields in the page, whose own script shows, changes or takes them out when it is printed/;

test('a PDF does not show a field that the screenshot of another server made transparent', hanging, async () => {
  const page = await open('/print'), pdfs = [], other = await import('../src/cdp.js?other');
  try {
    for (const values of [FIRST, SECOND]) {
      await fill(page, values);
      // As that server leaves the page for as long as its capture takes.
      assert.equal(await evaluate(page, inPage(`const { uncovered } = fieldMask('mask', options); return uncovered + getComputedStyle(hostile).webkitTextFillColor;`)), '0rgba(0, 0, 0, 0)');
      assert.equal(await evaluate(page, inPage(`const print = { ...options, token: 'print', print: true }, list = document.querySelector('select'); fieldMask('mask', print);
        const states = [list.hasAttribute('data-pill-screenshot-masked-opaque'), getComputedStyle(list).visibility]; fieldMask('unmask', print); return states.join();`)), 'true,hidden', 'transparent is not enough');
      pdfs.push(await pdf(page));
      assert.equal(await evaluate(page, inPage(`fieldMask('unmask', options); return document.querySelectorAll('[data-pill-screenshot-masked], [data-pill-screenshot-hidden]').length;`)), 0);
    }
    assert.ok(pdfs[0] === pdfs[1], 'other digits, same PDF');
    for (const values of [FIRST, SECOND]) { await fill(page, values); pdfs.push(await pdf(page)); }
    assert.ok(pdfs[2] === pdfs[3], 'the same without it, when its dots can be seen');
    // And with a real one, at the same time. Chromium may not finish either of the two.
    let made = 0;
    for (let round = 0; round < 8; round++) {
      await fill(page, round % 2 ? SECOND : FIRST);
      const [text] = await Promise.all([pdf(page).catch(error => { assert.match(error.message, /Timed out|^No PDF was made/); }), other.screenshotTarget(page).catch(() => {})]);
      if (text === undefined) continue;
      made++;
      assert.ok(pdfs.includes(text), `round ${round}`);
    }
    assert.ok(made > 3, 'and mostly it is made');
  } finally { await other.closeDownloadSubscriptions(); }
});

test('a PDF with a header or footer does not show a secret in the address of the page, nor any PDF one in its title', options, async () => {
  const header = { displayHeaderFooter: true }, page = await open('/blank'), secret = '?access_token=Zx81QmT7vLr3';
  const plain = await pdf(page), headed = await pdf(page, header);
  assert.notEqual(headed, plain, 'the header is in it');
  const inHeader = /^Error: dia_cdp refuses Page\.printToPDF: its header or footer/, inTitle = /^Error: dia_cdp refuses Page\.printToPDF: the PDF would hold the title/;
  await evaluate(page, `history.replaceState(0, '', '/blank${secret}')`);
  await assert.rejects(pdf(page, header), inHeader);
  assert.ok(await pdf(page) === plain, 'without one it is made');
  await evaluate(page, `document.title = ''; 1`);
  assert.ok((await rawPdf(page)).includes(secret), 'Chromium titles the PDF of an untitled page with its address');
  await assert.rejects(pdf(page), /^Error: dia_cdp refuses Page\.printToPDF: the page has no title/);
  await evaluate(page, `document.title = 'Other tab'; 1`);
  // Only while it is printed.
  await evaluate(page, `history.replaceState(0, '', '/blank'); onbeforeprint = () => history.replaceState(0, '', '/blank${secret}'); onafterprint = () => history.replaceState(0, '', '/blank'); 1`);
  await assert.rejects(pdf(page, header), inHeader);
  assert.equal(await evaluate(page, 'location.search'), '');
  await evaluate(page, `onbeforeprint = () => { document.title = 'Order ${secret}'; }; onafterprint = () => { document.title = 'Other tab'; }; 1`);
  for (const params of [header, {}]) await assert.rejects(pdf(page, params), inTitle);
  await evaluate(page, `onbeforeprint = () => { document.title = 'Order-42'; }; 1`);
  assert.match(await pdf(page), /\/Title \(Order-42\)/, 'a page may name its PDF');
  assert.ok(await pdf(page, header));
});

// What the page does to its field once the styles for print apply, and takes back after: in a listener that runs after any
// the page had before, or in one it adds only once it sees that its field was covered.
const LATE = {
  'an inline style': [`field.style.cssText = '-webkit-text-security: none !important; visibility: visible !important'`, `field.removeAttribute('style')`],
  'an inline style that leaves it to be hidden': [`field.style.setProperty('-webkit-text-security', 'none', 'important')`, `field.removeAttribute('style')`],
  'the marks taken off': [`marks = [...field.attributes].filter(({ name }) => name.startsWith('data-pill')); for (const { name } of marks) field.removeAttribute(name)`, `for (const { name } of marks) field.setAttribute(name, '1')`],
  'a class and another type': [`field.type = 'url'; field.className = 'shown'`, `field.removeAttribute('type'); field.removeAttribute('class')`],
  'a class on the page': [`document.documentElement.className = 'shown'`, `document.documentElement.removeAttribute('class')`],
  'another field': [`copy = document.createElement('input'); copy.name = 'cvc'; copy.value = field.value; field.after(copy)`, `copy.remove()`],
  'its text instead': [`text = document.createTextNode(field.value); field.replaceWith(text)`, `text.replaceWith(field)`],
  // Two listeners: no one is told of what the second one does.
  'its own style taken off, and then the style sheets dropped': [`field.style.cssText = ''`, `document.adoptedStyleSheets = sheets; field.removeAttribute('style')`, `sheets = [...document.adoptedStyleSheets]; document.adoptedStyleSheets = []`],
  'the style sheets dropped': [`sheets = [...document.adoptedStyleSheets]; document.adoptedStyleSheets = []`, `document.adoptedStyleSheets = sheets`],
  'the style sheets disabled': [`sheets = [...document.adoptedStyleSheets]; for (const sheet of sheets) sheet.disabled = true`, `for (const sheet of sheets) sheet.disabled = false`]
};
for (const [what, [change, back, then = '']] of Object.entries(LATE)) for (const later of [false, true]) for (const path of what.startsWith('the style sheets') ? ['/local', '/list'] : ['/local']) {
  test(`digits are not in a PDF when the page changes its field as it is printed: ${what}${later ? ', added late' : ''}, ${path}`, options, async t => {
    const { text, showsDigits, changed } = await pdfsOf(path, `const field = document.querySelector('input, select'); let marks, copy, text, sheets, media, second;
      const rules = new CSSStyleSheet(); rules.replaceSync('@layer page { .shown, .shown input { -webkit-text-security: none !important; visibility: visible !important; } }'); document.adoptedStyleSheets = [rules];
      const before = () => { media = matchMedia('print'); media.onchange = ({ matches }) => { if (matches) { globalThis.changed = (globalThis.changed || 0) + 1; ${change}; } }; second = matchMedia('print'); second.onchange = ({ matches }) => { if (matches) { ${then}; } }; }, after = () => { ${back}; };
      ${later ? `new MutationObserver(() => { if (field.hasAttribute('data-pill-screenshot-masked')) addEventListener('beforeprint', before); else removeEventListener('beforeprint', before); }).observe(field, { attributes: true });` : `addEventListener('beforeprint', before);`}
      addEventListener('afterprint', () => { if (media) { media.onchange = second.onchange = null; after(); } media = undefined; });`);
    assert.ok(showsDigits, 'the digits are in it without the mask');
    assert.ok(changed >= 2, 'it was changed each time');
    t.diagnostic(text.startsWith('%PDF') ? 'made' : 'refused');
    assert.ok(text.startsWith('%PDF') || CHANGES.test(text), text.slice(0, 200));
  });
}

// Here the page is told of the change of media before the mask is, as it asked first. What it did is covered then, as no
// one is told of the print after that.
for (const [what, change, back, made] of [
  ['shows its field', `field.style.cssText = '-webkit-text-security: none !important; visibility: visible !important'`, `field.removeAttribute('style')`, true],
  ['adds another field', `copy = document.createElement('input'); copy.name = 'cvc'; copy.value = field.value; field.after(copy)`, `copy.remove()`, true],
  ['puts its text in its place', `text = document.createTextNode(field.value); field.replaceWith(text)`, `text.replaceWith(field)`, false]
]) test(`a page that ${what} in a listener it had before gives ${made ? 'a PDF without the digits' : 'no PDF'}, and is left as it was`, options, async () => {
  const { text, showsDigits, changed } = await pdfsOf('/local', `const field = document.querySelector('input'), media = matchMedia('print'); let copy, text; window.keep = media;
    media.onchange = ({ matches }) => { if (matches) { globalThis.changed = (globalThis.changed || 0) + 1; ${change}; } else { ${back}; } };`);
  assert.ok(showsDigits, 'the digits are in it without the mask');
  assert.ok(changed >= 4, 'it was changed each time');
  assert.match(text, made ? /^%PDF/ : CHANGES);
});

// Chromium never tells a tab in the background that the print is over, so the page keeps the digits as text. Nor do some pages
// put the field back at all. Then there is no field left to cover, so the page is neither printed nor captured again until it
// is loaded anew. That it shows the field first must not hide that it took it out after.
const SWAP = `globalThis.changed = (globalThis.changed || 0) + 1; text = document.createTextNode(field.value); field.replaceWith(text);`;
const SHOW = `field.style.cssText = '-webkit-text-security: none !important; visibility: visible !important';`;
const AS_TOLD = listeners => `addEventListener('beforeprint', () => { if (globalThis.keep) return; globalThis.keep = [${listeners.map(() => `matchMedia('print')`)}];
  ${listeners.map((listener, i) => `keep[${i}].onchange = async ({ matches }) => { if (!matches || !field.isConnected) return; ${listener} };`).join('\n  ')} });`;
const TAKEN = {
  '': `window.keep = matchMedia('print'); keep.onchange = ({ matches }) => { if (matches) { ${SWAP} } else { text.replaceWith(field); } };`,
  ', and never puts it back': `window.keep = matchMedia('print'); keep.onchange = ({ matches }) => { if (matches) { ${SWAP} } };`,
  ' a moment after it showed it': AS_TOLD([`${SHOW} await null; ${SWAP}`]),
  ' in one listener after it showed it in another': AS_TOLD([SHOW, SWAP])
};
const NO_IMAGE = /^No screenshot was taken: the card and password fields in the page, .* load(?:ed)? .*again/i;
for (const background of [false, true]) for (const [how, script] of Object.entries(TAKEN)) {
  test(`a page that puts the text of its field in its place gives no PDF however often it is asked, ${background ? 'in the background' : 'in front'}${how}`, options, async t => {
    const page = await open('/local');
    if (background) await open('/blank');
    await evaluate(page, `{ const field = document.querySelector('input'); let text; ${script} } 1`);
    await fill(page, FIRST);
    for (let i = 0; i < 3; i++) assert.match(await pdf(page).catch(error => error.message), CHANGES, `time ${i + 1}`);
    assert.equal(await evaluate(page, 'globalThis.changed'), 1, 'it was printed once');
    await assert.rejects(cdp.screenshotTarget(page), error => NO_IMAGE.test(error.message), 'nor is it in an image');
    await evaluate(page, 'location.reload(); 1');
    await sleep(1000);
    await fill(page, FIRST);
    assert.match(await pdf(page), /^%PDF/, 'made again once it was loaded anew');
    // Chrome 151 may be too slow to draw the first page of a new browser, which is refused for that. That an image is made
    // again is asserted in screenshot-redact.test.js.
    const image = await cdp.screenshotTarget(page).then(() => 'made', error => error.message);
    t.diagnostic(`image: ${image}`);
    assert.doesNotMatch(image, NO_IMAGE, 'nor is the image refused for what the earlier document did');
  });
}

test('a page that puts the text of its field in its place and then opens a dialog is not printed or captured again until it is loaded anew', options, async () => {
  const page = await open('/local'), session = { persistSession: true };
  await ownerContext.run({ sessionId: 'print-dialog' }, async () => {
    await cdp.callTarget(page, 'Page.enable', {}, undefined, session); // told of dialogs, or Chromium answers them itself
    await evaluate(page, `{ const field = document.querySelector('input'); let text; ${TAKEN[', and never puts it back']} addEventListener('afterprint', () => setTimeout(() => alert('Printed')), { once: true }); } 1`);
    await fill(page, FIRST);
    await assert.rejects(pdf(page), { tag: 'modal_dialog' });
    await cdp.callTarget(page, 'Page.handleJavaScriptDialog', { accept: true });
    await sleep(500);
    for (let i = 0; i < 2; i++) assert.match(await pdf(page).catch(error => error.message), /^No PDF was made: .*Load the page again/, `time ${i + 2}`);
    assert.equal(await evaluate(page, 'globalThis.changed'), 1, 'it was printed once');
    await assert.rejects(cdp.screenshotTarget(page), error => NO_IMAGE.test(error.message), 'nor is it in an image');
    await evaluate(page, 'location.reload(); 1');
    await sleep(1000);
    await fill(page, FIRST);
    assert.match(await pdf(page), /^%PDF/, 'made again once it was loaded anew');
  });
});

// Chromium shows a page that the tab left as it was when the tab goes back to it, but not one that was printed. If it ever does,
// this fails: a page that the tab left before it told what it did as it was printed is not known then (see `uncoverable`).
test('a page that put the text of its field in its place as it was printed is loaded anew when the tab goes back to it, and is printed then', options, async () => {
  const goTo = async (page, how, ms = 1000) => { await evaluate(page, `setTimeout(() => { ${how}; }); 1`); await sleep(ms); };
  const leave = (page, ms) => goTo(page, `location.href = '/other'`, ms), isUnmask = ({ params }) => params?.arguments?.[0]?.value === 'unmask';
  const refused = async page => {
    assert.match(await pdf(page).catch(error => error.message), CHANGES);
    assert.ok((await cdp.getBrowserTargets()).some(({ targetId }) => targetId === page.targetId));
    assert.match(await pdf(page).catch(error => error.message), CHANGES, 'also once all tabs were listed');
    assert.equal(await evaluate(page, 'globalThis.changed'), 1, 'it was not printed again');
    await leave(page);
  };
  const leftMeanwhile = async page => {
    const { image } = await during(async n => { if (n === 1) await leave(page, 700); }, () => pdf(page), isUnmask);
    assert.match(String(image?.message ?? image).slice(0, 300), /^%PDF/, 'of the later page');
  };
  for (const [what, use, kept] of [['not printed', leave, true], ['printed', refused, false], ['left as it was printed', leftMeanwhile, false]]) {
    const page = await open('/local');
    await evaluate(page, `{ globalThis.kept = true; const field = document.querySelector('input'); let text; ${TAKEN[', and never puts it back']} } 1`);
    await fill(page, FIRST);
    await use(page);
    assert.equal(await evaluate(page, 'location.pathname'), '/other', what);
    await goTo(page, 'history.back()');
    assert.equal(await evaluate(page, `location.pathname + (globalThis.kept === true)`), `/local${kept}`, what);
    assert.equal(await evaluate(page, `document.body.textContent.includes('${FIRST.card}')`), false, `${what}: its digits are no text`);
    if (!kept) {
      await fill(page, FIRST);
      assert.match(await pdf(page), /^%PDF/, `${what}: made again`);
    }
    await closeAll();
  }
});

const isMask = ({ params }) => params?.arguments?.[0]?.value === 'mask', isWorld = ({ method }) => method === 'Page.createIsolatedWorld';
for (const [when, isStep] of [['before its world is made', isWorld], ['before its fields are covered', isMask]]) {
  test(`a page that is loaded anew ${when}, and then puts the text of its field in its place, is not printed or captured again`, options, async () => {
    const page = await open('/local');
    const load = async () => {
      await evaluate(page, 'location.reload(); 1');
      await sleep(700);
      await evaluate(page, `{ const field = document.querySelector('input'); let text; ${TAKEN[', and never puts it back']} } 1`);
      await fill(page, FIRST);
    };
    const { image } = await during(async n => { if (n === 1) await load(); }, () => pdf(page), isStep);
    assert.match(String(image?.message ?? image).slice(0, 300), CHANGES);
    assert.match(await pdf(page).catch(error => error.message), CHANGES, 'nor the next time');
    assert.equal(await evaluate(page, 'globalThis.changed'), 1, 'it was printed once');
    await assert.rejects(cdp.screenshotTarget(page), error => NO_IMAGE.test(error.message), 'nor is it in an image');
  });
}

test('a page that changes other things as it is printed still gives its PDF', options, async () => {
  const { text } = await pdfsOf('/print', `const p = document.querySelector('p'), media = matchMedia('print');
    addEventListener('beforeprint', () => { document.body.className = 'printing'; p.style.color = 'red'; });
    media.onchange = ({ matches }) => { if (!matches) { p.textContent = 'Order 42'; hostile.removeAttribute('class'); return; } hostile.className = 'printing'; p.append(' ', document.createElement('b')); p.lastChild.textContent = 'printed'; };
    addEventListener('afterprint', () => { document.body.removeAttribute('class'); p.removeAttribute('style'); });
    window.keep = media;`);
  assert.match(text, /^%PDF/);
});

for (const [what, before, after, made] of [
  ['takes a filled field out', `field.remove()`, `other.before(field)`, false],
  ['puts its text in its place', `text = document.createTextNode(field.value); field.replaceWith(text)`, `text.replaceWith(field)`, false],
  ['takes one of two out', `other.value = field.value; field.remove()`, `other.before(field); other.value = ''`, false],
  ['takes an empty field out', `other.remove()`, `field.after(other)`, true]
]) test(`a page that ${what} as it is printed gives ${made ? 'its' : 'no'} PDF, and is left as it was`, options, async () => {
  const { text } = await pdfsOf('/local', `const field = document.querySelector('input'), other = document.createElement('input'); let text; other.name = 'cvv'; document.body.append(field, other);
    addEventListener('beforeprint', () => { ${before}; }); addEventListener('afterprint', () => { ${after}; });`);
  assert.match(text, made ? /^%PDF/ : CHANGES);
});

test('an iframe that was hidden and is taken out before the page is printed does not stop its PDF', options, async () => {
  const page = await open('/blank');
  const run = async (taken, before, late = '') => {
    await evaluate(page, inPage(`document.body.innerHTML = '<iframe></iframe>'; const frame = document.querySelector('iframe'), print = { ...options, print: true };
      fieldMask('mask', print); fieldMask.call(frame, 'hide', print); if (${taken}) frame.remove(); ${before}
      addEventListener('beforeprint', async () => { ${late} }, { once: true }); globalThis.unmask = () => fieldMask('unmask', print).uncovered;`));
    await rawPdf(page);
    return evaluate(page, 'unmask()');
  };
  const shown = `frame.style.cssText = 'visibility: visible !important';`, hidden = `await null; frame.style.cssText = 'visibility: hidden !important';`;
  assert.equal(await run(true, ''), 0);
  assert.equal(await run(false, ''), 0);
  assert.equal(await run(false, shown), 0, 'hidden again');
  assert.ok(await run(false, '', shown + hidden) > 0, 'shown once that was checked');
});

for (const media of ['screen', 'print']) test(`a PDF is made with the media type ${media} set by the caller, and covered`, hanging, async () => {
  await ownerContext.run({ sessionId: `media-${media}` }, async () => {
    const set = (page, type) => cdp.callTarget(page, 'Emulation.setEmulatedMedia', { media: type }, undefined, { persistSession: true });
    const emulated = async (page, params) => { await set(page, media); return pdf(page, params); };
    for (const path of ['/checkout', '/print', '/print-framed']) {
      const { text, page } = await pdfsOf(path, '', undefined, emulated);
      assert.match(text, /^%PDF/, path);
      await set(page, '');
      assert.ok(await pdf(page), 'and without it again');
    }
    assert.match((await pdfsOf('/print-shown', '', undefined, emulated)).text, /^%PDF/);
    // The page is told of the end of the print too, and may take back what it did then.
    for (const back of [`field.removeAttribute('style')`, `field.style.cssText = ''`]) {
      const { text } = await pdfsOf('/local', `const field = document.querySelector('input'); onbeforeprint = () => { field.style.cssText = '-webkit-text-security: none !important; visibility: visible !important'; }; onafterprint = () => { ${back}; };`, undefined, emulated);
      assert.match(text, /^%PDF/, back);
    }
  });
});

// With a media type set, no check comes after the one on beforeprint but those after a change of the page's.
const LISTENER = `const field = document.querySelector('input'); let text; const swap = () => { globalThis.changed = (globalThis.changed || 0) + 1; text = document.createTextNode(field.value); field.replaceWith(text); };
  const late = before => new MutationObserver(() => { if (field.hasAttribute('data-pill-screenshot-masked')) addEventListener('beforeprint', before); else removeEventListener('beforeprint', before); }).observe(field, { attributes: true });`;
for (const [media, owner] of [['screen', 'the caller'], ['print', 'the caller'], ['print', 'another server']]) for (const [when, script] of [
  ['in a listener it added late', `late(swap); addEventListener('afterprint', () => { text?.replaceWith(field); text = undefined; });`],
  // Chromium waits for a picture that it only loads to print it, and runs what the page had planned meanwhile.
  ['a moment after it is told of the print', `const space = document.createElement('p'), place = document.createElement('div'); let printing; space.style.height = '9000px'; document.body.append(space, place);
    const picture = () => { place.innerHTML = '<img loading="lazy" src="/picture" width="9" height="9">'; }; picture();
    addEventListener('beforeprint', () => { printing = true; setTimeout(() => { if (printing) swap(); }); }); addEventListener('afterprint', () => { printing = false; text?.replaceWith(field); text = undefined; picture(); });`]
]) test(`a page that puts the text of its field in its place ${when} gives no PDF with the media type ${media} set by ${owner}`, options, async t => {
  const session = `swap-${media}-${owner}`;
  const make = async page => {
    await ownerContext.run({ sessionId: owner === 'the caller' ? session : 'swap-other' }, () => cdp.callTarget(page, 'Emulation.setEmulatedMedia', { media }, undefined, { persistSession: true }));
    return ownerContext.run({ sessionId: session }, () => pdf(page));
  };
  const { text, showsDigits, page, changed } = await pdfsOf('/local', LISTENER + script, undefined, make);
  assert.ok(showsDigits, 'the digits are in it without the mask');
  assert.equal(await evaluate(page, `matchMedia('${media}').matches`), true);
  // Chrome 151 prints without waiting for a picture, a style sheet or an iframe, so no task of the page's runs between the time
  // it is told of the print and the PDF: not a timer, a message, an animation frame or a resize. Nothing can be changed then.
  if (when.startsWith('a moment') && !changed && await major() === 151) {
    assert.match(text, /^%PDF/);
    t.skip('Chrome 151 runs no task of the page while it is printed, so the page cannot change then');
    return;
  }
  assert.ok(changed >= 2, 'it was changed each time');
  assert.match(text, CHANGES);
});

// Then the media does not change, and this server does not know why. The page is found out only once it was printed.
test('a page that puts the text of its field in its place while another server has a media type set is not printed or captured after that either', options, async () => {
  const page = await open('/local');
  const set = media => ownerContext.run({ sessionId: 'swap-screen-other' }, () => cdp.callTarget(page, 'Emulation.setEmulatedMedia', { media }, undefined, { persistSession: true }));
  await evaluate(page, `{ ${LISTENER} late(swap); } 1`);
  await fill(page, FIRST);
  await set('screen');
  assert.match(await pdf(page).catch(error => error.message), CHANGES);
  await set('');
  assert.match((await pdf(page).catch(error => error.message)).slice(0, 300), CHANGES, 'nor once the media changes again');
  assert.equal(await evaluate(page, 'globalThis.changed'), 1, 'it was changed');
  await assert.rejects(cdp.screenshotTarget(page), error => NO_IMAGE.test(error.message), 'nor is it in an image');
});

// The same in an iframe of another origin, whose own target the other server set it on. The page itself is told of the print
// as ever, so only the iframe can tell that it was not. Its PDF is made without the iframe then.
for (const [where, path] of [['an iframe', '/swap'], ['an iframe within another', '/swap-deep']]) for (const back of ['', '-back']) {
  test(`digits are not in a PDF when ${where} puts the text of its field in its place${back && ' and then the field back'}, while another server has a media type set on it`, options, async () => {
    const made = [], raws = [];
    for (const values of [FIRST, SECOND]) {
      const page = await open(path + back), frame = (await list()).find(({ type, url }) => type === 'iframe' && url.endsWith(`/swapped${back}`));
      const other = cdp.socketTransport.create(frame.webSocketDebuggerUrl);
      try {
        await new Promise(resolve => other.addEventListener('open', resolve));
        await cdp.cdpCall(other, 'Emulation.setEmulatedMedia', { media: 'screen' });
        await fill(page, values);
        raws.push(await rawPdf(page));
        const first = await pdf(page);
        assert.equal((await cdp.cdpCall(other, 'Runtime.evaluate', { expression: 'globalThis.changed' })).result.value, 1, 'it was changed, and not printed again');
        made.push([first, await pdf(page)]);
      } finally { other.terminate(); }
      await closeAll();
    }
    assert.notEqual(raws[0], raws[1], 'the digits are in it without the mask');
    for (const i of [0, 1]) {
      assert.match(made[0][i], /^%PDF/);
      assert.ok(made[0][i] === made[1][i], `other digits, same PDF, time ${i + 1}`);
    }
  });
}

for (const media of ['', 'screen']) test(`an event of the page's own does not pass for the end of the print${media && `, with the media type ${media} set`}`, options, async () => {
  await ownerContext.run({ sessionId: `own-event-${media}` }, async () => {
    const show = `globalThis.changed = (globalThis.changed || 0) + 1; dispatchEvent(new Event('afterprint')); field.style.cssText = '-webkit-text-security: none !important; visibility: visible !important';`;
    const { text, showsDigits, changed } = await pdfsOf('/local', `${LISTENER} let print; late(() => { ${media ? show : `print = matchMedia('print'); print.onchange = ({ matches }) => { if (matches) { ${show} } };`} });
      addEventListener('afterprint', ({ isTrusted }) => { if (!isTrusted) return; if (print) print.onchange = null; field.removeAttribute('style'); });`, undefined, async page => {
      if (media) await cdp.callTarget(page, 'Emulation.setEmulatedMedia', { media }, undefined, { persistSession: true });
      return pdf(page);
    });
    assert.ok(showsDigits, 'the digits are in it without the mask');
    assert.ok(changed >= 2, 'it was changed each time');
    assert.match(text, CHANGES);
  });
});

test('digits are not in a PDF of a page whose iframe has rules for print that win over any other, whatever its media type', options, async () => {
  await ownerContext.run({ sessionId: 'media-frame' }, async () => {
    for (const media of ['', 'screen', 'print']) for (const origin of ['', 'http://pay.test:' + base.split(':').at(-1)]) {
      const make = async page => { await cdp.callTarget(page, 'Emulation.setEmulatedMedia', { media }, undefined, { persistSession: true }); return pdf(page); };
      const { text, showsDigits } = await pdfsOf('/blank', `const frame = document.createElement('iframe'); frame.src = '${origin}/print-shown'; document.body.append(frame); let last; frame.onload = () => { if (last) frames[0].postMessage(last, '*'); }; onmessage = ({ data }) => { last = data; frames[0].postMessage(data, '*'); };`, undefined, make);
      assert.ok(showsDigits, 'the digits are in it without the mask');
      assert.match(text, /^%PDF/);
    }
  });
});

test('a style of its own on a field or iframe is put back after a PDF, also when two servers make one', options, async () => {
  const page = await open('/blank');
  const styles = `[...document.querySelectorAll('input, iframe')].map(element => element.outerHTML).join('')`;
  const html = '<input name="cvc" value="123"><input name="cvv" type="month" value="2031-04"><input name="cvc2" autocomplete="cc-csc" style=""><iframe></iframe>';
  assert.equal(await evaluate(page, inPage(`document.body.innerHTML = ${JSON.stringify(html)}; const frame = document.querySelector('iframe');
    document.querySelector('input').style.cssText = 'color: red; visibility: visible !important; -webkit-text-security: square;'; frame.style.visibility = 'inherit'; const before = ${styles};
    const one = { ...options, print: true }, two = { ...one, token: 'two' }, states = [];
    for (const order of [[one, two], [two, one]]) {
      for (const each of [one, two]) { states.push(fieldMask('mask', each).uncovered, fieldMask.call(frame, 'hide', each).uncovered); }
      states.push(${styles} !== before); for (const each of order) fieldMask('unmask', each); states.push(${styles} === before);
    }
    return states.join();`)), '0,0,0,0,true,true,0,0,0,0,true,true');
});

// Else a payment iframe would pass for one that the page does not show, and be left out without an error.
test('an iframe that a PDF hides in its own style is told as the page has it', options, async () => {
  const page = await open('/blank');
  const run = script => evaluate(page, inPage(`document.body.innerHTML = '<iframe></iframe>'; const frame = document.querySelector('iframe'), other = { ...options, token: 'other', print: true };
    const turn = () => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 50))), isHidden = () => getComputedStyle(frame).visibility === 'hidden';
    const hide = own => fieldMask.call(frame, 'hide', { ...own, whetherShown: true, paintMs: 3000 });
    ${script}`));
  for (const print of [false, true]) for (const [style, shown] of [['', true], ['visibility: visible !important', true], ['visibility: hidden', false], ['visibility: hidden !important', false]]) {
    assert.equal(await run(`frame.style.cssText = '${style}'; const before = frame.outerHTML, own = { ...options, print: ${print} }; await turn();
      fieldMask('mask', other); fieldMask.call(frame, 'hide', other);
      fieldMask('mask', own); const reply = await hide(own), states = [reply.uncovered, reply.shown, isHidden()];
      fieldMask('unmask', own); states.push(isHidden()); fieldMask('unmask', other);
      return [...states, frame.outerHTML === before].join();`), `0,${shown},true,true,true`, `${style}, ${print}`);
  }
  // One that the page shows only later. The page was not printed here, which counts as one as well.
  for (const [later, uncovered] of [['', 1], [`frame.className = '';`, 2]]) assert.equal(await run(`const sheet = new CSSStyleSheet(), own = { ...options, print: true }; sheet.replaceSync('.away { visibility: hidden; }');
    document.adoptedStyleSheets = [sheet]; frame.className = 'away'; await turn();
    fieldMask('mask', own); const { shown } = await hide(own); await turn(); ${later} await turn();
    const reply = [shown, fieldMask('unmask', own).uncovered].join(); document.adoptedStyleSheets = []; return reply;`), `false,${uncovered}`);
});

test('what only one of two servers covered is seen again once both are done, whichever ends first', options, async () => {
  const page = await open('/blank');
  const ended = await evaluate(page, inPage(`const states = [], add = html => { document.body.insertAdjacentHTML('beforeend', html); return document.body.lastElementChild; };
    const look = () => [...document.body.children].map(element => { const { visibility, webkitTextSecurity } = getComputedStyle(element); return [visibility, webkitTextSecurity, element.getAttribute('style')].join(' '); }).join();
    for (const first of [{ ...options, token: 'first' }, { ...options, token: 'first', print: true }]) for (const firstEnds of [true, false]) {
      const second = { ...options, token: 'second', print: true };
      document.body.innerHTML = '<input name="cvc" value="123">';
      fieldMask('mask', first);
      add('<input name="cvv" value="456">'); add('<select name="exp_month"><option>2031-04</select>'); const frame = add('<iframe></iframe>'), before = look();
      fieldMask('mask', second); fieldMask.call(frame, 'hide', second);
      const covered = look(), order = firstEnds ? [first, second] : [second, first];
      fieldMask('unmask', order[0]); const between = look(); fieldMask('unmask', order[1]);
      states.push({ covered: covered !== before, hidden: covered.split(',').filter(seen => seen.startsWith('hidden ')).length, kept: firstEnds ? between.split(',').slice(1).join() === covered.split(',').slice(1).join() : true,
        left: look(), marks: document.body.querySelectorAll('[data-pill-screenshot-style]').length, sheets: document.adoptedStyleSheets.length });
    }
    return states;`));
  const seen = 'visible none ';
  for (const state of ended) assert.deepEqual(state, { covered: true, hidden: 2, kept: true, left: [seen, seen, seen, seen].join(), marks: 0, sheets: 0 });
});

// Why these are refused, not cut: what redact.js leaves of each real reply still holds what is in the fields.
test('text replies that hold what is in the fields past the redaction are refused', options, async t => {
  const page = await open('/texts'), socket = cdp.socketTransport.create(page.webSocketDebuggerUrl);
  t.after(() => socket.terminate());
  await new Promise(resolve => socket.addEventListener('open', resolve));
  const raw = (method, params = {}) => cdp.cdpCall(socket, method, params), left = async (method, params) => JSON.stringify(redactValue(await raw(method, params)));
  await raw('DOM.enable'); // DOM.getFlattenedDocument needs it
  // Not in a script of the page, whose text is in these replies too.
  await evaluate(page, `document.querySelector('[name=password]').value = 'typed-hunter'; document.querySelector('[name=cvc]').value = '8362';
    document.querySelector('[name=note]').value = 'typed-note'; document.querySelector('[name=day]').value = '4831-04-17'`);
  const TYPED = { password: /typed-hunter/, cvc: /8362/, note: /typed-note/, day: /\b4831\b/ }, ANY = /hunter|8362|typed-note|\b4831\b/;
  const { result: { objectId } } = await raw('Runtime.evaluate', { expression: 'document.querySelector("[name=cvc]")' });
  const replies = {
    'DOMSnapshot.captureSnapshot': [{ computedStyles: [] }, ['typed-hunter', '8362']],
    'DOMSnapshot.getSnapshot': [{ computedStyleWhitelist: [] }, ['typed-hunter', '8362']],
    'DOM.getFlattenedDocument': [{ depth: -1, pierce: true }, ['typed-hunter', '8362', 'typed-note', '4831']],
    'Accessibility.getFullAXTree': [{}, ['8362']],
    'Accessibility.getPartialAXTree': [{ objectId }, ['8362']],
    'Accessibility.queryAXTree': [{ objectId }, ['8362']]
  };
  for (const [method, [params, held]] of Object.entries(replies)) {
    const reply = await left(method, params);
    for (const secret of held) assert.ok(reply.includes(secret), `${method} shows ${secret}`);
  }
  // Its lines break within some of the values. Joined again, those are whole.
  const { data } = redactValue(await raw('Page.captureSnapshot', { format: 'mhtml' })), joined = data.replace(/=\r?\n/g, '');
  assert.ok(joined.includes('static-hunter-framed'), 'Page.captureSnapshot shows what is in a field of an iframe');

  const { createBridge } = await import('../src/server.js'), handlers = new Map();
  createBridge({ logger: () => {}, toolTimeoutMs: 20_000, gpuBurst: null, server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    readInventory: async () => ({ inventory: [{ id: '100', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: '101', url: page.url }] }] }] }),
    windows: { readRegistry: () => [], resolvePendingWindows: async () => ({ registry: [], targets: [] }) },
    cdp: { getBrowserTargets: async () => [{ ...page, browserContextId: 'def' }], getBrowserContexts: async () => ({ browserContextIds: [] }), getVersion: async () => ({}) } });
  const call = (name, args) => handlers.get(name)({ profileName: 'Alpha', tabId: '101', ...args });
  for (const [method, params] of [...Object.entries(replies).map(([method, [params]]) => [method, params]), ['Page.captureSnapshot', { format: 'mhtml' }], ['Page.captureSnapshot', {}]]) {
    const reply = await call('dia_cdp', { method, params });
    assert.equal(reply.isError, true, method);
    assert.match(reply.content[0].text, /its reply can hold what is in card and password fields/, method);
    assert.doesNotMatch(JSON.stringify(reply), ANY, method);
  }
  // The page's nodes are still there, without what was typed. It is in the reply that Chromium gives.
  const inside = { depth: -1, pierce: true };
  // dia_cdp has a session of its own, where an objectId of this one is unknown.
  const fieldId = async name => (await raw('DOM.describeNode', { objectId: (await raw('Runtime.evaluate', { expression: `document.querySelector('[name=${name}]')` })).result.objectId })).node.backendNodeId;
  const fields = await Promise.all(Object.entries(TYPED).map(async ([name, typed]) => ['DOM.describeNode', { backendNodeId: await fieldId(name), ...inside }, [typed]]));
  for (const [method, params, typed] of [['DOM.getDocument', inside, Object.values(TYPED)], ...fields]) {
    for (const text of typed) assert.match(JSON.stringify(await raw(method, params)), text, method);
    const reply = await call('dia_cdp', { method, params });
    assert.ok(!reply.isError, JSON.stringify(reply));
    assert.match(reply.content[0].text, /user-agent/, method);
    assert.doesNotMatch(reply.content[0].text, ANY, method);
    if (method === 'DOM.getDocument') assert.match(reply.content[0].text, /Order 42/);
    // Asked for alone, a part of a field comes without that root, so its id is not given.
    const within = node => [node, ...[...node.children || [], ...node.shadowRoots || []].flatMap(within)];
    const { root, node = root } = await raw(method, params), parts = within(node).filter(({ shadowRootType }) => shadowRootType === 'user-agent').flatMap(within), ids = parts.map(part => part.backendNodeId);
    assert.ok(parts.some(({ nodeName }) => nodeName === '#text'), 'down to the text');
    assert.match(reply.content[0].text, new RegExp(`"backendNodeId": ?${node.backendNodeId}\\b`), 'others keep theirs');
    for (const id of ids) assert.doesNotMatch(reply.content[0].text, new RegExp(`"backendNodeId": ?${id}\\b`), method);
  }
  // These give the ids of the parts when told to, by which the text can be read. Without it, they give the page's own nodes.
  const ask = async (method, params) => { const reply = await call('dia_cdp', { method, params }); assert.ok(!reply.isError, JSON.stringify(reply)); return JSON.parse(reply.content[0].text).result; };
  const spot = await evaluate(page, `(() => { const { left, top, width, height } = document.querySelector('[name=cvc]').getBoundingClientRect(); return { x: Math.round(left + width / 2), y: Math.round(top + height / 2) }; })()`);
  const styled = async send => ({ nodeId: (await send('DOM.getDocument', {})).root.nodeId, computedStyles: [{ name: 'display', value: 'block' }] });
  const shown = async (send, ids) => JSON.stringify(await Promise.all(ids.map(async id => [await send('DOM.describeNode', { ...id, depth: -1 }), await send('DOM.getOuterHTML', id)])));
  const nodeIds = ids => ids.map(nodeId => ({ nodeId }));
  for (const [method, flag, paramsFor, idsIn, typed] of [
    ['DOM.getNodeForLocation', 'includeUserAgentShadowDOM', () => spot, ({ backendNodeId }) => [{ backendNodeId }], TYPED.cvc],
    ['DOM.getNodesForSubtreeByStyle', 'pierce', styled, reply => nodeIds(reply.nodeIds), TYPED.note],
    ['DOM.performSearch', 'includeUserAgentShadowDOM', () => ({ query: 'div' }), async ({ searchId, resultCount }, send) => resultCount ? nodeIds((await send('DOM.getSearchResults', { searchId, fromIndex: 0, toIndex: resultCount })).nodeIds) : [], TYPED.password]
  ]) {
    const params = await paramsFor(raw);
    assert.match(JSON.stringify(redactValue(JSON.parse(await shown(raw, await idsIn(await raw(method, { ...params, [flag]: true }), raw))))), typed, `${method} leads to it`);
    const refused = await call('dia_cdp', { method, params: { ...params, [flag]: true } });
    assert.equal(refused.isError, true, method);
    assert.match(refused.content[0].text, new RegExp(`dia_cdp refuses ${method}: with ${flag} `));
    for (const without of [{}, { [flag]: false }]) {
      const ids = await idsIn(await ask(method, { ...await paramsFor(ask), ...without }), ask);
      if (method !== 'DOM.performSearch') assert.ok(ids.length, `${method} still works`);
      const seen = await shown(ask, ids);
      for (const text of Object.values(TYPED)) assert.doesNotMatch(seen, text, method);
    }
  }
  // Such a search also tells that a text was typed.
  const found = async (send, params) => (await send('DOM.performSearch', { query: 'typed-hunter', ...params })).resultCount;
  assert.equal(await found(raw, { includeUserAgentShadowDOM: true }), 1);
  assert.equal(await found(ask, {}), 0);
  assert.equal((await ask('DOM.performSearch', { query: 'Order 42' })).resultCount, 1, 'the page is still searched');
  // These give them without being told to.
  await raw('CSS.enable');
  await raw('CSS.trackComputedStyleUpdates', { propertiesToTrack: [{ name: 'color', value: 'rgb(1, 2, 3)' }] });
  const recolor = () => evaluate(page, `document.querySelector('[name=note]').style.color = 'rgb(1, 2, 3)'`), path = (node, name) => {
    if (node.attributes?.includes(name)) return [];
    for (const [index, child] of (node.children || []).entries()) { const rest = path(child, name); if (rest) return [index, child.nodeName, ...rest]; }
  };
  for (const [method, paramsFor, typed, meanwhile] of [
    ['DOM.pushNodeByPathToFrontend', ({ root }) => ({ path: [...path(root, 'cvc'), 'u', '#document-fragment', 0, 'DIV'].join() }), TYPED.cvc],
    ['CSS.takeComputedStyleUpdates', () => ({}), TYPED.note, recolor] // answers once a style changes
  ]) {
    const params = paramsFor(await raw('DOM.getDocument', inside));
    const [{ nodeId, nodeIds: ids = [nodeId] }] = await Promise.all([raw(method, params), meanwhile?.()]);
    assert.match(JSON.stringify(redactValue(JSON.parse(await shown(raw, nodeIds(ids))))), typed, `${method} leads to it`);
    const refused = await call('dia_cdp', { method, params });
    assert.equal(refused.isError, true, method);
    assert.ok(refused.content[0].text.includes(`dia_cdp refuses ${method}: its reply can lead to`), refused.content[0].text);
  }
  // What the error says to use instead works, and leaves the fields out.
  const text = await call('dia_evaluate', { expression: 'document.body.innerText', awaitPromise: true, returnByValue: true });
  assert.ok(!text.isError, JSON.stringify(text));
  assert.match(text.content[0].text, /Order 42/);
  assert.doesNotMatch(text.content[0].text, ANY);
});
