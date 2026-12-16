import { test } from 'node:test';
import assert from 'node:assert/strict';
import { provenWindowTargets } from '../src/window-targets.js';
import { closeWindowTargets } from '../src/window-close.js';
import { safeLine } from '../src/toollog.js';

const win = (id, tabs) => ({ id, profiles: [{ name: 'Alpha', tabs }] });
const page = (targetId, url) => ({ type: 'page', targetId, url });

for (const shape of ['exclusive', 'shared-id', 'shared-url', 'duplicate-target', 'blank', 'missing-inventory']) test(`native target proof: ${shape}`, () => {
  const url = shape === 'blank' ? 'about:blank' : 'https://unique.test/';
  const window = win('agent', [{ id: 'tab', url }]);
  const inventory = [window];
  const pages = [page('own', url)];
  if (shape === 'shared-id') inventory.push(win('user', [{ id: 'tab', url }]));
  if (shape === 'shared-url') inventory.push(win('user', [{ id: 'other', url }]));
  if (shape === 'duplicate-target') pages.push(page('foreign', url));
  assert.deepEqual([...provenWindowTargets({ windowId: 'agent' }, { pages, window, inventory: shape === 'missing-inventory' ? undefined : inventory }).keys()], shape === 'exclusive' ? ['own'] : []);
});

for (const proof of ['seed', 'binding', 'lifecycle', 'frozen', 'exclusive-native']) test(`close accepts ${proof} and leaves a foreign page sharing the windowId`, async () => {
  const entry = { windowId: 'agent', seedTargetId: 'anchor' };
  const bindings = new Map();
  const window = win('agent', [{ id: 'own-tab', url: 'https://own.test/' }]);
  const pages = [page('anchor', 'about:blank#created'), page('own', 'https://own.test/'), page('foreign', 'https://foreign.test/')];
  if (proof === 'seed') entry.seedTargetId = 'own';
  if (proof === 'binding') bindings.set('own-tab', { windowId: 'agent', targetId: 'own' });
  if (proof === 'lifecycle') entry.lifecycleTargets = [{ tabId: 'own-tab', targetId: 'own' }];
  if (proof === 'frozen') entry.frozen = { windowId: 11, targetIds: ['own'] };
  const closed = [], skipped = [];
  await closeWindowTargets(entry, { bindings, targets: async () => pages.filter(p => !closed.includes(p.targetId)),
    getWindowForTarget: async () => ({ windowId: 11 }), closeTarget: async id => { closed.push(id); }, assertOwner() {},
    ...(proof === 'exclusive-native' ? { window, inventory: [window] } : {}), onUnproven: row => skipped.push(row) });
  assert.ok(closed.includes('own'));
  assert.ok(!closed.includes('foreign'));
  assert.ok(skipped.some(row => row.targetId === 'foreign' && row.reason === 'target_unproven'));
});

test('native evidence of a dragged tab overrides its old binding and frozen record', () => {
  const entry = { windowId: 'agent', frozen: { targetIds: ['moved'] } };
  const bindings = new Map([['tab', { windowId: 'agent', targetId: 'moved' }]]);
  const window = win('agent', []), destination = win('user', [{ id: 'tab', url: 'https://own.test/' }]);
  assert.equal(provenWindowTargets(entry, { bindings, pages: [page('moved', 'https://own.test/')], window, inventory: [window, destination] }).has('moved'), false);
});

for (const proof of ['binding', 'lifecycle', 'frozen']) {
  for (const native of [false, true]) {
    for (const membership of ['original', 'moved-before', 'moved-between', 'unavailable-before', 'unavailable-between']) {
      test(`seed-absent close: ${proof}, native=${native}, ${membership}`, async () => {
        const entry = { windowId: 'agent', seedTargetId: 'gone', frozen: { windowId: 11 } };
        const bindings = new Map();
        if (proof === 'binding') bindings.set('own-tab', { windowId: 'agent', targetId: 'own' });
        if (proof === 'lifecycle') entry.lifecycleTargets = [{ tabId: 'own-tab', targetId: 'own' }];
        if (proof === 'frozen') entry.frozen.targetIds = ['own'];
        const window = win('agent', [{ id: 'own-tab', url: 'https://own.test/' }]);
        const pages = [page('own', 'https://own.test/'), page('foreign', 'https://foreign.test/')];
        const closed = [], skipped = [];
        let reads = 0;
        const result = await closeWindowTargets(entry, { bindings,
          targets: async () => pages.filter(p => !closed.includes(p.targetId)),
          getWindowForTarget: async id => {
            if (id !== 'own') return { windowId: 11 };
            reads++;
            if (membership === 'unavailable-before' || membership === 'unavailable-between' && reads > 1) throw Error('CDP unavailable');
            return { windowId: membership === 'moved-before' || membership === 'moved-between' && reads > 1 ? 22 : 11 };
          },
          closeTarget: async id => { closed.push(id); }, assertOwner() {},
          ...(native ? { window, inventory: [window] } : {}), onUnproven: row => skipped.push(row)
        });
        assert.deepEqual(closed, membership === 'original' ? ['own'] : []);
        assert.ok(reads >= (membership.endsWith('between') || membership === 'original' ? 2 : 1));
        assert.ok(skipped.some(row => row.targetId === 'foreign' && row.reason === 'target_unproven'));
        if (membership === 'original') assert.equal(result.closedTargets, 1);
      });
    }
    test(`seed-absent close defers without an original CDP window: ${proof}, native=${native}`, async () => {
      const entry = { windowId: 'agent', seedTargetId: 'gone' };
      const bindings = new Map();
      if (proof === 'binding') bindings.set('own-tab', { windowId: 'agent', targetId: 'own' });
      if (proof === 'lifecycle') entry.lifecycleTargets = [{ tabId: 'own-tab', targetId: 'own' }];
      if (proof === 'frozen') entry.frozen = { targetIds: ['own'] };
      const window = win('agent', [{ id: 'own-tab', url: 'https://own.test/' }]);
      const closed = [];
      const result = await closeWindowTargets(entry, { bindings, targets: async () => [page('own', 'https://own.test/')],
        getWindowForTarget: async () => ({ windowId: 22 }), closeTarget: async id => { closed.push(id); }, assertOwner() {},
        ...(native ? { window, inventory: [window] } : {}) });
      assert.deepEqual(closed, []);
      assert.equal(result.reason, 'window_unresolved');
    });
  }
}

test('target_unproven log projection keeps only IDs, host and window IDs', () => {
  for (const name of ['window.freeze', 'window.unfreeze', 'window.close']) {
    const targetId = '436649D213D7401C2F60CC34E4DEF797';
    const line = safeLine({ component: 'windows', kind: 'event', name, props: { skippedTargets: [
      { reason: 'target_unproven', targetId, host: 'chatgpt.com', windowId: 11, anchorWindowId: 11, url: 'https://chatgpt.com/private?secret=x' },
      { reason: 'secret', targetId: 'secret', windowId: 11, anchorWindowId: 11 }
    ] } });
    assert.deepEqual(line.props.skippedTargets, [{ reason: 'target_unproven', targetId, host: 'chatgpt.com', windowId: 11, anchorWindowId: 11 }]);
    assert.doesNotMatch(JSON.stringify(line), /private|secret/);
  }
});

test('pending seed matching refuses a foreign baseline target sharing the new CDP windowId', async () => {
  const { matchAgentSeed } = await import('../src/window-match.js');
  const old = win('user', [{ id: 'old-tab', url: 'https://foreign.test/' }]);
  const own = win('new-window', [{ id: 'new-tab', url: '' }]);
  const seed = 'about:blank#dia-agent-window-unique';
  const entry = { seed, seedTargetId: 'seed', profileName: 'Alpha', beforeWindowIds: ['user'],
    beforeTabsByWindow: [{ id: 'user', tabIds: ['old-tab'] }], beforeTabIds: ['old-tab'], beforeTargetIds: ['foreign'],
    seedProfiles: [{ browserContextId: 'context', profile: 'Alpha' }] };
  const pages = [{ ...page('seed', seed), browserContextId: 'context' }, page('foreign', 'https://foreign.test/')];
  assert.deepEqual((await matchAgentSeed([old, own], entry, pages, async () => ({ windowId: 11 }))).matches, []);
});
