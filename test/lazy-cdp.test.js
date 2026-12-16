import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

const execute = promisify(execFile);
for (const leader of [false, true]) test(`idle bridge lifecycle checks keep ws unloaded with no owned windows, leader=${leader}`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dia-idle-lifecycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const code = `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    import { createBridge } from ${JSON.stringify(new URL('../src/server.js', import.meta.url).href)};
    const require = createRequire(import.meta.url), loaded = () => Object.keys(require.cache).some(path => path.includes('/ws/'));
    let at = 1000000, reads = 0, ticks = [];
    const bridge = createBridge({ logger() {}, windows: { readRegistry: () => [] },
      readInventory: async () => { reads++; return { inventory: [{ id: 'user', profiles: [], frontmost: true }] }; },
      sweepOptions: { dir: ${JSON.stringify(dir)}, now: () => at, acquire: async () => (${leader ? '{ assertLeader() {}, release() {} }' : 'null'}),
        schedule: tick => { ticks.push(tick); return { unref() {} }; }, cancel() {}, resourceSample: async () => ({ emitted: false }) } });
    assert.equal(loaded(), false);
    await bridge.startSweeps(); at += 600000; await ticks[0]();
    assert.equal(reads, ${leader ? '2' : '0'});
    assert.equal(loaded(), false);
    await bridge.stopSweeps();
    console.log('idle-transport-unloaded');
  `;
  const result = await execute(process.execPath, ['--max-semi-space-size=1', '--input-type=module', '-e', code], {
    timeout: 10000, env: { ...process.env, DIA_AUTO_HEAL: '0', DIA_AGENT_WINDOW_DIR: dir, DIA_CDP_ENDPOINT: 'http://127.0.0.1:1' }
  });
  assert.match(result.stdout, /idle-transport-unloaded/);
});

for (const mode of ['tool', 'sweep']) test(`CDP transport is absent before first ${mode}, then loads and closes its sockets`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dia-lazy-cdp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(request.url === '/json/version' ? { webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}` } : []));
  });
  const sockets = new Set(), commands = [];
  const ws = new WebSocketServer({ server });
  ws.on('connection', socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket));
    socket.on('message', data => {
      const { id, method } = JSON.parse(data); commands.push(method);
      socket.send(JSON.stringify({ id, result: method === 'SystemInfo.getProcessInfo' ? { processInfo: [] }
        : method === 'Target.getTargets' ? { targetInfos: [] } : { browserContextIds: [] } }));
    });
  });
  t.after(() => { for (const socket of sockets) socket.terminate(); ws.close(); server.close(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const code = `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    import { createBridge } from ${JSON.stringify(new URL('../src/server.js', import.meta.url).href)};
    import { getSystemProcessInfo } from ${JSON.stringify(new URL('../src/cdp.js', import.meta.url).href)};
    const require = createRequire(import.meta.url), loaded = () => Object.keys(require.cache).some(path => path.includes('/ws/'));
    const handlers = {}, bridge = createBridge({ logger: () => {}, readInventory: async () => ({ inventory: [], inventoryStale: false }),
      server: { tool: (name, _description, _schema, handler) => { handlers[name] = handler; } } });
    assert.equal(loaded(), false);
    if (${JSON.stringify(mode)} === 'tool') assert.notEqual((await handlers.dia_profiles({})).isError, true);
    else await getSystemProcessInfo();
    assert.equal(loaded(), true);
    await bridge.stopSweeps();
    console.log('loaded-on-demand');
  `;
  const result = await execute(process.execPath, ['--max-semi-space-size=1', '--input-type=module', '-e', code], {
    timeout: 10000, env: { ...process.env, DIA_AUTO_HEAL: '0', DIA_AGENT_WINDOW_DIR: dir, DIA_CDP_ENDPOINT: `http://127.0.0.1:${server.address().port}` }
  });
  assert.match(result.stdout, /loaded-on-demand/);
  assert.ok(commands.includes(mode === 'sweep' ? 'SystemInfo.getProcessInfo' : 'Target.getBrowserContexts'));
  assert.equal(sockets.size, 0);
});
