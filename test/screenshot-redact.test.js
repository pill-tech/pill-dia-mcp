// Both capture tools cover card and password fields in every frame first, uncover them whatever happens, and never
// return an image of a field that was not covered. test/screenshot-redact-chromium.test.js checks the page's side.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callTarget, closeDownloadSubscriptions, isStaleCdpError, screenshotTarget, socketTransport } from '../src/cdp.js';
import { fieldMask, isPaymentHost } from '../src/screenshot-redact.js';
import { SCREENSHOT_FIELD } from '../src/redact.js';
import { inventoryCall } from '../src/inventory-context.js';
import { ownerContext } from '../src/session-owner.js';
import { errorTag } from '../src/toollog.js';
import { createBridge } from '../src/server.js';

const target = { targetId: 'T1', id: 'T1', type: 'page', url: 'https://shop.test/', browserContextId: 'def', webSocketDebuggerUrl: 'ws://mock.test/devtools/page/T1' };
const IMAGE = 'iVBORw0KGgo=', SECRET = '4111111111111111';
const settle = () => new Promise(resolve => setImmediate(resolve));

// frames: { id, url, loader, session (of its own when out of process), parent }. `on(request)` may answer in place of the page:
// { result }, { error } or 'hang'. `add` and `remove` change the page's frames as Chromium reports it.
function browser(t, { frames = [], on = () => undefined } = {}) {
  const sent = [], sockets = [];
  const all = [{ id: 'MAIN', url: target.url, session: undefined }, ...frames];
  const contexts = new Map(); // execution context -> frame
  let watcher; // the connection that hears of the page's iframes
  const attached = child => watcher.emit({ method: 'Target.attachedToTarget', sessionId: child.parentSession, params: { sessionId: child.session, targetInfo: { targetId: child.id, type: 'iframe', url: child.url }, waitingForDebugger: false } });
  const add = child => { all.push(child); if (child.session && watcher) attached(child); };
  const remove = child => {
    all.splice(all.indexOf(child), 1);
    if (child.session) watcher?.emit({ method: 'Target.detachedFromTarget', sessionId: child.parentSession, params: { sessionId: child.session } });
  };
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
      if (answer) return this.emit({ id, sessionId, ...answer });
      const reply = result => this.emit({ id, sessionId, result });
      const own = all.find(frame => (frame.session || frame.id === 'MAIN') && frame.session === sessionId);
      if (!own) return this.emit({ id, ...protocolError('Session with given id not found.') });
      if (method === 'Page.getFrameTree') {
        const tree = frame => ({ frame: { id: frame.id, url: frame.url, loaderId: frame.loader || 'FIRST' }, childFrames: all.filter(child => child.parent === frame.id && !child.session).map(tree) });
        return reply({ frameTree: tree(own) });
      }
      if (method === 'Target.setAutoAttach') {
        if (!sessionId) watcher = params.autoAttach ? this : undefined;
        if (params.autoAttach) all.filter(frame => frame.session && frame.parentSession === sessionId).forEach(attached);
        return reply({});
      }
      if (method === 'Page.createIsolatedWorld') { const context = contexts.size + 1; contexts.set(context, all.find(frame => frame.id === params.frameId)); return reply({ executionContextId: context }); }
      if (method === 'Runtime.callFunctionOn') return reply({ result: { type: 'object', value: { covered: 1, uncovered: 0, painted: true } } });
      if (method === 'DOM.getFrameOwner') return all.some(frame => frame.id === params.frameId) ? reply({ backendNodeId: 5 }) : this.emit({ id, sessionId, ...protocolError('Frame with the given id was not found.') });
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
  return { sent, sockets, actions, at, captured, add, remove };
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
  for (const frame of [AD, STRIPE, LOCAL]) for (const how of frame.session ? ['error', 'hang'] : ['error']) {
    const f = browser(t, { frames: [frame], on: request => {
      if (request.method !== 'Page.createIsolatedWorld' || request.frame !== frame.id) return undefined;
      f.remove(frame);
      return how === 'hang' ? 'hang' : protocolError('No frame for given id found');
    } });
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

// What the page answers for one action in one frame, the first `times` times.
const answers = (action, frame, value, times = Infinity) => request => request.action === action && request.frame === frame && times-- > 0
  ? typeof value === 'object' && !value.error ? { result: { result: { value } } } : value : undefined;
const reset = t => { closeDownloadSubscriptions(); t.mock.restoreAll(); };

test('an image that is not known to have stayed covered is never returned: it is taken again, twice, then refused', async t => {
  const cases = { 'a field was uncovered': { uncovered: 1 }, 'no answer': 'hang', 'an error': protocolError('Internal error'), 'another document': protocolError('Cannot find context with specified id'),
    'no session, though it was not said to have ended': protocolError('Session with given id not found') };
  for (const [name, answer] of Object.entries(cases)) for (const frame of ['MAIN', 'CARD']) for (const times of answer === 'hang' ? [1] : [1, 9]) {
    const f = browser(t, { frames: [STRIPE], on: answers('unmask', frame, answer, times) });
    if (times === 1) assert.equal(await screenshotTarget(target), IMAGE, name);
    else await assert.rejects(screenshotTarget(target), /which kept changing/, name);
    assert.equal(f.captured(), times === 1 ? 2 : 3, `${name} ${frame}`);
    reset(t);
  }
  const f = browser(t, { on: ({ method }) => method === 'Page.getFrameTree' && f.captured() ? protocolError('Internal error') : undefined });
  await assert.rejects(screenshotTarget(target), /No screenshot was taken/, 'the frames it had are not known');
});

test('a frame that comes, or shows another document, while the image is taken is covered for the next one, or refused', async t => {
  const SAME = { ...LOCAL, id: 'LATE' }, SWAPPED = { ...STRIPE, session: 'S-OTHER' };
  const cases = {
    'a payment iframe comes': [[], f => f.add(STRIPE), 'CARD'],
    'a frame of the page comes': [[], f => f.add(SAME), 'LATE'],
    'an iframe comes in an iframe': [[STRIPE], f => f.add(NESTED), 'NESTED'],
    'an iframe is swapped for one of another process': [[STRIPE], f => { f.remove(STRIPE); f.add(SWAPPED); }, 'CARD'],
    'an iframe is now a frame of the page': [[STRIPE], f => { f.remove(STRIPE); f.add({ ...SAME, id: 'CARD' }); }, 'CARD'],
    'a frame loads another document': [[LOCAL], f => { f.remove(LOCAL); f.add({ ...LOCAL, loader: 'NEXT' }); }, 'LOCAL'],
    'a frame is put in the place of another': [[LOCAL], f => { f.remove(LOCAL); f.add(SAME); }, 'LATE']
  };
  for (const [name, [frames, change, late]] of Object.entries(cases)) {
    let changed = false;
    const f = browser(t, { frames, on: ({ method }) => { if (method === 'Page.captureScreenshot' && !changed) { changed = true; change(f); } } });
    assert.equal(await screenshotTarget(target), IMAGE, name);
    assert.equal(f.captured(), 2, name);
    const captures = f.sent.flatMap(({ method }, index) => method === 'Page.captureScreenshot' ? [index] : []);
    assert.ok(f.sent.some(({ action, frame }, index) => action === 'mask' && frame === late && index > captures[0] && index < captures[1]), `${name}: covered before the second image`);
    reset(t);
  }
  // One that comes anew each time, and one that came and left.
  for (const leaves of [false, true]) {
    let n = 0;
    const f = browser(t, { on: ({ method }) => {
      if (method !== 'Page.captureScreenshot') return;
      const next = { ...STRIPE, id: `CARD${++n}`, session: `S${n}` };
      f.add(next); if (leaves) f.remove(next);
    } });
    await assert.rejects(screenshotTarget(target), /which kept changing/);
    assert.equal(f.captured(), 3);
    reset(t);
  }
});

test('a frame that is only taken out while the image is taken does not spoil it', async t => {
  for (const frame of [STRIPE, LOCAL]) {
    const f = browser(t, { frames: [frame], on: ({ method }) => { if (method === 'Page.captureScreenshot') f.remove(frame); } });
    assert.equal(await screenshotTarget(target), IMAGE);
    assert.equal(f.captured(), 1);
    reset(t);
  }
});

test('a frame that is not known to have drawn its cover is hidden, and one that may not be hidden fails the capture', async t => {
  const undrawn = (frame, times) => answers('drawn', frame, { uncovered: 0, painted: false }, times);
  for (const [frame, answer] of [[AD, undrawn('AD')], [LOCAL, undrawn('LOCAL')], [AD, answers('drawn', 'AD', 'hang')], [AD, answers('drawn', 'AD', protocolError('Internal error'))]]) {
    const f = browser(t, { frames: [frame], on: answer });
    assert.equal(await screenshotTarget(target), IMAGE);
    const hidden = f.at(({ action }) => action === 'hide'), capture = f.at(({ method }) => method === 'Page.captureScreenshot');
    assert.ok(hidden > 0 && hidden < capture);
    assert.ok(f.sent.some(({ action, frame }, index) => action === 'drawn' && frame === 'MAIN' && index > hidden && index < capture), 'the page drew itself without it');
    assert.equal(f.captured(), 1, 'what is hidden need not be covered');
    reset(t);
  }
  let hidden = false;
  const cases = {
    'the page': [[], undrawn('MAIN'), /too busy to draw/],
    'the page, without the iframe': [[AD], request => { hidden ||= request.action === 'hide'; return undrawn('AD')(request) || (hidden && undrawn('MAIN')(request)) || undefined; }, /too busy to draw/],
    'a payment iframe': [[STRIPE], undrawn('CARD'), /the payment frame of js\.stripe\.com/],
    'a payment iframe in view': [[STRIPE], request => undrawn('CARD')(request) || answers('hide', 'iframe-element', { uncovered: 0, shown: true })(request), /the payment frame of js\.stripe\.com/]
  };
  for (const [name, [frames, on, message]] of Object.entries(cases)) {
    const f = browser(t, { frames, on });
    await assert.rejects(screenshotTarget(target), message, name);
    assert.equal(f.captured(), 0, name);
    assert.ok(f.actions('unmask').includes('MAIN'), name);
    reset(t);
  }
  // Chromium does not draw an iframe that is scrolled away, and it is not in the image either.
  const f = browser(t, { frames: [STRIPE], on: request => undrawn('CARD')(request) || answers('hide', 'iframe-element', { uncovered: 0, shown: false })(request) });
  assert.equal(await callTarget(target, 'Page.captureScreenshot', { captureBeyondViewport: true }).then(({ data }) => data), IMAGE);
  const [{ params }] = f.sent.filter(({ action }) => action === 'hide');
  assert.equal(params.arguments[1].value.whetherShown, true); assert.equal(params.arguments[1].value.beyondViewport, true);
});

test('a page in the background is woken only to draw a cover, and only until its image is taken', async t => {
  const focus = f => f.sent.flatMap(({ method, params, sessionId }, index) => method === 'Emulation.setFocusEmulationEnabled' ? [[params.enabled, sessionId, index]] : []);
  const mask = value => answers('mask', 'MAIN', { uncovered: 0, ...value });
  for (const value of [{ covered: 0, asleep: true }, { covered: 1, asleep: false }]) {
    const f = browser(t, { on: mask(value) });
    assert.equal(await screenshotTarget(target), IMAGE);
    assert.deepEqual(focus(f), [], JSON.stringify(value));
    assert.deepEqual(f.actions('pulse'), value.asleep ? ['MAIN'] : [], 'kept drawing only in the background');
    reset(t);
  }
  for (const fails of [false, true]) {
    const f = browser(t, { on: request => request.method === 'Page.captureScreenshot' && fails ? protocolError('Unable to capture screenshot') : mask({ covered: 1, asleep: true })(request) });
    await screenshotTarget(target).catch(() => {});
    const [[on, , before], [off, , after], ...more] = focus(f), capture = f.at(({ method }) => method === 'Page.captureScreenshot');
    assert.deepEqual([on, off, more.length], [true, false, 0]);
    assert.ok(before < f.at(({ action }) => action === 'drawn') && before < capture && after > capture);
    assert.ok(after > f.at(({ action }) => action === 'unmask'), 'uncovered while it can still draw');
    const pulse = f.at(({ action }) => action === 'pulse');
    assert.ok(pulse > f.sent.findLastIndex(({ action }) => action === 'drawn') && pulse < capture, 'kept drawing from when it was drawn');
    reset(t);
  }
  // It only helps the image to come, so the image is not refused without it.
  for (const answer of [protocolError('Internal error'), { result: { result: { type: 'object' }, exceptionDetails: { text: SECRET } } }]) {
    const f = browser(t, { on: request => request.action === 'pulse' ? answer : mask({ covered: 1, asleep: true })(request) });
    assert.equal(await screenshotTarget(target), IMAGE);
    assert.equal(f.captured(), 1);
    reset(t);
  }
});

test('an iframe within a frame of the page is hidden by that frame, which is covered before what is in it', async t => {
  const INNER = { ...LOCAL, id: 'INNER', parent: 'LOCAL' };
  const f = browser(t, { frames: [INNER, LOCAL, AD], on: request => {
    if (request.method === 'Page.createIsolatedWorld' && request.frame === 'AD') return protocolError('Could not create isolated world');
    if (request.method === 'DOM.resolveNode') return { result: { object: { objectId: `iframe-for-${request.params.executionContextId}` } } }; // as Chromium: for any document of the process
    if (request.action === 'hide') return { result: { result: { value: request.params.objectId === 'iframe-for-2' ? { covered: 1, uncovered: 0 } : { wrongDocument: true, uncovered: 0 } } } };
  } });
  assert.equal(await screenshotTarget(target), IMAGE);
  assert.deepEqual(f.actions('mask').filter(frame => frame !== 'AD'), ['MAIN', 'LOCAL', 'INNER']);
  assert.equal(f.actions('hide').at(-1), 'iframe-for-2');
});

test('a connection that could not be left as it was is not used again', async t => {
  for (const fails of [true, false]) { // the last one stays open for the next call
    const f = browser(t, { on: ({ method, params }) => fails && method === 'Target.setAutoAttach' && !params.autoAttach && f.captured() ? protocolError('Internal error') : undefined });
    await ownerContext.run({ sessionId: `mask-${fails}` }, () => screenshotTarget(target));
    const socket = f.sent.find(({ method }) => method === 'Page.captureScreenshot').socket;
    assert.equal(socket.readyState, fails ? 3 : 1);
    reset(t);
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
  const named = text => SCREENSHOT_FIELD.test(text) || SCREENSHOT_FIELD.test(text.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/([a-z0-9])([A-Z])/g, '$1_$2'));
  for (const name of ['cvc', 'cvv2', 'cardCvv', 'creditCardNumber', 'card-number', 'cardnumber', 'cc_number', 'encryptedSecurityCode', 'cardExpiry', 'CVVCode', 'CVCField', 'CCExpiry', 'MM / YY', 'expiration-year',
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
