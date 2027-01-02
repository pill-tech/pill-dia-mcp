// Both capture tools cover card and password fields in every frame first, uncover them whatever happens, and never
// return an image of a field that was not covered. test/screenshot-redact-chromium.test.js checks the page's side.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callTarget, closeDownloadSubscriptions, getBrowserTargets, isStaleCdpError, refusedCdpMethodError, screenshotTarget, socketTransport } from '../src/cdp.js';
import { fieldMask, isPaymentHost } from '../src/screenshot-redact.js';
import { SCREENSHOT_FIELD } from '../src/redact.js';
import { inventoryCall } from '../src/inventory-context.js';
import { ownerContext } from '../src/session-owner.js';
import { errorTag } from '../src/toollog.js';
import { createBridge } from '../src/server.js';

const target = { targetId: 'T1', id: 'T1', type: 'page', url: 'https://shop.test/', browserContextId: 'def', webSocketDebuggerUrl: 'ws://mock.test/devtools/page/T1' };
const IMAGE = 'iVBORw0KGgo=', SECRET = '4111111111111111';
const CAPTURES = ['Page.captureScreenshot', 'Page.printToPDF'];
const settle = () => new Promise(resolve => setImmediate(resolve));

// frames: { id, url, loader, session (of its own when out of process), parent }. `on(request)` may answer in place of the page:
// { result }, { error } or 'hang'. `add` and `remove` change the page's frames as Chromium reports it.
let loads = 0;
function browser(t, { frames = [], on = () => undefined } = {}) {
  const sent = [], sockets = [], loaded = `LOADER-${++loads}`; // another document than that of the browser before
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
        const tree = frame => ({ frame: { id: frame.id, url: frame.url, loaderId: frame.loader || loaded }, childFrames: all.filter(child => child.parent === frame.id && !child.session).map(tree) });
        return reply({ frameTree: tree(own) });
      }
      if (method === 'Target.setAutoAttach') {
        if (!sessionId) watcher = params.autoAttach ? this : undefined;
        if (params.autoAttach) all.filter(frame => frame.session && frame.parentSession === sessionId).forEach(attached);
        return reply({});
      }
      if (method === 'Page.createIsolatedWorld') { const context = contexts.size + 1; contexts.set(context, all.find(frame => frame.id === params.frameId)); return reply({ executionContextId: context }); }
      if (method === 'Runtime.callFunctionOn') return reply({ result: { type: 'object', value: { covered: 1, uncovered: 0, painted: true, addresses: [[target.url, 'Checkout']] } } });
      if (method === 'DOM.getFrameOwner') return all.some(frame => frame.id === params.frameId) ? reply({ backendNodeId: 5 }) : this.emit({ id, sessionId, ...protocolError('Frame with the given id was not found.') });
      if (method === 'DOM.resolveNode') return reply({ object: { objectId: 'iframe-element' } });
      if (CAPTURES.includes(method)) return reply({ data: IMAGE });
      return reply({});
    }
    terminate() { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  t.mock.method(socketTransport, 'create', url => new Socket(url));
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify([target])));
  t.after(closeDownloadSubscriptions);
  t.after(() => { for (const socket of sockets) socket.terminate(); }); // none is left idle for the next test to borrow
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

for (const [tool, args] of [['dia_screenshot', { format: 'png' }], ['dia_cdp', { method: 'Page.captureScreenshot', params: {} }], ['dia_cdp', { method: 'Page.printToPDF', params: { landscape: true } }]]) {
  test(`${args.method || tool} covers the page, its frames and other-origin iframes before the capture, and uncovers them after`, async t => {
    const f = browser(t, { frames: [LOCAL, STRIPE, NESTED, AD] });
    const reply = await tools()(tool, args);
    assert.ok(!reply.isError, JSON.stringify(reply));
    assert.ok(f.sent.filter(({ method }) => method === 'DOM.resolveNode').every(({ params }) => params.executionContextId), 'an iframe as well');
    const everywhere = ['AD', 'CARD', 'LOCAL', 'MAIN', 'NESTED'];
    assert.deepEqual(f.actions('mask').sort(), everywhere);
    assert.deepEqual(f.actions('unmask').sort(), everywhere);
    const capture = f.at(({ method }) => CAPTURES.includes(method));
    assert.ok(f.sent.every(({ action }, index) => action !== 'mask' || index < capture), 'covered first');
    assert.ok(f.sent.every(({ action }, index) => action !== 'unmask' || index > capture), 'uncovered after');
    assert.equal(f.sent.filter(({ method }) => CAPTURES.includes(method)).length, 1);
    if (args.method) assert.deepEqual([f.sent[capture].method, f.sent[capture].params], [args.method, args.params]);
    for (const { method, params } of f.sent.filter(({ method }) => method === 'Page.createIsolatedWorld' || method === 'Runtime.callFunctionOn')) {
      if (method === 'Page.createIsolatedWorld') assert.equal(params.grantUniveralAccess, false);
      else assert.ok(params.executionContextId || params.objectId === 'iframe-element', 'only ever in an isolated world');
    }
    assert.equal(f.sent.some(({ method }) => method === 'Runtime.evaluate' || method === 'Runtime.enable'), false);
    assert.deepEqual(f.sent.filter(({ method }) => method === 'Target.setAutoAttach').at(-1).params, { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }, 'the iframe sessions end');
    const masking = f.sent.filter(({ method, action }) => CAPTURES.includes(method) || action);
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
  // Waiting does not help where the image holds more than the tab shows.
  const below = browser(t, { frames: [STRIPE], on: undrawn('CARD') });
  await assert.rejects(callTarget(target, 'Page.captureScreenshot', { captureBeyondViewport: true }), /Scroll that frame into view and try again/);
  assert.equal(below.captured(), 0);
  reset(t);
  // Chromium does not draw an iframe that is scrolled away, and it is not in the image either.
  const f = browser(t, { frames: [STRIPE], on: request => undrawn('CARD')(request) || answers('hide', 'iframe-element', { uncovered: 0, shown: false })(request) });
  assert.equal(await callTarget(target, 'Page.captureScreenshot', { captureBeyondViewport: true }).then(({ data }) => data), IMAGE);
  const [{ params }] = f.sent.filter(({ action }) => action === 'hide');
  assert.equal(params.arguments[1].value.whetherShown, true); assert.equal(params.arguments[1].value.beyondViewport, true);
});

test('an iframe that is not in view is left out at once, and its cover is not waited for', async t => {
  const out = answers('leaveOut', 'iframe-element', { covered: 1, uncovered: 0, shown: false });
  const undrawn = request => request.action === 'drawn' && request.frame !== 'MAIN' ? 'hang' : undefined;
  for (const frames of [[STRIPE], [AD], [LOCAL], [STRIPE, NESTED]]) {
    const f = browser(t, { frames, on: request => out(request) || undrawn(request) });
    const started = performance.now();
    assert.equal(await screenshotTarget(target), IMAGE);
    assert.ok(performance.now() - started < 1000, 'not waited for');
    assert.deepEqual(f.actions('drawn').filter(frame => frame !== 'MAIN'), []);
    const asked = f.sent.filter(({ action }) => action === 'leaveOut'), owners = f.sent.filter(({ method }) => method === 'DOM.getFrameOwner');
    assert.equal(asked.length, 1, 'once, also for an iframe within it');
    assert.deepEqual([asked[0].sessionId, owners[0].params.frameId], [undefined, frames[0].id], 'the page, about its own iframe');
    const capture = f.at(({ method }) => method === 'Page.captureScreenshot');
    assert.ok(f.sent.some(({ action, frame }, index) => action === 'drawn' && frame === 'MAIN' && index > f.sent.indexOf(asked[0]) && index < capture), 'the page drew itself without it');
    assert.equal(f.captured(), 1);
    reset(t);
  }
});

test('an iframe that is in view, or may be, still has to draw its cover', async t => {
  const leaveOut = value => answers('leaveOut', 'iframe-element', value);
  for (const [name, on] of Object.entries({ 'in view': leaveOut({ covered: 0, uncovered: 0, shown: true }), 'no answer': leaveOut('hang'), refused: leaveOut(protocolError('Internal error')),
    'not hidden': leaveOut({ covered: 1, uncovered: 1, shown: false }) })) {
    const f = browser(t, { frames: [STRIPE], on });
    assert.equal(await screenshotTarget(target), IMAGE, name);
    assert.ok(f.actions('drawn').includes('CARD'), name);
    assert.deepEqual(f.actions('hide'), [], name);
    reset(t);
    const undrawn = browser(t, { frames: [STRIPE], on: request => on(request) || answers('drawn', 'CARD', { uncovered: 0, painted: false })(request) });
    await assert.rejects(screenshotTarget(target), /the payment frame of js\.stripe\.com/, name);
    assert.equal(undrawn.captured(), 0, name);
    reset(t);
  }
  // What the tab does not show can be in this image.
  for (const params of [{ captureBeyondViewport: true }, { clip: { x: 0, y: 3000, width: 10, height: 10, scale: 1 } }]) {
    const f = browser(t, { frames: [STRIPE] });
    await callTarget(target, 'Page.captureScreenshot', params);
    assert.deepEqual(f.actions('leaveOut'), []);
    assert.ok(f.actions('drawn').includes('CARD'));
    reset(t);
  }
});

test('a page that is slow to tell whether an iframe is in view is not asked for longer than half a second in all', async t => {
  const steps = new Set(['DOM.getFrameOwner', 'DOM.resolveNode']);
  const f = browser(t, { frames: [STRIPE], on: ({ id, method, socket }) => {
    if (!steps.has(method)) return undefined;
    setTimeout(() => socket.emit({ id, result: { backendNodeId: 5, object: { objectId: 'iframe-element' } } }), 300); // each in time, both not
    return 'hang';
  } });
  assert.equal(await screenshotTarget(target), IMAGE);
  assert.deepEqual([...steps].map(step => f.sent.filter(({ method }) => method === step).length), [1, 1]);
  assert.deepEqual(f.actions('leaveOut'), []);
  assert.ok(f.actions('drawn').includes('CARD'), 'its cover is waited for');
  reset(t);
  // Nothing more is sent when hardly any of it is left.
  const late = browser(t, { frames: [STRIPE], on: ({ id, method, socket }) => {
    if (method !== 'DOM.getFrameOwner') return undefined;
    setTimeout(() => socket.emit({ id, result: { backendNodeId: 5 } }), 470);
    return 'hang';
  } });
  assert.equal(await screenshotTarget(target), IMAGE);
  assert.equal(late.sent.some(({ method }) => method === 'DOM.resolveNode'), false);
  reset(t);
  // The page stops well before it is given up on, also if it gets to the question late.
  let left;
  const asked = browser(t, { frames: [STRIPE], on: ({ action, params }) => { if (action === 'leaveOut') left = params.arguments[1].value.deadline - Date.now(); return undefined; } });
  await screenshotTarget(target);
  assert.ok(left > 0 && left <= 250, `${left} ms`);
  assert.ok(asked.sent.find(({ action }) => action === 'leaveOut').params.arguments[1].value.paintMs <= 250);
});

test('an iframe that is left out stays so when it loads another document in a process of its own', async t => {
  let once = true;
  const again = { ...STRIPE, session: 'S-AGAIN' };
  const f = browser(t, { frames: [STRIPE], on: request => {
    if (request.action === 'leaveOut' && once) { once = false; f.remove(STRIPE); f.add(again); }
    return answers('leaveOut', 'iframe-element', { covered: 1, uncovered: 0, shown: false })(request)
      || (request.sessionId === 'S-AGAIN' && ['drawn', 'unmask'].includes(request.action) ? protocolError('Internal error') : undefined);
  } });
  assert.equal(await screenshotTarget(target), IMAGE);
  assert.ok(f.sent.some(({ action, sessionId }) => action === 'mask' && sessionId === 'S-AGAIN'), 'covered before it was asked about');
  assert.equal(f.actions('leaveOut').length, 1);
  assert.equal(f.captured(), 1, 'what is in it cannot be in the image');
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

test('iframes nested deeper than three processes are hidden by the last one covered, also ones that come late', async t => {
  const chain = [1, 2, 3, 4, 5].map(level => ({ id: `L${level}`, url: `https://l${level}.test/`, session: `S${level}`, parentSession: level > 1 ? `S${level - 1}` : undefined }));
  const [, , , fourth] = chain, hides = f => f.sent.filter(({ action }) => action === 'hide').map(({ sessionId }) => sessionId);
  const f = browser(t, { frames: chain });
  assert.equal(await screenshotTarget(target), IMAGE);
  assert.deepEqual(f.actions('mask'), ['MAIN', 'L1', 'L2', 'L3']);
  assert.deepEqual(hides(f), ['S3'], 'by the frame that holds it');
  assert.equal(f.sent.some(({ sessionId }) => sessionId === 'S4'), false, 'nothing is asked of it');
  assert.ok(f.sent.findLastIndex(({ action, frame }) => action === 'drawn' && frame === 'L3') > f.at(({ action }) => action === 'hide'), 'drawn without it');
  reset(t);
  let came = false;
  const late = browser(t, { frames: chain.slice(0, 3), on: ({ method }) => { if (method === 'Page.captureScreenshot' && !came) { came = true; late.add(fourth); } } });
  assert.equal(await screenshotTarget(target), IMAGE);
  assert.equal(late.captured(), 2); assert.deepEqual(hides(late), ['S3']);
  reset(t);
  const paid = browser(t, { frames: [...chain.slice(0, 3), { ...fourth, url: STRIPE.url }] });
  await assert.rejects(screenshotTarget(target), /the payment frame of js\.stripe\.com/);
  assert.equal(paid.captured(), 0);
});

test('a page that a dialog holds is still told to go back to how it was', async t => {
  const f = browser(t, { frames: [STRIPE], on: ({ method, action, socket }) => {
    if (action === 'mask') return { result: { result: { value: { covered: 1, uncovered: 0, asleep: true } } } };
    if (method === 'Page.captureScreenshot') { opened = true; socket.emit({ method: 'Page.javascriptDialogOpening', params: { type: 'alert', message: 'Hello', url: target.url } }); return 'hang'; }
    if (method === 'Page.handleJavaScriptDialog') { opened = false; socket.emit({ method: 'Page.javascriptDialogClosed', params: {} }); return undefined; }
    return opened ? 'hang' : undefined;
  } });
  let opened = false;
  await ownerContext.run({ sessionId: 'dialog' }, async () => {
    await callTarget(target, 'Page.enable', {}, undefined, { persistSession: true });
    const started = performance.now();
    await assert.rejects(callTarget(target, 'Page.captureScreenshot', {}, undefined, { useOwnerSession: true }), { tag: 'modal_dialog' });
    assert.ok(performance.now() - started < 2000, 'and not waited for');
    const capture = f.at(({ method }) => method === 'Page.captureScreenshot'), after = f.sent.slice(capture);
    assert.deepEqual(after.filter(({ action }) => action === 'unmask').map(({ frame }) => frame).sort(), ['CARD', 'MAIN']);
    assert.deepEqual(after.filter(({ method }) => method === 'Emulation.setFocusEmulationEnabled').map(({ params }) => params.enabled), [false]);
    assert.ok(after.every(({ socket }) => socket === f.sent[capture].socket && socket.readyState === 1));
    // Any other command is still refused before it is sent.
    await assert.rejects(callTarget(target, 'Page.captureScreenshot', {}, undefined, { useOwnerSession: true }), /was not sent/);
    assert.equal(f.captured(), 1);
    // What ends the sessions of its iframes, and lets the page rest, waits until they were uncovered.
    const ends = () => f.sent.slice(capture).filter(({ method, params }) => method === 'Page.stopScreencast' || (method === 'Target.setAutoAttach' && !params.autoAttach)).map(({ method }) => method);
    assert.deepEqual(ends(), []);
    await callTarget(target, 'Page.handleJavaScriptDialog', { accept: true });
    for (let i = 0; i < 40 && ends().length < 2; i++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(ends(), ['Page.stopScreencast', 'Target.setAutoAttach']);
  });
});

test('after a dialog that opens before the image is asked for, the next capture waits until the page was uncovered', async t => {
  let opened = false, once = true;
  const f = browser(t, { on: ({ method, action, socket }) => {
    if (action === 'drawn' && once) { once = false; opened = true; socket.emit({ method: 'Page.javascriptDialogOpening', params: { type: 'alert', message: 'Hello', url: target.url } }); return 'hang'; }
    if (method === 'Page.handleJavaScriptDialog') { opened = false; socket.emit({ method: 'Page.javascriptDialogClosed', params: {} }); }
    return opened ? 'hang' : undefined;
  } });
  await ownerContext.run({ sessionId: 'early' }, async () => {
    await callTarget(target, 'Page.enable', {}, undefined, { persistSession: true });
    const capture = () => callTarget(target, 'Page.captureScreenshot', {}, undefined, { useOwnerSession: true });
    await assert.rejects(capture(), { tag: 'modal_dialog' });
    assert.equal(f.captured(), 0);
    await callTarget(target, 'Page.handleJavaScriptDialog', { accept: true });
    assert.equal((await capture()).data, IMAGE);
    const stop = f.at(({ method }) => method === 'Page.stopScreencast');
    assert.ok(stop > 0 && stop < f.sent.findLastIndex(({ action }) => action === 'mask'));
  });
});

// A page whose dialog opens as its cover is drawn, and that answers nothing until the dialog is.
function dialogPage(t) {
  let open = false, once = true;
  const show = socket => { open = true; socket.emit({ method: 'Page.javascriptDialogOpening', params: { type: 'alert', message: 'Hello', url: target.url } }); };
  const f = browser(t, { on: ({ method, action, socket }) => {
    if (action === 'drawn' && once) { once = false; show(f.sockets.find(other => f.sent.some(sent => sent.method === 'Page.enable' && sent.socket === other)) || socket); return 'hang'; }
    if (method === 'Page.handleJavaScriptDialog') { open = false; socket.emit({ method: 'Page.javascriptDialogClosed', params: {} }); }
    return open ? 'hang' : undefined;
  } });
  return Object.assign(f, { show });
}

test('a dialog that stays open for longer than a capture may hold the tab still has the next one wait for the clean-up', async t => {
  const f = dialogPage(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // The time that code under test waits, which reads only timers. A page's replies need the turns in between.
  const advance = async (ms, until = () => false) => { for (let at = 0; at < ms && !until(); at += 50) { t.mock.timers.tick(50); await settle(); await settle(); } };
  const ended = async promise => { let done = false; promise.catch(() => {}).finally(() => { done = true; }); await advance(10_000, () => done); return promise; };
  await ownerContext.run({ sessionId: 'long' }, async () => {
    await ended(callTarget(target, 'Page.enable', {}, undefined, { persistSession: true }));
    const capture = () => callTarget(target, 'Page.captureScreenshot', {}, undefined, { useOwnerSession: true });
    await assert.rejects(ended(capture()), { tag: 'modal_dialog' });
    await advance(45_000);
    const sent = f.sent.length;
    await assert.rejects(capture(), { tag: 'modal_dialog', commandSent: false }, 'told of the dialog at once, not left to time out');
    assert.equal(f.sent.length, sent);
    await ended(callTarget(target, 'Page.handleJavaScriptDialog', { accept: true }));
    const next = capture();
    await advance(1000);
    assert.equal(f.actions('mask').length, 1, 'not begun before the clean-up');
    assert.equal((await ended(next)).data, IMAGE);
    const stop = f.at(({ method }) => method === 'Page.stopScreencast');
    assert.ok(stop > 0 && stop < f.sent.findLastIndex(({ action }) => action === 'mask'));
  });
});

for (const kept of [true, false]) {
  const where = kept ? 'on a kept session' : 'on a connection of its own';
  const emitAll = (f, method, params = {}) => { for (const other of f.sockets) if (f.sent.some(sent => sent.method === 'Page.enable' && sent.socket === other)) other.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) })); };
  const show = f => emitAll(f, 'Page.javascriptDialogOpening', { type: 'alert', message: 'Hello', url: target.url });
  const capture = () => callTarget(target, 'Page.captureScreenshot', {}, undefined, kept ? { useOwnerSession: true } : {});
  const ends = sent => sent.filter(({ method, params }) => method === 'Page.stopScreencast' || (method === 'Target.setAutoAttach' && !params.autoAttach)).map(({ method }) => method);

  test(`a dialog that opens while an image is checked ends the capture, and the next one waits for its clean-up, ${where}`, async t => {
    let open = false, once = true, answered = Infinity;
    const f = browser(t, { on: ({ id, method, action, socket }) => {
      if (action === 'unmask' && once) { once = false; open = true; show(f); return 'hang'; }
      if (method === 'Page.handleJavaScriptDialog') { open = false; answered = f.sent.length; emitAll(f, 'Page.javascriptDialogClosed'); return undefined; }
      if (method === 'Page.stopScreencast') { setTimeout(() => socket.emit({ id, result: {} }), 500); return 'hang'; }
      return open ? 'hang' : undefined;
    } });
    await ownerContext.run({ sessionId: `checked-${kept}` }, async () => {
      await callTarget(target, 'Page.enable', {}, undefined, { persistSession: true });
      await assert.rejects(capture(), { tag: 'modal_dialog', commandSent: false });
      assert.equal(f.captured(), 1);
      const { socket } = f.sent.find(({ method }) => method === 'Page.captureScreenshot');
      await callTarget(target, 'Page.handleJavaScriptDialog', { accept: true });
      assert.equal((await capture()).data, IMAGE);
      const next = f.at(({ method }, index) => method === 'Page.getFrameTree' && index >= answered);
      assert.deepEqual(ends(f.sent.slice(answered, next).filter(sent => sent.socket === socket)), ['Page.stopScreencast', 'Target.setAutoAttach'], 'all of it before the next capture');
      assert.equal(socket.readyState, kept ? 1 : 3);
    });
  });

  test(`no other image is taken while a clean-up waits, also if its dialog is answered at once, ${where}`, async t => {
    let pending, swap = true;
    const f = browser(t, { frames: [LOCAL], on: ({ id, method, action, socket }) => {
      if (action === 'unmask' && !pending) { pending = { socket, ids: [] }; show(f); }
      if (pending && pending.open !== false) { pending.ids.push(id); return 'hang'; }
      // Long enough for a clean-up that waits to run before the image is asked for.
      if (action === 'drawn' && pending && swap) { setTimeout(() => socket.emit({ id, result: { result: { value: { uncovered: 0, painted: true } } } }), 250); return 'hang'; }
      // While the next image is taken, an iframe that was covered shows a payment page in a process of its own.
      if (method === 'Page.captureScreenshot' && pending && swap) {
        swap = false;
        setTimeout(() => { f.remove(LOCAL); f.add({ ...STRIPE }); }, 50);
        setTimeout(() => socket.emit({ id, result: { data: IMAGE } }), 100);
        return 'hang';
      }
      return undefined;
    } });
    // The dialog is answered right after the clean-up was put off: the capture then stops listening for iframes.
    const { removeEventListener } = EventTarget.prototype;
    t.mock.method(EventTarget.prototype, 'removeEventListener', function (type, listener, ...rest) {
      removeEventListener.call(this, type, listener, ...rest);
      if (type !== 'message' || listener.name !== 'receive' || this !== pending?.socket || pending.open === false) return;
      pending.open = false;
      pending.after = f.sent.length;
      emitAll(f, 'Page.javascriptDialogClosed');
      for (const id of pending.ids) pending.socket.emit({ id, result: { result: { value: { covered: 1, uncovered: 0 } } } }); // as Chromium then does
    });
    await ownerContext.run({ sessionId: `at-once-${kept}` }, async () => {
      await callTarget(target, 'Page.enable', {}, undefined, { persistSession: true });
      const outcome = await capture().then(({ data }) => ({ data, paymentCovered: f.sent.some(({ action, sessionId }) => action === 'mask' && sessionId === STRIPE.session) }), ({ tag, commandSent }) => ({ tag, commandSent }));
      assert.deepEqual(outcome, { tag: 'modal_dialog', commandSent: false });
      assert.equal(pending.open, false, 'answered before the capture ended');
      assert.equal(f.captured(), 1);
      const since = f.sent.slice(pending.after);
      assert.equal(since.length, ends(since).length, 'nothing but the clean-up, so no other try was begun');
      const { socket } = pending;
      assert.equal((await capture()).data, IMAGE);
      const own = f.sent.slice(pending.after), next = own.findIndex(({ method }) => method === 'Page.getFrameTree');
      assert.deepEqual(ends(own.slice(0, next).filter(sent => sent.socket === socket)), ['Page.stopScreencast', 'Target.setAutoAttach']);
      assert.equal(socket.readyState, kept ? 1 : 3);
      // The next capture still hears of the payment iframe, and covers it before the image that is given.
      const images = own.flatMap(({ method }, index) => method === 'Page.captureScreenshot' ? [index] : []);
      assert.equal(images.length, 2);
      const listening = own.findIndex(({ method, params }) => method === 'Target.setAutoAttach' && params.autoAttach);
      assert.ok(listening > next && listening < images[0]);
      assert.deepEqual(ends(own.slice(listening, images[0])), []);
      const masked = own.findIndex(({ action, sessionId }) => action === 'mask' && sessionId === STRIPE.session);
      assert.ok(masked > images[0] && masked < images[1]);
    });
  });

  test(`an image that is known to have stayed covered is given, also if a dialog then holds the clean-up, ${where}`, async t => {
    let open = false, once = true;
    const f = browser(t, { on: ({ method }) => {
      if (method === 'Page.handleJavaScriptDialog') { open = false; emitAll(f, 'Page.javascriptDialogClosed'); return undefined; }
      if (method === 'Page.getFrameTree' && once && f.captured()) { once = false; open = true; show(f); return undefined; }
      return open ? 'hang' : undefined;
    } });
    await ownerContext.run({ sessionId: `covered-${kept}` }, async () => {
      await callTarget(target, 'Page.enable', {}, undefined, { persistSession: true });
      assert.equal((await capture()).data, IMAGE);
      assert.equal(open, true);
      const { socket } = f.sent.find(({ method }) => method === 'Page.captureScreenshot'), taken = f.at(({ method }) => method === 'Page.captureScreenshot');
      assert.equal(f.captured(), 1);
      assert.deepEqual(ends(f.sent.slice(taken)), []);
      const answered = f.sent.length;
      await callTarget(target, 'Page.handleJavaScriptDialog', { accept: true });
      assert.equal((await capture()).data, IMAGE);
      const next = f.at(({ method }, index) => method === 'Page.getFrameTree' && index >= answered);
      assert.deepEqual(ends(f.sent.slice(answered, next).filter(sent => sent.socket === socket)), ['Page.stopScreencast', 'Target.setAutoAttach']);
    });
  });
}

test('a capture that waits for an earlier one is told of a dialog that opens meanwhile', async t => {
  const f = browser(t, { on: ({ method }) => method === 'Page.captureScreenshot' ? 'hang' : undefined });
  await ownerContext.run({ sessionId: 'waiting' }, async () => {
    await callTarget(target, 'Page.enable', {}, undefined, { persistSession: true });
    const capture = timeoutMs => callTarget(target, 'Page.captureScreenshot', {}, timeoutMs, { useOwnerSession: true });
    await assert.rejects(capture(40), /Timed out after 40ms/);
    const waiting = assert.rejects(capture(5000), { tag: 'modal_dialog', commandSent: false });
    await settle();
    f.sockets[0].emit({ method: 'Page.javascriptDialogOpening', params: { type: 'alert', message: 'Hello', url: target.url } });
    const started = performance.now();
    await waiting;
    assert.ok(performance.now() - started < 2000);
    assert.equal(f.captured(), 1);
  });
});

test('a connection of its own that a dialog holds is closed when the server exits', async t => {
  const f = dialogPage(t);
  await assert.rejects(callTarget(target, 'Page.captureScreenshot', {}), { tag: 'modal_dialog' });
  const { socket } = f.sent.find(({ action }) => action === 'mask');
  assert.equal(socket.readyState, 1, 'kept until the page was uncovered');
  closeDownloadSubscriptions();
  assert.equal(socket.readyState, 3);
  assert.ok(f.sockets.every(({ readyState }) => readyState === 3));
});

test('a tab is filmed while its cover is drawn and its image is taken, and no frame of that is ever sent', async t => {
  const film = f => f.sent.filter(({ method }) => /Page\.(?:start|stop)Screencast|captureScreenshot/.test(method)).map(({ method }) => method);
  const f = browser(t, { frames: [STRIPE] });
  assert.equal(await screenshotTarget(target), IMAGE);
  assert.deepEqual(film(f), ['Page.startScreencast', 'Page.captureScreenshot', 'Page.stopScreencast']);
  const start = f.at(({ method }) => method === 'Page.startScreencast');
  assert.ok(start > f.sent.findLastIndex(({ action }) => action === 'mask') && start < f.at(({ action }) => action === 'drawn'));
  assert.equal(f.sent[start].params.everyNthFrame, 2 ** 31 - 1);
  reset(t);
  const nothing = browser(t, { on: answers('mask', 'MAIN', { covered: 0, uncovered: 0 }) });
  await screenshotTarget(target);
  assert.deepEqual(film(nothing), ['Page.captureScreenshot'], 'not without a field to cover');
  reset(t);
  // The caller's own, which has the tab drawn as well, goes on.
  const own = browser(t, { on: ({ method }) => method === 'Page.startScreencast' ? protocolError('Screencast is already active') : undefined });
  assert.equal(await screenshotTarget(target), IMAGE);
  assert.deepEqual(film(own), ['Page.startScreencast', 'Page.captureScreenshot']);
});

test('a page that the caller had told that it is in front is kept drawing, and not told otherwise', async t => {
  const f = browser(t), call = (method, params, options) => callTarget(target, method, params, undefined, options);
  await ownerContext.run({ sessionId: 'focus' }, async () => {
    for (const enabled of [true, false]) {
      await call('Emulation.setFocusEmulationEnabled', { enabled }, { persistSession: true });
      assert.equal((await call('Page.captureScreenshot', {}, { useOwnerSession: true })).data, IMAGE);
      assert.deepEqual(f.actions('pulse'), ['MAIN'], 'only while it is told so');
    }
  });
  assert.deepEqual(f.sent.filter(({ method }) => method === 'Emulation.setFocusEmulationEnabled').map(({ params }) => params.enabled), [true, false]);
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
  assert.deepEqual([...new Set([...source.matchAll(/(?:setAttribute|removeAttribute)\(([^,)]+)/g)].map(match => match[1]))].sort(), ["'aria-hidden'", "'elementtiming'", "'style'", 'HIDDEN', 'MASKED', 'OPAQUE', 'PINNED', 'name'], "never the vault's own mark");
});

const printed = f => f.sent.filter(({ method }) => method === 'Page.printToPDF').length;
const print = (params = {}) => tools()('dia_cdp', { method: 'Page.printToPDF', params });

test('a PDF is made from what the page holds, so nothing waits for it to be drawn, and its documents know that it is one', async t => {
  const f = browser(t, { frames: [STRIPE], on: ({ action }) => action === 'mask' ? { result: { result: { value: { covered: 1, uncovered: 0, asleep: true, addresses: [[target.url, '']] } } } } : undefined });
  const reply = await print();
  assert.ok(!reply.isError, JSON.stringify(reply));
  assert.equal(JSON.parse(reply.content[0].text).result.data, IMAGE);
  assert.deepEqual([...f.actions('drawn'), ...f.actions('pulse')], []);
  assert.equal(f.sent.some(({ method }) => ['Page.startScreencast', 'Emulation.setFocusEmulationEnabled'].includes(method)), false);
  for (const { action, params } of f.sent.filter(({ action }) => action)) assert.equal(params.arguments[1].value.print, true, action);
});

test('no PDF is made of a page that cannot be covered, and none is returned that may show a field', async t => {
  const answer = uncovered => ({ result: { result: { value: { covered: 1, uncovered } } } });
  for (const [failing, times] of [['mask', 0], ['unmask', 3]]) {
    const f = browser(t, { on: ({ action }) => action === failing ? answer(1) : undefined });
    const reply = await print();
    assert.equal(reply.isError, true, failing);
    assert.match(reply.content[0].text, /No PDF was made: the card and password fields in the page/);
    assert.equal(JSON.stringify(reply).includes(IMAGE), false);
    assert.equal(printed(f), times, failing);
    closeDownloadSubscriptions(); t.mock.restoreAll();
  }
  const f = browser(t, { frames: [STRIPE], on: ({ method, frame }) => method === 'Page.createIsolatedWorld' && frame === 'CARD' ? protocolError('No') : undefined });
  assert.match((await print()).content[0].text, /No PDF was made: .*the payment frame of js\.stripe\.com/);
  assert.equal(printed(f), 0);
});

test('a PDF and a screenshot of one tab are made one after the other', async t => {
  let release;
  const f = browser(t, { on: request => { if (request.method !== 'Page.printToPDF') return undefined; release = () => request.socket.emit({ id: request.id, result: { data: IMAGE } }); return 'hang'; } });
  const pdf = callTarget(target, 'Page.printToPDF', {});
  while (!release) await settle();
  const image = screenshotTarget(target);
  for (let i = 0; i < 20; i++) await settle();
  assert.equal(f.actions('mask').length, 1, 'the screenshot waits');
  release();
  assert.deepEqual([(await pdf).data, await image], [IMAGE, IMAGE]);
});

test('a PDF that a dialog holds up, before it is made or while it is checked, is told of by its own name', async t => {
  const show = f => f.sockets[0].emit({ method: 'Page.javascriptDialogOpening', params: { type: 'alert', message: 'Hello', url: target.url } });
  const make = timeoutMs => callTarget(target, 'Page.printToPDF', {}, timeoutMs, { useOwnerSession: true });
  const told = error => error.tag === 'modal_dialog' && error.commandSent === false && /Page\.printToPDF/.test(error.message);
  for (const checked of [false, true]) {
    const f = browser(t, { on: ({ method, action }) => {
      if (checked && action === 'unmask') { show(f); return 'hang'; }
      return !checked && method === 'Page.printToPDF' ? 'hang' : undefined;
    } });
    await ownerContext.run({ sessionId: `pdf-dialog-${checked}` }, async () => {
      await callTarget(target, 'Page.enable', {}, undefined, { persistSession: true });
      if (!checked) {
        await assert.rejects(make(40), /Timed out after 40ms/);
        await assert.rejects(make(40), /waiting for an earlier capture of this tab to finish; CDP Page\.printToPDF was not sent/);
      }
      const waiting = assert.rejects(make(5000), told);
      await settle();
      if (!checked) show(f);
      await waiting;
      assert.equal(printed(f), 1);
    });
    closeDownloadSubscriptions(); t.mock.restoreAll();
  }
});

test('a PDF is never left in a stream, which another connection could read before it is known to be covered', async t => {
  for (const transferMode of ['ReturnAsStream', 'returnAsStream', '', null, 1]) {
    const f = browser(t), reply = await print({ transferMode });
    assert.equal(reply.isError, true); assert.match(reply.content[0].text, /dia_cdp refuses Page\.printToPDF: .*Leave transferMode out/);
    await assert.rejects(async () => callTarget(target, 'Page.printToPDF', { transferMode }), { tag: 'cdp_method_refused' });
    assert.equal(f.sent.length, 0, 'nothing is sent');
    closeDownloadSubscriptions(); t.mock.restoreAll();
  }
  browser(t);
  assert.ok(!(await print({ transferMode: 'ReturnAsBase64' })).isError);
});

test('a command that can give the ids of the nodes inside a field is refused with the option for it, and sent without', async t => {
  const f = browser(t), call = tools();
  t.after(() => f.sockets.forEach(socket => socket.terminate()));
  await ownerContext.run({ sessionId: 'field-parts' }, async () => {
    for (const [method, flag] of [['DOM.getNodesForSubtreeByStyle', 'pierce'], ['DOM.getNodeForLocation', 'includeUserAgentShadowDOM'], ['DOM.performSearch', 'includeUserAgentShadowDOM']]) {
      const before = f.sent.length;
      for (const value of [true, 'true', 'false', '', 0, 1, null, {}]) {
        const reply = await call('dia_cdp', { method, params: { [flag]: value } });
        assert.equal(reply.isError, true, method);
        assert.ok(reply.content[0].text.includes(`dia_cdp refuses ${method}: with ${flag} its reply can lead to what is in card and password fields. Leave ${flag} out`), reply.content[0].text);
        await assert.rejects(async () => callTarget(target, method, { [flag]: value }), { tag: 'cdp_method_refused' });
      }
      assert.equal(f.sent.length, before, 'nothing is sent');
      for (const params of [{}, { [flag]: false }]) {
        const reply = await call('dia_cdp', { method, params });
        assert.ok(!reply.isError, JSON.stringify(reply));
        assert.deepEqual(f.sent.filter(request => request.method === method).at(-1).params, params);
      }
      assert.equal(f.sent.filter(request => request.method === method).length, 2, method);
    }
    // Not theirs, so left to Chromium.
    assert.ok(!(await call('dia_cdp', { method: 'DOM.getDocument', params: { pierce: true } })).isError);
  });
});

test('commands that can give the ids of the nodes inside a field without any option are refused before anything is sent', async t => {
  const f = browser(t), call = tools();
  for (const [method, instead] of [['CSS.takeComputedStyleUpdates', 'CSS.getComputedStyleForNode'], ['DOM.pushNodeByPathToFrontend', 'DOM.querySelector']]) {
    for (const params of [{}, { path: '1,HTML,1,BODY' }]) {
      const reply = await call('dia_cdp', { method, params });
      assert.equal(reply.isError, true, method);
      assert.ok(reply.content[0].text.includes(`dia_cdp refuses ${method}: its reply can lead to what is in card and password fields, by the ids of the nodes inside them. Use ${instead} `), reply.content[0].text);
    }
    assert.equal(refusedCdpMethodError(method).tag, 'cdp_method_refused', method);
    assert.equal(refusedCdpMethodError(instead), null, instead);
  }
  assert.equal(f.sent.length, 0);
});

test('commands that draw, record or mirror the page with its fields as they are are refused before anything is sent', async t => {
  const f = browser(t), call = tools();
  for (const method of ['LayerTree.enable', 'LayerTree.makeSnapshot', 'LayerTree.loadSnapshot', 'LayerTree.replaySnapshot', 'LayerTree.snapshotCommandLog', 'LayerTree.futureCommand',
    'Cast.enable', 'Cast.startTabMirroring', 'Cast.startDesktopMirroring', 'Page.startScreenRecording', 'Page.stopScreenRecording', 'HeadlessExperimental.beginFrame', 'HeadlessExperimental.enable', 'HeadlessExperimental.futureCommand']) {
    const reply = await call('dia_cdp', { method, params: {} });
    assert.equal(reply.isError, true, method);
    assert.match(reply.content[0].text, /as they are\. Use dia_screenshot, or Page\.captureScreenshot or Page\.printToPDF here/, method);
  }
  const encoded = await call('dia_cdp', { method: 'Page.getAnnotatedPageContent', params: {} });
  assert.equal(encoded.isError, true);
  assert.match(encoded.content[0].text, /dia_cdp refuses Page\.getAnnotatedPageContent: its reply is encoded, .* Use dia_page_state/);
  assert.equal(f.sent.length, 0);
  for (const method of [...CAPTURES, 'Page.getLayoutMetrics', 'HeadlessExperimentals.x', 'LayerTrees.x', 'Page.Cast.enable']) assert.equal(refusedCdpMethodError(method), null, method);
});

test('commands that return the text of the page with what its fields hold are refused before anything is sent', async t => {
  const f = browser(t), call = tools();
  for (const method of ['DOMSnapshot.captureSnapshot', 'DOMSnapshot.getSnapshot', 'DOMSnapshot.enable', 'DOMSnapshot.futureCommand', 'DOM.getFlattenedDocument', 'Page.captureSnapshot',
    ...['getFullAXTree', 'getPartialAXTree', 'getRootAXNode', 'getChildAXNodes', 'getAXNodeAndAncestors', 'queryAXTree', 'futureCommand'].map(name => `Accessibility.${name}`)]) {
    for (const params of [{}, { format: 'mhtml' }]) {
      const reply = await call('dia_cdp', { method, params });
      assert.equal(reply.isError, true, method);
      assert.ok(reply.content[0].text.includes(`dia_cdp refuses ${method}: its reply can hold what is in card and password fields`), method);
      assert.match(reply.content[0].text, /Use dia_evaluate to read only what you need/, method);
    }
    assert.equal(refusedCdpMethodError(method).tag, 'cdp_method_refused', method);
  }
  assert.equal(f.sent.length, 0);
  for (const method of ['Accessibility.enable', 'Accessibility.disable', 'Accessibilitys.x', 'DOMSnapshots.x', 'DOM.getDocument', 'DOM.describeNode', 'Page.captureSnapshots', 'Page.DOMSnapshot.enable']) assert.equal(refusedCdpMethodError(method), null, method);
});

// What the page's own document says of its address and title, when it is covered and when it is uncovered again.
const KEY = 'access_token=Zx81QmT7vLr3', says = (mask, unmask = mask, more = {}) => ({ action, frame }) => ['mask', 'unmask'].includes(action) && frame === 'MAIN'
  ? { result: { result: { value: { covered: 1, uncovered: 0, addresses: action === 'mask' ? mask : unmask, ...action === 'unmask' ? more : {} } } } } : undefined;

test('a PDF is refused when its header or footer could show a secret in the address, now or while it was made', async t => {
  const clean = [[target.url, 'Order 42']];
  for (const secret of [`https://shop.test/?${KEY}`, `https://shop.test/#${KEY}`, 'https://ada:hunter22@shop.test/', 'https://shop.test/callback?code=4f9a8b7c6d5e&state=xyz', 'https://shop.test/?q=4111-1111-1111-1111']) {
    for (const [addresses, made] of [[[[[secret, 'Order']]], 0], [[clean, [...clean, [secret, 'Order']]], 1]]) {
      const f = browser(t, { on: says(...addresses) }), reply = await print({ displayHeaderFooter: true });
      assert.equal(reply.isError, true, secret);
      assert.match(reply.content[0].text, /dia_cdp refuses Page\.printToPDF: its header or footer could show the address .*Leave displayHeaderFooter out/);
      assert.equal(JSON.stringify(reply).includes(IMAGE), false);
      assert.equal(JSON.stringify(reply).includes(secret), false, 'the error does not tell it');
      assert.equal(printed(f), made, 'not tried again');
      assert.deepEqual(f.actions('unmask'), ['MAIN'], 'the page is uncovered');
      closeDownloadSubscriptions(); t.mock.restoreAll();
      browser(t, { on: says(...addresses) });
      assert.ok(!(await print()).isError, 'a PDF without them does not have it');
      closeDownloadSubscriptions(); t.mock.restoreAll();
    }
  }
  browser(t, { on: says(clean) });
  assert.ok(!(await print({ displayHeaderFooter: true })).isError);
  closeDownloadSubscriptions(); t.mock.restoreAll();
  // As the browser has it, before anything is sent.
  const f = browser(t);
  for (const more of [{ url: `https://shop.test/?${KEY}` }, { title: `Order ?${KEY}` }]) await assert.rejects(callTarget({ ...target, ...more }, 'Page.printToPDF', { displayHeaderFooter: true }), { tag: 'cdp_method_refused' });
  assert.equal(printed(f) + f.actions('mask').length, 0);
});

test('a PDF is refused when the title of the page holds a secret, as every PDF has it', async t => {
  for (const title of [`Order ?${KEY}`, 'Paid with 4111 1111 1111 1111']) for (const params of [{}, { displayHeaderFooter: true }]) {
    browser(t, { on: says([[target.url, 'Order']], [[target.url, 'Order'], [target.url, title]]) });
    const reply = await print(params);
    assert.equal(reply.isError, true, title);
    assert.match(reply.content[0].text, /dia_cdp refuses Page\.printToPDF: the PDF would hold the title/);
    assert.equal(JSON.stringify(reply).includes(IMAGE) || JSON.stringify(reply).includes(title), false);
    closeDownloadSubscriptions(); t.mock.restoreAll();
  }
});

test('a PDF of a page without a title is refused when its address holds a secret, as that is its title then', async t => {
  const secret = [`https://shop.test/?${KEY}`, ''];
  for (const [addresses, made] of [[[[secret]], 0], [[[[target.url, '']], [[target.url, ''], secret]], 1]]) {
    const f = browser(t, { on: says(...addresses) }), reply = await print();
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, /dia_cdp refuses Page\.printToPDF: the page has no title/);
    assert.equal(JSON.stringify(reply).includes(IMAGE) || JSON.stringify(reply).includes(KEY), false);
    assert.equal(printed(f), made);
    closeDownloadSubscriptions(); t.mock.restoreAll();
  }
});

test('no PDF is returned when the page does not say what its address and title were', async t => {
  for (const addresses of [null, [], 'x']) {
    browser(t, { on: says([[target.url, '']], addresses) });
    const reply = await print();
    assert.equal(reply.isError, true); assert.match(reply.content[0].text, /No PDF was made/);
    closeDownloadSubscriptions(); t.mock.restoreAll();
  }
});

test('the error tells a page that shows its fields in print from one that keeps changing', async t => {
  for (const [shownInPrint, text] of [[true, /whose own script shows, changes or takes them out when it is printed,.* Trying again will not help, .* Take a screenshot instead/], [false, /which kept changing,.* try again/]]) {
    browser(t, { on: says([[target.url, '']], undefined, { uncovered: 1, shownInPrint }) });
    assert.match((await print()).content[0].text, text);
    closeDownloadSubscriptions(); t.mock.restoreAll();
  }
});

// What it put in the place of a field is text by then, which nothing covers: not in a PDF, nor in an image.
const AGAIN = /whose own script shows, changes or takes them out when it is printed,.* load it again before you capture it\. Another PDF will not help, .* take a screenshot then\./;
const UNANSWERED = /which did not answer in time once it was printed,.* Load the page again and try again\./;
const ended = (value, more) => ({ result: { result: { type: 'object', value }, ...more } }), TOOK = { uncovered: 1, shownInPrint: true, taken: true, addresses: [[target.url, 'Checkout']] };
// Answers the first `unmask` of a document with `answer`, and gives its loader id.
const firstUnmask = (loader, answer) => { let first = true; return ({ method, action, sessionId, socket }) => {
  if (method === 'Page.getFrameTree' && !sessionId) return { result: { frameTree: { frame: { id: 'MAIN', url: target.url, loaderId: loader() } } } };
  if (action === 'unmask' && first) { first = false; return typeof answer === 'function' ? answer(socket) : answer; }
  return undefined;
}; };
async function isRefused(f, text) {
  const image = await tools()('dia_screenshot'), reply = await print();
  for (const { isError, content } of [image, reply]) { assert.equal(isError, true); assert.equal(JSON.stringify(content).includes(IMAGE), false); }
  assert.match(reply.content[0].text, text);
  assert.match(image.content[0].text, /No screenshot was taken: .* [Ll]oad (?:it|the page) again /);
  assert.deepEqual([printed(f), f.captured()], [1, 0], 'not tried again');
}
test('a document that took a filled field out as it was printed, or did not tell, is not printed or captured again until it is loaded anew', async t => {
  for (const [what, answer, text] of [
    ['taken', ended(TOOK), AGAIN], ['late', 'hang', UNANSWERED], ['failed', ended(undefined, { exceptionDetails: {} }), UNANSWERED], ['lost', ended({ uncovered: 1, lost: true }), UNANSWERED]
  ]) {
    let loaderId = `${what}-1`;
    const f = browser(t, { on: firstUnmask(() => loaderId, answer) }), reply = await print();
    assert.equal(reply.isError, true, what); assert.match(reply.content[0].text, text);
    await isRefused(f, text);
    loaderId = `${what}-2`;
    assert.ok(!(await print()).isError, 'another document');
    assert.ok(!(await tools()('dia_screenshot')).isError);
    closeDownloadSubscriptions(); t.mock.restoreAll();
  }
});

// Chromium does not show a printed document again once the tab left it, as test/screenshot-redact-chromium.test.js checks. This is for when it does.
test('each document that took its field out is refused, also when the tab goes back to one after another did so', async t => {
  let loaderId = 'back-1';
  const asked = new Set(), f = browser(t, { on: ({ method, action, sessionId }) => {
    if (method === 'Page.getFrameTree' && !sessionId) return { result: { frameTree: { frame: { id: 'MAIN', url: target.url, loaderId } } } };
    if (action === 'unmask' && loaderId !== 'back-3' && !asked.has(loaderId)) { asked.add(loaderId); return ended(TOOK); }
    return undefined;
  } });
  for (loaderId of ['back-1', 'back-2']) assert.match((await print()).content[0].text, AGAIN);
  for (loaderId of ['back-1', 'back-2', 'back-1']) {
    const reply = await print(), image = await tools()('dia_screenshot');
    assert.match(reply.content[0].text, AGAIN, loaderId); assert.equal(image.isError, true, loaderId);
    assert.deepEqual([printed(f), f.captured()], [2, 0], 'not tried again');
  }
  loaderId = 'back-3';
  assert.ok(!(await print()).isError, 'another document');
});

test('what is known of the documents of a tab is forgotten once the tab is closed, and not before', async t => {
  const OTHER = { ...target, targetId: 'T2', id: 'T2' }, list = (...targetInfos) => ({ result: { targetInfos } });
  let listed = list(OTHER), asks;
  const answer = firstUnmask(() => 'closed-1', ended(TOOK)), f = browser(t, { on: request => {
    if (request.method !== 'Target.getTargets') return answer(request);
    asks = request;
    return listed;
  } });
  t.mock.method(globalThis, 'fetch', async url => new Response(JSON.stringify(String(url).endsWith('/json/version') ? { webSocketDebuggerUrl: 'ws://mock.test/devtools/browser/B' } : [target])));
  const refused = async why => { const before = printed(f); assert.match((await print()).content[0].text, AGAIN, why); assert.equal(printed(f), before, why); };
  await getBrowserTargets(); // the tests before this one used the same tab

  listed = 'hang'; asks = undefined;
  const late = getBrowserTargets();
  while (!asks) await settle();
  assert.match((await print()).content[0].text, AGAIN);
  asks.socket.emit({ id: asks.id, ...list(OTHER) });
  await late;
  await refused('the list was asked for before the document was printed');

  listed = list(OTHER, target); await getBrowserTargets();
  await refused('the tab is there');
  listed = protocolError('Internal error'); await assert.rejects(getBrowserTargets());
  await refused('the list failed');
  for (const nothing of [list(), { result: {} }]) { listed = nothing; await getBrowserTargets(); }
  await refused('the list was empty');

  listed = list(OTHER); await getBrowserTargets();
  assert.ok(!(await print()).isError, 'the tab is gone, and so is what was known of it');
});

test('a document that a dialog kept from telling what it did as it was printed is not printed or captured again either', async t => {
  let loaderId = 'dialog-1';
  const f = browser(t, { on: request => {
    if (request.method === 'Page.handleJavaScriptDialog') request.socket.emit({ method: 'Page.javascriptDialogClosed', params: {} });
    return firstAnswer(request);
  } });
  const firstAnswer = firstUnmask(() => loaderId, socket => { socket.emit({ method: 'Page.javascriptDialogOpening', params: { type: 'alert', message: 'Printed', url: target.url } }); return 'hang'; });
  await ownerContext.run({ sessionId: 'dialog-printed' }, async () => {
    await callTarget(target, 'Page.enable', {}, undefined, { persistSession: true });
    await assert.rejects(callTarget(target, 'Page.printToPDF', {}, undefined, { useOwnerSession: true }), { tag: 'modal_dialog' });
    await callTarget(target, 'Page.handleJavaScriptDialog', { accept: true });
    await isRefused(f, UNANSWERED);
    loaderId = 'dialog-2';
    assert.ok(!(await print()).isError, 'another document');
  });
});

test('a document that was not printed, or is gone, is not held against the page', async t => {
  let f = browser(t, { frames: [STRIPE], on: request => request.method === 'Page.createIsolatedWorld' && request.frame === 'CARD' && !failed ? (failed = true, protocolError('No')) : late(request) }), failed = false;
  const late = (first => ({ action, frame }) => action === 'unmask' && frame === 'MAIN' && first ? (first = false, 'hang') : undefined)(true);
  assert.match((await print()).content[0].text, /the payment frame of js\.stripe\.com/);
  assert.equal(printed(f), 0);
  assert.ok(!(await print()).isError, 'it did not answer, but had not been printed');
  closeDownloadSubscriptions(); t.mock.restoreAll();
  f = browser(t, { on: firstUnmask(() => 'gone-1', protocolError('Cannot find context with specified id')) });
  assert.ok(!(await print()).isError);
  assert.equal(printed(f), 2);
});

test('a page that takes its field out only the last time it is printed is said to need loading too', async t => {
  let times = 0;
  const f = browser(t, { on: ({ action }) => action === 'unmask' ? ended({ ...TOOK, taken: ++times === 3 }) : undefined });
  assert.match((await print()).content[0].text, AGAIN);
  assert.equal(printed(f), 3);
});

test('an iframe that took a filled field out as it was printed is hidden from then on', async t => {
  let first = true;
  const frame = { ...AD, id: 'AD-TAKEN', loader: 'AD-TAKEN' };
  const f = browser(t, { frames: [frame], on: ({ action, frame: id }) => {
    if (action !== 'unmask' || id !== frame.id || !first) return undefined;
    first = false;
    return { result: { result: { type: 'object', value: { uncovered: 1, shownInPrint: true, taken: true } } } };
  } });
  for (let i = 1; i <= 2; i++) { assert.ok(!(await print()).isError); assert.equal(f.actions('hide').length, i); }
  assert.equal(printed(f), 3);
});

// The world of the mask is then in the later document, whatever was listed before.
test('a document that came while the page was being covered is the one that is held to have taken its field out', async t => {
  const NAVIGATED = protocolError('Cannot find context with specified id'), PAYMENT = /the payment frame of js\.stripe\.com .* Load the page again before you capture it, as that frame may hold them as text/;
  for (const [when, comes, untold] of [
    ['before its world was made', ({ method }) => method === 'Page.createIsolatedWorld'],
    ['before its world was made, and the page does not tell its frames right after the print', ({ method }) => method === 'Page.createIsolatedWorld', true],
    ['before the mask ran', ({ action }) => action === 'mask' && NAVIGATED],
    ['in the same world', ({ method }) => method === 'Page.printToPDF']
  ]) for (const frame of ['MAIN', 'CARD']) {
    const name = `${frame}: ${when}`, main = frame === 'MAIN', own = main ? undefined : STRIPE.session;
    let n = 1, asked = false, silent = untold, gone;
    const f = browser(t, { frames: main ? [] : [STRIPE], on: request => {
      const { method, action, sessionId } = request;
      if (method === 'Page.getFrameTree' && sessionId === own) {
        if (silent && printed(f)) { silent = false; return protocolError('Internal error'); }
        return { result: { frameTree: { frame: { id: frame, url: main ? target.url : STRIPE.url, loaderId: `${name}-${n}` } } } };
      }
      const now = n === 1 && (method === 'Page.printToPDF' || request.frame === frame) && comes(request);
      if (now) { n = 2; if (action) gone = request.params.executionContextId; return now === true ? undefined : now; }
      if (gone && request.params.executionContextId === gone) return NAVIGATED; // its world went with it
      if (action === 'unmask' && request.frame === frame && !asked) { asked = true; return ended(TOOK); }
      return undefined;
    } });
    for (let i = 1; i <= 2; i++) {
      const reply = await print();
      assert.equal(reply.isError, true, `${name}, time ${i}`); assert.equal(JSON.stringify(reply).includes(IMAGE), false);
      assert.match(reply.content[0].text, main ? AGAIN : PAYMENT, name);
      assert.equal(printed(f), 1, `${name}: not printed again`);
    }
    assert.equal((await tools()('dia_screenshot')).isError, true, name); assert.equal(f.captured(), 0, name);
    reset(t);
  }
});

test('a page that does not tell what it did only the last time it is printed is said to need loading too', async t => {
  let times = 0;
  const f = browser(t, { on: ({ action }) => action === 'unmask' ? ++times === 3 ? ended(undefined, { exceptionDetails: {} }) : ended({ ...TOOK, shownInPrint: false, taken: false }) : undefined });
  assert.match((await print()).content[0].text, UNANSWERED);
  assert.equal(printed(f), 3);
});

test('the page is told of a media type only when the caller set one for it', async t => {
  const f = browser(t), call = tools(), told = () => f.sent.filter(({ action }) => action === 'unmask').at(-1).params.arguments[1].value.emulated;
  const steps = [[undefined, false], [{ media: 'screen' }, true], [{ media: 'print' }, true], [{ media: '' }, false], [{ features: [{ name: 'prefers-color-scheme', value: 'dark' }] }, false]];
  for (const [params, emulated] of steps) {
    if (params) assert.ok(!(await call('dia_cdp', { method: 'Emulation.setEmulatedMedia', params })).isError);
    assert.ok(!(await call('dia_cdp', { method: 'Page.printToPDF', params: {} })).isError);
    assert.equal(told(), emulated, JSON.stringify(params));
  }
});
