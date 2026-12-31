// What src/screenshot-redact.js does in a real page. Two captures of the same page that differ only in the digits
// typed into it must be the same image. Needs a Chromium: PILL_TEST_CHROMIUM, or one Playwright or the system has.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fieldMask } from '../src/screenshot-redact.js';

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
const setter = `addEventListener('message', ({ data }) => { if (data.card) { fill(data); for (const frame of document.querySelectorAll('iframe')) frame.contentWindow.postMessage(data, '*'); } });`;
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
    '--host-resolver-rules=MAP *.test 127.0.0.1', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling', 'about:blank'], { stdio: 'ignore' });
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
async function open(path) {
  const expected = await iframes() + (path === '/blank' ? 0 : 2); // the card frame and the bank's in it
  const { id } = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(base + path)}`, { method: 'PUT' })).json();
  for (let i = 0; i < 50 && await iframes() < expected; i++) await sleep(100);
  const listed = (await list()).find(target => target.id === id);
  await sleep(500);
  return { ...listed, targetId: id };
}
const evaluate = async (page, expression) => {
  const { result, exceptionDetails } = await cdp.evaluateTarget(page, expression);
  assert.equal(exceptionDetails, undefined, JSON.stringify(exceptionDetails));
  return result.value;
};
const fill = async (page, values) => { await evaluate(page, `postMessage(${JSON.stringify(values)}, '*')`); await sleep(400); };
// The same command, past this server's masking: shows that the digits are in the image without it.
async function rawCapture(page) {
  const socket = cdp.socketTransport.create(page.webSocketDebuggerUrl);
  await new Promise(resolve => socket.addEventListener('open', resolve));
  try { return (await cdp.cdpCall(socket, 'Page.captureScreenshot', { format: 'png' })).data; } finally { socket.terminate(); }
}
// Chromium sometimes never finishes the capture of a tab in the background, masked or not. The next one of that tab does,
// so long as the mask leaves nothing behind that holds it up too. What it does finish must be right every time.
async function settled(capture) {
  for (let attempt = 1; ; attempt++) {
    try { return await capture(); }
    catch (error) { if (attempt === 5 || !/Timed out after \d+ms waiting for CDP Page\.captureScreenshot/.test(error.message)) throw error; }
  }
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
  const first = await settled(() => cdp.screenshotTarget(page));
  await fill(page, SECOND);
  const raw = await settled(() => rawCapture(page)); // its iframes were last drawn with the digits showing
  const second = await settled(() => cdp.screenshotTarget(page));
  assert.ok(second === first, 'other digits, same image');
  assert.notEqual(second, raw);
});

test('a page is asked for a frame only while it is shown', options, async () => {
  const page = await open('/blank');
  const mask = `(async () => {
    let asked = 0;
    window.requestAnimationFrame = () => { asked++; };
    document.body.innerHTML = '<input name="cvc" value="123">';
    const fieldMask = ${fieldMask}, options = { token: 'test', fieldNames: 'cvc', restoreMs: 10000, paintMs: 50 };
    const { covered, uncovered, painted } = await fieldMask('mask', options);
    return [document.visibilityState, asked, covered, uncovered, painted, fieldMask('unmask', options).uncovered].join();
  })()`;
  assert.equal(await evaluate(page, mask), 'visible,1,1,0,false,0');
  await open('/blank');
  assert.equal(await evaluate(page, mask), 'hidden,0,1,0,false,0');
});

for (const background of [false, true]) test(`an iframe last drawn with its digits showing is captured with dots, ${background ? 'in the background' : 'in front'}`, hanging, async () => {
  const page = await open('/framed');
  await fill(page, FIRST);
  if (background) { await open('/blank'); assert.equal(await evaluate(page, 'document.visibilityState'), 'hidden'); }
  const take = background ? settled : capture => capture();
  const raws = new Set(), masked = new Set();
  for (let round = 0; round < 6; round++) {
    await fill(page, round % 2 ? SECOND : FIRST);
    raws.add(await take(() => rawCapture(page)));
    masked.add(await take(() => cdp.screenshotTarget(page)));
  }
  assert.ok(raws.size >= 2, 'the digits show without the mask');
  assert.equal(masked.size, 1, 'other digits, same image');
  assert.ok(!raws.has([...masked][0]));
});
