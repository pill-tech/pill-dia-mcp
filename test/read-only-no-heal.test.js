// Read-only tools never launch, quit or restart Dia, even with auto-heal on and the
// debugging endpoint refusing connections. Runs the real server over stdio with a
// stand-in osascript and a recorder in place of bin/dia-ensure-debug.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { registerPendingWindow } from '../src/windows.js';

const server = fileURLToPath(new URL('../src/server.js', import.meta.url));
const READ_ONLY = ['dia_profiles', 'dia_windows', 'dia_page_state', 'dia_screenshot'];

// The bulk inventory read answers with one window, profile Alpha, one tab; every other
// script answers {}. Each call is recorded so tests can prove none ran.
const inventory = [{ id: '1', name: 'Window', activeProfile: 'Alpha', activeTabId: '101',
  profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: '101', title: 'Example', url: 'https://example.com/', loading: false }] }] }];

async function refusedPort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const { port } = probe.address();
  probe.close(); await once(probe, 'close');
  return port;
}

async function world(t, { running = '1', pending = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dia-readonly-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), state = join(root, 'state'), windows = join(state, 'windows'), temp = join(root, 'tmp');
  for (const dir of [bin, windows, temp]) mkdirSync(dir, { recursive: true });
  const heals = join(root, 'heals'), scripts = join(root, 'osascript-calls'), order = join(root, 'order');
  writeFileSync(join(bin, 'osascript'), `#!/bin/sh
echo call >> "${scripts}"
echo osascript >> "${order}"
case "$*" in
  *'scriptStep("bulk_read")'*) printf '%s' '${JSON.stringify({ inventory, bulkFallback: false })}' ;;
  *) printf '{}' ;;
esac
`);
  chmodSync(join(bin, 'osascript'), 0o755);
  const recorder = join(bin, 'ensure-recorder');
  writeFileSync(recorder, `#!/bin/sh\necho "$*" >> "${heals}"\necho heal >> "${order}"\nexit 1\n`);
  chmodSync(recorder, 0o755);
  if (pending) registerPendingWindow('about:blank#dia-agent-window-readonlytest', {
    dir: windows, pid: 2147483646, seedTargetId: 'seed-target', profileName: 'Alpha', createdAt: new Date(Date.now() - 60_000).toISOString() });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, DIA_AUTO_HEAL: '1', DIA_ENSURE_SCRIPT: recorder,
    DIA_CDP_ENDPOINT: `http://127.0.0.1:${await refusedPort()}`, DIA_STATE_DIR: state, DIA_AGENT_WINDOW_DIR: windows,
    DIA_TOOL_LOG_DIR: 'off', DIA_ASSUME_RUNNING: running, TMPDIR: temp };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  const client = new Client({ name: 'read-only-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], env, stderr: 'ignore' }));
  t.after(() => client.close());
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content.map(part => part.text).join('\n');
    return { isError: Boolean(result.isError), text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  };
  return { call, heals: () => existsSync(heals) ? readFileSync(heals, 'utf8').trim().split('\n').filter(Boolean) : [],
    scripts: () => existsSync(scripts) ? readFileSync(scripts, 'utf8').trim().split('\n').filter(Boolean).length : 0,
    order: () => existsSync(order) ? readFileSync(order, 'utf8').trim().split('\n').filter(Boolean) : [] };
}

test('read-only tools never heal when the debugging endpoint refuses connections', async t => {
  const w = await world(t, { pending: true });
  const compact = await w.call('dia_profiles');
  assert.equal(compact.isError, false, compact.text);
  assert.equal(compact.json.detail, 'compact'); assert.equal(compact.json.cdp.reachable, false);
  assert.deepEqual(compact.json.profiles, [{ name: 'Alpha', index: compact.json.profiles[0].index, contextId: null, cdp: 'unmapped', windows: 1, tabs: 1 }]);
  const compactWindows = await w.call('dia_windows');
  assert.equal(compactWindows.isError, false, compactWindows.text);
  assert.equal(compactWindows.json.detail, 'compact'); assert.equal(compactWindows.json.pendingAgentWindows, 1);
  const profiles = await w.call('dia_profiles', { detail: 'full' });
  assert.equal(profiles.isError, false, profiles.text);
  assert.equal(profiles.json.cdp.reachable, false);
  assert.match(profiles.json.cdp.hint, /isn't in debug mode/);
  assert.deepEqual(profiles.json.profiles.map(profile => profile.profile), ['Alpha']);
  assert.deepEqual(profiles.json.profiles[0].tabs.map(tab => tab.id), ['101']);
  assert.equal(profiles.json.profiles[0].mappingStatus, 'unresolved');

  const windows = await w.call('dia_windows', { detail: 'full' });
  assert.equal(windows.isError, false, windows.text);
  if (windows.json.cdp) assert.equal(windows.json.cdp.reachable, false);
  assert.equal(windows.json.pendingAgentWindows.length, 1, 'the pending entry is listed');

  for (const name of ['dia_page_state', 'dia_screenshot']) {
    const result = await w.call(name, { profileName: 'Alpha', tabId: '101' });
    assert.equal(result.isError, true, name);
    assert.match(result.text, /isn't in debug mode; a Standard call or `pill-dia-mcp --ensure-debug` enables it/, name);
  }
  assert.deepEqual(w.heals(), [], 'no read-only tool ran dia-ensure-debug');

  // Control: a Standard tool still heals (the recorder fails, so the call errors).
  const standard = await w.call('dia_cdp', { profileName: 'Alpha', tabId: '101', method: 'Runtime.evaluate', params: { expression: '1' } });
  assert.equal(standard.isError, true);
  assert.deepEqual(w.heals(), ['--mode heal']);
});

test('read-only tools never launch a closed Dia', async t => {
  const w = await world(t, { running: '0' });
  for (const name of READ_ONLY) {
    const result = await w.call(name, name.startsWith('dia_page') || name === 'dia_screenshot' ? { profileName: 'Alpha', tabId: '101' } : {});
    assert.equal(result.isError, true, name);
    assert.match(result.text, /Dia Browser is not running\. Open Dia and retry\./, name);
  }
  assert.equal(w.scripts(), 0, 'no Apple Event was sent, so nothing could launch Dia');
  assert.deepEqual(w.heals(), []);
});

test('a Standard call that finds Dia closed starts it in debug mode before any Apple Event', async t => {
  const w = await world(t, { running: '0' });
  // dia_tab_focus is native only: no CDP call could heal first, so the launch comes from the native path.
  await w.call('dia_tab_focus', { tabId: '101' });
  assert.deepEqual(w.heals(), ['--mode heal'], 'one debug-mode launch');
  assert.equal(w.order()[0], 'heal', 'dia-ensure-debug ran before the first Apple Event');
  assert.ok(w.order().includes('osascript'), 'the native read still ran after the launch attempt');
});
