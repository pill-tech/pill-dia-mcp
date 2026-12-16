import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createWindowSweeper } from '../src/window-sweep.js';
import { sweepAgentWindows } from '../src/windows.js';
import { sweepFailureMetadata } from '../src/sweep-metadata.js';
import { logContext, safeLine } from '../src/toollog.js';
import { createAgentWindowFactory } from '../src/agent-window.js';
import { isolatedSweep } from './sweep-fixture.js';

const now = Date.parse('2026-11-17T12:00:00Z');
const secret = 'PRIVATE https://private.test/page?token=secret';
const error = (code, message = secret) => Object.assign(new Error(message), code ? { code } : {});
class SweepFixtureError extends Error {}

const mappings = [
  ['read_inventory', Object.assign(error(), { errorNumber: -1712 }), 'apple_event_timeout', 'APPLE_EVENT_TIMEOUT'],
  ['close_window', error(null, 'osascript timed out after 15000ms'), 'apple_event_timeout', 'APPLE_EVENT_TIMEOUT'],
  ['read_inventory', error(), 'inventory_unavailable', 'Error'],
  ['confirm_inventory', error('INVENTORY_STALE'), 'inventory_unavailable', 'INVENTORY_STALE'],
  ['read_targets', error(), 'cdp_unreachable', 'Error'],
  ['get_target_window', error(), 'cdp_unreachable', 'Error'],
  ['close_target', error('ECONNREFUSED'), 'cdp_unreachable', 'ECONNREFUSED'],
  ['close_window', error(), 'close_failed', 'Error'],
  ['close_window', Object.assign(error(), { errorNumber: -1728 }), 'close_failed', 'NO_SUCH_WINDOW'],
  ['close_target', error(), 'close_failed', 'Error'],
  ['acquire_lock', error('ELOCKED'), 'lock_held', 'ELOCKED'],
  ['assert_leader', error(null, 'Sweep leadership expired'), 'lock_held', 'LEADERSHIP_EXPIRED'],
  ['acquire_lock', error(null, 'Sweep lock helper failed'), 'lock_held', 'LOCK_UNAVAILABLE'],
  ['resource_sample', new SweepFixtureError(secret), 'unexpected', 'SweepFixtureError'],
  ['read_registry', error('EACCES'), 'unexpected', 'EACCES'],
  ['idle_freeze', Object.assign(error(secret), { name: secret }), 'unexpected', 'Error'],
  [secret, secret, 'unexpected', 'NonError'],
  ['sweep_windows', null, 'unexpected', 'NonError'],
  // A bridge's own shutdown aborts whichever step is in flight.
  ...['acquire_lock', 'read_inventory', 'confirm_inventory', 'read_targets', 'close_window', 'close_target', 'resource_sample']
    .map(step => [step, error('SWEEP_STOPPED', 'Sweep stopped'), 'sweep_stopped', 'SWEEP_STOPPED']),
  ['read_inventory', Object.assign(error('SWEEP_STOPPED', 'Sweep stopped'), { nativeCode: -1743, errorNumber: -1712 }), 'sweep_stopped', 'SWEEP_STOPPED'],
  // Every shape a macOS Automation refusal reaches the sweep in.
  ['read_inventory', Object.assign(error(), { errorNumber: -2700, nativeCode: -1743, fallbackReason: 'automation_denied' }), 'automation_denied', 'AUTOMATION_DENIED'],
  ['read_inventory', Object.assign(error(), { nativeCode: -1743 }), 'automation_denied', 'AUTOMATION_DENIED'],
  ['read_inventory', Object.assign(error(), { errorNumber: -1743 }), 'automation_denied', 'AUTOMATION_DENIED'],
  ['read_inventory', Object.assign(error(), { errorNumber: -10004 }), 'automation_denied', 'AUTOMATION_DENIED'],
  ['read_inventory', Object.assign(error(), { errorClass: 'permission_denied' }), 'automation_denied', 'AUTOMATION_DENIED'],
  ['read_inventory', Object.assign(error(), { fallbackReason: 'automation_denied' }), 'automation_denied', 'AUTOMATION_DENIED'],
  ['read_inventory', Object.assign(error(), { stderr: `${secret} Not authorized to send Apple events to Dia. (-1743)` }), 'automation_denied', 'AUTOMATION_DENIED'],
  ['confirm_inventory', Object.assign(error(), { errorNumber: -1743 }), 'automation_denied', 'AUTOMATION_DENIED'],
  ['close_window', Object.assign(error(), { errorNumber: -1743 }), 'automation_denied', 'AUTOMATION_DENIED'],
  // Dia-side failures keep their classes, including the sweep's own deadline.
  ['read_inventory', error(null, 'Sweep deadline exceeded'), 'inventory_unavailable', 'Error'],
  ['read_inventory', Object.assign(error(), { nativeCode: -1712, fallbackReason: 'native_timeout' }), 'inventory_unavailable', 'Error'],
  ['read_inventory', Object.assign(error(), { errorNumber: -600 }), 'inventory_unavailable', 'APP_NOT_RUNNING'],
  ['read_inventory', error('ABORT_ERR', 'aborted'), 'inventory_unavailable', 'ABORT_ERR']
];
for (const [step, cause, failureClass, errorCode] of mappings) test(`sweep cause ${step}: ${failureClass}/${errorCode}`, () => {
  const detail = sweepFailureMetadata(cause, step);
  assert.deepEqual(detail, { failureClass, failedStep: step === secret ? 'unexpected' : step, errorCode });
  assert.doesNotMatch(JSON.stringify(detail), /PRIVATE|private|https|secret/);
});

function fixture(overrides = {}) {
  const state = isolatedSweep(), logs = [];
  const options = { ...state, now: () => now, logger: input => logs.push(safeLine(input)),
    alive: () => false, readInventory: async () => ({ inventory: [] }), readRegistry: () => [],
    sweepAgentWindows: async () => [], targets: async () => [], close: async () => {}, closeTarget: async () => ({ success: true }),
    register() {}, registerIfAbsent() {}, retain() {}, unregister() {}, unregisterPending() {}, ...overrides };
  return { ...state, logs, options, run: trigger => createWindowSweeper(options).run(trigger || 'create') };
}
function failed(f, step, failureClass, code) {
  const line = f.logs.find(line => line.name === 'windows.sweep');
  assert.equal(line.ok, false);
  assert.equal(line.props.failedStep, step);
  assert.deepEqual(line.props.failures, [failureClass]);
  if (code) assert.equal(line.props.errorCode, code);
  assert.equal(line.error.message, `Window sweep failed at ${step}`);
  assert.doesNotMatch(JSON.stringify(line), /PRIVATE|private|https|secret|Operation failed/);
  return line;
}

test('inventory timeout and unavailable snapshots identify the inventory read', async () => {
  for (const [readInventory, expected, code] of [
    [async () => { throw Object.assign(error(), { errorClass: 'apple_event_timeout' }); }, 'apple_event_timeout', 'APPLE_EVENT_TIMEOUT'],
    [async () => null, 'inventory_unavailable', 'INVENTORY_UNAVAILABLE'],
    [async () => ({ inventory: [], inventoryStale: true }), 'inventory_unavailable', 'INVENTORY_STALE']
  ]) {
    const f = fixture({ readInventory }); await f.run(); failed(f, 'read_inventory', expected, code);
  }
});

for (const [dependency, step, failureClass] of [
  ['targets', 'read_targets', 'cdp_unreachable'], ['close', 'close_window', 'close_failed'],
  ['closeTarget', 'close_target', 'close_failed'], ['register', 'register_window', 'unexpected'],
  ['registerIfAbsent', 'register_window', 'unexpected'], ['retain', 'retain_window', 'unexpected'],
  ['unregister', 'unregister_window', 'unexpected'], ['unregisterPending', 'unregister_pending', 'unexpected']
]) test(`caught ${dependency} failures preserve the leaf step`, async () => {
  const cause = new SweepFixtureError(secret);
  const f = fixture({ [dependency]: () => { throw cause; }, sweepAgentWindows: async operations => {
    try { await operations[dependency]('window'); } catch (caught) { assert.equal(caught, cause); operations.onFailure(caught); }
    return [];
  } });
  await f.run(); failed(f, step, failureClass, 'SweepFixtureError');
});

test('confirmation reads retain their own step through nested catch callbacks', async () => {
  let reads = 0;
  const f = fixture({ readInventory: async () => ++reads === 1 ? { inventory: [] } : Promise.reject(error()),
    sweepAgentWindows: async ({ readWindows, onFailure }) => { try { await readWindows(); } catch (cause) { onFailure(cause); } return []; } });
  await f.run(); failed(f, 'confirm_inventory', 'inventory_unavailable');
});

test('registry, leadership, acquire, release, and uncaught sweep failures identify their boundary', async () => {
  for (const [overrides, step, failureClass] of [
    [{ readRegistry: () => { throw error('EACCES'); } }, 'read_registry', 'unexpected'],
    [{ acquire: async () => { throw error('ELOCKED'); } }, 'acquire_lock', 'lock_held'],
    [{ acquire: async () => ({ assertLeader() { throw error(null, 'Sweep leadership expired'); }, release: async () => {} }),
      sweepAgentWindows: async ({ assertLeader }) => { assertLeader(); } }, 'assert_leader', 'lock_held'],
    [{ acquire: async () => ({ assertLeader() {}, release: async () => { throw error('EIO'); } }) }, 'release_lock', 'unexpected'],
    [{ sweepAgentWindows: async () => { throw new SweepFixtureError(secret); } }, 'sweep_windows', 'unexpected']
  ]) { const f = fixture(overrides); await f.run(); failed(f, step, failureClass); }
});

test('target failure during pending expiry keeps the leaf step', async () => {
  const f = fixture({ readRegistry: () => [{ pending: true, seed: 'about:blank#dia-agent-window-test', pid: 123,
    createdAt: new Date(now - 3_600_000).toISOString() }], targets: async () => { throw error('ECONNREFUSED'); } });
  await f.run(); failed(f, 'read_targets', 'cdp_unreachable', 'ECONNREFUSED');
});

test('pending target-window lookup failure keeps the leaf step', async () => {
  const seed = 'about:blank#dia-agent-window-test';
  const f = fixture({ readRegistry: () => [{ pending: true, seed, seedTargetId: 'target', pid: 123,
    beforeWindowIds: [], beforeTabsByWindow: [], beforeTabIds: [], beforeTargetIds: [],
    seedProfiles: [{ profile: 'Alpha', browserContextId: 'default' }],
    createdAt: new Date(now - 3_600_000).toISOString() }], targets: async () => [{ targetId: 'target', type: 'page', url: seed }],
    readInventory: async () => ({ inventory: [{ id: 'new', profiles: [{ name: 'Alpha', tabs: [{ id: 'tab', url: 'about:blank' }] }] }] }),
    getWindowForTarget: async () => { throw error('ECONNRESET'); } });
  await f.run(); failed(f, 'get_target_window', 'cdp_unreachable', 'ECONNRESET');
});

test('a sample failure preserves the actual sweep failure and idle failures still fail the sweep', async () => {
  const f = fixture({ sweepAgentWindows: async ({ targets, onFailure }) => {
    for (let i = 0; i < 2; i++) try { await targets(); } catch (cause) { onFailure(cause); }
    return [];
  }, targets: async () => { throw error('ECONNREFUSED'); }, resourceSample: async () => ({ ok: false }) });
  await f.run('timer');
  const line = f.logs.find(line => line.name === 'windows.sweep');
  assert.equal(line.props.failedStep, 'read_targets'); assert.equal(line.props.errorCode, 'ECONNREFUSED');
  assert.deepEqual(line.props.failures, ['cdp_unreachable']);
  assert.equal(line.props.failedSample, true);
  assert.equal(line.props.failureCode, 'sample_error');
  assert.equal(line.error.message, 'Window sweep failed at read_targets');
  const one = fixture({ idleFreeze: async () => { throw error(); } }); await one.run('timer');
  failed(one, 'idle_freeze', 'unexpected');
});

for (const [name, resourceSample, code] of [
  ['rejected', async () => { throw error(); }, 'sample_error'],
  ['synchronous throw', () => { throw error(); }, 'sample_error'],
  ['missing code', async () => ({ ok: false }), 'sample_error'],
  ['unsafe code', async () => ({ ok: false, failureCode: secret }), 'sample_error'],
  ['ps exit', async () => ({ ok: false, failureCode: 'ps_exit' }), 'ps_exit'],
  ['inventory timeout', async () => ({ ok: false, failureCode: 'inventory_timeout' }), 'inventory_timeout']
]) test(`unavailable resource sample (${name}) is diagnostic only`, async () => {
  const f = fixture({ resourceSample }); await f.run('timer');
  const line = f.logs.find(line => line.name === 'windows.sweep');
  assert.equal(line.ok, true);
  assert.equal(line.props.failedSample, true);
  assert.equal(line.props.failureCode, code);
  assert.deepEqual(line.props.failures, []);
  assert.equal(line.props.failedStep, undefined);
  assert.equal(line.error, undefined);
  assert.doesNotMatch(JSON.stringify(line), /PRIVATE|private|https|secret/);
});

test('a successful partial sample and a suppressed shutdown sample are not failed samples', async () => {
  for (const result of [{ ok: true, failureCode: 'cdp_timeout' }, { ok: false, emitted: false }]) {
    const f = fixture({ resourceSample: async () => result }); await f.run('timer');
    const line = f.logs.find(line => line.name === 'windows.sweep');
    assert.equal(line.ok, true); assert.equal(line.props.failedSample, undefined);
    assert.equal(line.props.failureCode, undefined);
  }
});

test('a negative CDP close response is a close_target failure in the real sweep', async () => {
  const seed = 'about:blank#dia-agent-window-test';
  const entry = { pending: true, seed, seedTargetId: 'target', pid: 123, createdAt: new Date(now).toISOString() };
  const f = fixture({ sweepAgentWindows, readRegistry: () => [entry], registerIfAbsent: () => entry,
    readInventory: async () => ({ inventory: [{ id: 'own', profiles: [{ name: 'Alpha', tabs: [{ id: 'tab', url: seed }] }] }] }),
    targets: async () => [{ targetId: 'target', type: 'page', url: seed }], closeTarget: async () => ({ success: false }) });
  await f.run(); failed(f, 'close_target', 'close_failed');
});

test('schedule write failure records a safe filesystem code', async () => {
  const f = fixture(); mkdirSync(join(f.dir, 'sweep-schedule'));
  await f.run(); failed(f, 'write_schedule', 'unexpected', 'EISDIR');
});

test('normal lock contention is still a skip without an error event', async () => {
  const f = fixture({ acquire: async () => null }); await f.run('startup'); assert.deepEqual(f.logs, []);
});

test('the window-create sweep catch uses the same safe metadata', async () => {
  const logs = [], stop = new Error('test stops before creation'); let reads = 0;
  const create = createAgentWindowFactory({ readInventory: async () => {
    if (++reads > 1) throw stop;
    return { inventory: [{ id: 'user', profiles: [{ name: 'Alpha', tabs: [] }] }] };
  }, readRegistry: () => [], sweepAgentWindows: async () => { throw new SweepFixtureError(secret); } });
  await assert.rejects(logContext.run({ write: input => logs.push(safeLine(input)) }, () => create({ profileName: 'Alpha' })), cause => cause === stop);
  failed({ logs }, 'sweep_windows', 'unexpected', 'SweepFixtureError');
});

test('sweep log projection rejects exception prose and unsafe step/code values', () => {
  const input = { component: 'windows', kind: 'event', name: 'windows.sweep', ok: false,
    props: { failures: ['close_failed', secret], failedStep: 'close_window', errorCode: 'EACCES', message: secret, url: secret },
    error: { tag: 'operation_failed', message: secret } };
  const line = safeLine(input);
  assert.deepEqual(line.props.failures, ['close_failed']);
  assert.equal(line.error.message, 'Window sweep failed at close_window');
  assert.doesNotMatch(JSON.stringify(line), /PRIVATE|private|https|secret/);
  const invalid = safeLine({ ...input, props: { failedStep: secret, errorCode: secret } });
  assert.equal(invalid.props, undefined); assert.equal(invalid.error.message, 'Operation failed');
});
