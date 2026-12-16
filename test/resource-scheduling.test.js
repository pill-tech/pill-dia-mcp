import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWindowSweeper } from '../src/window-sweep.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-scheduling-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let held = false;
  const f = { dir, at: 1_000_000, reads: 0, samples: [], sweeps: [], ticks: [] };
  f.acquire = async () => {
    if (held) return null;
    held = true;
    return { assertLeader() { assert.equal(held, true); }, release() { held = false; } };
  };
  f.make = (extra = {}) => createWindowSweeper({ dir, now: () => f.at,
    acquire: f.acquire,
    readInventory: async () => { f.reads++; return { inventory: [] }; }, readRegistry: () => [],
    sweepAgentWindows: async () => [], logger: line => f.sweeps.push(line),
    resourceSample: async sample => { f.samples.push({ ...sample, at: f.at }); return { ok: true }; },
    schedule: tick => { f.ticks.push(tick); return { unref() {} }; }, cancel() {}, ...extra });
  f.stamp = () => JSON.parse(readFileSync(join(dir, 'sweep-schedule'), 'utf8'));
  // b493e7a pre-create sweeps replace the entire legacy stamp under this lock.
  f.legacyCreate = async () => {
    const lock = await f.acquire();
    assert.ok(lock);
    try { writeFileSync(join(dir, 'sweep-last-run'), JSON.stringify({ at: f.at })); }
    finally { lock.release(); }
  };
  return f;
}

test('50 overlapping startups have one sweep and sample; skipped startups are counted once', async t => {
  const f = fixture(t), bridges = Array.from({ length: 50 }, () => f.make());
  await Promise.all(bridges.map(bridge => bridge.start()));
  assert.equal(f.reads, 1); assert.equal(f.sweeps.length, 1); assert.equal(f.samples.length, 1);
  f.at += 60_000;
  for (let i = 0; i < 10; i++) await f.make().run('startup');
  assert.equal(f.sweeps.length, 1);
  f.at += 540_000;
  await Promise.all(f.ticks.map(tick => tick()));
  assert.equal(f.samples.length, 2);
  assert.equal(f.samples.reduce((sum, sample) => sum + sample.skippedStartups, 0), 59);
  f.at += 600_000;
  await f.ticks[0](); assert.equal(f.samples.at(-1).skippedStartups, 0);
  await Promise.all(bridges.map(bridge => bridge.stop()));
});

for (const startup of ['normal', 'skipped', 'stale', 'failed']) test(`timer lands after ${startup} startup`, async t => {
  const f = fixture(t);
  if (startup === 'skipped') await f.make().run('startup');
  let first = true;
  const bridge = f.make({ readInventory: async () => {
    if (first) {
      first = false;
      if (startup === 'failed') throw new Error('unavailable');
      if (startup === 'stale') return { inventory: [], inventoryStale: true };
    }
    return { inventory: [] };
  } });
  await bridge.start();
  f.at += 600_000; await f.ticks[0]();
  assert.equal(f.samples.at(-1).trigger, 'timer'); assert.equal(f.sweeps.at(-1).ok, true);
  const count = f.samples.length;
  f.at += 600_000; await f.ticks[0](); assert.equal(f.samples.length, count + 1);
  await bridge.stop();
});

test('three bridges for 30 minutes, with startups every seven seconds, have three periodic samples', async t => {
  const f = fixture(t), bridges = Array.from({ length: 3 }, () => f.make());
  await Promise.all(bridges.map(bridge => bridge.start()));
  const start = f.at;
  for (let second = 7; second <= 1800; second += 7) {
    f.at = start + second * 1000;
    await f.make().run('startup');
    await f.make().run('create');
    if (Math.floor(second / 600) > Math.floor((second - 7) / 600)) {
      await Promise.all(f.ticks.map(tick => tick()));
    }
  }
  f.at = start + 1800_000; await Promise.all(f.ticks.map(tick => tick()));
  const timers = f.samples.filter(sample => sample.trigger === 'timer');
  assert.equal(timers.length, 3);
  assert.ok(timers.every((sample, index) => Math.abs(sample.at - start - (index + 1) * 600_000) <= 7000));
  await Promise.all(bridges.map(bridge => bridge.stop()));
});

test('legacy pre-create churn cannot erase periodic progress or recount consumed startup skips', async t => {
  const f = fixture(t), bridges = Array.from({ length: 3 }, () => f.make());
  await Promise.all(bridges.map(bridge => bridge.start()));
  const start = f.at;
  let startups = 3;
  for (let second = 1; second <= 1800; second++) {
    f.at = start + second * 1000;
    if (second % 7 === 0) {
      await f.legacyCreate();
      await f.make().run('startup');
      startups++;
    }
    if (second % 600 === 0) await Promise.all(f.ticks.map(tick => tick()));
  }
  const timers = f.samples.filter(sample => sample.trigger === 'timer');
  assert.deepEqual(timers.map(sample => sample.at - start), [600_000, 1200_000, 1800_000]);
  const startupRuns = f.samples.filter(sample => sample.trigger === 'startup').length;
  assert.equal(f.samples.reduce((sum, sample) => sum + sample.skippedStartups, 0), startups - startupRuns);
  await f.legacyCreate();
  f.at += 600_000; await f.ticks[0]();
  assert.equal(f.samples.at(-1).skippedStartups, 0);
  await Promise.all(bridges.map(bridge => bridge.stop()));
});

for (const rich of [false, true]) test(`legacy stamp migration survives rewrites before the first new run, rich=${rich}`, async t => {
  const f = fixture(t), start = f.at;
  writeFileSync(join(f.dir, 'sweep-last-run'), JSON.stringify({ at: start,
    ...(rich ? { timerAt: start - 300_000, skippedThrough: 0 } : {}) }));
  await f.make().run('startup');
  for (let second = 7; second < 600; second += 7) {
    f.at = start + second * 1000;
    await f.legacyCreate();
    await f.make().run('timer');
  }
  f.at = start + 600_000; await f.make().run('timer');
  assert.equal(f.samples[0].trigger, 'timer');
  assert.ok(f.samples[0].at - start <= (rich ? 307_000 : 600_000));
});

test('startup threshold is tunable, create remains unconditional, failed runs do not advance success stamp', async t => {
  const f = fixture(t), bridge = f.make({ startupMinMs: 60_000 });
  await bridge.run('startup'); const initial = f.stamp();
  f.at += 59_999; await bridge.run('startup'); assert.equal(f.samples.length, 1);
  await bridge.run('create'); await bridge.run('create'); assert.equal(f.reads, 3);
  f.at += 60_000; await bridge.run('startup'); assert.equal(f.samples.length, 2);
  assert.equal(f.stamp().timerAt, initial.timerAt);
  const before = f.stamp(); f.at += 120_000;
  await f.make({ readInventory: async () => { throw new Error('unavailable'); } }).run('startup');
  assert.equal(f.stamp().at, before.at);
});

test('startup duration does not make the first scheduled timer miss its interval', async t => {
  const f = fixture(t), start = f.at;
  const bridge = f.make({ resourceSample: async ({ trigger }) => { f.samples.push({ trigger }); f.at += 5000; } });
  await bridge.start();
  f.at = start + 600_000; await f.ticks[0]();
  assert.deepEqual(f.samples.map(sample => sample.trigger), ['startup', 'timer']);
  await bridge.stop();
});

test('idle freeze runs only on the admitted periodic leader tick through mixed-version churn', async t => {
  const f = fixture(t), freezes = [];
  const bridges = Array.from({ length: 3 }, () => f.make({ idleFreeze: async ({ assertLeader }) => {
    assertLeader(); freezes.push(f.at);
  } }));
  await Promise.all(bridges.map(bridge => bridge.start()));
  assert.deepEqual(freezes, []);
  const start = f.at;
  for (let second = 1; second <= 1800; second++) {
    f.at = start + second * 1000;
    if (second % 7 === 0) {
      await f.legacyCreate();
      await bridges[0].run('startup');
      await bridges[0].run('create');
    }
    await Promise.all(f.ticks.map(tick => tick()));
  }
  assert.deepEqual(freezes.map(at => at - start), [600_000, 1200_000, 1800_000]);
  assert.equal(freezes.length, f.samples.filter(sample => sample.trigger === 'timer').length);
  await Promise.all(bridges.map(bridge => bridge.stop()));
});
