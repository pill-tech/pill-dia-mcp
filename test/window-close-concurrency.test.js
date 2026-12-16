import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeWindowTargets } from '../src/window-close.js';
import { matchAgentSeed } from '../src/window-match.js';
import { inventoryCall } from '../src/inventory-context.js';
import { LOOKUP_CONCURRENCY, mapLimit } from '../src/map-limit.js';

const win = (id, tabs) => ({ id, profiles: [{ name: 'Alpha', tabs }] });
const page = (targetId, url) => ({ type: 'page', targetId, url });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// A getWindowForTarget stand-in that tracks how many lookups overlap.
function lookups(windowFor, { ms = 15, fail = () => null } = {}) {
  const stats = { inFlight: 0, maxInFlight: 0, started: 0, calls: [] };
  stats.get = async id => {
    stats.started++; stats.calls.push(id);
    stats.inFlight++; stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    try {
      await delay(ms);
      const error = fail(id, stats);
      if (error) throw error;
      return { windowId: windowFor(id) };
    } finally { stats.inFlight--; }
  };
  return stats;
}

function closeFixture() {
  const pages = [page('anchor', 'about:blank#created')];
  for (let i = 0; i < 150; i++) pages.push(page(`other-${i}`, `https://other-${i}.test/`));
  pages.splice(40, 0, page('foreign-a', 'https://foreign-a.test/'));
  pages.splice(90, 0, page('own', 'https://own.test/'));
  pages.splice(120, 0, page('foreign-b', 'https://foreign-b.test/'));
  pages.push({ type: 'iframe', targetId: 'frame', url: 'https://frame.test/' });
  const entry = { windowId: 'agent', seedTargetId: 'anchor', lifecycleTargets: [{ tabId: 'own-tab', targetId: 'own' }] };
  const windowFor = id => ['anchor', 'own', 'foreign-a', 'foreign-b'].includes(id) ? 11 : 1000;
  return { pages, entry, windowFor };
}

function closeDeps(pages, stats, extra = {}) {
  const closed = [], skipped = [];
  let closeInFlight = 0, maxCloseInFlight = 0;
  return { closed, skipped, get maxCloseInFlight() { return maxCloseInFlight; }, deps: {
    bindings: new Map(), targets: async () => pages.filter(p => !closed.includes(p.targetId)),
    getWindowForTarget: stats.get, assertOwner() {},
    closeTarget: async id => { closeInFlight++; maxCloseInFlight = Math.max(maxCloseInFlight, closeInFlight); await delay(5); closed.push(id); closeInFlight--; },
    onUnproven: row => skipped.push(row), ...extra } };
}

test('mapLimit keeps order, bounds concurrency and stops after a rejection', async () => {
  assert.deepEqual(await mapLimit([], 8, async () => 1), []);
  let inFlight = 0, max = 0;
  const out = await mapLimit(Array.from({ length: 40 }, (_, i) => i), LOOKUP_CONCURRENCY, async (n, i) => {
    inFlight++; max = Math.max(max, inFlight); await delay(40 - n); inFlight--; return [n, i];
  });
  assert.deepEqual(out, Array.from({ length: 40 }, (_, i) => [i, i]));
  assert.equal(max, LOOKUP_CONCURRENCY);
  let started = 0;
  await assert.rejects(mapLimit(Array.from({ length: 100 }), 8, async (_, i) => { started++; await delay(2); if (i === 3) throw Error('boom'); }), /boom/);
  assert.ok(started < 20, `started ${started}`);
  assert.equal(await mapLimit([1], 0, async n => n).then(r => r[0]), 1);
});

test('closeWindowTargets: 150 tabs bounded to 8 lookups, foreign tabs reported in page order, closes sequential', async () => {
  const { pages, entry, windowFor } = closeFixture();
  const stats = lookups(windowFor);
  const run = closeDeps(pages, stats);
  const started = Date.now();
  const result = await closeWindowTargets(entry, run.deps);
  assert.ok(stats.maxInFlight <= LOOKUP_CONCURRENCY, `max ${stats.maxInFlight}`);
  assert.ok(stats.maxInFlight > 1, `max ${stats.maxInFlight}`);
  assert.ok(Date.now() - started < 153 * 15, 'faster than a serial scan');
  assert.deepEqual(run.closed, ['anchor', 'own']);
  assert.deepEqual(run.skipped.map(row => [row.targetId, row.reason, row.windowId, row.anchorWindowId]),
    [['foreign-a', 'target_unproven', 11, 11], ['foreign-b', 'target_unproven', 11, 11]]);
  assert.equal(run.maxCloseInFlight, 1);
  assert.equal(stats.calls.filter(id => id === 'own').length, 2, 'discovery plus the pre-close recheck');
  assert.ok(!stats.calls.includes('frame'));
  assert.equal(stats.calls.filter(id => id === 'anchor').length, 2, 'seed: anchor lookup reused in discovery, plus the recheck');
  assert.equal(result.closedTargets, 2);
  assert.equal(result.selectedTargets, 2);
});

test('closeWindowTargets: abort stops the scan early and closes nothing', async () => {
  const { pages, entry, windowFor } = closeFixture();
  const controller = new AbortController();
  const stats = lookups(windowFor, { ms: 10 });
  const get = stats.get;
  stats.get = id => { if (stats.started === 12) controller.abort(Error('cancelled')); return get(id); };
  const run = closeDeps(pages, stats);
  await assert.rejects(inventoryCall.run({ signal: controller.signal }, () => closeWindowTargets(entry, run.deps)), /cancelled/);
  await delay(30);
  assert.ok(stats.started < 30, `started ${stats.started}`);
  assert.deepEqual(run.closed, []);
});

test('closeWindowTargets: a failed lookup on a foreign page still closes known targets', async () => {
  const { pages, entry, windowFor } = closeFixture();
  const stats = lookups(windowFor, { ms: 2, fail: id => id === 'foreign-a' || id === 'other-7' ? Error('CDP unavailable') : null });
  const run = closeDeps(pages, stats);
  const result = await closeWindowTargets(entry, run.deps);
  assert.deepEqual(run.closed, ['anchor', 'own']);
  assert.deepEqual(run.skipped.map(row => row.targetId), ['foreign-b']);
  assert.equal(result.closedTargets, 2);
});

test('closeWindowTargets: a failed lookup on a known page skips it and leaves the window unresolved', async () => {
  const { pages, entry, windowFor } = closeFixture();
  entry.lifecycleTargets.push({ tabId: 'own2-tab', targetId: 'own2' });
  pages.splice(60, 0, page('own2', 'https://own2.test/'));
  const stats = lookups(id => id === 'own2' ? 11 : windowFor(id), { ms: 2, fail: (id, s) => id === 'own2' && s.calls.filter(c => c === 'own2').length === 1 ? Error('CDP unavailable') : null });
  const run = closeDeps(pages, stats);
  const result = await closeWindowTargets(entry, run.deps);
  assert.deepEqual(run.closed, ['anchor', 'own']);
  assert.equal(result.remainingTargets, 1);
  assert.equal(result.reason, 'window_unresolved');
});

test('closeWindowTargets: the seed is looked up once for the anchor, not again in discovery', async () => {
  const { pages, entry, windowFor } = closeFixture();
  entry.seedTargetId = 'own';
  const stats = lookups(windowFor, { ms: 1 });
  const run = closeDeps(pages, stats);
  await closeWindowTargets(entry, run.deps);
  assert.deepEqual(run.closed, ['own']);
  assert.equal(stats.calls.filter(id => id === 'own').length, 2, 'anchor plus pre-close recheck');
  assert.equal(stats.calls[0], 'own');

  const frozen = closeFixture();
  frozen.entry.seedTargetId = 'own';
  frozen.entry.frozen = { windowId: 11 };
  const frozenStats = lookups(frozen.windowFor, { ms: 1 });
  const frozenRun = closeDeps(frozen.pages, frozenStats);
  await closeWindowTargets(frozen.entry, frozenRun.deps);
  assert.deepEqual(frozenRun.closed, ['own']);
  assert.equal(frozenStats.calls.filter(id => id === 'own').length, 2, 'discovery plus pre-close recheck');
});

function seedFixture() {
  const seed = 'about:blank#dia-agent-window-unique';
  const oldTabs = Array.from({ length: 150 }, (_, i) => ({ id: `old-tab-${i}`, url: `https://old-${i}.test/` }));
  const old = win('user', oldTabs);
  const own = win('new-window', [{ id: 'new-tab', url: '' }]);
  const entry = { seed, seedTargetId: 'seed', profileName: 'Alpha', beforeWindowIds: ['user'],
    beforeTabsByWindow: [{ id: 'user', tabIds: oldTabs.map(tab => tab.id) }], beforeTabIds: oldTabs.map(tab => tab.id),
    beforeTargetIds: oldTabs.map((_, i) => `old-${i}`), seedProfiles: [{ browserContextId: 'context', profile: 'Alpha' }] };
  const pages = [...oldTabs.map((tab, i) => page(`old-${i}`, tab.url)), { ...page('seed', seed), browserContextId: 'context' }];
  return { windows: [old, own], entry, pages };
}

test('matchAgentSeed: 150 tabs bounded to 8 lookups', async () => {
  const { windows, entry, pages } = seedFixture();
  const stats = lookups(id => id === 'seed' ? 22 : 11);
  const result = await matchAgentSeed(windows, entry, pages, stats.get);
  assert.ok(stats.maxInFlight <= LOOKUP_CONCURRENCY, `max ${stats.maxInFlight}`);
  assert.ok(stats.maxInFlight > 1);
  assert.equal(stats.started, 151);
  assert.equal(result.method, 'cdp_window_id');
  assert.deepEqual(result.matches.map(match => match.tab.id), ['new-tab']);
});

test('matchAgentSeed: abort or a rejected lookup stops launching lookups', async () => {
  const { windows, entry, pages } = seedFixture();
  const controller = new AbortController();
  const stats = lookups(id => id === 'seed' ? 22 : 11, { ms: 10 });
  const get = stats.get;
  stats.get = id => { if (stats.started === 12) controller.abort(Error('cancelled')); return get(id); };
  await assert.rejects(inventoryCall.run({ signal: controller.signal }, () => matchAgentSeed(windows, entry, pages, stats.get)), /cancelled/);
  await delay(30);
  assert.ok(stats.started < 30, `started ${stats.started}`);

  const failing = lookups(id => id === 'seed' ? 22 : 11, { ms: 5, fail: id => id === 'old-3' ? Error('CDP unavailable') : null });
  await assert.rejects(matchAgentSeed(windows, entry, pages, failing.get), /CDP unavailable/);
  await delay(20);
  assert.ok(failing.started < 30, `started ${failing.started}`);
});

test('matchAgentSeed: a foreign baseline target sharing the new CDP windowId still refuses the match', async () => {
  const { windows, entry, pages } = seedFixture();
  const stats = lookups(id => id === 'seed' || id === 'old-77' ? 22 : 11, { ms: 1 });
  assert.deepEqual(await matchAgentSeed(windows, entry, pages, stats.get), { matches: [], method: 'none' });
});
