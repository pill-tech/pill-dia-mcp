import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import { createBridge } from "../src/server.js";
import { runOsascript } from "../src/dia.js";
import { callTarget, closeDownloadSubscriptions, socketTransport } from "../src/cdp.js";
import { trackCreation } from "../src/creation.js";
import { inventoryCall } from "../src/inventory-context.js";
import { safeLine } from "../src/toollog.js";

const timeoutMs = 40;
const never = () => new Promise(() => {});
const inventory = [{ id: "100", profiles: [{ name: "Alpha", index: 1,
  tabs: [{ id: "101", url: "https://example.com/?private=SECRET_URL" }] }] }];
const target = { type: "page", targetId: "abc", browserContextId: "def",
  url: inventory[0].profiles[0].tabs[0].url, webSocketDebuggerUrl: "ws://fake.test/" };

function fixture({ focus = never, evaluate, read = async () => ({ inventory }) } = {}) {
  const handlers = new Map(), lines = [];
  createBridge({ toolTimeoutMs: timeoutMs, logger: value => lines.push(safeLine(value)),
    server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    readInventory: read, windows: { readRegistry: () => [] },
    tabs: { tabBindings: new Map() }, dia: { focusDiaTab: focus },
    cdp: { getBrowserTargets: async () => [target], ...(evaluate ? { evaluateTarget: evaluate } : {}) }
  });
  return { lines, run: (tool, args = {}) => handlers.get(tool)(tool === "dia_tab_focus"
    ? { tabId: "101" } : { profileName: "Alpha", tabId: "101", expression: "SECRET_SCRIPT", awaitPromise: true, returnByValue: true, ...args }) };
}

async function deadline(f, tool, args) {
  const started = performance.now();
  const result = await f.run(tool, args);
  const elapsed = performance.now() - started;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, new RegExp(`${tool} timed out after ${timeoutMs}ms`));
  assert.ok(elapsed >= timeoutMs - 5 && elapsed < timeoutMs + 500, `tool took ${elapsed}ms`);
  const call = f.lines.filter(line => line.name === "tool.call").at(-1);
  assert.equal(call.props.tool, tool);
  assert.equal(call.ok, false);
  assert.equal(call.error.tag, "deadline");
  assert.equal(call.props.deadlineHit, true);
  assert.doesNotMatch(JSON.stringify(f.lines), /SECRET|private=/);
  return call;
}

function sockets(t, mode) {
  const instances = [];
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    requests = [];
    constructor() {
      super(); instances.push(this);
      if (mode === "open") this.readyState = 0;
      else queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3; this.dispatchEvent(new Event("close"));
    }
    terminate() { this.close(); }
    send(text) {
      const request = JSON.parse(text); this.requests.push(request);
      if ((request.method === "Page.enable" && mode !== "observer") || request.method === "Runtime.enable") {
        queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", {
          data: JSON.stringify({ id: request.id, result: {} })
        })));
      }
      // Runtime.evaluate has no reply, just like an awaited page promise that
      // never settles. No real browser or CDP endpoint is involved.
    }
  }
  t.mock.method(socketTransport, "create", () => new Socket());
  t.after(() => { closeDownloadSubscriptions(); for (const socket of instances) socket.close(); });
  return instances;
}

test("dia_tab_focus bounds a never-resolving focus step and logs its deadline", { timeout: 2000 }, async () => {
  await deadline(fixture(), "dia_tab_focus");
});

test("dia_evaluate bounds an injected never-answering CDP implementation", { timeout: 2000 }, async () => {
  await deadline(fixture({ evaluate: never }), "dia_evaluate");
});

test("focus then evaluate each receives its own deadline", { timeout: 2000 }, async () => {
  const f = fixture({ evaluate: never });
  await deadline(f, "dia_tab_focus");
  await deadline(f, "dia_evaluate");
  const calls = f.lines.filter(line => line.name === "tool.call");
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].ids.callId, calls[1].ids.callId);
});

for (const awaitPromise of [false, true]) test(`dia_evaluate closes silent Runtime.evaluate sockets (awaitPromise=${awaitPromise})`, { timeout: 2000 }, async t => {
  const instances = sockets(t, "evaluate");
  const call = await deadline(fixture(), "dia_evaluate", { awaitPromise, expression: awaitPromise ? "new Promise(() => {})" : "42" });
  assert.ok(call.props.phaseMs.scriptRun > 0);
  assert.ok(call.props.phaseMs.cdpAttach > 0);
  assert.equal(call.props.awaitPromise, awaitPromise);
  assert.equal(call.props.resultBytes, undefined);
  assert.ok(Object.values(call.props.phaseMs).reduce((a, b) => a + b) <= call.durationMs + .001);
  const requests = instances.flatMap(socket => socket.requests).filter(request => request.method === "Runtime.evaluate");
  assert.equal(requests.length, 1, "a command that may have run must never be retried");
  assert.equal(requests[0].params.awaitPromise, awaitPromise);
  assert.ok(instances.length >= 2);
  for (const socket of instances) {
    assert.equal(socket.readyState, 3, "deadline must close command and newly opened observer sockets");
    for (const event of ["message", "close", "error", "open"]) assert.equal(getEventListeners(socket, event).length, 0, `${event} listener leaked`);
  }
});

for (const mode of ["open", "observer"]) test(`dia_evaluate closes a stuck ${mode} socket without sending the script`, { timeout: 2000 }, async t => {
  const instances = sockets(t, mode);
  const call = await deadline(fixture(), "dia_evaluate");
  assert.ok(call.props.phaseMs.cdpAttach > 0);
  assert.equal(call.props.phaseMs.scriptRun, 0);
  assert.equal(call.props.resultBytes, undefined);
  assert.ok(instances.length > 0);
  assert.equal(instances.flatMap(socket => socket.requests).filter(request => request.method === "Runtime.evaluate").length, 0);
  assert.ok(instances.every(socket => socket.readyState === 3));
  for (const socket of instances) for (const event of ["message", "close", "error", "open"]) assert.equal(getEventListeners(socket, event).length, 0);
});

for (const replace of [false, true]) test(`timed-out evaluate ${replace ? "closes its replacement" : "keeps the existing"} download observer`, { timeout: 2000 }, async t => {
  const instances = sockets(t, "evaluate");
  await callTarget({ ...target, webSocketDebuggerUrl: replace ? "ws://old.test/" : target.webSocketDebuggerUrl }, "Runtime.enable");
  const observer = instances.find(socket => socket.readyState === 1);
  assert.ok(observer);
  await deadline(fixture(), "dia_evaluate");
  assert.equal(observer.readyState, replace ? 3 : 1);
  assert.ok(instances.filter(socket => socket !== observer).every(socket => socket.readyState === 3));
});

test("dia_tab_focus aborts a wedged osascript before its longer subprocess timeout", { timeout: 2000 }, async () => {
  const stderr = new PassThrough();
  let signal, killSignal;
  const f = fixture({ focus: () => runOsascript([], 1024, 60_000, "focus tab", (_file, _args, options) => {
    signal = options.signal; killSignal = options.killSignal;
    const running = never(); running.child = { stderr };
    return running;
  }) });
  await deadline(f, "dia_tab_focus");
  assert.equal(signal.aborted, true, "the child must receive cancellation at the tool deadline");
  assert.equal(killSignal, "SIGKILL");
  assert.equal(stderr.listenerCount("data"), 0);
  assert.equal(getEventListeners(signal, "abort").length, 0);
  assert.equal(f.lines.find(line => line.name === "osascript.call").error.tag, "deadline");
});

test("a late inventory read cannot focus a tab after the deadline", { timeout: 2000 }, async () => {
  let release, focused = 0;
  const read = new Promise(resolve => { release = resolve; });
  const f = fixture({ read: () => read, focus: async () => { focused++; } });
  await deadline(f, "dia_tab_focus");
  release({ inventory });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(focused, 0);
});

test("a stale-looking late CDP failure is never retried after the deadline", { timeout: 2000 }, async () => {
  let reject, attempts = 0, signal;
  const gate = new Promise((_resolve, fail) => { reject = fail; });
  const f = fixture({ evaluate: () => { attempts++; signal = inventoryCall.getStore()?.signal; return gate; } });
  await deadline(f, "dia_evaluate");
  reject(new Error("Unable to open target"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 1);
  assert.equal(signal.aborted, true);
});

for (const outcome of ["success", "failure"]) test(`a ${outcome} before the deadline releases osascript cancellation listeners`, { timeout: 2000 }, async () => {
  let signal;
  const f = fixture({ focus: () => runOsascript([], 1024, 60_000, "focus tab", async (_file, _args, options) => {
    signal = options.signal;
    if (outcome === "failure") throw new Error("fake failure");
    return { stdout: "{}", stderr: "" };
  }) });
  const result = await f.run("dia_tab_focus");
  assert.equal(Boolean(result.isError), outcome === "failure");
  assert.equal(signal.aborted, false);
  assert.equal(getEventListeners(signal, "abort").length, 0);
  assert.equal(f.lines.find(line => line.name === "tool.call").props.deadlineHit, false);
});

test("creation cleanup can use CDP after its originating tool was cancelled", { timeout: 2000 }, async t => {
  const instances = sockets(t, "evaluate");
  const controller = new AbortController();
  const call = { tool: "dia_tab_create", signal: controller.signal, creations: [], creationLog: () => {} };
  await inventoryCall.run(call, async () => {
    const creation = trackCreation(async () => ({}), { kind: "tab", identify: () => ({}), cleanup: () => callTarget(target, "Runtime.enable") });
    await creation.result;
    controller.abort(new Error("deadline"));
    await creation.close();
    assert.equal(creation.resource.status, "closed");
  });
  assert.equal(instances.flatMap(socket => socket.requests).filter(request => request.method === "Runtime.enable").length, 1);
});
