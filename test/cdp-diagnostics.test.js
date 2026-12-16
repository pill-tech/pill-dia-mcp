import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once, EventEmitter } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diagnoseCdpFailure, probeCdpPort } from '../src/cdp-diagnostics.js';
import { createScreenLockReader } from '../src/screen-lock.js';
import { readScriptActivity } from '../src/osascript-inflight.js';
import { errorTag, errorProps, logContext, safeLine, emit, instrumentTools } from '../src/toollog.js';
import { sweepFailureMetadata } from '../src/sweep-metadata.js';
import { fetchJson, openSocket, socketTransport, isStaleCdpError, cdpCall } from '../src/cdp.js';
import { inventoryCall } from '../src/inventory-context.js';

// Node timers can fire about 1 ms early against performance.now().
const TIMER_SLACK_MS = 5;

function capture(fn) {
  const lines = [];
  return logContext.run({ write: row => lines.push(safeLine(row)), callId: '123', tool: 'dia_profiles' }, async () => ({ value: await fn(), lines }));
}
async function listener(t) {
  const sockets = new Set(), server = createServer(socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

for (const [message, code, failure, probeCount] of [
  ['Timed out opening Dia CDP WebSocket after 10ms', null, 'timeout', 1],
  ['fetch failed', 'ECONNREFUSED', 'refused', 0],
  ['Unable to open socket', 'ECONNRESET', 'reset', 0],
  ['Unable to open socket: socket closed before open', null, 'closed_before_open', 0],
  ['Target X has no WebSocket debugger URL', null, 'no_ws_url', 0],
  ['invalid response', null, 'other', 0]
]) test(`CDP failure ${failure} probes only timeouts and preserves the prefix`, async () => {
  let calls = 0;
  const error = await diagnoseCdpFailure(new Error(message, { cause: { code } }), 'ws_open', 'http://127.0.0.1:9222', 10,
    { probe: async () => { calls++; return true; }, activity: () => ({ appleScriptInFlightMachine: 2, appleScriptStallActive: true }), locked: () => true });
  assert.equal(error.cdpStep, 'ws_open'); assert.equal(error.cdpFailure, failure); assert.equal(calls, probeCount);
  assert.ok(error.message.startsWith(message));
  assert.equal(errorTag(error), failure === 'timeout' ? 'cdp_timeout' : 'cdp_unreachable');
  assert.equal(sweepFailureMetadata(error, 'read_targets').failureClass, errorTag(error));
  if (probeCount) {
    assert.match(error.message, /Dia is running but busy .*10ms.*wait and retry, do not restart Dia/);
    assert.ok(isStaleCdpError(error)); assert.equal(error.screenLocked, true);
    assert.equal(error.appleScriptStallActive, true); assert.equal(error.appleScriptInFlightMachine, 2);
    await diagnoseCdpFailure(error, 'command', '', 10, { probe: () => { throw Error('duplicate probe'); } });
    assert.equal(calls, 1);
  } else assert.equal(error.portListening, undefined);
});

for (const listening of [false, null]) test(`timeout with portListening ${listening} stays unreachable`, async () => {
  const error = await diagnoseCdpFailure(Error('Timed out opening socket after 10ms'), 'ws_open', '', 10,
    { probe: async () => listening, activity: () => ({ appleScriptInFlightMachine: null, appleScriptStallActive: null }), locked: () => null });
  assert.equal(errorTag(error), 'cdp_unreachable'); assert.equal(error.portListening, listening);
  assert.doesNotMatch(error.message, /do not restart/);
});

test('version and target-list HTTP timeouts have observed steps and concurrent context', async t => {
  const endpoint = await listener(t);
  for (const [path, step] of [['/json/version', 'version_fetch'], ['/json/list', 'target_list']]) {
    const { value: error, lines } = await capture(() => fetchJson(`${endpoint}${path}`, {}, 100).catch(error => error));
    assert.equal(error.cdpStep, step); assert.equal(error.cdpFailure, 'timeout'); assert.equal(errorTag(error), 'cdp_timeout');
    assert.equal(error.portListening, true); assert.equal(typeof error.appleScriptInFlightMachine, 'number');
    assert.equal(typeof error.appleScriptStallActive, 'boolean'); assert.ok(Object.hasOwn(error, 'screenLocked'));
    assert.match(error.message, /^Timed out after 100ms fetching/);
    const row = lines.find(row => row.name === `cdp.${step}`);
    assert.equal(row.ok, false); assert.equal(row.props.cdpStep, step); assert.equal(row.error.tag, 'cdp_timeout');
    assert.ok(row.durationMs >= 100 - TIMER_SLACK_MS);
  }
});

test('WebSocket open timeout and refused socket retain their diagnosis through the logger', async t => {
  const endpoint = await listener(t);
  const { value: error, lines } = await capture(() => openSocket(endpoint.replace('http:', 'ws:'), 'Dia CDP WebSocket', 100).catch(error => error));
  assert.equal(error.cdpStep, 'ws_open'); assert.equal(error.cdpFailure, 'timeout'); assert.ok(isStaleCdpError(error));
  assert.equal(lines.find(row => row.name === 'cdp.connect').props.portListening, true);
  const refused = await openSocket('ws://127.0.0.1:1/', 'dead', 1000).catch(error => error);
  assert.equal(refused.cdpFailure, 'refused'); assert.equal(errorTag(refused), 'cdp_unreachable');
});

test('success paths perform no diagnostic TCP connection or lock read', async t => {
  const original = globalThis.fetch, create = socketTransport.create;
  t.after(() => { globalThis.fetch = original; socketTransport.create = create; });
  let fetches = 0;
  globalThis.fetch = async () => { fetches++; return { ok: true, text: async () => '{}' }; };
  assert.deepEqual(await fetchJson('http://invalid.test/json/version'), {}); assert.equal(fetches, 1);
  const socket = new EventEmitter(); socket.addEventListener = socket.on; socket.removeEventListener = socket.off;
  socketTransport.create = () => { queueMicrotask(() => socket.emit('open')); return socket; };
  const { lines } = await capture(() => openSocket('ws://invalid.test/', 'test'));
  assert.equal(lines[0].ok, true); assert.equal(lines[0].props.portListening, undefined); assert.equal(lines[0].props.screenLocked, undefined);
});

test('port probe answers for a listening endpoint and a refused port', async t => {
  assert.equal(await probeCdpPort(await listener(t)), true);
  assert.equal(await probeCdpPort('http://127.0.0.1:1'), false);
  assert.equal(await probeCdpPort('invalid'), null);
});

test('command timeout is diagnosed without replay and protocol errors keep their existing class', async t => {
  const endpoint = await listener(t), socket = new EventEmitter();
  socket.addEventListener = socket.on; socket.removeEventListener = socket.off; socket.readyState = 1; socket.url = endpoint;
  let sends = 0; socket.send = () => { sends++; };
  const error = await cdpCall(socket, 'Target.getTargets', {}, 50).catch(error => error);
  assert.equal(error.cdpStep, 'command'); assert.equal(errorTag(error), 'cdp_timeout'); assert.equal(sends, 1);
  socket.send = raw => queueMicrotask(() => socket.emit('message', { data: JSON.stringify({ id: JSON.parse(raw).id, error: { message: 'Browser modal dialog' } }) }));
  const modal = await cdpCall(socket, 'Target.getTargets').catch(error => error);
  assert.equal(modal.cdpFailure, 'other'); assert.equal(errorTag(modal), 'modal_dialog');
});

test('tool cancellation preserves its error and tears down the command socket before cleanup continues', async () => {
  const socket = new EventEmitter(), controller = new AbortController();
  socket.addEventListener = socket.on; socket.removeEventListener = socket.off; socket.readyState = 1;
  socket.url = 'ws://invalid.test/'; socket.send = () => {};
  socket.terminate = () => { socket.readyState = 3; socket.emit('close'); };
  const reason = Error('dia_window_create timed out after 1000ms');
  await inventoryCall.run({ signal: controller.signal }, async () => {
    const running = cdpCall(socket, 'Page.navigate', {}, 30000);
    controller.abort(reason);
    await assert.rejects(running, error => error === reason);
    assert.equal(socket.readyState, 3);
    assert.equal(reason.cdpStep, undefined); assert.equal(reason.portListening, undefined);
    assert.equal(errorTag(reason), 'deadline');
  });
});

test('lock reader never probes in the caller: it returns the last completed reading and refreshes in the background', () => {
  let at = 0, calls = 0, done;
  const deferred = [];
  const read = createScreenLockReader({ platform: 'darwin', now: () => at, defer: fn => { deferred.push(fn); fn(); }, execute: (_file, _args, options, callback) => {
    calls++; assert.equal(options.timeout, 2000); assert.equal(typeof callback, 'function');
    done = callback; return { unref() {} };
  } });
  // First call has no reading yet: it starts one probe and does not wait for it.
  assert.equal(read(), null); assert.equal(calls, 1);
  assert.equal(read(), null); assert.equal(calls, 1, 'one probe at a time');
  at = 10; done(null, '<key>IOConsoleLocked</key>\n<true/>');
  at = 4999; assert.equal(read(), true); assert.equal(calls, 1, 'fresh for 5 s');
  at = 5010; assert.equal(read(), true); assert.equal(calls, 2, 'stale starts a refresh but keeps the last value');
  done(Object.assign(Error('timed out'), { killed: true }), '');
  assert.equal(read(), null, 'a failed probe reads as unknown');
  at = 9000; read.warm(); assert.equal(calls, 2, 'warm skips a fresh reading');
  at = 10020; read.warm(); assert.equal(calls, 3);
  done(null, '<key>IOConsoleLocked</key>\n<false/>');
  assert.equal(read(), false);
  at = 10020 + 60_000; assert.equal(read(), null, 'older than 60 s is unknown'); assert.equal(calls, 4);
  assert.equal(deferred.length, calls, 'every probe is deferred');
  const threw = createScreenLockReader({ platform: 'darwin', defer: fn => fn(), execute: () => { throw Error('spawn failed'); } });
  assert.equal(threw(), null);
  assert.equal(createScreenLockReader({ platform: 'linux', execute: () => { throw Error('must not run'); } })(), null);
});

test('the default lock reader spawns nothing until the caller has returned', async () => {
  let calls = 0;
  const read = createScreenLockReader({ platform: 'darwin', execute: (_file, _args, _options, callback) => { calls++; callback(null, '<key>IOConsoleLocked</key><false/>'); return {}; } });
  assert.equal(read(), null); assert.equal(calls, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1); assert.equal(read(), false);
});

test('failure-only lock context reaches native failures, CDP failures and returned/thrown tool errors', async () => {
  const handlers = new Map(), lines = [];
  const tools = instrumentTools({ tool: (name, _d, _s, handler) => handlers.set(name, handler) }, { write: row => lines.push(safeLine(row)) });
  tools.tool('dia_profiles', '', {}, async () => ({ isError: true })); await handlers.get('dia_profiles')({});
  tools.tool('dia_profiles', '', {}, async () => { throw Error('failure'); }); await assert.rejects(handlers.get('dia_profiles')({}));
  await logContext.run({ write: row => lines.push(safeLine(row)) }, () => {
    emit('osascript', 'osascript.call', { ok: false, props: { errorClass: 'apple_event_timeout' } });
    emit('cdp', 'cdp.command', { ok: false, props: { cdpFailure: 'timeout' } });
    emit('mcp', 'tool.call', { ok: true });
  });
  assert.ok(lines.filter(row => !row.ok).every(row => Object.hasOwn(row.props, 'screenLocked')));
  assert.equal(lines.at(-1).props?.screenLocked, undefined);
  const row = safeLine({ component: 'cdp', kind: 'error', name: 'cdp.connect', ok: false,
    props: { ...errorProps({ cdpStep: 'ws_open', cdpFailure: 'timeout', portListening: true, appleScriptInFlightMachine: 0, appleScriptStallActive: false, screenLocked: null }), secret: 'SECRET' }, error: { tag: 'cdp_timeout' } });
  assert.equal(row.props.appleScriptInFlightMachine, 0); assert.equal(row.props.screenLocked, null); assert.doesNotMatch(JSON.stringify(row), /SECRET/);
});

test('stall snapshot shares the dispatch markers, excludes dead/expired, and uses a strict 5s threshold', t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-activity-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = (pid, age) => { const file = join(dir, `${pid}-1`); fs.writeFileSync(file, ''); fs.utimesSync(file, (100000 - age) / 1000, (100000 - age) / 1000); };
  marker(1, 5000); marker(2, 60001); marker(3, 10000);
  const read = () => readScriptActivity({ dir, at: 100000, alive: pid => pid !== 3 });
  assert.deepEqual(read(), { appleScriptInFlightMachine: 1, appleScriptStallActive: false });
  marker(4, 5001); assert.deepEqual(read(), { appleScriptInFlightMachine: 2, appleScriptStallActive: true });
  assert.deepEqual(readScriptActivity({ dir: join(dir, 'missing') }), { appleScriptInFlightMachine: 0, appleScriptStallActive: false });
  fs.writeFileSync(join(dir, 'bad'), ''); assert.deepEqual(readScriptActivity({ dir: join(dir, 'bad') }), { appleScriptInFlightMachine: null, appleScriptStallActive: null });
});
