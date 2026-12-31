#!/usr/bin/env node
// Proves a built or released pill-dia-mcp keeps its read-only promise, end to end over
// stdio, with auto-heal ON:
//   1. debugging endpoint refused: the four read-only tools never run dia-ensure-debug
//      (a recorder stands in for it); a Standard tool still does (control).
//   2. Dia closed: read-only tools refuse without sending a single Apple Event.
//   3. a stand-in DevTools endpoint: dia_screenshot writes a 0600 file in a 0700
//      folder under DIA_CAPTURE_DIR, never in the real macOS cache folder.
// A stand-in osascript serves a one-tab inventory. Run from a checkout (uses ws and src/).
// Usage: node scripts/probe-read-only.mjs <path to bin/pill-dia-mcp>
import { createServer as createNetServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { WebSocketServer } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { registerPendingWindow } from '../src/windows.js';
import { maskReply } from '../test/mask-fixture.js';

const bin = process.argv[2];
if (!bin) { process.stderr.write('usage: probe-read-only.mjs <bin/pill-dia-mcp>\n'); process.exit(2); }
const READ_ONLY = ['dia_profiles', 'dia_windows', 'dia_page_state', 'dia_screenshot'];
const TAB = { profileName: 'Alpha', tabId: '101' };
const URL_ = 'https://example.com/';
const inventory = [{ id: '1', name: 'Window', activeProfile: 'Alpha', activeTabId: '101',
  profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: '101', title: 'Example', url: URL_, loading: false }] }] }];
const failures = [];
const check = (ok, what) => { if (!ok) failures.push(what); return ok; };

async function refusedEndpoint() {
  const probe = createNetServer();
  probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const { port } = probe.address();
  probe.close(); await once(probe, 'close');
  return `http://127.0.0.1:${port}`;
}

// Just enough DevTools for one page in one browser context.
async function fakeDevtools() {
  const http = createHttpServer((request, response) => {
    const base = `ws://127.0.0.1:${http.address().port}`;
    response.setHeader('content-type', 'application/json');
    if (request.url.startsWith('/json/version')) return response.end(JSON.stringify({ Browser: 'Dia/0', webSocketDebuggerUrl: `${base}/devtools/browser/b` }));
    if (request.url.startsWith('/json/list') || request.url === '/json') {
      return response.end(JSON.stringify([{ id: 'T1', type: 'page', url: URL_, title: 'Example', webSocketDebuggerUrl: `${base}/devtools/page/T1` }]));
    }
    response.end('[]');
  });
  const ws = new WebSocketServer({ server: http });
  ws.on('connection', socket => socket.on('message', data => {
    const { id, method } = JSON.parse(data);
    const result = method === 'Target.getTargets' ? { targetInfos: [{ targetId: 'T1', type: 'page', url: URL_, title: 'Example', attached: false, browserContextId: 'C1' }] }
      : method === 'Target.getBrowserContexts' ? { browserContextIds: ['C1'] }
      : method === 'Page.captureScreenshot' ? { data: Buffer.from('fake-png').toString('base64') }
      : method === 'Page.getNavigationHistory' ? { currentIndex: 0, entries: [{ id: 1, url: URL_, title: 'Example', transitionType: 'typed' }] }
      : method === 'Runtime.evaluate' ? { result: { type: 'object', value: { url: URL_, title: 'Example', readyState: 'complete' } } }
      : maskReply(method) || {};
    socket.send(JSON.stringify({ id, result }));
  }));
  http.listen(0, '127.0.0.1'); await once(http, 'listening');
  return { endpoint: `http://127.0.0.1:${http.address().port}`, close: () => { ws.close(); http.close(); } };
}

async function world({ endpoint, running = '1', pending = false }) {
  const root = mkdtempSync(join(tmpdir(), 'dia-probe-'));
  const stubs = join(root, 'bin'), state = join(root, 'state'), windows = join(state, 'windows'), temp = join(root, 'tmp');
  for (const dir of [stubs, windows, temp]) mkdirSync(dir, { recursive: true });
  const heals = join(root, 'heals'), scripts = join(root, 'osascript-calls');
  writeFileSync(join(stubs, 'osascript'), `#!/bin/sh
echo call >> "${scripts}"
case "$*" in
  *'scriptStep("bulk_read")'*) printf '%s' '${JSON.stringify({ inventory, bulkFallback: false })}' ;;
  *) printf '{}' ;;
esac
`);
  chmodSync(join(stubs, 'osascript'), 0o755);
  const recorder = join(stubs, 'ensure-recorder');
  writeFileSync(recorder, `#!/bin/sh\necho "$*" >> "${heals}"\nexit 1\n`);
  chmodSync(recorder, 0o755);
  if (pending) registerPendingWindow('about:blank#dia-agent-window-probe', {
    dir: windows, pid: 2147483646, seedTargetId: 'seed-target', profileName: 'Alpha', createdAt: new Date(Date.now() - 60_000).toISOString() });
  const env = { PATH: `${stubs}:${process.env.PATH}`, HOME: process.env.HOME || root, DIA_AUTO_HEAL: '1', DIA_ENSURE_SCRIPT: recorder,
    DIA_CDP_ENDPOINT: endpoint, DIA_STATE_DIR: state, DIA_AGENT_WINDOW_DIR: windows, DIA_TOOL_LOG_DIR: 'off', DIA_ASSUME_RUNNING: running, TMPDIR: temp, DIA_CAPTURE_DIR: temp };
  const client = new Client({ name: 'probe-read-only', version: '0.0.0' });
  await client.connect(new StdioClientTransport({ command: bin, args: [], env, stderr: 'ignore' }));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content.map(part => part.text).join('\n');
    let json = null; try { json = JSON.parse(text); } catch {}
    return { isError: Boolean(result.isError), text, json };
  };
  return { call, temp,
    heals: () => existsSync(heals) ? readFileSync(heals, 'utf8').trim().split('\n').filter(Boolean) : [],
    scripts: () => existsSync(scripts) ? readFileSync(scripts, 'utf8').trim().split('\n').filter(Boolean).length : 0,
    close: async () => { await client.close(); rmSync(root, { recursive: true, force: true }); } };
}

const summary = {};

// 1. Refused endpoint, auto-heal on.
{
  const w = await world({ endpoint: await refusedEndpoint(), pending: true });
  const compact = await w.call('dia_profiles');
  check(!compact.isError && compact.json?.detail === 'compact' && compact.json?.cdp?.reachable === false && compact.json.profiles?.[0]?.name === 'Alpha' && compact.json.profiles[0].tabs === 1, `dia_profiles compact degraded inventory: ${compact.text.slice(0, 200)}`);
  const profiles = await w.call('dia_profiles', { detail: 'full' });
  check(!profiles.isError && profiles.json?.cdp?.reachable === false && profiles.json.profiles?.[0]?.tabs?.[0]?.id === '101', `dia_profiles degraded inventory: ${profiles.text.slice(0, 200)}`);
  const compactWindows = await w.call('dia_windows');
  check(!compactWindows.isError && compactWindows.json?.detail === 'compact' && compactWindows.json?.pendingAgentWindows === 1, `dia_windows compact with a pending entry: ${compactWindows.text.slice(0, 200)}`);
  const windows = await w.call('dia_windows', { detail: 'full' });
  check(!windows.isError && (windows.json?.cdp === undefined || windows.json.cdp.reachable === false) && windows.json?.pendingAgentWindows?.length === 1, `dia_windows with a pending entry: ${windows.text.slice(0, 200)}`);
  const page = await w.call('dia_page_state', TAB), shot = await w.call('dia_screenshot', TAB);
  for (const [name, result] of [['dia_page_state', page], ['dia_screenshot', shot]]) check(result.isError && /isn't in debug mode/.test(result.text), `${name} fails closed: ${result.text.slice(0, 200)}`);
  const readOnlyHeals = w.heals().length;
  check(readOnlyHeals === 0, `read-only heals: ${readOnlyHeals}`);
  await w.call('dia_cdp', { ...TAB, method: 'Runtime.evaluate', params: { expression: '1' } });
  const standardHeals = w.heals().length;
  check(standardHeals === 1, `control Standard heals: ${standardHeals}`);
  summary.refusedEndpoint = { readOnlyHeals, standardHeals, profiles: profiles.json?.cdp, windowsPending: windows.json?.pendingAgentWindows?.length,
    pageState: page.text, screenshot: shot.text };
  await w.close();
}

// 2. Dia closed.
{
  const w = await world({ endpoint: await refusedEndpoint(), running: '0' });
  const results = {};
  for (const name of READ_ONLY) {
    const result = await w.call(name, name === 'dia_profiles' || name === 'dia_windows' ? {} : TAB);
    check(result.isError && /Dia Browser is not running/.test(result.text), `${name} with Dia closed: ${result.text.slice(0, 200)}`);
    results[name] = result.text;
  }
  check(w.scripts() === 0, `Apple Events sent with Dia closed: ${w.scripts()}`);
  summary.diaClosed = { appleEvents: w.scripts(), heals: w.heals().length, message: results.dia_profiles };
  await w.close();
}

// 3. Screenshot file permissions.
{
  const devtools = await fakeDevtools();
  const w = await world({ endpoint: devtools.endpoint });
  const shot = await w.call('dia_screenshot', TAB);
  let file = {};
  if (check(!shot.isError && shot.json?.path, `dia_screenshot with DevTools: ${shot.text.slice(0, 300)}`)) {
    const path = shot.json.path;
    file = { underTmpdir: path.startsWith(join(w.temp, 'pill-dia-')), fileMode: (statSync(path).mode & 0o777).toString(8), dirMode: (statSync(dirname(path)).mode & 0o777).toString(8) };
    check(file.underTmpdir && file.fileMode === '600' && file.dirMode === '700', `screenshot location and modes: ${JSON.stringify(file)}`);
  }
  summary.screenshot = { ...file, heals: w.heals().length };
  check(w.heals().length === 0, 'screenshot healed');
  await w.close();
  devtools.close();
}

summary.failures = failures;
process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
process.exit(failures.length ? 1 : 0);
