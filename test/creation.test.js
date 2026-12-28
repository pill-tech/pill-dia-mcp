import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commitCreations, trackCreation } from '../src/creation.js';
import { inventoryCall } from '../src/inventory-context.js';

const settle = async () => { for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve)); };
function fixture() {
  const controller = new AbortController(), closed = [], events = [];
  const call = { tool: 'dia_tab_recreate', signal: controller.signal, creations: [], creationLog: event => events.push(event) };
  const track = (id, create = async () => ({ id })) => inventoryCall.run(call, () => trackCreation(create, {
    kind: 'tab', identify: value => ({ tabId: value.id }), cleanup: async identity => { closed.push(identity.tabId); } }));
  return { controller, call, closed, events, track };
}

test('a deadline closes an uncommitted creation and keeps a committed one', async () => {
  for (const commit of [false, true]) {
    const f = fixture(), creation = f.track('a');
    await creation.result;
    if (commit) creation.commit();
    f.controller.abort(new Error('deadline')); await settle();
    assert.deepEqual(f.closed, commit ? [] : ['a']);
    assert.equal(creation.resource.committed === true, commit);
  }
});

test('close is a no-op once committed', async () => {
  const f = fixture(), creation = f.track('a');
  await creation.result; creation.commit(); await creation.close();
  assert.deepEqual(f.closed, []); assert.equal(creation.resource.status, 'open');
});

test('commitCreations keeps every resource of the call, and a call without any is fine', async () => {
  const f = fixture();
  await Promise.all([f.track('window').result, f.track('tab').result]);
  inventoryCall.run(f.call, () => commitCreations());
  f.controller.abort(new Error('deadline')); await settle();
  assert.deepEqual(f.closed, []);
  assert.doesNotThrow(() => commitCreations()); assert.doesNotThrow(() => commitCreations({ creations: [{}] }));
});

test('a committed creation whose native reply arrives after the deadline is not cleaned up', async () => {
  const f = fixture(), reply = Promise.withResolvers(), creation = f.track('late', () => reply.promise);
  creation.result.catch(() => {}); creation.commit();
  f.controller.abort(new Error('deadline')); reply.resolve({ id: 'late' }); await settle();
  assert.deepEqual(f.closed, []); assert.deepEqual(f.events, []);
});
