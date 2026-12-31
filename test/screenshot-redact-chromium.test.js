// What src/screenshot-redact.js does in a real page. Two captures of the same page that differ only in the digits
// typed into it must be the same image. Needs a Chromium: PILL_TEST_CHROMIUM, or one Playwright or the system has.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fieldMask } from '../src/screenshot-redact.js';
import { SCREENSHOT_FIELD } from '../src/redact.js';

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
  '/holder': `<!doctype html>Pay<iframe src="http://pay.test:PORT/stuck" width="400" height="100"></iframe><script nonce="n">function fill() {} ${setter}</script>`,
  '/stuck': `<!doctype html><input name="cvc" style="font-size:20px"><script nonce="n">function fill(d) { document.querySelector('input').value = d.card; if (d.stuck) { top.postMessage('stuck', '*'); setTimeout(() => { for (;;); }, 200); } } ${setter}</script>`,
  // A payment provider's iframe, further down than the tab shows.
  '/below': `<!doctype html>Order<p></p><iframe src="http://live.adyen.com:PORT/stuck" width="400" height="100"></iframe><script nonce="n">document.querySelector('p').style.height = '3000px'; function fill() {} ${setter}</script>`,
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
  const expected = await iframes() + ({ '/checkout': 2, '/framed': 2, '/busy': 1, '/outer': 1, '/below': 1 }[path] || 0); // those of another origin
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
  assert.equal(await evaluate(page, mask), 'false,1,1,0,false,0');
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
