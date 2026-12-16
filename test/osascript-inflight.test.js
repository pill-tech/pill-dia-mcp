import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createScriptTracker, scriptMarkerDir } from '../src/osascript-inflight.js';
import { runOsascript } from '../src/dia.js';
import { inventoryCall, withInventoryCaller } from '../src/inventory-context.js';
import { logContext, safeLine } from '../src/toollog.js';
import { createBridge } from '../src/server.js';
import { createWindowSweeper } from '../src/window-sweep.js';
import { createResourceSampler } from '../src/resource-sample.js';
import { createWindowLifecycle } from '../src/window-lifecycle.js';

function fixture(t) {
  const state = fs.mkdtempSync(join(tmpdir(), 'dia-inflight-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const dir = scriptMarkerDir({ XDG_STATE_HOME: state });
  return { dir, tracker: createScriptTracker({ dir }) };
}
const empty = async () => ({ stdout: '{}', stderr: '' });
const native = (tracker, execute = empty) => runOsascript([], 1024, 100, 'read profile inventory', execute, 'bulk_read', tracker);

for (const outcome of ['success', 'failure', 'SIGKILL', 'timeout', 'cancelled']) test(`marker lifetime covers ${outcome}`, async t => {
  const f = fixture(t), lines = [], controller = new AbortController();
  let rejectChild;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const execute = () => {
    assert.equal(fs.readdirSync(f.dir).length, 1);
    assert.equal(fs.statSync(join(f.dir, fs.readdirSync(f.dir)[0])).size, 0);
    if (outcome === 'success') return empty();
    return new Promise((_, reject) => { rejectChild = reject; });
  };
  const running = logContext.run({ write: line => lines.push(safeLine(line)) }, () =>
    inventoryCall.run({ signal: controller.signal, caller: 'tool' }, () => native(f.tracker, execute)));
  if (outcome === 'success') await running;
  else {
    const rejected = assert.rejects(running);
    if (outcome === 'timeout') t.mock.timers.tick(1101);
    else if (outcome === 'cancelled') controller.abort(Error('test cancellation'));
    else rejectChild(Object.assign(Error('test native error'), { code: 1, ...(outcome === 'SIGKILL' ? { signal: 'SIGKILL', killed: true } : {}) }));
    await rejected;
  }
  assert.deepEqual(fs.readdirSync(f.dir), []);
  const line = lines.find(line => line.name === 'osascript.call');
  assert.equal(line.props.caller, 'tool'); assert.equal(line.props.inFlightProcess, 1); assert.equal(line.props.inFlightMachine, 1);
  assert.ok(Number.isFinite(Date.parse(line.props.dispatchedAt)));
  assert.equal(line.ok, outcome === 'success');
  const next = f.tracker.start(); assert.equal(next.props.inFlightProcess, 1); next.finish(); next.finish();
});

test('state paths reuse both context-memory overrides', () => {
  assert.equal(scriptMarkerDir({ XDG_STATE_HOME: '/state' }), '/state/pill-dia-mcp/osascript-inflight');
  assert.equal(scriptMarkerDir({ DIA_CONTEXT_MEMORY_FILE: '/custom/contexts.json' }), '/custom/osascript-inflight');
});

test('two bridge trackers see each other and process counts include the dispatched call', t => {
  const f = fixture(t), options = { dir: f.dir, now: () => 100000, alive: () => true };
  const a = createScriptTracker({ ...options, pid: 101 }), b = createScriptTracker({ ...options, pid: 102 });
  const first = a.start(), second = b.start(), third = a.start();
  assert.deepEqual([first.props.inFlightMachine, second.props.inFlightMachine, third.props.inFlightMachine], [1, 2, 3]);
  assert.deepEqual([first.props.inFlightProcess, second.props.inFlightProcess, third.props.inFlightProcess], [1, 1, 2]);
  first.finish(); second.finish(); third.finish(); assert.deepEqual(fs.readdirSync(f.dir), []);
});

test('dead and over-60-second markers are pruned; the exact age boundary is counted', t => {
  const f = fixture(t); fs.mkdirSync(f.dir, { recursive: true });
  for (const [name, at] of [['111-1', 100000], ['222-1', 39999], ['333-1', 40000]]) {
    fs.writeFileSync(join(f.dir, name), ''); fs.utimesSync(join(f.dir, name), at / 1000, at / 1000);
  }
  const tracker = createScriptTracker({ dir: f.dir, pid: 444, now: () => 100000, alive: pid => pid !== 111 });
  const running = tracker.start(); assert.equal(running.props.inFlightMachine, 2);
  assert.ok(!fs.existsSync(join(f.dir, '111-1'))); assert.ok(!fs.existsSync(join(f.dir, '222-1')));
  assert.ok(fs.existsSync(join(f.dir, '333-1'))); running.finish();
});

test('a killed bridge leaves a marker which the next bridge prunes', { timeout: 10000 }, async t => {
  const f = fixture(t);
  const code = `import { createScriptTracker } from './src/osascript-inflight.js';
    createScriptTracker({ dir: process.argv[1] }).start(); process.send('ready'); setInterval(() => {}, 10000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, f.dir], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  await once(child, 'message');
  const together = f.tracker.start(); assert.equal(together.props.inFlightMachine, 2); together.finish();
  const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
  const next = f.tracker.start(); assert.equal(next.props.inFlightMachine, 1);
  assert.ok(!fs.readdirSync(f.dir).some(name => name.startsWith(`${child.pid}-`))); next.finish();
});

test('a broken state directory produces null counts without changing native success or failure', async t => {
  const f = fixture(t), bad = join(f.dir, 'blocked'); fs.mkdirSync(f.dir, { recursive: true }); fs.writeFileSync(bad, 'not a directory');
  const tracker = createScriptTracker({ dir: bad }), lines = [], error = Error('native failure');
  await logContext.run({ write: line => lines.push(safeLine(line)) }, async () => {
    assert.equal((await native(tracker)).stdout, '{}');
    await assert.rejects(native(tracker, async () => { throw error; }), value => value === error);
  });
  assert.ok(lines.filter(line => line.name === 'osascript.call').every(line => line.props.inFlightMachine === null));
});

test('real tool and sweep entry points set caller and preserve the parent context', async t => {
  const f = fixture(t), seen = [], handlers = new Map();
  const call = () => { seen.push(inventoryCall.getStore()?.caller); return native(f.tracker); };
  createBridge({ server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, logger: () => {},
    readInventory: async () => ({ inventory: [{ id: 'w', profiles: [{ name: 'Alpha', index: 1, tabs: [{ id: 't', url: 'about:blank' }] }] }] }),
    windows: { readRegistry: () => [] }, dia: { focusDiaTab: call } });
  await handlers.get('dia_tab_focus')({ profileName: 'Alpha', tabId: 't' });
  const sweep = createWindowSweeper({ dir: f.dir, now: () => 1000000, schedule: () => ({ unref() {} }), cancel: () => {},
    acquire: async () => ({ release: async () => {}, assertLeader() {} }),
    readInventory: async () => { await call(); return { inventory: [] }; }, readRegistry: () => [],
    targets: async () => [], sweepAgentWindows: async () => [], classifyWindows: () => [] });
  await sweep.start(); await sweep.stop();
  const timer = createWindowSweeper({ dir: join(f.dir, 'periodic'), now: () => 1000000,
    acquire: async () => ({ release: async () => {}, assertLeader() {} }),
    readInventory: async () => { await call(); return { inventory: [] }; }, readRegistry: () => [], targets: async () => [], sweepAgentWindows: async () => [] });
  fs.mkdirSync(join(f.dir, 'periodic'), { recursive: true }); await timer.run('timer');
  await inventoryCall.run({ caller: 'tool', token: 'parent' }, async () => {
    await withInventoryCaller('resource_sample', async () => { assert.equal(inventoryCall.getStore().token, 'parent'); });
    assert.equal(inventoryCall.getStore().caller, 'tool');
  });
  assert.deepEqual(seen, ['tool', 'startup_sweep', 'periodic_sweep']);
});

test('sampler and freeze entry points apply their own caller scopes', async t => {
  const f = fixture(t), seen = [];
  let inventoryCaller;
  const sampler = createResourceSampler({ dir: f.dir, ps: async () => { seen.push(inventoryCall.getStore()?.caller); return { stdout: '' }; },
    processInfo: async () => ({}), emit: () => {} });
  await sampler({ trigger: 'timer', windows: [], readInventory: async () => {
    inventoryCaller = inventoryCall.getStore()?.caller; return [];
  }, readRegistry: () => [], classify: () => [] });
  const lifecycle = createWindowLifecycle({ dir: f.dir, classify: () => { seen.push(inventoryCall.getStore()?.caller); return []; } });
  await lifecycle.freeze({ windows: [], assertLeader() {} });
  assert.equal(inventoryCaller, 'resource_sample'); assert.equal(seen[0], 'resource_sample');
  assert.ok(seen.length > 1); assert.ok(seen.slice(1).every(caller => caller === 'freeze_tick'));
});
