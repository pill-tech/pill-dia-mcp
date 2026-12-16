import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wakeBudget, WAKE_BUDGET_MS } from '../src/wake-recovery.js';
import { inventoryCall } from '../src/inventory-context.js';
import { safeLine } from '../src/toollog.js';

test('the shared wake budget caps operations at 15 seconds and aborts the transport', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 0, signal;
  const budget = wakeBudget({ timeoutMs: 100_000, clock: () => clock });
  const steps = [];
  const running = budget.command(steps, 'page_session', 'Page.setWebLifecycleState', () => { signal = inventoryCall.getStore().signal; return new Promise(() => {}); }, 90_000);
  const checked = assert.rejects(running, /Wake deadline/);
  await Promise.resolve(); clock = WAKE_BUDGET_MS; t.mock.timers.tick(WAKE_BUDGET_MS);
  await checked; assert.equal(signal.aborted, true); assert.equal(steps[0].ms, 15_000);
  await assert.rejects(budget.command(steps, 'fresh_session', 'Runtime.evaluate', () => assert.fail('past deadline')), /Wake deadline/);
});

test('per-operation deadlines and cancellation prevent late commands, while cleanup remains bounded', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 0, signal;
  const controller = new AbortController();
  await inventoryCall.run({ signal: controller.signal }, async () => {
    const budget = wakeBudget({ clock: () => clock });
    const running = budget.command([], 'fresh_session', 'Runtime.evaluate', () => { signal = inventoryCall.getStore().signal; return new Promise(() => {}); });
    const checked = assert.rejects(running, /Wake deadline/);
    await Promise.resolve(); clock = 1000; t.mock.timers.tick(1000); await checked;
    assert.equal(signal.aborted, true);
    controller.abort(Error('Tool stopped'));
    await assert.rejects(budget.scope(() => assert.fail('cancelled'), 1000), /Tool stopped/);
    assert.equal(await budget.scope(() => 'restored', 1000, true), 'restored');
    clock = 15_000; await assert.rejects(budget.scope(() => assert.fail('late cleanup'), 1000, true), /Wake deadline/);
  });
});

test('wake metadata drops arbitrary titles, URLs, methods and failure text', () => {
  const row = safeLine({ component: 'windows', kind: 'error', name: 'window.unfreeze', error: { tag: 'frozen_wake_failed' }, props: {
    frozenForMs: 7 * 3_600_000, owner: 'orphaned_agent', ownerAlive: false, keepOpen: true, loadavg: [1, 2, 3],
    pages: [{ targetId: 'abc', title: 'private title', targetInfo: { type: 'page', attached: true, host: 'https://secret.test/path', url: 'https://secret.test/path' },
      steps: [{ step: 'page_session', cdpMethod: 'Page.reload', ms: 1, ok: false, tag: 'secret' }, { step: 'fresh_session', cdpMethod: 'Runtime.evaluate', ms: 2, ok: true, tag: null }] }]
  } });
  assert.equal(row.error.tag, 'frozen_wake_failed'); assert.equal(row.props.pages[0].steps.length, 1);
  assert.equal(row.props.ownerAlive, false); assert.doesNotMatch(JSON.stringify(row), /private|secret|reload|https:/);
});
