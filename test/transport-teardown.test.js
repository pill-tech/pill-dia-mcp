import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { createBridge } from "../src/server.js";
import { callTarget, closeDownloadSubscriptions, withDeadline } from "../src/cdp.js";

// A loopback CDP peer, not Dia: acknowledge setup and deliberately ignore close
// frames. Tests must observe actual TCP closure, not a mock readyState change.
async function peer(t, { handshake = true } = {}) {
  const sockets = new Set(), requests = [];
  let resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  let resolveEvaluated;
  const evaluated = new Promise(resolve => { resolveEvaluated = resolve; });
  const server = createServer();
  server.on("upgrade", (request, socket) => {
    sockets.add(socket);
    socket.on("end", () => socket.end());
    socket.on("error", () => {});
    socket.on("close", () => { sockets.delete(socket); if (!sockets.size) resolveClosed(); });
    if (!handshake) return;
    const accept = createHash("sha1").update(request.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let pending = Buffer.alloc(0);
    socket.on("data", data => {
      pending = Buffer.concat([pending, data]);
      while (pending.length >= 2) {
        const opcode = pending[0] & 15, masked = Boolean(pending[1] & 128);
        let size = pending[1] & 127, offset = 2;
        if (size === 126) { if (pending.length < 4) return; size = pending.readUInt16BE(2); offset = 4; }
        if (size === 127) { socket.destroy(); return; }
        const payloadOffset = offset + (masked ? 4 : 0);
        if (pending.length < payloadOffset + size) return;
        const payload = Buffer.from(pending.subarray(payloadOffset, payloadOffset + size));
        if (masked) for (let i = 0; i < size; i++) payload[i] ^= pending[offset + i % 4];
        pending = pending.subarray(payloadOffset + size);
        if (opcode !== 1) continue;
        const message = JSON.parse(payload.toString()); requests.push(message);
        if (message.method === "Runtime.evaluate") resolveEvaluated(message);
        if (["Page.enable", "Runtime.enable"].includes(message.method)) {
          const reply = Buffer.from(JSON.stringify({ id: message.id, result: {} }));
          socket.write(Buffer.concat([Buffer.from([129, reply.length]), reply]));
        }
      }
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { closeDownloadSubscriptions(); for (const socket of sockets) socket.destroy(); server.close(); await once(server, "close"); });
  return { sockets, requests, closed, evaluated, url: `ws://127.0.0.1:${server.address().port}/` };
}

for (const outcome of ["success", "command timeout"]) test(`${outcome} and observer shutdown tear down TCP without a close reply`, { timeout: 3000 }, async t => {
  const fake = await peer(t);
  const target = { targetId: "abc", webSocketDebuggerUrl: fake.url };
  if (outcome === "success") assert.deepEqual(await callTarget(target, "Runtime.enable"), {});
  else await assert.rejects(callTarget(target, "Runtime.evaluate", {}, 50), /Timed out after 50ms/);
  closeDownloadSubscriptions();
  await withDeadline(fake.closed, 500, "TCP teardown");
  assert.equal(fake.sockets.size, 0);
});

test("evaluate deadline tears down an incomplete upgrade without dispatching a command", { timeout: 3000 }, async t => {
  const fake = await peer(t, { handshake: false }), handlers = new Map();
  const inventory = [{ id: "100", profiles: [{ name: "Alpha", index: 1, tabs: [{ id: "101", url: "https://example.com/" }] }] }];
  const target = { type: "page", targetId: "abc", browserContextId: "def", url: "https://example.com/", webSocketDebuggerUrl: fake.url };
  createBridge({ toolTimeoutMs: 200, logger: () => {},
    server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    readInventory: async () => ({ inventory }), windows: { readRegistry: () => [] },
    tabs: { tabBindings: new Map() }, cdp: { getBrowserTargets: async () => [target] }
  });
  const result = await handlers.get("dia_evaluate")({ profileName: "Alpha", tabId: "101", expression: "42", awaitPromise: true, returnByValue: true });
  assert.equal(result.isError, true); assert.match(result.content[0].text, /dia_evaluate timed out after 200ms/);
  await withDeadline(fake.closed, 500, "TCP teardown");
  assert.equal(fake.sockets.size, 0); assert.equal(fake.requests.length, 0);
});

for (const awaitPromise of [false, true]) test(`evaluate deadline tears down TCP when close handshake never completes (awaitPromise=${awaitPromise})`, { timeout: 3000 }, async t => {
  const fake = await peer(t), handlers = new Map();
  const inventory = [{ id: "100", profiles: [{ name: "Alpha", index: 1, tabs: [{ id: "101", url: "https://example.com/" }] }] }];
  const target = { type: "page", targetId: "abc", browserContextId: "def", url: "https://example.com/", webSocketDebuggerUrl: fake.url };
  createBridge({ toolTimeoutMs: 200, logger: () => {},
    server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    readInventory: async () => ({ inventory }), windows: { readRegistry: () => [] },
    tabs: { tabBindings: new Map() }, cdp: { getBrowserTargets: async () => [target] }
  });
  // Gate only the tool deadline on peer receipt; ws close timers and TCP stay real.
  const realSetTimeout = globalThis.setTimeout;
  let deadlineTimers = 0;
  let expireDeadline;
  const deadlineTimer = t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (delay !== 200) return realSetTimeout(callback, delay, ...args);
    deadlineTimers++;
    expireDeadline = () => callback(...args);
  });
  let settled = false;
  const running = handlers.get("dia_evaluate")({ profileName: "Alpha", tabId: "101", expression: awaitPromise ? "new Promise(() => {})" : "42", awaitPromise, returnByValue: true }).then(result => { settled = true; return result; });
  const request = await fake.evaluated;
  assert.equal(deadlineTimers, 1);
  assert.equal(request.params.awaitPromise, awaitPromise);
  assert.equal(fake.sockets.size, 2);
  await Promise.resolve();
  assert.equal(settled, false);
  expireDeadline();
  const result = await running;
  deadlineTimer.mock.restore();
  assert.equal(result.isError, true); assert.match(result.content[0].text, /dia_evaluate timed out after 200ms/);
  assert.equal(fake.requests.filter(request => request.method === "Runtime.evaluate").length, 1);
  await withDeadline(fake.closed, 500, "TCP teardown");
  assert.equal(fake.sockets.size, 0);
});
