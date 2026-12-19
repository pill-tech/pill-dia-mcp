// A Standard call that finds Dia closed starts it in debug mode before its first
// Apple Event; read-only calls, sweeps and calls that never heal never launch it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertDiaRunningForReads, setDiaRunningCheck, setDiaDebugLaunch, DIA_NOT_RUNNING } from '../src/dia.js';
import { inventoryCall } from '../src/inventory-context.js';
import { healCdp } from '../src/cdp.js';

process.env.DIA_AUTO_HEAL = '1'; // read at call time; the last test turns it off itself

function world(t, { running = false, launchFails = false } = {}) {
  const calls = { checks: 0, launches: 0 };
  const previousCheck = setDiaRunningCheck(async () => { calls.checks++; return running; });
  const previousLaunch = setDiaDebugLaunch(async () => { calls.launches++; if (launchFails) throw new Error('relaunch failed'); });
  t.after(() => { setDiaRunningCheck(previousCheck); setDiaDebugLaunch(previousLaunch); });
  const as = store => inventoryCall.run(store, () => assertDiaRunningForReads());
  return { calls, as };
}

test('a Standard call with Dia closed launches it in debug mode once, then trusts it running for a while', async t => {
  const w = world(t);
  await w.as({ caller: 'tool', noAutoHeal: false, noLaunch: false });
  assert.deepEqual(w.calls, { checks: 1, launches: 1 });
  await w.as({ caller: 'tool', noAutoHeal: false, noLaunch: false });
  assert.deepEqual(w.calls, { checks: 1, launches: 1 }, 'no pgrep or relaunch right after a launch');
});

test('a Standard call with Dia running sends nothing extra, and a failed launch falls through to the Apple Event', async t => {
  const running = world(t, { running: true });
  await running.as({ caller: 'tool', noLaunch: false });
  await running.as({ caller: 'tool', noLaunch: false });
  assert.deepEqual(running.calls, { checks: 1, launches: 0 }, 'one pgrep, cached');
  const failing = world(t, { launchFails: true });
  await failing.as({ caller: 'tool', noLaunch: false });
  await failing.as({ caller: 'tool', noLaunch: false });
  assert.deepEqual(failing.calls, { checks: 2, launches: 2 }, 'a failed launch is not cached as running; the heal cooldown bounds retries');
});

test('read-only calls and sweeps never launch: they refuse a closed Dia', async t => {
  const w = world(t);
  await assert.rejects(w.as({ caller: 'tool', noAutoHeal: true, noLaunch: true }), error => error.message === DIA_NOT_RUNNING && error.tag === 'dia_not_running');
  await assert.rejects(w.as({ caller: 'sweep', noAutoHeal: true, noLaunch: true }), { tag: 'dia_not_running' });
  assert.equal(w.calls.launches, 0);
});

test('calls that never heal, calls outside a tool and DIA_AUTO_HEAL=0 neither check nor launch', async t => {
  const w = world(t);
  await w.as({ caller: 'tool', noAutoHeal: true, noLaunch: false });
  await assertDiaRunningForReads();
  const previous = process.env.DIA_AUTO_HEAL;
  process.env.DIA_AUTO_HEAL = '0';
  t.after(() => { if (previous === undefined) delete process.env.DIA_AUTO_HEAL; else process.env.DIA_AUTO_HEAL = previous; });
  await w.as({ caller: 'tool', noLaunch: false });
  assert.deepEqual(w.calls, { checks: 0, launches: 0 });
});

test('a failed launch of a closed Dia leaves no heal cooldown, so the next CDP heal still runs', async () => {
  const runs = [];
  await assert.rejects(healCdp(async () => { runs.push('not_running'); throw new Error('cold start still loading'); }, { reason: 'not_running' }), /did not fix it/);
  await healCdp(async () => { runs.push('port_down'); return {}; });
  assert.deepEqual(runs, ['not_running', 'port_down'], 'the real heal is not refused by the cooldown');
  // More launches of a closed Dia stay bounded by their own cooldown.
  await assert.rejects(healCdp(async () => { runs.push('launch again'); }, { reason: 'not_running' }), /under a minute ago/);
  assert.deepEqual(runs, ['not_running', 'port_down']);
  // A failed real heal still starts the cooldown.
  await assert.rejects(healCdp(async () => { throw new Error('relaunch failed'); }), /did not fix it/);
  await assert.rejects(healCdp(async () => { runs.push('blocked'); }), /under a minute ago/);
  assert.deepEqual(runs, ['not_running', 'port_down']);
});
