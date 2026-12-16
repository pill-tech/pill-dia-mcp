import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createWindowSweeper } from '../src/window-sweep.js';
import { createResourceSampler } from '../src/resource-sample.js';
import * as windows from '../src/windows.js';
import { safeLine } from '../src/toollog.js';
import { isolatedSweep } from './sweep-fixture.js';
import { createBridgeActivity } from '../src/bridge-activity.js';
import { pruneBridgeState } from '../src/state-prune.js';

for (const trigger of ['startup', 'timer']) test(`${trigger}: hung ps leaves cleanup successful and records the unavailable sample`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-11-23T07:00:00Z') });
  const state = isolatedSweep(), logs = [], closed = [];
  const activity = createBridgeActivity({ dir: state.dir });
  t.after(() => activity.close());
  const createdAt = new Date(Date.now() - 3_600_000).toISOString();
  let inventory = ['user', 'orphan', 'kept', 'other'].map(id => ({ id, profiles: [{ name: 'Alpha', tabs: [] }] }));
  for (const [id, pid, keepOpen] of [['orphan', 99, false], ['kept', 99, true], ['other', 1, false]]) {
    windows.registerWindow(id, { pid, keepOpen, createdAt, dir: state.dir });
  }
  let entered;
  const sampling = new Promise(resolve => { entered = resolve; });
  const sample = createResourceSampler({ dir: state.dir, emit: (name, fields) => logs.push(safeLine({ component: 'resources', kind: fields.ok === false ? 'error' : 'event', name, ...fields })),
    ps: () => { entered(); return new Promise(() => {}); } });
  // Date is mocked to before this process started, so pruning shares the liveness stub (real pidAlive checks start time).
  const sweeper = createWindowSweeper({ ...state, longLived: null, alive: pid => pid === 1 || pid === process.pid,
    pruneState: options => pruneBridgeState({ ...options, dead: pid => !(pid === 1 || pid === process.pid) }),
    readInventory: async () => ({ inventory }), readRegistry: () => windows.readRegistry(state.dir),
    unregister: id => windows.unregisterWindow(id, state.dir), sweepAgentWindows: windows.sweepAgentWindows,
    targets: async () => [], close: async id => { closed.push(id); inventory = inventory.filter(window => window.id !== id); },
    resourceSample: sample, logger: input => logs.push(safeLine(input)) });
  const work = sweeper.run(trigger);
  await sampling;
  assert.deepEqual(closed, ['orphan']);
  t.mock.timers.tick(5000);
  assert.deepEqual(await work, ['orphan']);
  const resource = logs.find(line => line.name === 'resource.sample');
  assert.equal(resource.ok, false);
  assert.equal(resource.props.failureCode, 'ps_timeout');
  assert.equal(resource.props.stepMs.ps, 5000);
  assert.equal(resource.props.bridgeCountAtFailure, 1);
  assert.equal(resource.props.bridgeCountAtFailureSource, 'activity_registry_pid_probe');
  assert.equal(resource.props.bridgeCountAtFailureAt, Date.now());
  const sweep = logs.find(line => line.name === 'windows.sweep');
  assert.equal(sweep.ok, true, JSON.stringify(sweep));
  assert.equal(sweep.props.closed, 1);
  assert.equal(sweep.props.failedSample, true);
  assert.equal(sweep.props.failureCode, 'ps_timeout');
  assert.equal(sweep.props.failedStep, undefined);
  assert.equal(sweep.error, undefined);
  assert.deepEqual(inventory.map(window => window.id), ['user', 'kept', 'other']);
  const schedule = JSON.parse(readFileSync(join(state.dir, 'sweep-schedule'), 'utf8'));
  assert.equal(schedule.at, Date.now());
  assert.equal(schedule.failedAt, undefined);
});
