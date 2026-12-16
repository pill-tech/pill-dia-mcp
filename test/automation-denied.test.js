import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runOsascript } from '../src/dia.js';
import { createInventoryReader } from '../src/inventory.js';
import { createBridge } from '../src/server.js';
import { inventoryFallbackMetadata, wrappedScriptMetadata, automationDeniedMessage } from '../src/osascript-metadata.js';
import { safeLine } from '../src/toollog.js';
import { logReport } from '../src/log-report.js';
import { rollupDay } from '../src/log-rollup.js';

for (const reason of ['native_error', 'automation_denied']) test(`wrapped -1743 (${reason}) survives both native and inventory logs`, async () => {
  const lines = [];
  const read = createInventoryReader({ file: null, read: async () => {
    try {
      return await runOsascript([], 1024, 100, 'read profile inventory', async () => {
        throw Object.assign(new Error('PRIVATE script'), { code: 1, stderr:
          `DIA_BULK_METADATA:${JSON.stringify({ fallbackReason: reason, nativeCode: -1743 })}\nexecution error: bulk_failed:${reason} (-2700)\n` });
      }, 'bulk_read');
    } catch (error) {
      throw Object.assign(new Error(automationDeniedMessage('read profile inventory')), wrappedScriptMetadata(error, 'bulk_read'));
    }
  } });
  const handlers = new Map();
  createBridge({ logger: line => lines.push(safeLine(line)), readInventory: read,
    server: { tool: (name, _d, _s, fn) => handlers.set(name, fn) } });
  const result = await handlers.get('dia_profiles')({});
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Automation permission was refused \(-1743\)/);
  assert.match(result.content[0].text, /Privacy & Security > Automation > Dia/);
  for (const name of ['osascript.call', 'inventory.read']) {
    const props = lines.find(line => line.name === name).props;
    assert.equal(props.fallbackReason, 'automation_denied');
    assert.equal(props.nativeCode, -1743);
    assert.equal(props.errorNumber, -2700);
    assert.equal(props.ppid, process.ppid);
    assert.equal(props.execPath, process.execPath);
  }
  assert.doesNotMatch(JSON.stringify(lines), /PRIVATE/);
});

test('denials count native dispatches once by parent, including legacy unknown parents', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dia-automation-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const day = '2026-11-21';
  const base = { ts: `${day}T16:08:09Z`, component: 'osascript', kind: 'error', ok: false,
    name: 'osascript.call', ids: { pid: '25551', origin: 'live' }, error: { tag: 'operation_failed' },
    props: { nativeCode: -1743, fallbackReason: 'native_error', ppid: 85205, execPath: '/usr/local/bin/node', step: 'bulk_read' } };
  writeFileSync(join(dir, `${day}.ndjson`), [base, { ...base, name: 'inventory.read' },
    { ...base, props: { nativeCode: -1743, fallbackReason: 'native_error' } },
    { ...base, props: { errorNumber: -1743 } },
    { ...base, props: { nativeCode: -1712, fallbackReason: 'native_timeout' } },
    { ...base, ids: { origin: 'dev', pid: '999' } }].map(JSON.stringify).join('\n') + '\n');
  const report = JSON.parse(await logReport(['--day', day, '--json'], dir));
  assert.deepEqual(report.automationDenied, { count: 3, byParent: [{ ppid: 'unknown', count: 2 }, { ppid: 85205, count: 1 }] });
  assert.match(await logReport(['--day', day], dir), /Automation denied: 3 \(by parent process: unknown=2, 85205=1\)/);
  assert.deepEqual((await rollupDay(day, dir, { origin: 'live' })).automationDenied, report.automationDenied);
  assert.equal(JSON.parse(await logReport(['--day', day, '--origin', 'dev', '--json'], dir)).automationDenied.count, 1);
});

test('process context is bounded and absent on unrelated failures', () => {
  assert.equal(inventoryFallbackMetadata({ nativeCode: -1743 }).fallbackReason, 'automation_denied');
  for (const execPath of ['https://private.test', '/bin/node\nPRIVATE', 'x'.repeat(2000)]) {
    const line = safeLine({ component: 'osascript', name: 'osascript.call', kind: 'error', props: {
      fallbackReason: 'automation_denied', nativeCode: -1743, ppid: -1, execPath } });
    assert.equal(line.props.ppid, undefined); assert.equal(line.props.execPath, undefined);
  }
  const line = safeLine({ component: 'inventory', name: 'inventory.read', kind: 'error',
    props: { fallbackReason: 'native_error', nativeCode: -1728, ppid: 123, execPath: '/bin/node' } });
  assert.equal(line.props.ppid, undefined); assert.equal(line.props.execPath, undefined);
});
