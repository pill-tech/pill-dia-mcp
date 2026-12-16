import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { jxaSeedLookup, findDiaSeedWindows } from '../src/dia.js';
import { safeLine } from '../src/toollog.js';

// Runs the JXA source against a fake Dia whose collections answer like JXA's
// bulk element specifiers (one array per window, then per profile).
function runLookup(states) {
  let reads = 0;
  const state = () => states[Math.min(reads, states.length - 1)];
  const bulk = pick => () => { const value = state().map(pick); return value; };
  const windows = {
    id: () => { const ids = state().map(w => w.id); reads++; return ids; },
    profiles: {
      name: bulk(w => w.profiles.map(p => p.name)),
      tabs: {
        id: () => { const ids = state().map(w => w.profiles.map(p => p.tabs.map(t => t.id))); reads++; return ids; },
        url: bulk(w => w.profiles.map(p => p.tabs.map(t => t.url)))
      }
    }
  };
  const logs = [];
  const result = vm.runInNewContext(jxaSeedLookup(), { Application: () => ({ windows }), console: { log: line => logs.push(line) }, JSON });
  return { result: JSON.parse(result), logs };
}

const dia = [
  { id: 'agent', profiles: [{ name: 'Alpha', tabs: [{ id: 't1', url: 'about:blank#dia-agent-window-x' }] }, { name: 'Work', tabs: [] }] },
  { id: 'user', profiles: [{ name: 'Alpha', tabs: [{ id: 't2', url: null }, { id: 't3', url: 'https://example.test/' }] }] }
];

test('seed lookup returns ids, profile names, tab ids and urls in the bulk inventory shape', () => {
  const { result, logs } = runLookup([dia]);
  assert.equal(result.stable, true);
  assert.deepEqual(result.windows, [
    { id: 'agent', profiles: [{ name: 'Alpha', tabs: [{ id: 't1', url: 'about:blank#dia-agent-window-x' }] }, { name: 'Work', tabs: [] }] },
    { id: 'user', profiles: [{ name: 'Alpha', tabs: [{ id: 't2', url: '' }, { id: 't3', url: 'https://example.test/' }] }] }
  ]);
  assert.ok(logs.some(line => line.endsWith('poll_window_list')), 'reports its script step');
});

for (const [change, next] of [
  ['a window opens between reads', [{ id: 'new', profiles: [] }, ...dia]],
  ['a tab moves between reads', [dia[0], { ...dia[1], profiles: [{ name: 'Alpha', tabs: [dia[1].profiles[0].tabs[1], dia[1].profiles[0].tabs[0]] }] }]]
]) test(`seed lookup reports unstable and no windows when ${change}`, () => {
  const { result } = runLookup([dia, dia, next, next]);
  assert.deepEqual(result, { stable: false, windows: [] });
});

test('findDiaSeedWindows runs the lookup as its own script step', async () => {
  const calls = [];
  const out = await findDiaSeedWindows(async (...args) => { calls.push(args); return { stable: true, windows: [] }; });
  assert.deepEqual(out, { stable: true, windows: [] });
  assert.equal(calls[0][0], jxaSeedLookup());
  assert.deepEqual(calls[0].slice(1), ['find agent seed window', 'poll_window_list']);
});

for (const [value, kept] of [['narrow', true], ['full', true], ['bulk', false], [7, false]]) test(`window.create keeps only known nativeLookup values: ${value}`, () => {
  const line = safeLine({ component: 'windows', kind: 'perf', name: 'window.create', ok: true, props: { nativeLookup: value } });
  assert.equal(line.props?.nativeLookup, kept ? value : undefined);
});

for (const [value, kept] of [[0, true], [142.5, true], [-1, false], [Number.NaN, false], ['12', false]]) test(`window.create keeps narrowReadMs only as a finite nonnegative number: ${String(value)}`, () => {
  const line = safeLine({ component: 'windows', kind: 'perf', name: 'window.create', ok: true, props: { narrowReadMs: value } });
  assert.equal(line.props?.narrowReadMs, kept ? value : undefined);
});
