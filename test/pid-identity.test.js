import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPidAlive, readProcessStartTime, pidAlive, entryAlive, ownerMatches, recoverSessions, publishSessions,
  ownProcessStartTime, START_SKEW_MS } from '../src/session-owner.js';
import { classifyWindows, sweepAgentWindows, expireDeadPendingWindows, registerWindow, registerPendingWindow, readRegistry,
  pidAlive as windowsPidAlive } from '../src/windows.js';
import { acquireSweepLock } from '../src/window-sweep.js';
import { pruneBridgeState } from '../src/state-prune.js';
import { keepOpenOrphanReport } from '../src/log-report.js';

// 87604816's owner wrote its record in November; the process now holding its
// PID was born seconds before the 3 Dec sweep.
const NOV = '2026-11-23T00:00:00.000Z';
const BORN = Date.parse('2026-12-03T04:36:10.000Z');
const gone = () => { throw Object.assign(new Error('no such process'), { code: 'ESRCH' }); };
const denied = () => { throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); };
const fake = (start, kill = () => {}) => {
  const calls = [];
  const alive = createPidAlive({ kill, readStartTime: pid => { calls.push(pid); return typeof start === 'function' ? start(pid) : start; } });
  return { alive, calls };
};
const window = id => ({ id, profiles: [{ name: 'Alpha', tabs: [{ id: 1 }] }] });
const tempDir = () => mkdtempSync(join(tmpdir(), 'dia-pid-identity-'));

async function withChild(fn) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  try { return await fn(child.pid); }
  finally {
    child.kill('SIGKILL');
    await new Promise(resolve => child.exitCode !== null || child.signalCode !== null ? resolve() : child.once('exit', resolve));
  }
}

test('a dead PID is dead without running ps', () => {
  const { alive, calls } = fake(BORN, gone);
  assert.equal(alive(18026, { createdAt: NOV }), false);
  assert.equal(alive(18026), false);
  assert.deepEqual(calls, []);
});

test('invalid PIDs are never alive', () => {
  const { alive, calls } = fake(BORN);
  for (const pid of [0, -1, 1.5, '18026', null, undefined]) assert.equal(alive(pid, { createdAt: NOV }), false, String(pid));
  assert.deepEqual(calls, []);
});

test('without an identity, liveness is kill(pid, 0) and ps never runs', () => {
  const { alive, calls } = fake(BORN);
  assert.equal(alive(18026), true);
  assert.equal(alive(18026, {}), true);
  assert.equal(alive(18026, { createdAt: 'not a date' }), true);
  assert.equal(fake(BORN, denied).alive(18026), true);
  assert.deepEqual(calls, []);
});

test('a legacy record whose PID was recycled after it was written is dead', () => {
  const { alive } = fake(BORN);
  assert.equal(alive(18026, { createdAt: NOV }), false);
  assert.equal(alive(18026, { createdAt: new Date(BORN - START_SKEW_MS - 1).toISOString() }), false);
});

test('a legacy record written after its live owner started stays alive', () => {
  const { alive } = fake(BORN);
  assert.equal(alive(18026, { createdAt: '2026-12-03T05:00:00.000Z' }), true);
  // ps lstart truncates to the second; the skew covers it and small clock steps.
  assert.equal(alive(18026, { createdAt: new Date(BORN - START_SKEW_MS).toISOString() }), true);
  assert.equal(alive(18026, { createdAt: BORN - 1000 }), true, 'numeric timestamps (sweep lock startedAt)');
});

test('an HTTP daemon record is checked against daemonStartedAt, not window createdAt', () => {
  const { alive } = fake(BORN);
  const entry = { sessionId: 's', daemonStartedAt: NOV, createdAt: '2026-12-03T05:00:00.000Z' };
  assert.equal(alive(18026, entry), false);
  assert.equal(alive(18026, { ...entry, daemonStartedAt: '2026-12-03T04:40:00.000Z' }), true);
  assert.equal(alive(18026, { ...entry, daemonStartedAt: 'garbage' }), true, 'falls back to createdAt');
  assert.equal(alive(18026, { createdAt: '2026-12-03T05:00:00.000Z', daemonStartedAt: NOV }), true, 'stdio entries ignore daemonStartedAt');
});

test('a recorded ownerStartTime must match the live process start', () => {
  const { alive } = fake(BORN);
  assert.equal(alive(18026, { ownerStartTime: BORN }), true);
  assert.equal(alive(18026, { ownerStartTime: BORN + 999 }), true);
  assert.equal(alive(18026, { ownerStartTime: BORN - START_SKEW_MS }), true);
  assert.equal(alive(18026, { ownerStartTime: BORN - START_SKEW_MS - 1 }), false);
  assert.equal(alive(18026, { ownerStartTime: BORN + START_SKEW_MS + 1 }), false);
  // A fast wrap: the record is recent, so createdAt alone would accept it.
  assert.equal(alive(18026, { ownerStartTime: BORN - 60_000, createdAt: new Date(BORN + 1000).toISOString() }), false);
});

test('EPERM still checks identity', () => {
  assert.equal(fake(BORN, denied).alive(18026, { createdAt: NOV }), false);
  assert.equal(fake(BORN, denied).alive(18026, { ownerStartTime: BORN }), true);
});

test('a ps failure while kill says alive is conservative', () => {
  const alive = createPidAlive({ kill: () => {}, readStartTime: () => { throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); } });
  assert.equal(alive(18026, { createdAt: NOV }), true);
  assert.equal(alive(18026, { ownerStartTime: 1 }), true);
});

test('ps finding no process re-checks kill', () => {
  let exited = false;
  const alive = createPidAlive({ kill: () => { if (exited) gone(); }, readStartTime: () => { exited = true; return null; } });
  assert.equal(alive(18026, { createdAt: NOV }), false);
  assert.equal(createPidAlive({ kill: () => {}, readStartTime: () => null })(18026, { createdAt: NOV }), true);
});

test('start times are cached per PID briefly; this process forever', () => {
  let at = 0;
  const calls = [];
  const alive = createPidAlive({ kill: () => {}, now: () => at, readStartTime: pid => { calls.push(pid); return BORN; } });
  alive(18026, { createdAt: NOV }); alive(18026, { createdAt: NOV }); alive(18027, { createdAt: NOV });
  assert.deepEqual(calls, [18026, 18027]);
  at = 2_000;
  alive(18026, { createdAt: NOV });
  alive(process.pid, { createdAt: NOV });
  at = 10_000_000;
  alive(process.pid, { createdAt: NOV });
  assert.deepEqual(calls, [18026, 18027, 18026, process.pid]);
});

test('readProcessStartTime separates a gone PID from a ps failure', () => {
  const lstart = 'Thu Dec  3 04:36:10 2026';
  assert.equal(readProcessStartTime(1, { exec: () => `${lstart}\n` }), Date.parse(lstart));
  assert.equal(readProcessStartTime(1, { exec: () => '\n' }), null);
  assert.equal(readProcessStartTime(1, { exec: () => { throw Object.assign(new Error('exit 1'), { status: 1, signal: null, stdout: '' }); } }), null);
  assert.throws(() => readProcessStartTime(1, { exec: () => 'not a date\n' }));
  assert.throws(() => readProcessStartTime(1, { exec: () => { throw Object.assign(new Error('spawnSync /bin/ps ETIMEDOUT'), { code: 'ETIMEDOUT', status: null, signal: 'SIGTERM', stdout: '' }); } }));
  assert.throws(() => readProcessStartTime(1, { exec: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } }));
});

test('ownerMatches refuses a record from an earlier holder of the same PID', () => {
  assert.equal(ownerMatches({ pid: 7, ownerStartTime: BORN }, { pid: 7, ownerStartTime: BORN + 1000 }), true);
  assert.equal(ownerMatches({ pid: 7, ownerStartTime: BORN - 60_000 }, { pid: 7, ownerStartTime: BORN }), false);
  assert.equal(ownerMatches({ pid: 7 }, { pid: 7, ownerStartTime: BORN }), true, 'legacy records still match');
  assert.equal(ownerMatches({ pid: 7, ownerStartTime: BORN }, { pid: 7 }), true);
});

test('the HTTP daemon rule: unreadable heartbeat is conservative only for the real daemon', () => {
  const dir = tempDir();
  const entry = { pid: 18026, sessionId: 'session', daemonStartedAt: NOV, createdAt: NOV, windowId: '87604816' };
  // Same daemon, sessions/<pid>.json missing: never sweep another live daemon.
  assert.equal(entryAlive(entry, { dir, alive: fake(Date.parse(NOV) - 1000).alive }), true);
  assert.equal(entryAlive(entry, { dir, alive: createPidAlive({ kill: () => {}, readStartTime: () => { throw new Error('ps hung'); } }) }), true);
  // The daemon died and its PID went to a new process: dead, heartbeat missing.
  assert.equal(entryAlive(entry, { dir, alive: fake(BORN).alive, now: BORN }), false);
  // A stale heartbeat from that daemon does not keep it alive either.
  mkdirSync(join(dir, 'sessions'));
  writeFileSync(join(dir, 'sessions', '18026.json'), JSON.stringify({ pid: 18026, daemonStartedAt: NOV, heartbeatAt: BORN - 60_000, sessions: ['session'] }));
  assert.equal(entryAlive(entry, { dir, alive: fake(BORN).alive, now: BORN }), false);
  // The crash grace for a dead daemon still applies.
  assert.equal(entryAlive(entry, { dir, alive: fake(BORN).alive, now: BORN - 50_000 }), true);
  // The 1-argument stubs older tests use still work.
  assert.equal(entryAlive({ pid: 123, createdAt: NOV }, { alive: pid => pid === 123 }), true);
});

test('classification and the sweep treat a recycled owner as orphaned', async () => {
  const entry = { windowId: '87604816', pid: 18026, label: 'kept', profileName: 'Alpha', keepOpen: false, createdAt: NOV };
  const recycled = fake(BORN).alive, owner = fake(Date.parse(NOV) - 1000).alive;
  assert.equal(classifyWindows([window('87604816')], [entry], { pid: 1, alive: recycled })[0].owner, 'orphaned_agent');
  assert.equal(classifyWindows([window('87604816')], [entry], { pid: 1, alive: owner })[0].owner, 'other_agent');
  // The same window with keepOpen (the real 87604816) is reported, never swept.
  assert.equal(keepOpenOrphanReport([{ ...entry, keepOpen: true }], BORN, recycled).count, 1);
  assert.equal(keepOpenOrphanReport([{ ...entry, keepOpen: true }], BORN, owner).count, 0);

  const sweep = async (alive, registry) => {
    const closed = [];
    await sweepAgentWindows({ windows: [window('87604816')], registry, alive, close: async id => { closed.push(id); },
      unregister: () => {}, unregisterPending: () => {}, register: () => {}, now: BORN });
    return closed;
  };
  assert.deepEqual(await sweep(recycled, [entry]), ['87604816']);
  assert.deepEqual(await sweep(owner, [entry]), []);
  assert.deepEqual(await sweep(recycled, [{ ...entry, keepOpen: true }]), []);
});

test('a dead pending owner on a recycled PID expires', async () => {
  const entry = { pending: true, seed: 'about:blank#dia-agent-window-92', pid: 18026, profileName: 'Alpha', createdAt: NOV };
  const run = async alive => {
    let looked = 0;
    await expireDeadPendingWindows({ windows: [], registry: [entry], alive, now: BORN,
      targets: async () => { looked++; return []; }, getWindowForTarget: async () => null,
      refreshRegistry: () => [], unregisterPending: () => {}, registerIfAbsent: () => {}, retain: () => {} });
    return looked;
  };
  assert.equal(await run(fake(BORN).alive), 1, 'recycled owner: expiry proceeds');
  assert.equal(await run(fake(Date.parse(NOV) - 1000).alive), 0, 'live owner: kept');
});

test('a recycled PID cannot hold the sweep lock', async () => {
  const dir = tempDir();
  const startedAt = BORN - 10_000;
  writeFileSync(join(dir, 'sweep.lock'), JSON.stringify({ pid: 18026, startedAt, token: 'old' }));
  const held = await acquireSweepLock({ dir, now: () => startedAt + 1000, alive: fake(startedAt - 1000).alive });
  assert.equal(held, null);
  const lock = await acquireSweepLock({ dir, now: () => startedAt + 1000, alive: fake(BORN).alive });
  assert.ok(lock);
  await lock.release();
});

test('session recovery and state pruning see through a recycled daemon PID', async () => {
  const dir = tempDir();
  mkdirSync(join(dir, 'sessions')); mkdirSync(join(dir, 'bridges'));
  const sessionFile = join(dir, 'sessions', '18026.json');
  writeFileSync(sessionFile, JSON.stringify({ pid: 18026, daemonStartedAt: NOV, heartbeatAt: Date.parse(NOV), sessions: ['lost'] }));
  assert.deepEqual(recoverSessions({ dir, pid: 1, alive: fake(Date.parse(NOV) - 1000).alive, now: BORN }), []);
  assert.deepEqual(recoverSessions({ dir, pid: 1, alive: fake(BORN).alive, now: BORN }).map(row => row.sessionId), ['lost']);
  // New heartbeats carry the owner start time and recovery honours it.
  writeFileSync(sessionFile, JSON.stringify({ pid: 18026, daemonStartedAt: '2026-12-03T05:00:00.000Z', ownerStartTime: BORN - 60_000, heartbeatAt: BORN, sessions: ['again'] }));
  assert.deepEqual(recoverSessions({ dir, pid: 1, alive: fake(BORN).alive, now: BORN }).map(row => row.sessionId), ['again']);

  await withChild(async pid => {
    writeFileSync(join(dir, 'sessions', `${pid}.json`), JSON.stringify({ pid, daemonStartedAt: NOV, heartbeatAt: Date.parse(NOV), recoveredAt: Date.parse(NOV), sessions: [] }));
    writeFileSync(join(dir, 'bridges', `${pid}.json`), JSON.stringify({ pid, startedAt: Date.parse(NOV), used: true }));
    const pruned = await pruneBridgeState({ dir, inventory: [], registry: [], unlinkGuards: async () => [] });
    assert.equal(existsSync(join(dir, 'sessions', `${pid}.json`)), false);
    assert.equal(existsSync(join(dir, 'bridges', `${pid}.json`)), false);
    assert.ok(pruned.sessions >= 1 && pruned.bridges === 1);
  });
});

test('new records and heartbeats carry this process start time', async () => {
  const own = ownProcessStartTime();
  assert.ok(Number.isFinite(own), 'ps lstart for this process');
  const dir = tempDir();
  registerWindow('92001', { label: 'mine', profileName: 'Alpha', dir });
  registerPendingWindow('about:blank#dia-agent-window-92002', { profileName: 'Alpha', dir });
  // Copies keep the original owner's identity; other PIDs never get ours.
  registerWindow('92003', { pid: 18026, createdAt: NOV, dir });
  registerWindow('92004', { pid: process.pid, createdAt: NOV, dir });
  registerWindow('92005', { pid: 18026, createdAt: NOV, ownerStartTime: BORN, dir });
  const rows = Object.fromEntries(readRegistry(dir).map(row => [row.windowId || 'pending', row]));
  assert.equal(rows['92001'].ownerStartTime, own);
  assert.equal(rows.pending.ownerStartTime, own);
  assert.equal(Object.hasOwn(rows['92003'], 'ownerStartTime'), false);
  assert.equal(Object.hasOwn(rows['92004'], 'ownerStartTime'), false, 'a record older than this process is not ours');
  assert.equal(rows['92005'].ownerStartTime, BORN);
  assert.equal(pidAlive(process.pid, rows['92001']), true);
  assert.equal(ownerMatches(rows['92001']), true);

  publishSessions({ dir, daemonStartedAt: new Date().toISOString(), sessions: ['s'] });
  assert.equal(JSON.parse(readFileSync(join(dir, 'sessions', `${process.pid}.json`), 'utf8')).ownerStartTime, own);
});

test('real ps: a freshly spawned process cannot pass for a November owner', async () => {
  assert.equal(windowsPidAlive, pidAlive);
  let childPid;
  await withChild(async pid => {
    childPid = pid;
    assert.equal(pidAlive(pid), true);
    assert.equal(pidAlive(pid, { createdAt: new Date(Date.now() + 60_000).toISOString() }), true);
    assert.equal(pidAlive(pid, { createdAt: NOV }), false);
    const start = readProcessStartTime(pid);
    assert.ok(Math.abs(start - Date.now()) < 60_000, 'lstart parses to now');
    assert.equal(pidAlive(pid, { ownerStartTime: start }), true);
    assert.equal(classifyWindows([window('87604816')], [{ windowId: '87604816', pid, keepOpen: true, createdAt: NOV }], { pid: 1 })[0].owner, 'orphaned_agent');
  });
  assert.equal(pidAlive(childPid), false);
  assert.equal(pidAlive(childPid, { createdAt: NOV }), false);
});
