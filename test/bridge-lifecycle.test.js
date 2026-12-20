import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridgeShutdown } from '../src/bridge-lifecycle.js';
import { readRegistry } from '../src/windows.js';
import { safeLine } from '../src/toollog.js';

function fixture(read = () => [], owner) {
  const events = [], order = [], timers = [];
  let finish;
  const closed = new Promise(resolve => { finish = resolve; });
  const shutdown = createBridgeShutdown({ read, now: () => Date.parse('2026-11-18T10:00:00Z'),
    runtime: { pid: 10, ppid: 9, version: 'v22.22.0', uptime: () => 3.5, exit: code => order.push(`exit:${code}`) },
    log: row => { events.push(safeLine({ component: 'mcp', kind: 'event', ...row })); order.push(row.name); },
    stopSweeps: () => { order.push('stop'); return Promise.resolve(); },
    closeOwnWindows: () => { order.push('cleanup'); return closed; }, deferOwnWindows: () => order.push('defer'),
    schedule: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; }, ...(owner ? { owner: () => owner } : {}) });
  return { shutdown, events, order, timers, finish };
}

for (const reason of ['stdin_end', 'SIGINT', 'SIGTERM', 'SIGHUP']) test(`start and ${reason} exit are logged once, before cleanup`, async () => {
  const f = fixture();
  f.shutdown(reason); f.shutdown('SIGTERM'); f.shutdown('stdin_end');
  assert.deepEqual(f.order, ['bridge.start', 'bridge.exit', 'stop', 'cleanup']);
  assert.deepEqual(f.events[0].props, { startedAt: '2026-11-18T09:59:56.500Z', ppid: 9, node: 'v22.22.0' });
  assert.deepEqual(f.events[1].props, { reason, uptimeMs: 3500, ownedAgentWindows: 0, ownedWindows: [], ownedAgentWindowsTruncated: 0 });
  assert.equal(f.timers.length, 1); assert.equal(f.timers[0].ms, 5000);
  f.finish(); await Promise.resolve();
  assert.equal(f.order.at(-1), 'exit:0');
});

test('exit snapshots only resolved own windows, caps at 20 and omits private fields', () => {
  const rows = Array.from({ length: 23 }, (_, i) => ({ pid: 10, windowId: String(100 + i), profileName: 'Alpha', keepOpen: i === 0,
    label: 'PRIVATE', url: 'https://private.test' }));
  const f = fixture(() => [...rows, { pid: 11, windowId: 'other' }, { pid: 10, pending: true, seed: 'PRIVATE' }]);
  f.shutdown('stdin_end');
  const props = f.events[1].props;
  assert.equal(props.ownedAgentWindows, 23); assert.equal(props.ownedWindows.length, 20); assert.equal(props.ownedAgentWindowsTruncated, 3);
  assert.deepEqual(props.ownedWindows[0], { windowId: '100', profile: 'Alpha', keepOpen: true });
  assert.doesNotMatch(JSON.stringify(props), /PRIVATE|private|other/);
  f.finish();
});

test('unreadable registry logs unknown ownership and still starts cleanup immediately', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dia-exit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'file'); writeFileSync(file, 'not a directory');
  assert.deepEqual(readRegistry(file), []);
  const f = fixture(() => readRegistry(file, { strict: true }));
  assert.doesNotThrow(() => f.shutdown('SIGTERM'));
  assert.equal(f.events[1].props.ownedAgentWindows, null); assert.equal(f.events[1].props.ownedWindows, null);
  assert.deepEqual(f.order, ['bridge.start', 'bridge.exit', 'stop', 'cleanup']);
  f.finish();
});

test('corrupt registry does not become a zero-window exit', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dia-exit-corrupt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'broken.json'), '{');
  const f = fixture(() => readRegistry(dir, { strict: true })); f.shutdown('stdin_end');
  assert.equal(f.events[1].props.ownedAgentWindows, null); f.finish();
});

test('exit counts only windows this process opened: not an earlier PID holder, an HTTP session or a pending record', () => {
  const rows = [
    { pid: 10, ownerStartTime: 1_000, windowId: '201', profileName: 'Alpha' },
    { pid: 10, windowId: '202', profileName: 'Alpha' },
    { pid: 10, ownerStartTime: 9_000_000, windowId: '203' },
    { pid: 10, sessionId: 's', daemonStartedAt: 'd', windowId: '204' },
    { pid: 10, ownerStartTime: 1_000, pending: true, seed: 'PRIVATE' },
    { pid: 11, ownerStartTime: 1_000, windowId: '205' }
  ];
  const f = fixture(() => rows, { pid: 10, ownerStartTime: 1_000 });
  f.shutdown('stdin_end');
  const props = f.events[1].props;
  assert.equal(props.ownedAgentWindows, 2);
  assert.deepEqual(props.ownedWindows.map(row => row.windowId), ['201', '202']);
  f.finish();
});
