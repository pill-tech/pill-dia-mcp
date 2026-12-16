import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { captureTransition, parseProcessSample, resourceProps, createResourceSampler } from '../src/resource-sample.js';
const minute = 60000;
for (const [name, times, metrics, expected] of [
  ['one hot', [0], { gpuPcpu: 16 }, [false]],
  ['two hot eight minutes', [0, 8], { gpuPcpu: 16 }, [false, true]],
  ['startup samples wait for duration', [0, 2, 10], { gpuPcpu: 16 }, [false, false, true]],
  ['WindowServer alone', [0, 10], { windowServerPcpu: 31 }, [false, true]],
  ['cooldown', [0, 10, 20, 30, 40, 50, 60, 70], { gpuPcpu: 16 }, [false, true, false, false, false, false, false, true]],
  ['strict thresholds', [0, 10], { gpuPcpu: 15, windowServerPcpu: 30 }, [false, false]],
  ['missing interval breaks continuity', [0, 30], { gpuPcpu: 16 }, [false, false]]
]) test(name, () => {
  let state = {};
  assert.deepEqual(times.map(time => { state = captureTransition(state, metrics, time * minute); return state.due; }), expected);
});
test('cold and unavailable samples reset capture streak; zero overrides work', () => {
  const hot = captureTransition({}, { gpuPcpu: 16 }, 0);
  for (const metrics of [{}, { gpuPcpu: 0 }]) assert.equal(captureTransition(hot, metrics, 10 * minute).captureStreak, 0);
  assert.equal(captureTransition({}, { gpuPcpu: 1 }, 0, { gpuPct: 0 }).captureStreak, 1);
});
test('WindowServer row uses exact executable name and same ps output', () => {
  const metrics = parseProcessSample('42 1 0 31.0 100 01:00 /System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer -daemon\n43 1 0 99.0 100 01:00 /bin/codex prompt WindowServer');
  assert.equal(metrics.windowServerPcpu, 31); assert.equal(resourceProps(metrics).windowServerPcpu, 31);
});
test('capture cooldown persists across leaders without changing legacy alerts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dia-capture-trigger-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 0; const captures = [], events = [];
  const run = () => createResourceSampler({ dir, now: () => now, origin: 'dev', ps: async () => ({ stdout: '42 1 0 31.0 100 01:00 WindowServer' }),
    emit: (name, fields) => events.push({ name, fields }), capture: async args => captures.push(args) })({ trigger: 'timer', windows: [] });
  await run(); now = 10 * minute; await run(); now = 20 * minute; await run();
  assert.equal(captures.length, 1); assert.equal(captures[0].trigger.windowServerPcpu, 31);
  assert.equal(JSON.parse(readFileSync(join(dir, 'resource-capture-state'))).lastCaptureAt, 10 * minute);
  assert.equal(events.filter(row => row.name === 'resource.alert').length, 0);
});

test('sampler failure breaks hot continuity before the next successful leader', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dia-capture-failure-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  let at = 0, fail = false, captures = 0;
  const run = () => createResourceSampler({ dir, origin: 'dev', now: () => at, emit: () => {}, capture: async () => { captures++; },
    ps: async () => { if (fail) throw new Error('ps error'); return { stdout: '42 1 0 31.0 100 01:00 WindowServer' }; } })({ trigger: 'timer', windows: [] });
  await run(); at = 10 * minute; fail = true; await run(); at = 20 * minute; fail = false; await run();
  assert.equal(captures, 0); at = 30 * minute; await run(); assert.equal(captures, 1);
});
