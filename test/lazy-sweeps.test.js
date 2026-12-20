// An idle bridge (initialize and tools/list only) must not run AppleScript. Sweeps
// arm after the first tool call; the startup sweep runs only when the registry
// holds work for it; background sweeps yield to an osascript already in flight.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createWindowSweeper, hasSweepWork } from '../src/window-sweep.js';
import * as windows from '../src/windows.js';
import { createBridge } from '../src/server.js';
import { safeLine } from '../src/toollog.js';

const now = Date.parse('2026-12-19T12:00:00Z');
const createdAt = new Date(now - 3_600_000).toISOString();
const DEAD = 2147483646;
const page = id => ({ id, profiles: [{ name: 'Alpha', tabs: [{ id: `${id}-tab`, url: 'https://example.test/' }] }] });
const until = async (check, ms = 3000) => {
  for (const started = Date.now(); Date.now() - started < ms; await new Promise(resolve => setTimeout(resolve, 10))) if (check()) return true;
  return check();
};

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-lazy-sweeps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = { dir, inventory: [page('user')], closed: [], logs: [], reads: [], ticks: [], at: now };
  f.readRegistry = () => windows.readRegistry(dir);
  f.register = (id, args) => windows.registerWindow(id, { createdAt, profileName: 'Alpha', ...args, dir });
  f.readInventory = async options => { f.reads.push(options); return { inventory: f.inventory }; };
  f.sweeps = () => f.logs.filter(line => line.name === 'windows.sweep');
  f.bridge = (options = {}) => {
    const handlers = new Map();
    const bridge = createBridge({ lazySweeps: true, server: { tool: (name, _d, _s, fn) => handlers.set(name, fn) },
      readInventory: f.readInventory, logger: line => f.logs.push(safeLine(line)),
      sweepOptions: { dir, now: () => f.at, alive: pid => pid === process.pid, acquire: async () => ({ assertLeader() {}, release: async () => {} }),
        schedule: tick => { f.ticks.push(tick); return { unref() {} }; }, cancel() {}, scriptActivity: () => ({ appleScriptInFlightMachine: 0 }), ...options.sweepOptions },
      resourceOptions: { ps: async () => ({ stdout: '' }), processInfo: undefined },
      windows: { readRegistry: f.readRegistry, registerWindow: (id, args) => windows.registerWindow(id, { ...args, dir }),
        unregisterWindow: id => windows.unregisterWindow(id, dir), unregisterPendingWindow: seed => windows.unregisterPendingWindow(seed, dir) },
      dia: { closeDiaWindow: async id => { f.closed.push(id); f.inventory = f.inventory.filter(window => window.id !== id); } },
      cdp: { getBrowserTargets: async () => [] } });
    t.after(() => bridge.stopSweeps());
    return { bridge, call: (name, args = {}) => handlers.get(name)(args) };
  };
  return f;
}

test('an idle bridge runs no sweep, reads no inventory and schedules no timer', async t => {
  const f = fixture(t);
  f.register('dead', { pid: DEAD });
  const { bridge, call } = f.bridge();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(f.reads, []); assert.equal(f.ticks.length, 0); assert.deepEqual(f.sweeps(), []);
  await bridge.stopSweeps();
  assert.equal((await call('dia_windows')).isError, undefined);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(f.ticks.length, 0, 'a stopped bridge never arms sweeps');
  assert.deepEqual(f.closed, []);
});

test('first tool call with a clean registry arms only the timer: no startup sweep, no extra read', async t => {
  const f = fixture(t);
  f.register('own', { pid: process.pid }); f.inventory.push(page('own'));
  const { call } = f.bridge();
  assert.equal((await call('dia_windows')).isError, undefined);
  assert.equal(f.reads.length, 1);
  assert.equal(await until(() => f.ticks.length === 1), true, 'the periodic timer is armed');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(f.sweeps(), []); assert.equal(f.reads.length, 1);
  assert.equal((await call('dia_windows')).isError, undefined);
  assert.equal(f.reads.length, 2, 'later tools do not trigger a startup sweep or its post-startup refresh');
  assert.equal(f.ticks.length, 1);
});

for (const [label, args] of [['an orphaned window', { pid: DEAD }], ['a requested close', { pid: process.pid }], ['an unfinished close', { pid: process.pid, closing: true }]]) {
  test(`first tool call with ${label} in the registry runs the deferred startup sweep after the call`, async t => {
    const f = fixture(t);
    f.register('w', args); f.inventory.push(page('w'));
    const entry = f.readRegistry().find(row => row.windowId === 'w');
    // A close request lives in its own state file, as dia_window_close and shutdown write it.
    if (label === 'a requested close') assert.ok(windows.requestWindowClose(entry, f.dir));
    const { call } = f.bridge();
    assert.equal((await call('dia_windows')).isError, undefined);
    assert.equal(await until(() => f.sweeps().length === 1), true);
    assert.equal(f.sweeps()[0].props.trigger, 'startup');
    assert.equal(f.ticks.length, 1);
    assert.deepEqual(f.reads[0], { allowStale: true }, 'the tool read first');
    assert.equal(f.reads[1].retry, true, 'then the sweep read its own fresh inventory');
    if (label === 'an orphaned window') assert.deepEqual(f.closed, ['w']);
  });
}

test('a pending creation counts as sweep work', async t => {
  const f = fixture(t);
  windows.registerPendingWindow('about:blank#dia-agent-window-22222222', { createdAt, profileName: 'Alpha', pid: process.pid, dir: f.dir });
  const { call } = f.bridge();
  await call('dia_windows');
  assert.equal(await until(() => f.sweeps().length === 1), true);
  assert.equal(f.sweeps()[0].props.trigger, 'startup');
});

test('hasSweepWork is true only for entries a native sweep must settle', () => {
  const alive = pid => pid === process.pid;
  const own = { windowId: 'w', pid: process.pid, createdAt };
  assert.equal(hasSweepWork([], { alive }), false);
  assert.equal(hasSweepWork([own], { alive }), false);
  assert.equal(hasSweepWork([{ ...own, keepOpen: true }], { alive }), false);
  for (const flag of ['pending', 'closeRequested', 'closing']) assert.equal(hasSweepWork([own, { ...own, [flag]: true }], { alive }), true, flag);
  assert.equal(hasSweepWork([own, { ...own, pid: DEAD }], { alive }), true, 'orphaned');
  assert.equal(hasSweepWork([own, { ...own, pid: DEAD, keepOpen: true }], { alive }), false, 'a dead owner keepOpen window is kept, not swept');
  for (const flag of ['closeRequested', 'closing']) assert.equal(hasSweepWork([{ ...own, pid: DEAD, keepOpen: true, [flag]: true }], { alive }), true, `keepOpen ${flag}`);
  const recent = { ...own, pid: DEAD, createdAt: new Date().toISOString() };
  assert.equal(hasSweepWork([recent], { alive, pidGraceMs: 60_000 }), false, 'a crashed bridge window within its reconnect grace');
  assert.equal(hasSweepWork([recent], { alive, pidGraceMs: 0 }), true);
  assert.equal(hasSweepWork(null, { alive }), true, 'an unreadable registry sweeps as before');
});

function sweeperFixture(t, activity) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-sweep-contention-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = { dir, reads: 0, swept: 0, logs: [], at: now, activity };
  f.options = { dir, now: () => f.at, alive: pid => pid === process.pid, snapshotFile: join(dir, 'snapshot.json'),
    acquire: async () => ({ assertLeader() {}, release: async () => {} }), schedule: () => ({ unref() {} }), cancel() {}, longLived: null, pruneState: null,
    scriptActivity: () => { if (f.activity instanceof Error) throw f.activity; return f.activity; },
    readInventory: async () => { f.reads++; return { inventory: [page('user')] }; }, readRegistry: () => windows.readRegistry(dir),
    sweepAgentWindows: async () => { f.swept++; return []; }, targets: async () => [], logger: line => f.logs.push(safeLine(line)) };
  f.sweeper = createWindowSweeper(f.options);
  f.schedule = () => existsSync(join(dir, 'sweep-schedule')) ? readFileSync(join(dir, 'sweep-schedule'), 'utf8') : null;
  return f;
}

for (const trigger of ['startup', 'timer']) test(`a background ${trigger} sweep yields to an osascript in flight and only counts the skip`, async t => {
  const f = sweeperFixture(t, { appleScriptInFlightMachine: 1 });
  const saved = { at: now - 3_600_000, timerAt: now - 3_600_000, failedAt: now - 3_600_000, failStreak: 2 };
  writeFileSync(join(f.dir, 'sweep-schedule'), JSON.stringify(saved));
  assert.deepEqual(await f.sweeper.run(trigger), []);
  await f.sweeper.run(trigger);
  assert.equal(f.reads, 0); assert.equal(f.swept, 0);
  assert.deepEqual(f.logs.filter(line => line.name === 'windows.sweep'), []);
  assert.deepEqual(JSON.parse(f.schedule()), { ...saved, contentionSkips: 2 }, 'no failure, cooldown or schedule change');
  f.activity = { appleScriptInFlightMachine: 0 };
  await f.sweeper.run(trigger);
  assert.equal(f.reads, 1); assert.equal(f.swept, 1);
  const sweep = f.logs.find(line => line.name === 'windows.sweep');
  assert.equal(sweep.ok, true); assert.equal(sweep.props.trigger, trigger);
  assert.equal(sweep.props.contentionSkips, 2, 'the completed sweep reports the skips');
  assert.equal(JSON.parse(f.schedule()).contentionSkips, undefined, 'and consumes them');
  await f.sweeper.run('create', { inventory: [page('user')], inventoryStale: false });
  assert.equal(f.logs.filter(line => line.name === 'windows.sweep')[1].props.contentionSkips, undefined);
});

test('a contention skip schedules one bounded retry that never stacks and stops with the sweeper', async t => {
  const f = sweeperFixture(t, { appleScriptInFlightMachine: 1 });
  const retries = [], cancelled = [];
  f.sweeper = createWindowSweeper({ ...f.options, contentionRetryMs: 15_000,
    scheduleRetry: (fn, ms) => { const handle = { fn, ms, unrefed: false, unref() { this.unrefed = true; } }; retries.push(handle); return handle; },
    cancelRetry: handle => cancelled.push(handle) });
  assert.deepEqual(await f.sweeper.run('timer'), []);
  assert.equal(retries.length, 0, 'a sweeper that was never started schedules no retry');
  await f.sweeper.start();
  assert.equal(retries.length, 1); assert.equal(retries[0].ms, 15_000); assert.equal(retries[0].unrefed, true);
  await f.sweeper.run('timer'); await f.sweeper.run('timer');
  assert.equal(retries.length, 1, 'repeated skips share one pending retry');
  f.activity = { appleScriptInFlightMachine: 0 };
  retries[0].fn();
  assert.equal(await until(() => f.swept === 1), true, 'the retry ran the skipped sweep');
  const sweep = f.logs.find(line => line.name === 'windows.sweep');
  assert.equal(sweep.props.trigger, 'startup'); assert.equal(sweep.props.contentionSkips, 4, 'every skip, also before start, is reported');
  f.activity = { appleScriptInFlightMachine: 1 };
  f.at += 3_600_000;
  await f.sweeper.run('timer');
  assert.equal(retries.length, 2, 'a later skip may schedule the next retry');
  await f.sweeper.stop();
  assert.deepEqual(cancelled, [retries[1]], 'stop cancels the pending retry');
  retries[1].fn();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.swept, 1, 'a cancelled retry never sweeps');
});

test('a retry skipped again schedules no further retry; the next scheduled pass gets its own', async t => {
  const f = sweeperFixture(t, { appleScriptInFlightMachine: 1 });
  const retries = [];
  f.sweeper = createWindowSweeper({ ...f.options, contentionRetryMs: 15_000,
    scheduleRetry: fn => { const handle = { fn, unref() {} }; retries.push(handle); return handle; }, cancelRetry() {} });
  await f.sweeper.start();
  assert.equal(retries.length, 1);
  retries[0].fn();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(retries.length, 1, 'still contended: the retry gives up until the next scheduled pass');
  assert.equal(f.swept, 0);
  await f.sweeper.run('timer');
  assert.equal(retries.length, 2, 'a scheduled pass retries once again');
  await f.sweeper.stop();
});

test('the first tool call arms sweeps off its reply path and outside its log and owner context', async t => {
  const f = fixture(t);
  f.register('dead', { pid: DEAD });
  const seen = [];
  const { logContext } = await import('../src/toollog.js');
  const { ownerContext } = await import('../src/session-owner.js');
  const { bridge, call } = f.bridge({ sweepOptions: { alive: pid => { seen.push([logContext.getStore(), ownerContext.getStore()]); return pid === process.pid; } } });
  assert.equal((await call('dia_windows')).isError, undefined);
  const afterReply = seen.length;
  assert.equal(f.ticks.length, 0, 'the timer was not armed on the reply path');
  assert.equal(await until(() => f.ticks.length === 1), true);
  assert.equal(await until(() => f.sweeps().length === 1), true, 'the dead window was found as startup work');
  assert.ok(seen.length > afterReply, 'the deferred liveness checks ran after the reply');
  assert.ok(seen.slice(afterReply).every(([log, owner]) => log?.callId === undefined && owner === undefined), 'no tool context leaked into the sweep');
  await bridge.stopSweeps();
});

test('stopping sweeps before the deferred arm runs cancels it', async t => {
  const f = fixture(t);
  f.register('dead', { pid: DEAD });
  const { bridge, call } = f.bridge();
  bridge.armSweeps();
  await bridge.stopSweeps();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(f.ticks.length, 0); assert.deepEqual(f.sweeps(), []); assert.deepEqual(f.closed, []);
  assert.equal((await call('dia_windows')).isError, undefined);
});

test('a skipped startup sweep leaves the startup pending for the next tool inventory', async t => {
  const f = sweeperFixture(t, { appleScriptInFlightMachine: 2 });
  await f.sweeper.start();
  assert.equal(f.reads, 0);
  // The next tool read carries its own fresh inventory: the sweep piggybacks on it.
  assert.equal(await f.sweeper.inventoryRead({ inventory: [page('user')], inventoryStale: false }), true);
  assert.equal(f.reads, 0); assert.equal(f.swept, 1);
  await f.sweeper.stop();
});

for (const [label, initial] of [['create sweep', null], ['startup sweep with fresh tool inventory', { inventory: [page('user')], inventoryStale: false }]]) {
  test(`a ${label} still runs while an osascript is in flight`, async t => {
    const f = sweeperFixture(t, { appleScriptInFlightMachine: 1 });
    if (initial) await f.sweeper.run('startup', initial);
    else await f.sweeper.run('create', { inventory: [page('user')], inventoryStale: false });
    assert.equal(f.reads, 0, 'it uses the inventory it was given'); assert.equal(f.swept, 1);
  });
}

for (const [label, activity] of [['unknown', { appleScriptInFlightMachine: null }], ['unreadable', Error('marker folder unreadable')], ['missing', null]]) {
  test(`${label} osascript activity never blocks a background sweep`, async t => {
    const f = sweeperFixture(t, activity);
    await f.sweeper.run('timer');
    assert.equal(f.reads, 1); assert.equal(f.swept, 1);
  });
}

test('start({ immediate: false }) schedules the timer and marks startup done without sweeping', async t => {
  const f = sweeperFixture(t, { appleScriptInFlightMachine: 0 });
  assert.deepEqual(await f.sweeper.start({ immediate: false }), []);
  assert.equal(f.reads, 0);
  assert.equal(await f.sweeper.inventoryRead({ inventory: [page('user')], inventoryStale: false }), undefined, 'no startup piggyback');
  assert.equal(f.swept, 0);
  await f.sweeper.stop();
});

test('the stdio server answers initialize and tools/list without a single osascript call', { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dia-idle-stdio-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin'), calls = join(dir, 'osascript-calls');
  windows.registerWindow('orphan', { pid: DEAD, createdAt, profileName: 'Alpha', dir: join(dir, 'windows') });
  const { mkdirSync } = await import('node:fs');
  mkdirSync(bin);
  writeFileSync(join(bin, 'osascript'), `#!/bin/sh\necho called >> ${JSON.stringify(calls)}\necho '[]'\n`); chmodSync(join(bin, 'osascript'), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, DIA_STATE_DIR: join(dir, 'state'), DIA_AGENT_WINDOW_DIR: join(dir, 'windows'),
    DIA_TOOL_LOG_DIR: 'off', DIA_AUTO_HEAL: '0', DIA_CDP_ENDPOINT: 'http://127.0.0.1:1', DIA_SWEEP_INTERVAL_MS: '200' };
  delete env.NODE_TEST_CONTEXT;
  const client = new Client({ name: 'idle-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL('../bin/pill-dia-mcp', import.meta.url).pathname], env, stderr: 'ignore' }));
  try {
    assert.equal((await client.listTools()).tools.length, 17);
    // Longer than the startup sweep took and than two sweep intervals.
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal(existsSync(calls), false, 'an idle bridge spawned osascript');
  } finally { await client.close(); }
});
