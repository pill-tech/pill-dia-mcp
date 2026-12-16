import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Reserve a free port, then free it so the first fetch gets ECONNREFUSED.
const port = await new Promise(resolve => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const dir = mkdtempSync(join(tmpdir(), "dia-heal-"));
const marker = join(dir, "healed");
const script = join(dir, "ensure");
// Fake ensure script: records the call; the test starts the "CDP" server when it sees it.
writeFileSync(script, `#!/bin/sh\necho "$@" > "${marker}"\nsleep 0.3\n`);
chmodSync(script, 0o755);

process.env.DIA_CDP_ENDPOINT = `http://127.0.0.1:${port}`;
process.env.DIA_ENSURE_SCRIPT = script;
// Cold or just-resumed CI can stall reconnects past a tight budget; ECONNREFUSED still detects the initial failure.
process.env.DIA_CDP_HTTP_TIMEOUT_MS = "5000";

const { getVersion, isCdpDownError } = await import("../src/cdp.js");

test("isCdpDownError matches connection failures only", () => {
  assert.ok(isCdpDownError(new TypeError("fetch failed")));
  assert.ok(!isCdpDownError(new Error("CDP HTTP 500 from x")));
});

test("recovery calls refuse auto-heal even when it is enabled globally", async () => {
  const { inventoryCall } = await import("../src/inventory-context.js");
  await assert.rejects(inventoryCall.run({ noAutoHeal: true }, () => getVersion()), /fetch failed/);
  assert.equal(existsSync(marker), false);
});

test("getVersion runs the ensure script once on refused connection, then retries", async () => {
  let server;
  const watcher = setInterval(() => {
    if (!server && existsSync(marker)) {
      server = createServer((req, res) => res.end(JSON.stringify({ Browser: "Dia", webSocketDebuggerUrl: "ws://x" }))).listen(port, "127.0.0.1");
    }
  }, 20);
  try {
    const version = await getVersion();
    assert.equal(version.Browser, "Dia");
    assert.equal(readFileSync(marker, "utf8").trim(), "--mode heal");
  } finally {
    clearInterval(watcher);
    server?.close();
  }
});
