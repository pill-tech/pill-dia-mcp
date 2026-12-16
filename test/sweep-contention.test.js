import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createWindowSweeper, acquireSweepLock } from '../src/window-sweep.js';
import { safeLine } from '../src/toollog.js';

test('80 contenders across processes reclaim one stale lock without replacing the winner', { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dia-sweep-contend-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'sweep.lock'), JSON.stringify({ pid: 2147483647, startedAt: Date.now() }));
  const script = `
    import { acquireSweepLock } from ${JSON.stringify(new URL('../src/window-sweep.js', import.meta.url).href)};
    const locks = (await Promise.all(Array.from({length: 10}, () => acquireSweepLock({dir: process.argv[1]})))).filter(Boolean);
    await new Promise((resolve, reject) => process.stdout.write(JSON.stringify({ attempts: 10, leaders: locks.length }) + '\\n', error => error ? reject(error) : resolve()));
    if (locks.length) {
      process.stdin.resume();
      await new Promise(resolve => process.stdin.once('data', resolve));
      locks.forEach(lock => lock.assertLeader());
      await Promise.all(locks.map(lock => lock.release()));
    }
    process.exit(0);
  `;
  const children = Array.from({ length: 8 }, () => spawn(process.execPath, ['--input-type=module', '-e', script, dir], { stdio: ['pipe', 'pipe', 'pipe'] }));
  t.after(() => children.forEach(child => { if (child.exitCode === null) child.kill(); }));
  const exits = children.map(child => once(child, 'exit'));
  const reports = await Promise.all(children.map(child => new Promise((resolve, reject) => {
    let output = '', errors = '';
    child.stderr.on('data', data => { errors += data; });
    child.stdout.on('data', data => { output += data; if (output.includes('\n')) resolve(JSON.parse(output.trim())); });
    child.on('error', reject);
    child.on('close', code => { if (!output) reject(new Error(`contender exited ${code}: ${errors}`)); });
  })));
  assert.equal(reports.reduce((sum, report) => sum + report.attempts, 0), 80);
  assert.equal(reports.reduce((sum, report) => sum + report.leaders, 0), 1);
  children.forEach((child, index) => { if (reports[index].leaders) child.stdin.end('release\n'); });
  assert.ok((await Promise.all(exits)).every(([code]) => code === 0));
  assert.equal(existsSync(join(dir, 'sweep.lock')), false);
});

test('kernel guard is released on owner death without a filesystem stale-lock race', { timeout: 10_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dia-sweep-death-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = `import { acquireSweepLock } from ${JSON.stringify(new URL('../src/window-sweep.js', import.meta.url).href)};
    const lock = await acquireSweepLock({dir: process.argv[1]});
    if (!lock) process.exit(1);
    process.stdout.write('locked\\n'); process.stdin.resume();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const exited = once(child, 'exit');
  await once(child.stdout, 'data');
  child.kill('SIGKILL'); await exited;
  const { acquireSweepLock } = await import('../src/window-sweep.js');
  const successor = await acquireSweepLock({ dir }); assert.ok(successor);
  successor.assertLeader(); await successor.release();
});

test('a dispatched native child retains leadership after SIGKILL of its bridge', { timeout: 10_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dia-sweep-child-death-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => server.close());
  const connected = once(server, 'connection');
  const nativeScript = `const socket = require('node:net').connect(${server.address().port}, '127.0.0.1');
    socket.once('connect', () => process.stdout.write('ready'));`;
  const script = `
    import { createWindowSweeper } from ${JSON.stringify(new URL('../src/window-sweep.js', import.meta.url).href)};
    import { execFileAsync } from ${JSON.stringify(new URL('../src/dia.js', import.meta.url).href)};
    const sweeper = createWindowSweeper({ dir: process.argv[1], logger: () => {},
      readInventory: async () => ({ inventory: [] }), readRegistry: () => [],
      sweepAgentWindows: ({ close }) => close('dead'), close: () => {
        const pending = execFileAsync(process.execPath, ['-e', ${JSON.stringify(nativeScript)}], {maxBuffer:1024});
        pending.child.stdout.once('data', () => process.stdout.write(JSON.stringify({pid:pending.child.pid})+'\\n'));
        return pending;
      }});
    await sweeper.start();`;
  const leader = spawn(process.execPath, ['--input-type=module', '-e', script, dir], { stdio: ['pipe', 'pipe', 'pipe'] });
  let nativePid;
  t.after(() => { if (leader.exitCode === null && leader.signalCode === null) leader.kill('SIGKILL');
    if (nativePid) { try { process.kill(nativePid, 'SIGKILL'); } catch {} } });
  const leaderExit = once(leader, 'exit');
  const [data] = await once(leader.stdout, 'data'); nativePid = JSON.parse(data).pid;
  const [socket] = await connected;
  const nativeExit = once(socket, 'close');
  leader.kill('SIGKILL'); await leaderExit;
  const { acquireSweepLock } = await import('../src/window-sweep.js');
  assert.equal(await acquireSweepLock({ dir }), null, 'bridge death cannot release a native child’s guard');
  process.kill(nativePid, 'SIGKILL'); await nativeExit; nativePid = null;
  const successor = await acquireSweepLock({ dir }); assert.ok(successor); await successor.release();
});

function cooldownFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-cooldown-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = { dir, at: 1_000_000, reads: 0, logs: [], samples: [] };
  f.stamp = () => JSON.parse(readFileSync(join(dir, 'sweep-schedule'), 'utf8'));
  f.make = (extra = {}) => createWindowSweeper({ dir, snapshotFile: join(dir, 'last-good.json'), now: () => f.at,
    readInventory: async () => { f.reads++; throw Object.assign(new Error('osascript timed out'), { errorNumber: -1712 }); },
    readRegistry: () => [], sweepAgentWindows: async () => [], logger: line => f.logs.push(safeLine(line)),
    resourceSample: async sample => { f.samples.push(sample); }, ...extra });
  return f;
}

test('churning startups and timers admit one leader per doubling cooldown, capped at ten minutes', { timeout: 20_000 }, async t => {
  const f = cooldownFixture(t);
  for (const [index, delay] of [60_000, 120_000, 240_000, 480_000, 600_000, 600_000].entries()) {
    await Promise.all(Array.from({ length: 12 }, (_, i) => f.make().run(i % 2 ? 'startup' : 'timer')));
    assert.equal(f.reads, index + 1);
    const line = f.logs.at(-1);
    assert.equal(line.props.failStreak, index + 1); assert.equal(line.props.cooldownMs, delay);
    assert.equal(f.stamp().failedAt, f.at);
    const alreadySkipped = f.stamp().cooldownSkips || 0;
    let skips = 0;
    // Separate instances simulate the serial stream that a concurrency cap misses.
    for (const elapsed of [1, delay / 2, delay - 1]) {
      f.at = f.stamp().failedAt + elapsed;
      for (const trigger of ['startup', 'timer', 'startup', 'timer']) { await f.make().run(trigger); skips++; }
    }
    assert.equal(f.reads, index + 1);
    assert.equal(f.stamp().cooldownSkips, alreadySkipped + skips);
    f.at = f.stamp().failedAt + delay;
  }
  assert.ok(f.logs.slice(1).every(line => line.props.cooldownSkips >= 12));
  f.at += 600_000;
  await f.make().run('timer');
  assert.equal(f.samples.reduce((sum, sample) => sum + sample.skippedStartups, 0), readFileSync(join(f.dir, 'sweep-startup-skips')).length);
  assert.ok(f.logs.at(-1).props.cooldownSkips >= 12);
  f.at += 600_000; await f.make().run('timer');
  assert.equal(f.logs.at(-1).props.cooldownSkips, 0, 'consumed skips are not repeated');
});

test('cooldown starts after slow failure and a fresh process retains it', async t => {
  const f = cooldownFixture(t);
  await f.make({ readInventory: async () => { f.reads++; f.at += 32_000; throw new Error('inventory failed'); } }).run('startup');
  assert.equal(f.stamp().failedAt, 1_032_000);
  f.at += 59_999; await f.make().run('timer'); assert.equal(f.reads, 1);
  f.at++; await f.make().run('startup'); assert.equal(f.reads, 2);
});

for (const [name, readAt] of [['equal', 1_000_000], ['older', 999_999], ['future', 1_000_002], ['string', '1000001'], ['missing', undefined]]) {
  test(`last-good timestamp ${name} does not release cooldown`, async t => {
    const f = cooldownFixture(t); await f.make().run('startup'); f.at++;
    writeFileSync(join(f.dir, 'last-good.json'), JSON.stringify({ readAt, inventory: [] }));
    await f.make().run('timer'); assert.equal(f.reads, 1); assert.equal(f.stamp().cooldownSkips, 1);
  });
}

test('newer last-good releases cooldown but cached inventory never reaches sweep; success resets streak', async t => {
  const f = cooldownFixture(t); await f.make().run('startup');
  f.at++;
  writeFileSync(join(f.dir, 'last-good.json'), JSON.stringify({ readAt: f.at, inventory: [{ id: 'cached-private' }] }));
  let sweeps = 0;
  await f.make({ readInventory: async () => { f.reads++; return { inventory: [] }; },
    sweepAgentWindows: async ({ windows }) => { sweeps++; assert.deepEqual(windows, []); return []; } }).run('timer');
  assert.equal(f.reads, 2); assert.equal(sweeps, 1);
  assert.equal(f.stamp().failedAt, undefined); assert.equal(f.stamp().failStreak, undefined);
  f.at += 600_000; await f.make().run('timer'); assert.equal(f.stamp().failStreak, 1);
});

const denied = () => Object.assign(new Error('Operation failed'), { errorNumber: -2700, nativeCode: -1743, fallbackReason: 'automation_denied' });

test('a denied startup read logs automation_denied and leaves no machine-wide cooldown', async t => {
  const f = cooldownFixture(t);
  await f.make({ readInventory: async () => { f.reads++; throw denied(); } }).run('startup');
  const line = f.logs.at(-1);
  assert.equal(line.ok, false); assert.deepEqual(line.props.failures, ['automation_denied']);
  assert.equal(line.props.failedStep, 'read_inventory'); assert.equal(line.props.errorCode, 'AUTOMATION_DENIED');
  assert.equal(line.props.failStreak, undefined); assert.equal(line.props.cooldownMs, undefined);
  assert.equal(f.stamp().failedAt, undefined); assert.equal(f.stamp().failStreak, undefined);
  // Another bridge, whose Automation context may be allowed, reads at once.
  f.at++; await f.make().run('startup'); assert.equal(f.reads, 2);
  assert.equal(f.stamp().failStreak, 1, 'its real Dia failure still starts the cooldown');
});

test('a denied read neither clears nor extends a real Dia cooldown', async t => {
  const f = cooldownFixture(t);
  await f.make().run('timer');
  const real = f.stamp();
  assert.equal(real.failStreak, 1);
  f.at = real.failedAt + 60_000;
  await f.make({ readInventory: async () => { f.reads++; throw denied(); } }).run('startup');
  assert.equal(f.reads, 2);
  assert.equal(f.stamp().failedAt, real.failedAt); assert.equal(f.stamp().failStreak, 1);
  await f.make().run('timer'); assert.equal(f.reads, 3, 'the expired cooldown admits the next reader');
  assert.equal(f.stamp().failStreak, 2); assert.equal(f.logs.at(-1).props.cooldownMs, 120_000);
});

for (const [name, extra] of [
  ['inventory read', f => ({ readInventory: () => { f.reads++; f.entered(); return new Promise(() => {}); } })],
  ['target read', f => ({ readInventory: async () => { f.reads++; return { inventory: [] }; },
    sweepAgentWindows: async ({ targets }) => { f.entered(); await targets(); return []; }, targets: () => new Promise(() => {}) })]
]) test(`a bridge stopped during its startup ${name} logs sweep_stopped and leaves no cooldown`, async t => {
  const f = cooldownFixture(t);
  const entered = new Promise(resolve => { f.entered = resolve; });
  const sweeper = f.make({ resourceSample: undefined, ...extra(f) });
  const started = sweeper.start();
  await entered;
  await sweeper.stop(); await started;
  const line = f.logs.find(line => line.name === 'windows.sweep');
  assert.equal(line.ok, false); assert.deepEqual(line.props.failures, ['sweep_stopped']);
  assert.equal(line.props.errorCode, 'SWEEP_STOPPED'); assert.equal(line.props.trigger, 'startup');
  assert.equal(line.props.failStreak, undefined);
  assert.equal(f.stamp().failedAt, undefined); assert.equal(f.stamp().failStreak, undefined);
  f.at++; await f.make().run('startup'); assert.equal(f.reads, 2, 'the next bridge is not held off');
});

test('a stop after a real Dia failure is recorded keeps that failure\'s cooldown', async t => {
  const f = cooldownFixture(t);
  // The sample runs after the failure is recorded and before the stamp is written.
  const sweeper = f.make({ resourceSample: async () => { sweeper.stop(); } });
  await sweeper.start();
  assert.deepEqual(f.logs.at(-1).props.failures, ['apple_event_timeout']);
  assert.equal(f.stamp().failStreak, 1); assert.equal(f.stamp().failedAt, f.at);
});

for (const [name, patch] of [
  ['missing streak', { failedAt: 1_000_000 }], ['missing time', { failStreak: 2 }],
  ['future time', { failedAt: 1_000_001, failStreak: 2 }], ['negative time', { failedAt: -1, failStreak: 2 }],
  ['string time', { failedAt: '1000000', failStreak: 2 }], ['zero streak', { failedAt: 1_000_000, failStreak: 0 }],
  ['fractional streak', { failedAt: 1_000_000, failStreak: 1.5 }], ['unsafe streak', { failedAt: 1_000_000, failStreak: 1e30 }]
]) test(`invalid failure stamp ${name} cannot strand a new reader`, async t => {
  const f = cooldownFixture(t); writeFileSync(join(f.dir, 'sweep-schedule'), JSON.stringify(patch));
  await f.make().run('timer'); assert.equal(f.reads, 1); assert.equal(f.stamp().failStreak, 1);
});

test('env base override doubles and caps at interval; invalid bases use the default', async t => {
  const f = cooldownFixture(t);
  const previous = process.env.DIA_SWEEP_FAILURE_COOLDOWN_MS;
  process.env.DIA_SWEEP_FAILURE_COOLDOWN_MS = '125';
  t.after(() => { if (previous === undefined) delete process.env.DIA_SWEEP_FAILURE_COOLDOWN_MS; else process.env.DIA_SWEEP_FAILURE_COOLDOWN_MS = previous; });
  await f.make({ intervalMs: 200 }).run('timer'); assert.equal(f.logs.at(-1).props.cooldownMs, 125);
  f.at += 125; await f.make({ intervalMs: 200 }).run('timer'); assert.equal(f.logs.at(-1).props.cooldownMs, 200);
  f.at += 200; await f.make({ failureCooldownMs: -1, intervalMs: 200 }).run('timer'); assert.equal(f.logs.at(-1).props.cooldownMs, 200);
});

test('mixed writers preserve failure fields and cadence; pre-29 writers touch only legacy stamp', async t => {
  const f = cooldownFixture(t); await f.make().run('startup');
  await f.make().run('startup');
  const before = f.stamp(); f.at++;
  // 508a5d6 reads the whole schedule and spreads it when advancing success.
  // Replay that writer under the same guard, including its legacy {at} write.
  const lock = await acquireSweepLock({ dir: f.dir, now: () => f.at });
  try {
    const stamp = f.stamp();
    const previousAnchor = stamp.timerAt ?? stamp.at;
    const anchor = previousAnchor ?? f.at;
    writeFileSync(join(f.dir, 'sweep-schedule'), JSON.stringify({ ...stamp, at: f.at, timerAt: anchor }));
    writeFileSync(join(f.dir, 'sweep-last-run'), JSON.stringify({ at: f.at }));
  } finally { await lock.release(); }
  assert.equal(f.stamp().failedAt, before.failedAt); assert.equal(f.stamp().failStreak, before.failStreak);
  assert.equal(f.stamp().cooldownSkips, before.cooldownSkips);
  await f.make().run('timer'); assert.equal(f.reads, 1);
  f.at += 600_000; await f.make().run('timer'); assert.equal(f.reads, 2);
  // A schedule rewritten without the new fields is a healthy legacy input.
  writeFileSync(join(f.dir, 'sweep-schedule'), JSON.stringify({ at: f.at - 600_000, timerAt: f.at - 600_000, skippedThrough: 0 }));
  await f.make().run('timer'); assert.equal(f.reads, 3); assert.equal(f.stamp().failStreak, 1);
});
