// JavaScript dialogs over a page that treats them as Chromium 161 does: renderer commands
// wait until the dialog is answered and then run, only sessions that sent Page.enable before
// it opened hear of it and can answer it, and terminateExecution does not end it. A command
// that is held runs even if its connection has closed by then, and a connection that leaves
// meanwhile, which drops overrides on the whole page, does so after all of those, and at times
// after a command that was sent once the dialog had closed (slowToLeave).
import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.DIA_CDP_CALL_TIMEOUT_MS = '3000';
process.env.DIA_AUTO_HEAL = '0';
const { createBridge } = await import('../src/server.js');
const { callTarget, breakTargetHang, closeDownloadSubscriptions, releaseDownloadSubscriptions, isCdpDownError, isStaleCdpError, socketTransport } = await import('../src/cdp.js');
const { answersDuringDialog, modalDialogError, openDialog } = await import('../src/page-dialogs.js');
const { errorTag, safeLine } = await import('../src/toollog.js');
const { ownerContext } = await import('../src/session-owner.js');

const BROWSER_SIDE = new Set(['Page.getNavigationHistory', 'Page.setWebLifecycleState', 'Page.stopLoading', 'Page.bringToFront', 'Network.getAllCookies']);
const url = 'https://example.test/oauth/authorized_applications';
let serial = 0;

function fixture(t) {
  const targetId = `D1A10C${String(++serial).padStart(26, '0')}`;
  const target = { type: 'page', targetId, id: targetId, title: 'Applications', url, webSocketDebuggerUrl: `ws://mock.test/devtools/page/${targetId}` };
  const page = { dialog: null, queue: [], ran: [], done: [], sent: [], left: [], sockets: new Set(), onEvaluate: null, onRelease: null, onNavigate: null, slowToLeave: false, busy: false };
  const deliver = (socket, message) => queueMicrotask(() => { if (socket.readyState === 1) socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); });
  page.open = (type, message, extra = {}) => new Promise(resolve => {
    const told = new Set([...page.sockets].filter(socket => socket.pageEnabled));
    page.dialog = { type, told, resolve };
    for (const socket of told) deliver(socket, { method: 'Page.javascriptDialogOpening', params: { url, frameId: 'F', message, type, hasBrowserHandler: true, defaultPrompt: '', ...extra } });
  });
  page.leave = () => { for (const left of page.left.splice(0)) left(); };
  page.answer = (accept, promptText) => {
    const { type, told, resolve } = page.dialog; page.dialog = null;
    for (const socket of told) deliver(socket, { method: 'Page.javascriptDialogClosed', params: { frameId: 'F', result: accept, userInput: promptText || '' } });
    resolve(type === 'prompt' ? (accept ? promptText ?? '' : null) : accept);
    for (const run of page.queue.splice(0)) run();
    if (!page.slowToLeave) page.leave();
  };
  class Socket extends EventTarget {
    readyState = 0;
    constructor(address) { super(); this.url = address; queueMicrotask(() => { this.readyState = 1; page.sockets.add(this); this.dispatchEvent(new Event('open')); }); }
    send(text) {
      const { id, method, params } = JSON.parse(text);
      page.sent.push({ method, params, socket: this });
      const reply = result => deliver(this, { id, result });
      if (method === 'Page.handleJavaScriptDialog') {
        if (!page.dialog?.told.has(this)) return deliver(this, { id, error: { code: -32602, message: 'No dialog is showing' } });
        page.answer(params.accept, params.promptText);
        return reply({});
      }
      if (method === 'Page.getNavigationHistory') return reply({ currentIndex: 0, entries: [{ id: 1, url, transitionType: 'typed' }] });
      if (BROWSER_SIDE.has(method)) return reply({});
      const run = async () => {
        page.done.push({ method, params });
        if (!page.dialog) page.leave();
        if (method === 'Page.enable') this.pageEnabled = true;
        if (method !== 'Runtime.evaluate' || params.expression === '1' || params.expression === '0' || params.expression.startsWith('(function settleResult')) {
          if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') await page.onRelease?.();
          if (method === 'Page.navigate') await page.onNavigate?.();
          if (method === 'Runtime.evaluate' && params.expression === '0') page.onFlush?.();
          return reply(method === 'Runtime.evaluate' ? { result: { value: Number(params.expression) || 0 } } : {});
        }
        page.ran.push(params.expression);
        reply({ result: { value: await (page.onEvaluate ? page.onEvaluate(params.expression) : 'ok') } });
      };
      if (page.dialog || page.busy) page.queue.push(run); else void run();
    }
    terminate() { const left = () => page.done.push({ method: 'detached' }); if (page.dialog) page.left.push(left); else left(); this.readyState = 3; page.sockets.delete(this); this.dispatchEvent(new Event('close')); }
  }
  t.mock.method(socketTransport, 'create', address => new Socket(address));
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify([target])));
  t.after(closeDownloadSubscriptions);
  const logs = [], handlers = new Map();
  const bindings = new Map([['tab', { tabId: 'tab', targetId, profileName: 'Alpha', browserContextId: 'default', windowId: 'agent', nav: { entryId: 1, index: 0, entryIds: [1] } }]]);
  createBridge({ server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, logger: line => logs.push(safeLine(line)), tabs: { tabBindings: bindings },
    readInventory: async () => ({ inventory: [{ id: 'agent', profiles: [{ name: 'Alpha', tabs: [{ id: 'tab', url }] }] }] }),
    windows: { readRegistry: () => [{ windowId: 'agent', pid: process.pid, profileName: 'Alpha' }] }, cdp: { getBrowserTargets: async () => [target] } });
  const run = async (tool, args = {}) => {
    const reply = await handlers.get(tool)({ profileName: 'Alpha', tabId: 'tab', awaitPromise: true, returnByValue: true, params: {}, ...args });
    const text = reply.content[0].text;
    return { isError: reply.isError === true, text, ...(reply.isError ? {} : { value: JSON.parse(text) }) };
  };
  const handle = params => run('dia_cdp', { method: 'Page.handleJavaScriptDialog', params });
  const settle = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms));
  return { target, page, logs, run, handle, settle, count: method => page.sent.filter(call => call.method === method).length };
}

test('the Transistor case: a click script that opens a confirm fails fast as modal_dialog, and accepting it completes the click once', async t => {
  const f = fixture(t); let revoked = 0;
  f.page.onEvaluate = async () => { if (await f.page.open('confirm', 'Are you sure?')) revoked++; return 'clicked'; };
  const started = performance.now(), clicked = await f.run('dia_evaluate', { expression: 'document.querySelector("[data-confirm]").click()' });
  assert.ok(performance.now() - started < 1500, 'far below the command timeout');
  assert.equal(clicked.isError, true);
  assert.match(clicked.text, /^modal_dialog: .*JavaScript confirm dialog that says "Are you sure\?".*Page\.handleJavaScriptDialog.*already sent.*do not repeat it.*globalThis\.__diaEval/s);
  assert.doesNotMatch(clicked.text, /renderer_unresponsive|breakHang/);
  const line = f.logs.find(line => line.name === 'tool.call');
  assert.equal(line.error.tag, 'modal_dialog'); assert.equal(line.props.scriptDispatched, true);
  assert.equal(JSON.stringify(f.logs).includes('Are you sure'), false, 'the page\'s words stay out of the logs');
  const accepted = await f.handle({ accept: true });
  assert.equal(accepted.isError, false, accepted.text);
  await f.settle();
  assert.ok(f.page.sent.some(call => call.params?.expression?.startsWith('(function settleResult') && call.params.expression.includes('clicked')), 'the late result is written where the error said');
  assert.equal(revoked, 1); assert.equal(f.page.ran.filter(source => source.includes('data-confirm')).length, 1);
  f.page.onEvaluate = null;
  assert.equal((await f.run('dia_evaluate', { expression: '2' })).isError, false, 'the page answers again');
});

test('while a dialog is open nothing that needs the page is sent, so nothing runs late', async t => {
  const f = fixture(t);
  await f.run('dia_evaluate', { expression: 'first' });
  void f.page.open('confirm', 'Leave?'); await f.settle();
  const before = f.page.ran.length;
  for (const [tool, args] of [['dia_evaluate', { expression: 'pay()' }], ['dia_navigate', { url: 'https://example.test/next' }], ['dia_screenshot', { format: 'png' }], ['dia_page_state', { breakHang: true }],
    ['dia_cdp', { method: 'Input.dispatchKeyEvent', params: { type: 'char', text: 'a' } }], ['dia_cdp', { method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 1, y: 1, button: 'left' } }]]) {
    const reply = await f.run(tool, args);
    assert.equal(reply.isError, true, tool); assert.match(reply.text, /^modal_dialog: .*was not sent; repeat it after that/, tool);
  }
  for (const method of ['Page.navigate', 'Page.captureScreenshot', 'Runtime.terminateExecution', 'Input.dispatchKeyEvent', 'Input.dispatchMouseEvent']) assert.equal(f.count(method), 0, method);
  assert.equal((await f.run('dia_cdp', { method: 'Page.getNavigationHistory' })).isError, false, 'browser-side commands still work');
  assert.equal((await f.run('dia_cdp', { method: 'Network.getAllCookies' })).isError, false);
  await f.handle({ accept: false }); await f.settle();
  assert.equal(f.page.ran.length, before, 'answering released no held script');
  assert.equal((await f.run('dia_evaluate', { expression: 'pay()' })).isError, false);
});

test('dia_page_state reports the dialog, its address and its title instead of failing', async t => {
  const f = fixture(t);
  await f.run('dia_page_state');
  void f.page.open('prompt', 'Name?', { defaultPrompt: 'x' }); await f.settle();
  const { value, isError } = await f.run('dia_page_state');
  assert.equal(isError, false);
  assert.deepEqual(value.pendingDialog, { type: 'prompt', message: 'Name?', defaultPrompt: 'x', url });
  assert.deepEqual(value.result, { url, title: 'Applications' }); assert.match(value.hint, /promptText/);
});

test('promptText reaches the page, and a chained dialog is reported next', async t => {
  const f = fixture(t); let typed;
  f.page.onEvaluate = async () => { typed = await f.page.open('prompt', 'Name?'); await f.page.open('alert', `Hi ${typed}`); return typed; };
  assert.match((await f.run('dia_evaluate', { expression: 'ask()' })).text, /JavaScript prompt dialog/);
  assert.equal((await f.handle({ accept: true, promptText: 'Ada' })).isError, false);
  await f.settle(); assert.equal(typed, 'Ada');
  assert.equal((await f.run('dia_page_state')).value.pendingDialog.message, 'Hi Ada');
  assert.equal((await f.handle({ accept: true })).isError, false); await f.settle();
  assert.equal(openDialog(f.target.targetId), null);
});

test('a reply already on its way when the dialog opens wins, and one answered at once fails nothing', async t => {
  const f = fixture(t);
  await f.run('dia_evaluate', { expression: 'first' });
  f.page.onEvaluate = async () => { setTimeout(() => void f.page.open('alert', 'later'), 0); await new Promise(resolve => setTimeout(resolve, 40)); return 'scheduled'; };
  assert.equal((await f.run('dia_evaluate', { expression: 'schedule()' })).value.result.result.value, 'scheduled');
  await f.handle({ accept: true });
  f.page.onEvaluate = async () => { setTimeout(() => f.page.answer(true), 40); await f.page.open('confirm', 'quick'); await new Promise(resolve => setTimeout(resolve, 400)); return 'done'; };
  assert.equal((await f.run('dia_evaluate', { expression: 'quick()' })).value.result.result.value, 'done');
});

test('a click over Input.dispatchMouseEvent that opens a dialog leaves the button up', async t => {
  const f = fixture(t), mouse = type => f.run('dia_cdp', { method: 'Input.dispatchMouseEvent', params: { type, x: 5, y: 5, ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }) } });
  f.page.onRelease = () => f.page.open('confirm', 'Delete?');
  assert.equal((await mouse('mousePressed')).isError, false);
  assert.match((await mouse('mouseReleased')).text, /^modal_dialog: .*Input\.dispatchMouseEvent was already sent/);
  assert.equal(f.count('Input.dispatchMouseEvent'), 2);
  await f.handle({ accept: true }); await f.settle(); f.page.onRelease = null;
  assert.equal((await mouse('mouseMoved')).isError, false);
  assert.equal((await mouse('mousePressed')).isError, false); assert.equal((await mouse('mouseReleased')).isError, false);
  assert.equal(f.count('Input.setInterceptDrags'), 0, 'a move after that release is no drag');
});

test('beforeunload: dia_navigate reports it and says what accepting does', async t => {
  const f = fixture(t);
  f.page.onNavigate = () => f.page.open('beforeunload', '');
  assert.match((await f.run('dia_navigate', { url: 'https://example.test/next' })).text, /^modal_dialog: .*JavaScript beforeunload dialog and runs.*Accepting leaves the page.*Page\.navigate was already sent/);
  assert.equal((await f.handle({ accept: true })).isError, false); assert.equal(f.count('Page.navigate'), 1);
});

test('an answer goes over the dia_cdp session when only that one was told', async t => {
  const f = fixture(t);
  await f.run('dia_cdp', { method: 'Page.enable' });
  const enabled = [...f.page.sockets].filter(socket => socket.pageEnabled);
  assert.equal(enabled.length, 2);
  enabled[0].terminate(); // the observer, opened by the lookup before the command
  void f.page.open('confirm', 'Sure?'); await f.settle();
  assert.equal(openDialog(f.target.targetId).message, 'Sure?');
  assert.equal((await f.handle({ accept: true })).isError, false);
  assert.equal(f.page.dialog, null);
});

test('a dialog no connection was told of: Chromium\'s refusal comes with the way out', async t => {
  const f = fixture(t); void f.page.open('confirm', 'early');
  const reply = await f.handle({ accept: true });
  assert.equal(reply.isError, true); assert.match(reply.text, /No dialog is showing.*opened before this server first used the tab.*dia_navigate.*dismisses it.*ask first.*dia_tab_recreate/);
});

test('a dialog that ends some other way is forgotten', async t => {
  const f = fixture(t), id = f.target.targetId, told = () => [...f.page.sockets].find(socket => socket.pageEnabled);
  const show = async () => { void f.page.open('confirm', 'x'); await f.settle(); assert.equal(openDialog(id).type, 'confirm'); f.page.dialog = null; };
  await f.run('dia_evaluate', { expression: 'first' });
  const event = (method, params) => told().dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) }));
  await show(); event('Page.javascriptDialogClosed', { result: false }); assert.equal(openDialog(id), null, 'answered in Dia');
  await show(); event('Page.frameNavigated', { frame: { id: 'child', parentId: 'F' } }); assert.notEqual(openDialog(id), null, 'a subframe load ends nothing');
  event('Page.frameNavigated', { frame: { id: 'F' } }); assert.equal(openDialog(id), null, 'the page is gone');
  await show(); assert.match((await f.handle({ accept: true })).text, /No dialog is showing/); assert.equal(openDialog(id), null, 'Chromium says so');
  await show(); closeDownloadSubscriptions(); assert.equal(openDialog(id), null, 'the connection closed');
});

test('breakTargetHang is refused during a dialog and still sent without one', async t => {
  const f = fixture(t);
  await callTarget(f.target, 'Runtime.evaluate', { expression: '1' });
  void f.page.open('confirm', 'x'); await f.settle();
  await assert.rejects(breakTargetHang(f.target), error => error.tag === 'modal_dialog' && error.commandSent === false);
  assert.equal(f.count('Runtime.terminateExecution'), 0);
  f.page.answer(false); await f.settle();
  assert.deepEqual(await breakTargetHang(f.target), { recovered: true });
});

test('the page\'s words never decide how the error is classified, retried or healed, and are redacted and cut', async t => {
  const f = fixture(t);
  await f.run('dia_evaluate', { expression: 'first' });
  for (const words of ['fetch failed ECONNREFUSED', 'socket closed before open', 'Session timed out after 5 minutes', 'osascript timed out']) {
    void f.page.open('confirm', words); await f.settle();
    const sockets = f.page.sent.length, reply = await f.run('dia_evaluate', { expression: 'x()' });
    assert.match(reply.text, /^modal_dialog/, words); assert.equal(f.logs.findLast(line => line.name === 'tool.call').error.tag, 'modal_dialog', words);
    assert.equal(f.page.sent.slice(sockets).some(call => call.params?.expression?.includes('x()')), false);
    f.page.answer(false); await f.settle();
  }
  const error = modalDialogError({ type: 'confirm', message: 'fetch failed' }, 'Page.navigate', { sent: true });
  assert.equal(isStaleCdpError(error), false); assert.equal(isCdpDownError(error), false); assert.equal(errorTag(error), 'modal_dialog');
  void f.page.open('alert', `https://user:hunter2secret@example.test/ ${'a'.repeat(5000)}`); await f.settle();
  const { message } = openDialog(f.target.targetId);
  assert.equal(message.includes('hunter2secret'), false); assert.ok(message.length <= 501);
});

test('only browser-side commands are let through', () => {
  for (const method of ['Page.handleJavaScriptDialog', 'Page.getNavigationHistory', 'Browser.getWindowForTarget']) assert.equal(answersDuringDialog(method), true, method);
  for (const method of ['Runtime.evaluate', 'Runtime.terminateExecution', 'Page.navigate', 'Page.captureScreenshot', 'Input.dispatchMouseEvent', 'DOM.getDocument']) assert.equal(answersDuringDialog(method), false, method);
});

test('overrides lost while a dialog is open come back once it is answered, with no further call', async t => {
  const f = fixture(t), overrides = ['Emulation.setEmulatedMedia', 'Emulation.setDefaultBackgroundColorOverride'];
  await f.run('dia_cdp', { method: overrides[0], params: { media: 'print' } });
  await f.run('dia_cdp', { method: overrides[1], params: { color: { r: 1, g: 2, b: 3 } } });
  for (const [answer, slowToLeave] of [[() => f.handle({ accept: true }), false], [async () => f.page.answer(false), false], [() => f.handle({ accept: true }), true]]) {
    f.page.slowToLeave = slowToLeave;
    await f.run('dia_evaluate', { expression: 'first' }); await f.settle();
    void f.page.open('confirm', 'Sure?'); await f.settle();
    await callTarget(f.target, 'Page.getNavigationHistory'); // a connection that comes and goes
    const started = performance.now(), refused = await f.run('dia_evaluate', { expression: 'x()' });
    assert.match(refused.text, /^modal_dialog: .*Runtime\.evaluate was not sent/);
    assert.ok(performance.now() - started < 1000, 'the refusal does not wait for the overrides');
    f.page.done.length = 0; await answer(); await f.settle();
    const ran = f.page.done.map(call => call.method);
    assert.ok(ran.includes('detached'));
    for (const method of overrides) assert.ok(ran.lastIndexOf(method) > ran.lastIndexOf('detached'), `${method} in ${ran}`);
  }
});

for (const [name, media] of [['cleared', ''], ['changed', 'screen']]) test(`an override ${name} while its restore after a dialog is under way is not undone by the second pass`, async t => {
  const f = fixture(t), method = 'Emulation.setEmulatedMedia', { page } = f;
  const queued = async count => { for (let i = 0; i < 200 && page.queue.length < count; i++) await f.settle(5); assert.equal(page.queue.length, count); };
  await f.run('dia_cdp', { method, params: { media: 'print' } });
  await f.run('dia_evaluate', { expression: 'first' }); await f.settle();
  void page.open('confirm', 'Sure?'); await f.settle();
  page.busy = true; page.done.length = 0; // from here the page runs a command only when told to
  await f.handle({ accept: true });
  await queued(1); // the first pass
  const change = f.run('dia_cdp', { method, params: { media } });
  await queued(2);
  page.queue.shift()(); await f.settle(); // the first pass is answered, the caller's command is not
  page.busy = false; for (const run of page.queue.splice(0)) run();
  assert.equal((await change).isError, false); await f.settle();
  await f.run('dia_evaluate', { expression: 'next' }); await f.settle();
  const ran = page.done.filter(call => call.method === method).map(call => call.params.media);
  assert.deepEqual(ran.slice(0, 2), ['print', media]);
  if (media) assert.ok(ran.length > 2, 'the new value is restored after a later detach');
  assert.ok(ran.slice(2).every(value => value === media && media), JSON.stringify(ran));
});

for (const [name, media] of [['clear', ''], ['change', 'screen']]) test(`a ${name} that a dialog interrupts after it was sent is not undone when the dialog ends`, async t => {
  const f = fixture(t), method = 'Emulation.setEmulatedMedia', { page } = f;
  await f.run('dia_cdp', { method, params: { media: 'print' } });
  await f.run('dia_evaluate', { expression: 'first' }); await f.settle();
  page.busy = true; page.done.length = 0;
  const sent = f.run('dia_cdp', { method, params: { media } });
  for (let i = 0; i < 200 && !page.queue.length; i++) await f.settle(5); // the command is on its way
  void page.open('confirm', 'Sure?');
  assert.match((await sent).text, /already sent.*do not repeat it/s);
  page.busy = false; await f.handle({ accept: true }); await f.settle(50);
  await f.run('dia_evaluate', { expression: 'next' }); await f.settle();
  const ran = page.done.filter(call => call.method === method).map(call => call.params.media);
  assert.ok(media ? ran.length > 1 : ran.length === 1, JSON.stringify(ran));
  assert.ok(ran.every(value => value === media), JSON.stringify(ran));
});

test('a session that ends mid-drag during a dialog still ends the drag, while another keeps the tab watched', async t => {
  const f = fixture(t), first = { pid: process.pid, daemonStartedAt: 'x', sessionId: 'first' }, second = { ...first, sessionId: 'second' };
  const mouse = (type, more) => ownerContext.run(first, () => callTarget(f.target, 'Input.dispatchMouseEvent', { type, x: 5, y: 5, button: 'left', ...more }, 1000, { persistSession: true }));
  await mouse('mousePressed'); await mouse('mouseMoved', { x: 9 });
  await ownerContext.run(second, () => callTarget(f.target, 'Runtime.evaluate', { expression: '1' }));
  void f.page.open('confirm', 'Sure?'); await f.settle();
  const left = releaseDownloadSubscriptions(first);
  assert.notEqual(openDialog(f.target.targetId), null, 'the second session still knows of the dialog');
  await left;
  assert.equal(f.count('Input.cancelDragging'), 1);
  assert.deepEqual(f.page.sent.filter(call => call.method === 'Input.dispatchDragEvent').map(call => [call.params.type, call.params.x, call.params.y]), [['dragCancel', 5, 5]]);
});

test('the late result is written even when a second dialog opens as the script ends', async t => {
  const f = fixture(t);
  f.page.onEvaluate = async () => { const yes = await f.page.open('confirm', 'one'); setTimeout(() => void f.page.open('alert', 'two'), 0); await f.settle(20); return `late ${yes}`; };
  assert.match((await f.run('dia_evaluate', { expression: 'two()' })).text, /globalThis\.__diaEval/);
  assert.equal((await f.handle({ accept: true })).isError, false); await f.settle(50);
  assert.equal(openDialog(f.target.targetId).message, 'two');
  const written = () => f.page.done.filter(call => call.params?.expression?.startsWith('(function settleResult')).map(call => call.params.expression);
  assert.deepEqual(written(), []);
  assert.equal((await f.handle({ accept: true })).isError, false); await f.settle();
  assert.equal(written().length, 1); assert.match(written()[0], /late true/);
});

test('a drag release that a dialog stopped is named as what was not sent, and repeating it ends the drag', async t => {
  const f = fixture(t), mouse = (type, x = 5) => f.run('dia_cdp', { method: 'Input.dispatchMouseEvent', params: { type, x, y: 5, button: 'left', clickCount: 1 } });
  const released = () => f.page.sent.filter(call => call.params?.type === 'mouseReleased').length;
  await mouse('mousePressed'); await mouse('mouseMoved', 9);
  // The check before the release's own steps passes, and the dialog opens during the first of them.
  f.page.onFlush = () => { f.page.onFlush = null; void f.page.open('confirm', 'Drop?'); };
  const { text } = await mouse('mouseReleased', 9);
  assert.match(text, /^modal_dialog: .*says "Drop\?".*CDP Input\.dispatchMouseEvent was not sent; repeat it after that/);
  assert.doesNotMatch(text, /setInterceptDrags/); assert.equal(released(), 0);
  await f.handle({ accept: true }); await f.settle();
  assert.equal((await mouse('mouseReleased', 9)).isError, false); assert.equal(released(), 1);
  assert.equal(f.count('Input.setInterceptDrags'), 2, 'the repeated release is guarded, and the guard is down again');
});
