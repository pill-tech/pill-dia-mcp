// Both capture tools cover card and password fields in every frame first, uncover them whatever happens, and never
// return an image of a field that was not covered. test/screenshot-redact-chromium.test.js checks the page's side.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callTarget, closeDownloadSubscriptions, isStaleCdpError, screenshotTarget, socketTransport } from '../src/cdp.js';
import { fieldMask, isPaymentHost } from '../src/screenshot-redact.js';
import { SCREENSHOT_FIELD } from '../src/redact.js';
import { inventoryCall } from '../src/inventory-context.js';
import { errorTag } from '../src/toollog.js';
import { createBridge } from '../src/server.js';

const target = { targetId: 'T1', id: 'T1', type: 'page', url: 'https://shop.test/', browserContextId: 'def', webSocketDebuggerUrl: 'ws://mock.test/devtools/page/T1' };
const IMAGE = 'iVBORw0KGgo=', SECRET = '4111111111111111';
const settle = () => new Promise(resolve => setImmediate(resolve));

// frames: { id, url, session (of its own when out of process), parent, depth }. `on(request)` may answer in place of the page:
// { result }, { error }, 'hang' or 'detach'.
function browser(t, { frames = [], on = () => undefined } = {}) {
  const sent = [], sockets = [];
  const all = [{ id: 'MAIN', url: target.url, session: undefined }, ...frames];
  const contexts = new Map(); // execution context -> frame
  class Socket extends EventTarget {
    readyState = 0;
    constructor(url) { super(); this.url = url; sockets.push(this); queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); }); }
    emit(message) { queueMicrotask(() => { if (this.readyState === 1) this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }); }
    send(text) {
      const request = { ...JSON.parse(text), socket: this };
      const { id, method, params, sessionId } = request;
      if (method === 'Runtime.callFunctionOn') Object.assign(request, { action: params.arguments[0].value, frame: contexts.get(params.executionContextId)?.id || params.objectId });
      if (method === 'Page.createIsolatedWorld') request.frame = params.frameId;
      sent.push(request);
      const answer = on(request);
      if (answer === 'hang') return;
      if (answer === 'detach') { this.emit({ method: 'Target.detachedFromTarget', params: { sessionId } }); return; }
      if (answer) return this.emit({ id, sessionId, ...answer });
      const reply = result => this.emit({ id, sessionId, result });
      const own = all.find(frame => (frame.session || frame.id === 'MAIN') && frame.session === sessionId);
      if (method === 'Page.getFrameTree') {
        const tree = frame => ({ frame: { id: frame.id, url: frame.url }, childFrames: all.filter(child => child.parent === frame.id && !child.session).map(tree) });
        return reply({ frameTree: tree(own) });
      }
      if (method === 'Target.setAutoAttach') {
        if (params.autoAttach) for (const child of all.filter(frame => frame.session && frame.parentSession === sessionId)) {
          this.emit({ method: 'Target.attachedToTarget', sessionId, params: { sessionId: child.session, targetInfo: { targetId: child.id, type: 'iframe', url: child.url }, waitingForDebugger: false } });
        }
        return reply({});
      }
      if (method === 'Page.createIsolatedWorld') { const context = contexts.size + 1; contexts.set(context, all.find(frame => frame.id === params.frameId)); return reply({ executionContextId: context }); }
      if (method === 'Runtime.callFunctionOn') return reply({ result: { type: 'object', value: { covered: 1, uncovered: 0, painted: true } } });
      if (method === 'DOM.getFrameOwner') return reply({ backendNodeId: 5 });
      if (method === 'DOM.resolveNode') return reply({ object: { objectId: 'iframe-element' } });
      if (method === 'Page.captureScreenshot') return reply({ data: IMAGE });
      return reply({});
    }
    terminate() { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  t.mock.method(socketTransport, 'create', url => new Socket(url));
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify([target])));
  t.after(closeDownloadSubscriptions);
  const actions = action => sent.filter(request => request.action === action).map(({ frame }) => frame);
  const at = predicate => sent.findIndex(predicate);
  const captured = () => sent.filter(({ method }) => method === 'Page.captureScreenshot').length;
  return { sent, sockets, actions, at, captured };
}

const STRIPE = { id: 'CARD', url: 'https://js.stripe.com/v3/elements-inner-card.html', session: 'S-CARD', parentSession: undefined };
const AD = { id: 'AD', url: 'https://ads.test/', session: 'S-AD', parentSession: undefined };
const LOCAL = { id: 'LOCAL', url: 'https://shop.test/form', parent: 'MAIN' };
const NESTED = { id: 'NESTED', url: 'https://bank.test/3ds', session: 'S-NESTED', parentSession: 'S-CARD' };
const protocolError = message => ({ error: { code: -32000, message } });

function tools() {
  const handlers = new Map();
  createBridge({ logger: () => {}, toolTimeoutMs: 5000, gpuBurst: null, server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    readInventory: async () => ({ inventory: [{ id: '100', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: '101', url: target.url }] }] }] }),
    windows: { readRegistry: () => [], resolvePendingWindows: async () => ({ registry: [], targets: [] }) },
    cdp: { getBrowserTargets: async () => [target], getBrowserContexts: async () => ({ browserContextIds: [] }), getVersion: async () => ({}) } });
  return (name, args = {}) => handlers.get(name)({ profileName: 'Alpha', tabId: '101', ...args });
}

for (const [tool, args] of [['dia_screenshot', { format: 'png' }], ['dia_cdp', { method: 'Page.captureScreenshot', params: {} }]]) {
  test(`${tool} covers the page, its frames and other-origin iframes before the capture, and uncovers them after`, async t => {
    const f = browser(t, { frames: [LOCAL, STRIPE, NESTED, AD] });
    const reply = await tools()(tool, args);
    assert.ok(!reply.isError, JSON.stringify(reply));
    const everywhere = ['AD', 'CARD', 'LOCAL', 'MAIN', 'NESTED'];
    assert.deepEqual(f.actions('mask').sort(), everywhere);
    assert.deepEqual(f.actions('unmask').sort(), everywhere);
    const capture = f.at(({ method }) => method === 'Page.captureScreenshot');
    assert.ok(f.sent.every(({ action }, index) => action !== 'mask' || index < capture), 'covered first');
    assert.ok(f.sent.every(({ action }, index) => action !== 'unmask' || index > capture), 'uncovered after');
    assert.equal(f.captured(), 1);
    for (const { method, params } of f.sent.filter(({ method }) => method === 'Page.createIsolatedWorld' || method === 'Runtime.callFunctionOn')) {
      if (method === 'Page.createIsolatedWorld') assert.equal(params.grantUniveralAccess, false);
      else assert.ok(params.executionContextId, 'only ever in an isolated world');
    }
    assert.equal(f.sent.some(({ method }) => method === 'Runtime.evaluate' || method === 'Runtime.enable'), false);
    assert.deepEqual(f.sent.filter(({ method }) => method === 'Target.setAutoAttach').at(-1).params, { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }, 'the iframe sessions end');
    const masking = f.sent.filter(({ method, action }) => method === 'Page.captureScreenshot' || action);
    assert.equal(new Set(masking.map(({ socket }) => socket)).size, 1, 'on the capture\'s own connection');
  });
}

test('a capture that fails, expires or is cancelled still uncovers every frame', async t => {
  for (const how of ['error', 'timeout', 'cancelled']) {
    const f = browser(t, { frames: [STRIPE], on: ({ method }) => method !== 'Page.captureScreenshot' ? undefined : how === 'error' ? protocolError('Unable to capture screenshot') : 'hang' });
    const controller = new AbortController();
    const capture = inventoryCall.run({ signal: controller.signal }, () => callTarget(target, 'Page.captureScreenshot', {}, how === 'timeout' ? 40 : 5000));
    const rejected = assert.rejects(capture, how === 'error' ? /Unable to capture/ : how === 'timeout' ? /Timed out after 40ms/ : /tool deadline/);
    if (how === 'cancelled') { for (let i = 0; i < 5; i++) await settle(); assert.equal(f.captured(), 1); controller.abort(new Error('tool deadline')); }
    await rejected; await settle();
    assert.deepEqual(f.actions('unmask').sort(), ['CARD', 'MAIN'], how);
    closeDownloadSubscriptions(); t.mock.restoreAll();
  }
});

test('nothing is captured when the page itself cannot be covered', async t => {
  const cases = {
    'no isolated world': ({ method }) => method === 'Page.createIsolatedWorld' ? protocolError('Could not create isolated world') : undefined,
    'the script threw': ({ action }) => action === 'mask' ? { result: { result: { type: 'object' }, exceptionDetails: { text: SECRET } } } : undefined,
    'a field stayed readable': ({ action }) => action === 'mask' ? { result: { result: { value: { covered: 1, uncovered: 1, painted: true } } } } : undefined,
    'its iframes are unknown': ({ method, params }) => method === 'Target.setAutoAttach' && params.autoAttach ? protocolError('Not allowed') : undefined,
    'no frame tree': ({ method }) => method === 'Page.getFrameTree' ? { result: {} } : undefined
  };
  for (const [name, on] of Object.entries(cases)) {
    const f = browser(t, { on });
    await assert.rejects(screenshotTarget(target), error => {
      assert.match(error.message, /^No screenshot was taken: the card and password fields/, name);
      assert.equal(error.message.includes(SECRET), false);
      assert.equal(isStaleCdpError(error), false); assert.equal(errorTag(error), 'operation_failed');
      return true;
    });
    assert.equal(f.captured(), 0, name);
    closeDownloadSubscriptions(); t.mock.restoreAll();
  }
});

test('a payment frame that cannot be covered fails the capture; any other is hidden by the page that holds it', async t => {
  for (const [frame, problem] of [[STRIPE, 'error'], [STRIPE, 'hang'], [AD, 'error'], [AD, 'hang'], [LOCAL, 'error']]) {
    const f = browser(t, { frames: [frame], on: request => request.method === 'Page.createIsolatedWorld' && request.frame === frame.id ? problem === 'hang' ? 'hang' : protocolError('Could not create isolated world') : undefined });
    const started = performance.now(), capture = screenshotTarget(target);
    if (frame === STRIPE) {
      await assert.rejects(capture, /the payment frame of js\.stripe\.com could not be hidden/);
      assert.equal(f.captured(), 0);
    } else {
      assert.equal(await capture, IMAGE);
      const hidden = f.at(({ action }) => action === 'hide');
      assert.ok(hidden > 0 && hidden < f.at(({ method }) => method === 'Page.captureScreenshot'), 'hidden before the capture');
      assert.equal(f.sent[hidden].sessionId, undefined, 'in the document that holds it');
      assert.ok(f.actions('unmask').includes('MAIN'), 'and shown again with it');
    }
    assert.ok(performance.now() - started < 4000, 'a frame that hangs is not waited for long');
    closeDownloadSubscriptions(); t.mock.restoreAll();
  }
});

test('a frame that can be neither covered nor hidden fails the capture', async t => {
  const f = browser(t, { frames: [AD], on: ({ method, frame }) => method === 'Page.createIsolatedWorld' && frame === 'AD' || method === 'DOM.resolveNode' ? protocolError('No') : undefined });
  await assert.rejects(screenshotTarget(target), /^Error: No screenshot was taken/);
  assert.equal(f.captured(), 0);
});

test('a frame that is already gone is skipped, whether Chromium answers for it or not', async t => {
  for (const frame of [AD, STRIPE, LOCAL]) for (const how of frame.session ? ['error', 'detach'] : ['error']) {
    const f = browser(t, { frames: [frame], on: request => request.method === 'Page.createIsolatedWorld' && request.frame === frame.id ? how === 'detach' ? 'detach' : protocolError('No frame for given id found') : undefined });
    assert.equal(await screenshotTarget(target), IMAGE, `${frame.id} ${how}`);
    assert.deepEqual(f.actions('hide'), []);
    closeDownloadSubscriptions(); t.mock.restoreAll();
  }
});

test('a frame that loads another document meanwhile is covered again', async t => {
  let lost = 0;
  const f = browser(t, { frames: [STRIPE], on: ({ action, frame }) => action === 'mask' && frame === 'CARD' && !lost++ ? protocolError('Cannot find context with specified id') : undefined });
  assert.equal(await screenshotTarget(target), IMAGE);
  assert.deepEqual(f.actions('mask').filter(frame => frame === 'CARD').length, 2);
});

test('an image during which a field was uncovered is never returned: it is taken once more, then refused', async t => {
  for (const times of [1, 9]) {
    let seen = 0;
    const f = browser(t, { on: ({ action }) => action === 'unmask' && seen++ < times ? { result: { result: { value: { uncovered: 1 } } } } : undefined });
    if (times === 1) assert.equal(await screenshotTarget(target), IMAGE);
    else await assert.rejects(screenshotTarget(target), /which kept changing/);
    assert.equal(f.captured(), 2);
    closeDownloadSubscriptions(); t.mock.restoreAll();
  }
});

test('at most 16 iframes are covered, payment ones first, and the rest are hidden', async t => {
  const ads = Array.from({ length: 20 }, (_, i) => ({ ...AD, id: `AD${i}`, session: `S${i}` }));
  const f = browser(t, { frames: [...ads, STRIPE] });
  assert.equal(await screenshotTarget(target), IMAGE);
  const masked = f.actions('mask').filter(frame => frame !== 'MAIN');
  assert.equal(masked.length, 16); assert.equal(masked[0], 'CARD');
  assert.equal(f.actions('hide').length, 5);
});

test('iframes nested deeper than three processes are hidden by the last one covered', async t => {
  const chain = [1, 2, 3].map(level => ({ id: `L${level}`, url: `https://l${level}.test/`, session: `S${level}`, parentSession: level > 1 ? `S${level - 1}` : undefined }));
  const f = browser(t, { frames: chain });
  await screenshotTarget(target);
  const nested = f.sent.filter(({ action }) => action === 'mask').map(({ frame, params }) => [frame, params.arguments[1].value.hideNested]);
  assert.deepEqual(nested, [['MAIN', false], ['L1', false], ['L2', false], ['L3', true]]);
  assert.equal(f.sent.some(({ method, sessionId }) => method === 'Target.setAutoAttach' && sessionId === 'S3'), false);
});

test('the names of card and password fields', () => {
  const named = text => SCREENSHOT_FIELD.test(text) || SCREENSHOT_FIELD.test(text.replace(/([a-z0-9])([A-Z])/g, '$1_$2'));
  for (const name of ['cvc', 'cvv2', 'cardCvv', 'creditCardNumber', 'card-number', 'cardnumber', 'cc_number', 'encryptedSecurityCode', 'cardExpiry', 'MM / YY', 'expiration-year',
    'verification_value', 'ccv', 'user[password]']) assert.equal(named(name), true, name);
  for (const name of ['email', 'first_name', 'search', 'export', 'experience', 'company', 'discard', 'postal-code']) assert.equal(named(name), false, name);
});

test('payment hosts are matched by whole domain', () => {
  for (const url of ['https://js.stripe.com/v3', 'https://checkoutshopper-live.adyen.com/x', 'https://assets.braintreegateway.com/', 'https://STRIPE.com']) assert.equal(isPaymentHost(url), true, url);
  for (const url of ['https://notstripe.com/', 'https://stripe.com.evil.test/', 'about:blank', '', undefined]) assert.equal(isPaymentHost(url), false, String(url));
});

test('the page script stands alone, and has no way to answer with a value', () => {
  const source = fieldMask.toString();
  assert.doesNotThrow(() => new Function(`return (${source})`)());
  assert.equal(/data-pill-vault-mask(?!ed)/.test(source), false);
  assert.deepEqual([...source.matchAll(/(?:setAttribute|removeAttribute)\(([^,)]+)/g)].map(match => match[1]).sort(), ['HIDDEN', 'MASKED', 'OPAQUE', 'name'], "never the vault's own mark");
});
