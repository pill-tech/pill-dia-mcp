import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createBridge, VERSION } from '../src/server.js';
import { isolatedSweep, isolatedLifecycle } from './sweep-fixture.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const smoke = fileURLToPath(new URL('../scripts/smoke-stdio.mjs', import.meta.url));

test('the server VERSION matches package.json', () => assert.equal(VERSION, version));

test('the MCP initialize handshake reports the package.json version', async t => {
  const bridge = createBridge({ logger: () => {}, sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle() });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'version-test', version: '0.0.0' });
  t.after(async () => { await client.close(); bridge.stopSweeps(); });
  await Promise.all([bridge.server.connect(serverSide), client.connect(clientSide)]);
  assert.deepEqual(client.getServerVersion(), { name: 'pill-dia-mcp', version });
});

// Answers just enough MCP for the smoke script, so this needs no real server.
const fakeServer = `require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === 'initialize' ? { protocolVersion: '2025-06-18', serverInfo: { name: 'fake', version: '1.2.3' } } : { tools: [] };
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});`;
const runSmoke = flags => new Promise(resolve => execFile(process.execPath, [smoke, ...flags, '--', process.execPath, '-e', fakeServer],
  (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })));

for (const [scenario, flags, code, output] of [
  ['matching', ['--expect-version', '1.2.3'], 0, /"version": "1\.2\.3"/],
  ['not asked for', [], 0, /"version": "1\.2\.3"/],
  ['mismatched', ['--expect-version', '1.2.4'], 1, /FAIL expected server version 1\.2\.4, got 1\.2\.3/],
  ['inline matching', ['--expect-version=1.2.3'], 0, /"version": "1\.2\.3"/],
  ['inline mismatched', ['--expect-version=9.9.9'], 1, /FAIL expected server version 9\.9\.9, got 1\.2\.3/],
  ['inline empty', ['--expect-version='], 2, /usage: .*--expect-version VER/],
  ['empty', ['--expect-version', ''], 2, /usage: .*--expect-version VER/],
  ['missing its value', ['--expect-version', '--expect-tools', '0'], 2, /usage: .*--expect-version VER/]
]) test(`smoke-stdio --expect-version: ${scenario}`, async () => {
  const result = await runSmoke(flags);
  assert.equal(result.code, code, result.stderr);
  assert.match(code ? result.stderr : result.stdout, output);
});
