import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";

process.env.DIA_CDP_HTTP_TIMEOUT_MS = "300";
process.env.DIA_CDP_OPEN_TIMEOUT_MS = "300";

const { cdpCall, fetchJson, isStaleCdpError, openSocket, withDeadline, withStaleRetry } = await import("../src/cdp.js");
const { runOsascript } = await import("../src/dia.js");

// Minimal WebSocket server: completes the handshake, then behaves per `mode`.
function startWsServer(mode) {
  const sockets = new Set();
  const server = createServer((req, res) => {
    if (mode === "http-hang") return; // never respond
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    if (mode === "no-handshake") return;
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    if (mode === "close-on-message") socket.once("data", () => socket.destroy());
  });
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve({
    port: server.address().port,
    close: () => { for (const s of sockets) s.destroy(); server.close(); }
  })));
}

test("cdpCall rejects when the target never answers", async () => {
  const srv = await startWsServer("silent");
  try {
    const socket = await openSocket(`ws://127.0.0.1:${srv.port}/`, "test");
    const started = Date.now();
    await assert.rejects(cdpCall(socket, "Runtime.evaluate", {}, 200), /Timed out after 200ms waiting for CDP Runtime.evaluate/);
    assert.ok(Date.now() - started < 2_000);
    socket.close();
  } finally { srv.close(); }
});

test("cdpCall rejects immediately when the socket drops mid-call", async () => {
  const srv = await startWsServer("close-on-message");
  try {
    const socket = await openSocket(`ws://127.0.0.1:${srv.port}/`, "test");
    await assert.rejects(cdpCall(socket, "Page.navigate", {}, 10_000), /Target closed/);
  } finally { srv.close(); }
});

test("openSocket times out when the upgrade never completes", async () => {
  const srv = await startWsServer("no-handshake");
  try {
    const err = await openSocket(`ws://127.0.0.1:${srv.port}/`, "stuck target", 200).catch(e => e);
    assert.match(err.message, /Timed out opening stuck target/);
    assert.ok(isStaleCdpError(err));
  } finally { srv.close(); }
});

test("openSocket rejects on refused connection and it counts as stale", async () => {
  const err = await openSocket("ws://127.0.0.1:1/", "dead target", 1_000).catch(e => e);
  assert.ok(err instanceof Error);
  assert.ok(isStaleCdpError(err), err.message);
});

test("fetchJson times out on a hung CDP HTTP endpoint", async () => {
  const srv = await startWsServer("http-hang");
  try {
    await assert.rejects(fetchJson(`http://127.0.0.1:${srv.port}/json/version`), /Timed out after 300ms fetching/);
  } finally { srv.close(); }
});

test("withDeadline rejects a promise that never settles", async () => {
  await assert.rejects(withDeadline(new Promise(() => {}), 100, "dia_evaluate"), /dia_evaluate timed out after 100ms/);
});

test("withStaleRetry retries once on connection-phase errors only", async () => {
  let calls = 0;
  assert.equal(await withStaleRetry(async () => { if (++calls === 1) throw new Error("Unable to open target X"); return "ok"; }), "ok");
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(withStaleRetry(async () => { calls++; throw new Error("Timed out after 30000ms waiting for CDP Page.navigate"); }));
  assert.equal(calls, 1, "a command that may have run must not be retried");
});

test("runOsascript kills a wedged osascript and rejects", { skip: process.platform !== "darwin" }, async () => {
  const started = Date.now();
  await assert.rejects(runOsascript(["-e", "delay 10"], 1024, 300), /osascript timed out after 300ms/);
  assert.ok(Date.now() - started < 3_000);
});
