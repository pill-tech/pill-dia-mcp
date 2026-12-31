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
import { SCREENSHOT_FIELD } from '../src/redact.js';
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
  '/other': `<!doctype html><input name="cvc"><script nonce="n">document.querySelector('input').value = '${SECOND.card}';</script>`,
  '/blank': '<!doctype html><title>Other tab</title>'
};

let cdp, child, server, profile, port, base;
before(async () => {
  if (!chromium) return;
  // As strict as a bank's: no inline style or script but the page's own.
  server = createServer((request, response) => response.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; frame-src *; style-src 'nonce-n'; script-src 'nonce-n'" })
    .end((PAGES[request.url] || '').replaceAll('PORT', base.split(':').at(-1))));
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
});
after(async () => {
  await cdp?.closeDownloadSubscriptions();
  server?.close(); server?.closeAllConnections();
  if (child) { const ended = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await ended; }
  if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const list = async () => (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const iframes = async () => (await list()).filter(({ type }) => type === 'iframe').length;
// Closed after each test, also one that failed: a busy page would slow down those after it.
const opened = [];
const closeAll = async () => { for (const id of opened.splice(0)) await fetch(`http://127.0.0.1:${port}/json/close/${id}`);
  // An iframe that is stuck goes later than its page. The next page would count it as its own, or share its process.
  for (let i = 0; i < 50 && await iframes(); i++) await sleep(100);
};
afterEach(closeAll);
async function open(path) {
  const expected = await iframes() + ({ '/checkout': 2, '/framed': 2, '/busy': 1, '/outer': 1, '/print-framed': 1, '/below': 1, '/slow': 1, '/deep-closed': 3, '/deep-late': 3, '/deep-payment': 3 }[path] || 0); // those of another origin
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
// Runs `change` right before Chromium is told to take each image, when every field there was then is covered.
async function during(change, capture) {
  const { create } = cdp.socketTransport;
  let images = 0;
  cdp.socketTransport.create = (...args) => {
    const socket = create(...args), send = socket.send.bind(socket);
    socket.send = text => { if (JSON.parse(text).method !== 'Page.captureScreenshot') return send(text); void change(++images).finally(() => send(text)); };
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
  // Chromium numbers the tags for screen readers, and with them its objects, otherwise in the first PDF than in later ones.
  return (text + raw.slice(from)).replace(/\nxref\n[^]*$/, '').replace(/\(D:[^)]*\)/g, '').replace(/\/Length \d+/g, '').replace(/\b\d+ 0 (?=obj\b|R\b)/g, '')
    .split('\n').filter(line => !/\/MCID |^EMC$|^\/K |^\/Nums |^\[/.test(line)).join('\n');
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

test('a page whose own rules for print show a card field again gives no PDF', options, async () => {
  const page = await open('/print-shown');
  await fill(page, FIRST);
  await assert.rejects(pdf(page), /^Error: No PDF was made: the card and password fields in the page/);
  assert.ok(await cdp.screenshotTarget(page), 'those are not in an image');
  assert.equal(await evaluate(page, `document.querySelector('input').attributes.length + document.adoptedStyleSheets.length`), 1);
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
