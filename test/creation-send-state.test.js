import { test } from "node:test";
import assert from "node:assert/strict";

// All endpoints and sockets below are in-memory fakes. Never auto-heal real Dia.
process.env.DIA_AUTO_HEAL = "0";
const { CdpCommandNotSentError, cdpCall, createWindowTarget, socketTransport } = await import("../src/cdp.js");

const failure = message => Object.assign(new Error(message), { code: "ECONNREFUSED" });
const cases = [
  ["discovery refusal", true, 0],
  ["discovery timeout", true, 0],
  ["missing websocket URL", true, 0],
  ["socket constructor fails", true, 0],
  ["socket open fails", true, 0],
  ["socket closes before open", true, 0],
  ["socket open timeout", true, 0],
  ["socket closed before send", true, 0],
  ["send throws ECONNREFUSED", false, 1],
  ["socket drops after send", false, 1],
  ["socket error after send", false, 1],
  ["response timeout", false, 1],
  ["protocol rejection", false, 1]
];

for (const [stage, notSent, sends] of cases) test(`createWindowTarget send evidence: ${stage}`, async t => {
  let attempted = 0, socketClosed = 0;
  let reached;
  const waiting = new Promise(resolve => reached = resolve);
  t.mock.method(globalThis, "fetch", async () => {
    if (stage === "discovery refusal") throw failure("fetch failed: ECONNREFUSED");
    if (stage === "discovery timeout") throw Object.assign(new Error("Timed out fetching version"), { name: "TimeoutError" });
    return new Response(JSON.stringify(stage === "missing websocket URL" ? {} : { webSocketDebuggerUrl: "ws://fake.test/" }));
  });
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    constructor() {
      super();
      if (stage === "socket constructor fails") throw new Error("Invalid websocket URL");
      queueMicrotask(() => {
        if (stage === "socket open timeout") { reached(); return; }
        if (stage === "socket open fails") {
          this.dispatchEvent(Object.assign(new Event("error"), { error: failure("ECONNREFUSED") })); return;
        }
        if (stage === "socket closes before open") { this.dispatchEvent(new Event("close")); return; }
        this.readyState = stage === "socket closed before send" ? 3 : 1;
        this.dispatchEvent(new Event("open"));
      });
    }
    send(message) {
      attempted++;
      if (stage === "send throws ECONNREFUSED") throw failure("ECONNREFUSED while sending");
      if (stage === "response timeout") { reached(); return; }
      queueMicrotask(() => {
        if (stage === "socket drops after send") this.dispatchEvent(new Event("close"));
        else if (stage === "socket error after send") this.dispatchEvent(Object.assign(new Event("error"), { error: failure("ECONNREFUSED") }));
        else this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id: JSON.parse(message).id, error: { message: "create rejected" } }) }));
      });
    }
    close() { socketClosed++; }
    terminate() { this.readyState = 3; this.close(); this.dispatchEvent(new Event("close")); }
  }
  t.mock.method(socketTransport, "create", () => new FakeSocket());
  if (stage.endsWith("timeout") && stage !== "discovery timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = createWindowTarget("about:blank#dia-agent-window-test").catch(error => error);
  if (stage === "socket open timeout" || stage === "response timeout") {
    await waiting; t.mock.timers.tick(100_000);
  }
  const error = await result;
  assert.ok(error instanceof Error);
  assert.equal(error instanceof CdpCommandNotSentError, notSent, error.message);
  assert.equal(attempted, sends);
  if (notSent) assert.match(error.message, /Target.createTarget was not sent/);
  if (!stage.startsWith("discovery") && !["missing websocket URL", "socket constructor fails"].includes(stage)) assert.equal(socketClosed, stage === "socket closed before send" ? 0 : 1);
});

test("cdpCall reports serialization failure as not sent without attempting send", async () => {
  const socket = new EventTarget(); socket.readyState = WebSocket.OPEN;
  socket.send = () => assert.fail("serialization failed before send");
  const params = {}; params.circular = params;
  await assert.rejects(cdpCall(socket, "Target.createTarget", params), CdpCommandNotSentError);
});

test('window target observer records a short-lived replacement and closes its subscription', async t => {
  const { observeWindowTargets } = await import('../src/cdp.js');
  let socket;
  class Socket extends EventTarget {
    readyState = 1;
    constructor() { super(); socket = this; queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    event(method, params) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ method, params }) })); }
    send(text) {
      const { method, id } = JSON.parse(text);
      assert.equal(method, 'Target.setDiscoverTargets');
      queueMicrotask(() => {
        this.event('Target.targetCreated', { targetInfo: { targetId: 'owner', url: 'https://owner.test/' } });
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result: {} }) }));
      });
    }
    terminate() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, text: async () => JSON.stringify({ webSocketDebuggerUrl: 'ws://mock/devtools/browser/observe' }) }));
  t.mock.method(socketTransport, 'create', () => new Socket());
  const trace = await observeWindowTargets({ beforeTargetIds: ['owner'] });
  socket.event('Target.targetCreated', { targetInfo: { targetId: 'seed', url: 'about:blank', browserContextId: 'ctx', openerId: 'owner', type: 'page' } });
  socket.event('Target.targetDestroyed', { targetId: 'seed' });
  assert.deepEqual(trace.events.map(row => row.event), ['created', 'destroyed']);
  assert.equal(trace.events[1].browserContextId, 'ctx');
  assert.equal(trace.events[1].openerId, 'owner');
  trace.stop();
  assert.equal(socket.readyState, 3);
  socket.event('Target.targetCreated', { targetInfo: { targetId: 'late' } });
  assert.equal(trace.events.length, 2);
});
