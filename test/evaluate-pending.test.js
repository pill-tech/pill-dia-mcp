import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Session } from 'node:inspector';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.DIA_CDP_CALL_TIMEOUT_MS = '25';
process.env.DIA_AUTO_HEAL = '0';
const { createBridge } = await import('../src/server.js');
const { callTarget, evaluateTarget, closeDownloadSubscriptions, socketTransport, isStaleCdpError } = await import('../src/cdp.js');
const { captureEvaluate, settledEvaluateExpression } = await import('../src/evaluate-result.js');
const { logContext, safeLine, createToolLogger } = await import('../src/toollog.js');
const { inventoryCall } = await import('../src/inventory-context.js');
const { summarizeDay, rollupDay } = await import('../src/log-rollup.js');
const { formatReport } = await import('../src/log-report.js');
const target = { targetId: 'ABCDEF', type: 'page', url: 'https://example.test/', webSocketDebuggerUrl: 'ws://example.test/page' };
function fixture(t, { probe = 'answered', missing = false, frozen = false, type = 'page', execute = false } = {}) {
  const sent = [], rows = [], sockets = [], page = vm.createContext({ TextEncoder });
  let firstEvaluate, originalSocket, persisted, originalClosed, dispatched;
  const persistence = new Promise(resolve => persisted = resolve);
  const closure = new Promise(resolve => originalClosed = resolve);
  const dispatch = new Promise(resolve => dispatched = resolve);
  class Socket extends EventTarget {
    readyState = 0;
    constructor(url) {
      super(); this.url = url; sockets.push(this);
      queueMicrotask(() => {
        if (probe === 'unreachable' && sockets.length >= 3) { this.dispatchEvent(new Event('error')); return; }
        this.readyState = 1; this.dispatchEvent(new Event('open'));
      });
    }
    send(text) {
      const command = JSON.parse(text); sent.push({ ...command, socket: this });
      const { id, method, params } = command;
      const respond = result => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) }));
      if (method === 'Runtime.never') return;
      if (method === 'Runtime.evaluate') {
        if (params.expression?.startsWith('(function settleResult')) {
          const value = vm.runInContext(params.expression, page);
          queueMicrotask(() => { respond({ result: { value } }); persisted(); });
          return;
        }
        if (params.expression !== '1') {
          firstEvaluate = command; originalSocket = this;
          if (execute) vm.runInContext(params.expression, page);
          dispatched();
          return;
        }
        assert.equal(params.expression, '1'); assert.equal(params.awaitPromise, false); assert.equal(params.returnByValue, true);
        if (probe === 'timeout') return;
        // A stale original reply with a convincing result must be ignored.
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: firstEvaluate.id, result: { result: { value: 999 } } }) }));
        queueMicrotask(() => respond({ result: { value: 1 } }));
      } else queueMicrotask(() => respond(method === 'Page.getNavigationHistory' ? { currentIndex: 0, entries: [{ id: 1, url: target.url }] } : {}));
    }
    terminate() { this.readyState = 3; this.dispatchEvent(new Event('close')); if (this === originalSocket) originalClosed(); }
  }
  t.mock.method(socketTransport, 'create', url => new Socket(url));
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(missing ? [] : [{ ...target, id: target.targetId }])));
  t.after(closeDownloadSubscriptions);
  const run = fn => logContext.run({ callId: 'abcdef-1234', write: row => rows.push(safeLine(row)), tool: 'dia_evaluate' }, () => inventoryCall.run({ frozenWakeFailures: frozen ? new Map([[target.targetId, 3600000]]) : new Map() }, fn));
  const reply = response => originalSocket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: firstEvaluate.id, ...response }) }));
  return { sent, rows, sockets, page, run, dispatch, persistence, closure, complete: result => reply({ result }), fail: () => reply({ error: { message: 'Internal error' } }), target: { ...target, type } };
}

test('pending evaluate probes a fresh socket once, retains late value and never retries', async t => {
  const f = fixture(t, { execute: true });
  let failure;
  await f.run(() => assert.rejects(evaluateTarget(f.target, 'new Promise(resolve => { globalThis.finish = resolve })'), error => { failure = error; return error.tag === 'evaluate_pending'; }));
  assert.match(failure.message, /promise did not settle.*already dispatched.*may have reached the server.*before you retry/s);
  assert.match(failure.message, /globalThis\.__diaEval\?\.\["abcdef-1234"\]/);
  assert.equal(failure.scriptDispatched, true); assert.equal(failure.livenessProbe.outcome, 'answered'); assert.equal(isStaleCdpError(failure), false);
  const calls = f.sent.filter(row => row.method === 'Runtime.evaluate');
  assert.equal(calls.length, 2); assert.notEqual(calls[0].socket, calls[1].socket); assert.notEqual(calls[0].id, calls[1].id);
  assert.equal(vm.runInContext('globalThis.__diaEval["abcdef-1234"].state', f.page), 'pending');
  vm.runInContext('finish("late")', f.page); await Promise.resolve();
  f.complete({ result: { type: 'string', value: 'late' } }); await f.persistence;
  await f.closure;
  assert.equal(vm.runInContext('globalThis.__diaEval["abcdef-1234"].value', f.page), 'late');
  const row = f.rows.find(row => row.name === 'cdp.command');
  assert.equal(row.error.tag, 'evaluate_pending'); assert.equal(row.props.scriptDispatched, true); assert.equal(row.props.livenessProbe.outcome, 'answered');
  assert.equal(f.sockets.filter(socket => socket.readyState !== 3).length, 1);
});

test('probe timeout retains renderer_unresponsive and dispatched warning', async t => {
  const f = fixture(t, { probe: 'timeout' });
  await f.run(() => assert.rejects(evaluateTarget(f.target, 'new Promise(() => {})'), error => {
    assert.equal(error.tag, 'renderer_unresponsive'); assert.equal(error.livenessProbe.outcome, 'timeout');
    assert.match(error.message, /already dispatched.*side effects may have happened.*globalThis\.__diaEval/s);
    assert.ok(error.livenessProbe.ms < 2400); return true;
  }));
});

test('retained native replies expire and close without a late response', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = f.run(() => assert.rejects(evaluateTarget(f.target, 'new Promise(() => {})'), error => error.tag === 'evaluate_pending'));
  await f.dispatch; t.mock.timers.tick(26); await running;
  t.mock.timers.tick(10 * 60_000); await f.closure;
  assert.equal(f.sockets.filter(socket => socket.readyState !== 3).length, 1);
});

test('retention keeps at most 20 command sockets and shutdown closes them all', async t => {
  const f = fixture(t);
  for (let i = 0; i < 21; i++) await f.run(() => assert.rejects(evaluateTarget(f.target, 'new Promise(() => {})'), error => error.tag === 'evaluate_pending'));
  assert.equal(f.sockets.filter(socket => socket.readyState !== 3).length, 21); // 20 commands + observer
  closeDownloadSubscriptions(); assert.ok(f.sockets.every(socket => socket.readyState === 3));
});
for (const mode of ['missing', 'frozen', 'unreachable', 'non-page', 'non-evaluate']) test(`timeout classification preserves ${mode}`, async t => {
  const f = fixture(t, { missing: mode === 'missing', frozen: mode === 'frozen', probe: mode === 'unreachable' ? 'unreachable' : 'answered', type: mode === 'non-page' ? 'worker' : 'page' });
  const tag = { missing: 'tab_not_found', frozen: 'frozen_wake_failed', unreachable: 'cdp_unreachable', 'non-page': 'renderer_unresponsive', 'non-evaluate': 'renderer_unresponsive' }[mode];
  await f.run(() => assert.rejects(callTarget(f.target, mode === 'non-evaluate' ? 'Runtime.never' : 'Runtime.evaluate', {}, 25), error => {
    assert.equal(error.tag, tag); assert.equal(error.livenessProbe.outcome, mode === 'unreachable' ? 'unreachable' : 'skipped'); return true;
  }));
  assert.equal(f.sent.filter(row => row.params?.expression === '1').length, 0);
});

test('server retry gating logs pending once and does not resend the original evaluate', async t => {
  const f = fixture(t), handlers = new Map();
  createBridge({ server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, logger: row => f.rows.push(safeLine(row)),
    windows: { readRegistry: () => [] }, tabs: { tabBindings: new Map() },
    readInventory: async () => ({ inventory: [{ id: 'window', profiles: [{ name: 'Alpha', tabs: [{ id: 'tab', url: target.url }] }] }] }), cdp: { getBrowserTargets: async () => [target] }
  });
  const reply = await handlers.get('dia_evaluate')({ profileName: 'Alpha', tabId: 'tab', expression: 'new Promise(() => {})', awaitPromise: true, returnByValue: true });
  assert.equal(reply.isError, true); assert.match(reply.content[0].text, /evaluate_pending/);
  const row = f.rows.find(row => row.name === 'tool.call');
  assert.equal(row.error.tag, 'evaluate_pending'); assert.equal(row.props.scriptDispatched, true); assert.equal(row.props.livenessProbe.outcome, 'answered');
  assert.equal(f.sent.filter(row => row.method === 'Runtime.evaluate' && row.params.expression !== '1').length, 1);
});

for (const expression of ['42', '({a: 1})', 'Promise.resolve({a: 1})', 'this', '(() => { throw new Error("boom") })()', 'Promise.reject("rejected")', '({get then(){ throw new Error("should not run") }})']) {
  test(`wrapper preserves completion and error: ${expression}`, async () => {
    const page = vm.createContext({ TextEncoder });
    const run = source => { try { return { value: vm.runInContext(source, page) }; } catch (error) { return { error }; } };
    const before = run(expression), after = run(captureEvaluate(expression, 'test'));
    if (before.error) assert.equal(after.error.message, before.error.message);
    else if (expression === 'this') assert.equal(after.value, before.value);
    else if (!expression.includes('get then')) {
      const result = await Promise.allSettled([before.value, after.value]);
      assert.deepEqual(JSON.parse(JSON.stringify(result[1])), JSON.parse(JSON.stringify(result[0])));
    } else assert.equal(typeof after.value, 'object');
    // Only the native CDP reply settles the record; no page-side observer runs.
    await Promise.resolve(); assert.equal(vm.runInContext('__diaEval.test.state', page), 'pending');
  });
}

test('wrapper preserves remote object identity and returns the original promise', async () => {
  const page = vm.createContext({ TextEncoder });
  vm.runInContext('globalThis.object = {x: 1}; globalThis.promise = Promise.resolve(object)', page);
  assert.equal(vm.runInContext(captureEvaluate('object', 'object'), page), vm.runInContext('object', page));
  assert.equal(vm.runInContext(captureEvaluate('promise', 'promise'), page), vm.runInContext('promise', page));
  await Promise.resolve();
});

test('evaluateTarget preserves actual Runtime.evaluate values, exceptionDetails and remote handles', async t => {
  const session = new Session(); session.connect();
  const post = (method, params) => new Promise((resolve, reject) => session.post(method, params, (error, result) => error ? reject(error) : resolve(result)));
  const commands = [], saved = new Map();
  class Socket extends EventTarget {
    readyState = 1;
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    terminate() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    send(text) {
      const { id, method, params } = JSON.parse(text); commands.push({ method, params });
      const reply = method === 'Page.enable' ? Promise.resolve({}) : post(method, params);
      reply.then(result => {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) }));
        if (params.expression?.startsWith('(function settleResult')) for (const [key, resolve] of saved) if (params.expression.includes(JSON.stringify(key))) resolve();
      },
        error => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, error: { message: error.message } }) })));
    }
  }
  t.mock.method(socketTransport, 'create', () => new Socket());
  t.after(() => { closeDownloadSubscriptions(); session.disconnect(); for (const key of ['__dia75Object', '__diaEval', '__dia75Hooks', '__dia75Resolve']) delete globalThis[key]; });
  for (const expression of ['42', 'Promise.resolve({a:1})', '(() => { throw Error("boom") })()', 'Promise.reject(Error("reject"))', 'Promise.reject("primitive")', '(() => {throw null})()']) {
    const before = await post('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    const after = await evaluateTarget(target, expression, true, true);
    assert.equal(Boolean(after.exceptionDetails), Boolean(before.exceptionDetails));
    if (before.exceptionDetails) {
      assert.equal(after.exceptionDetails.text, before.exceptionDetails.text);
      assert.equal(after.exceptionDetails.exception?.description?.split('\n')[0], before.exceptionDetails.exception?.description?.split('\n')[0]);
    } else assert.deepEqual(after, before);
  }
  globalThis.__dia75Object = { marker: 1 };
  const remote = await evaluateTarget(target, 'globalThis.__dia75Object', true, false);
  assert.ok(remote.result.objectId); assert.equal(remote.result.value, undefined);
  const same = await post('Runtime.callFunctionOn', { objectId: remote.result.objectId, functionDeclaration: 'function(){return this === globalThis.__dia75Object}', returnByValue: true });
  assert.equal(same.result.value, true);
  // Both descriptor and enumeration traps are observable changes for handles.
  for (const trap of ['ownKeys', 'getOwnPropertyDescriptor', 'getPrototypeOf', 'get']) {
    globalThis.__dia75Hooks = 0;
    const expression = `new Proxy({}, {${trap}(){ globalThis.__dia75Hooks++; throw Error("trap") }})`;
    const before = await post('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: false });
    const nativeHooks = globalThis.__dia75Hooks; globalThis.__dia75Hooks = 0;
    const reply = await logContext.run({ callId: trap }, () => evaluateTarget(target, expression, true, false));
    assert.ok(reply.result.objectId); assert.equal(reply.exceptionDetails?.text, before.exceptionDetails?.text);
    assert.equal(globalThis.__dia75Hooks, nativeHooks, trap);
    if (!before.exceptionDetails) assert.equal(globalThis.__diaEval[trap].captureUnavailable, 'remote_object');
  }
  for (const index of ['1000000000', '4294967294']) {
    const reply = await logContext.run({ callId: index }, () => evaluateTarget(target, `Object.assign([], {${index}:1})`, true, false));
    assert.ok(reply.result.objectId); assert.equal(reply.exceptionDetails, undefined);
    assert.equal(globalThis.__diaEval[index].captureUnavailable, 'remote_object');
  }
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify([{ ...target, id: target.targetId }])));
  for (const hook of ['constructor', 'species']) {
    let resolveSaved;
    const persisted = new Promise(resolve => resolveSaved = resolve); saved.set(hook, resolveSaved);
    const setup = hook === 'constructor'
      ? 'Object.defineProperty(p,"constructor",{get(){globalThis.__dia75Hooks++;throw Error("constructor hook")}})'
      : 'Object.defineProperty(p,"constructor",{value:{get [Symbol.species](){globalThis.__dia75Hooks++;throw Error("species hook")}}})';
    const expression = `(() => { const p=new Promise(resolve => {globalThis.__dia75Resolve=resolve}); ${setup}; return p })()`;
    // Older V8 inspectors themselves invoke these hooks and fail. Compare with
    // that runtime's native behavior rather than adding another page observer.
    globalThis.__dia75Hooks = 0;
    const native = post('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: false }).then(result => ({ result }), error => ({ error }));
    globalThis.__dia75Resolve('native late');
    const baseline = await native, nativeHooks = globalThis.__dia75Hooks;
    globalThis.__dia75Hooks = 0;
    if (baseline.error) {
      await logContext.run({ callId: hook }, () => assert.rejects(evaluateTarget(target, expression, true, false), error => error.message === `CDP Runtime.evaluate: ${baseline.error.message}`));
      assert.equal(globalThis.__dia75Hooks, nativeHooks);
      assert.equal(globalThis.__diaEval[hook].state, 'pending');
      assert.equal(globalThis.__diaEval[hook].captureUnavailable, 'native_reply_unavailable');
      assert.equal(globalThis.__diaEval[hook].settledAt, undefined);
      globalThis.__dia75Resolve('late');
      continue;
    }
    await logContext.run({ callId: hook }, () => assert.rejects(evaluateTarget(target, expression, true, false), error => error.tag === 'evaluate_pending'));
    assert.equal(globalThis.__dia75Hooks, 0); assert.equal(globalThis.__diaEval[hook].state, 'pending');
    globalThis.__dia75Resolve('late'); await persisted;
    assert.equal(globalThis.__dia75Hooks, 0); assert.equal(globalThis.__diaEval[hook].state, 'fulfilled'); assert.equal(globalThis.__diaEval[hook].value, 'late');
  }
  await evaluateTarget(target, '42', false, false);
  const last = commands.at(-1).params;
  assert.equal(last.expression, '42'); assert.equal(last.awaitPromise, false); assert.equal(last.returnByValue, false);
});

for (const hook of ['constructor', 'species']) test(`late recording adds no ${hook} hook to a pending promise`, async t => {
  const f = fixture(t, { execute: true });
  const setup = hook === 'constructor'
    ? 'Object.defineProperty(p,"constructor",{get(){throw Error("constructor hook")}})'
    : 'Object.defineProperty(p,"constructor",{value:{get [Symbol.species](){throw Error("species hook")}}})';
  const expression = `(() => {const p=new Promise(resolve=>globalThis.finish=resolve); ${setup}; return p})()`;
  await f.run(() => assert.rejects(evaluateTarget(f.target, expression), error => error.tag === 'evaluate_pending'));
  assert.equal(vm.runInContext('__diaEval["abcdef-1234"].state', f.page), 'pending');
  vm.runInContext('finish("late")', f.page);
  f.complete({ result: { type: 'string', value: 'late' } }); await f.persistence; await f.closure;
  assert.equal(vm.runInContext('__diaEval["abcdef-1234"].value', f.page), 'late');
});

test('a late native protocol error reports capture unavailable without inventing a settlement', async t => {
  const f = fixture(t, { execute: true });
  await f.run(() => assert.rejects(evaluateTarget(f.target, 'new Promise(() => {})'), error => error.tag === 'evaluate_pending'));
  f.fail(); await f.persistence; await f.closure;
  assert.equal(vm.runInContext('__diaEval["abcdef-1234"].state', f.page), 'pending');
  assert.equal(vm.runInContext('__diaEval["abcdef-1234"].captureUnavailable', f.page), 'native_reply_unavailable');
  assert.equal(vm.runInContext('__diaEval["abcdef-1234"].settledAt', f.page), undefined);
});

test('a Proxy trap that would loop forever is never run by the page wrapper', () => {
  const page = vm.createContext({});
  for (const trap of ['ownKeys', 'getOwnPropertyDescriptor', 'getPrototypeOf', 'get']) {
    vm.runInContext(captureEvaluate(`new Proxy({}, {${trap}(){while(true){}}})`, trap), page, { timeout: 1000 });
    assert.equal(vm.runInContext(`__diaEval[${JSON.stringify(trap)}].state`, page), 'pending');
  }
});

test('snapshot bounds sparse and dense native CDP JSON arrays before serialization', () => {
  const page = vm.createContext({});
  for (const value of [Object.assign([], { 1000000000: 1 }), Array(1000000).fill(1), [Object.assign([], { 4294967294: 1 })]]) {
    vm.runInContext(captureEvaluate('null', 'sparse'), page);
    const expression = settledEvaluateExpression('sparse', { result: { type: 'object', value } });
    assert.ok(Buffer.byteLength(expression) < 65536);
    vm.runInContext(expression, page, { timeout: 1000 });
    assert.ok(vm.runInContext('__diaEval.sparse.value.length', page) <= 1001);
  }
});

test('native JSON property names survive recording as data', () => {
  const page = vm.createContext({});
  vm.runInContext(captureEvaluate('null', 'json'), page);
  const value = JSON.parse('{"__proto__":{"label":"data"}}');
  vm.runInContext(settledEvaluateExpression('json', { result: { type: 'object', value } }), page);
  assert.equal(vm.runInContext('Object.hasOwn(__diaEval.json.value, "__proto__")', page), true);
});

test('top-level scripts and direct eval stay unchanged, including ambiguous declarations', () => {
  for (const expression of ['let x = 1; x', 'while(true){}', 'throw Error("boom")', '{a:1}', '/* comment */ function f() {}', 'async /*comment*/ function f() {}', 'class C {}', 'eval("var x=1")', '<!-- comment\nfunction f(){}', 'await Promise.resolve(1)', '1;']) assert.equal(captureEvaluate(expression, 'test'), null, expression);
});

test('tracking never shadows page bindings and tolerates a reserved result store', () => {
  const page = vm.createContext({ TextEncoder });
  vm.runInContext('let entry=1, entries=2, run=3, snapshot=4, settle=5, callId=6; Object.defineProperty(globalThis, "__diaEval", {value: Object.freeze({})})', page);
  assert.equal(vm.runInContext(captureEvaluate('entry+entries+run+snapshot+settle+callId', 'test'), page), 21);
});

test('remote objects are explicitly unavailable without inspecting page code', () => {
  const page = vm.createContext({ TextEncoder });
  vm.runInContext('globalThis.object={x:1n, y:undefined, get password(){throw Error("getter ran")}, toJSON(){throw Error("toJSON ran")}}; object.self=object', page);
  vm.runInContext(captureEvaluate('object', 'test'), page);
  vm.runInContext(settledEvaluateExpression('test', { result: { type: 'object', objectId: 'remote-handle' } }), page);
  assert.equal(vm.runInContext('__diaEval.test.captureUnavailable', page), 'remote_object');
});

test('late store keeps newest 20, caps values and errors, ignores evicted settlements', async () => {
  const page = vm.createContext({ TextEncoder });
  vm.runInContext(captureEvaluate('new Promise(resolve => globalThis.finish = resolve)', 'old'), page);
  for (let i = 0; i < 25; i++) {
    vm.runInContext(captureEvaluate('null', `call${i}`), page);
    vm.runInContext(settledEvaluateExpression(`call${i}`, { result: { type: 'string', value: '😀\u0000'.repeat(100000) } }), page);
  }
  vm.runInContext('finish("evicted")', page); await Promise.resolve();
  vm.runInContext(settledEvaluateExpression('old', { result: { type: 'string', value: 'evicted' } }), page);
  const entries = JSON.parse(vm.runInContext('JSON.stringify(__diaEval)', page));
  assert.equal(Object.keys(entries).length, 20); assert.equal(entries.old, undefined); assert.equal(entries.call4, undefined);
  for (const entry of Object.values(entries)) {
    assert.equal(entry.state, 'fulfilled'); assert.ok(entry.startedAt); assert.ok(entry.settledAt); assert.ok(Buffer.byteLength(JSON.stringify(entry.value)) <= 65536);
  }
  vm.runInContext(captureEvaluate('null', 'error'), page);
  vm.runInContext(settledEvaluateExpression('error', { exceptionDetails: { text: 'x'.repeat(100000) } }), page);
  assert.equal(vm.runInContext('__diaEval.error.state', page), 'rejected');
  assert.ok(Buffer.byteLength(vm.runInContext('JSON.stringify(__diaEval.error.error)', page)) <= 65536);
});

test('pending tag stays separate in persisted rollups and reports', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-pending-report-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = createToolLogger({ dir, now: () => new Date('2026-11-22T00:00:00Z') });
  for (const tag of ['evaluate_pending', 'renderer_unresponsive']) write({ component: 'mcp', name: 'tool.call', kind: 'error', ok: false, ids: { callId: 'abcdef', origin: 'live' }, props: { tool: 'dia_evaluate', cdpMethod: 'Runtime.evaluate', scriptDispatched: true, livenessProbe: { ok: true, ms: 5, outcome: 'answered', expression: 'SECRET' } }, error: { tag } });
  write.close();
  const report = await summarizeDay('2026-11-22', dir);
  assert.equal(report.invalid, 0); assert.equal(report.errorTags.length, 2);
  for (const row of report.errorDetails) assert.equal(row.errorClass, 'cdp:Runtime.evaluate');
  assert.match(formatReport(report), /evaluate_pending 1; renderer_unresponsive 1/);
  assert.doesNotMatch(fs.readFileSync(join(dir, '2026-11-22.ndjson'), 'utf8'), /SECRET/);
  await rollupDay('2026-11-22', dir, { now: new Date('2026-11-23T00:00:00Z') });
  assert.match(fs.readFileSync(join(dir, 'rollup-2026-11-22.json'), 'utf8'), /evaluate_pending/);
});
