import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createBridge } from '../src/server.js';
import { TOOL_ANNOTATIONS, annotateTools } from '../src/tool-annotations.js';

const READ_ONLY = ['dia_profiles', 'dia_windows', 'dia_page_state', 'dia_screenshot'];
const DESTRUCTIVE = ['dia_window_close', 'dia_tab_close', 'dia_tab_recreate', 'dia_evaluate', 'dia_tab_execute', 'dia_cdp'];
const OPEN_WORLD = ['dia_navigate', 'dia_evaluate', 'dia_tab_execute', 'dia_cdp', 'dia_upload'];

test('tools/list returns every tool with its annotations', async t => {
  const { server } = createBridge({ logger: () => {}, gpuBurst: null });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'annotations-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  const names = tools.map(tool => tool.name).sort();
  assert.deepEqual(names, Object.keys(TOOL_ANNOTATIONS).sort());
  for (const tool of tools) {
    const a = tool.annotations;
    assert.ok(a, `${tool.name} has annotations`);
    assert.equal(typeof a.title, 'string');
    assert.equal(a.readOnlyHint, READ_ONLY.includes(tool.name), `${tool.name} readOnlyHint`);
    assert.equal(a.destructiveHint, DESTRUCTIVE.includes(tool.name), `${tool.name} destructiveHint`);
    assert.equal(a.openWorldHint, OPEN_WORLD.includes(tool.name), `${tool.name} openWorldHint`);
    assert.equal(a.idempotentHint, READ_ONLY.includes(tool.name), `${tool.name} idempotentHint`);
  }
});

test('annotateTools leaves registrars without update() alone', () => {
  const calls = [];
  const result = annotateTools({ tool: (...args) => { calls.push(args); return undefined; } }).tool('dia_profiles', 'd', {}, () => {});
  assert.equal(result, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 4);
});
