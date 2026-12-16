import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWindowPhases, WINDOW_PHASES } from '../src/window-phases.js';
import { instrumentTools, windowPhase, safeLine, logContext } from '../src/toollog.js';
import { summarizeDay, rollupDay, rollupPending, ROLLUP_VERSION } from '../src/log-rollup.js';
import { formatReport } from '../src/log-report.js';
import { createMappedTab } from '../src/tabs.js';
import { createBridge } from '../src/server.js';
import { isolatedSweep, isolatedLifecycle } from './sweep-fixture.js';

for (const failed of [false, true]) test(`call diagnostics are timed before handler work, failed=${failed}`, async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const rows = [], handlers = new Map();
  const server = instrumentTools({ tool: (name, _d, _s, handler) => handlers.set(name, handler) }, {
    write: row => rows.push(safeLine(row)),
    scriptActivity: () => { now += 120; return { appleScriptInFlightMachine: 2 }; },
    beforeCall: () => { now += 80; }
  });
  server.tool('dia_window_create', '', {}, async () => windowPhase('focusGuardBefore', () => {
    now += 40;
    if (failed) throw Error('frontmost failed');
    return {};
  }));
  if (failed) await assert.rejects(handlers.get('dia_window_create')({}), /frontmost failed/);
  else await handlers.get('dia_window_create')({});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].props.phaseMs.callDiagnostics, 200);
  assert.equal(rows[0].props.phaseMs.focusGuardBefore, 40);
  assert.equal(rows[0].durationMs, 240);
});

for (const outcome of ['ok', 'throw', 'deadline']) test(`navigation baseline is distinct from first navigation on ${outcome}`, async () => {
  let now = 0, seed, entered;
  const reached = new Promise(resolve => entered = resolve);
  const phases = createWindowPhases('dia_window_create', { now: () => now });
  const running = logContext.run({ windowPhases: phases, write: () => {} }, () => createMappedTab('Alpha', 'about:blank', {
    create: async (_profile, url) => { seed = url; now += 20; return { tabId: 'tab' }; },
    targets: async () => [{ targetId: 'target', url: seed, type: 'page' }],
    navigate: async () => { now += 30; return {}; }, bindings: new Map(),
    checkNavigation: async () => {
      now += 70; entered();
      if (outcome === 'throw') throw Error('baseline failed');
      if (outcome === 'deadline') return new Promise(() => {});
      return { coverage: 'known' };
    }
  }));
  await reached;
  if (outcome === 'ok') await running;
  else if (outcome === 'throw') await assert.rejects(running, /baseline failed/);
  const snapshot = phases.snapshot();
  assert.equal(snapshot.phaseMs.profileTab, 20);
  assert.equal(snapshot.phaseMs.firstNavigate, 30);
  assert.equal(snapshot.phaseMs.navigationBaseline, 70);
  assert.equal(Object.values(snapshot.phaseMs).reduce((a, b) => a + b), 120);
});

for (const failed of [false, true]) test(`first navigation records actual target wait, failed=${failed}`, async () => {
  let now = 0, seed;
  const phases = createWindowPhases('dia_window_create', { now: () => now });
  const running = logContext.run({ windowPhases: phases, write: () => {} }, () => createMappedTab('Alpha', 'https://example.test/', {
    create: async (_profile, url) => { seed = url; return { tabId: 'tab' }; },
    targets: async () => [{ targetId: 'target', url: seed, type: 'page' }],
    navigate: async () => { now += 300; if (failed) throw Error('navigation failure'); return {}; },
    bindings: new Map(), checkNavigation: async () => ({ coverage: 'known' })
  }));
  if (failed) await assert.rejects(running, /navigation failure/); else await running;
  assert.equal(phases.snapshot().phaseMs.firstNavigate, 300);
});

for (const outcome of ['ok', 'throw', 'deadline']) test(`profileTab records native creation and target lookup on ${outcome}`, async t => {
  let now = 0, seed, entered;
  const reached = new Promise(resolve => entered = resolve);
  const phases = createWindowPhases('dia_window_create', { now: () => now });
  const running = logContext.run({ windowPhases: phases, write: () => {} }, () => createMappedTab('Alpha', 'about:blank', {
    create: async (_profile, url) => {
      seed = url; now = 70; entered();
      if (outcome === 'throw') throw Error('profile tab failed');
      if (outcome === 'deadline') return new Promise(() => {});
      return { tabId: 'tab' };
    },
    targets: async () => { now += 20; return [{ targetId: 'target', url: seed, type: 'page' }]; },
    navigate: async () => { now += 30; return {}; },
    bindings: new Map(), checkNavigation: async () => ({ coverage: 'known' })
  }));
  await reached;
  if (outcome === 'throw') await assert.rejects(running, /profile tab failed/);
  else if (outcome === 'ok') await running;
  const snapshot = phases.snapshot();
  assert.equal(snapshot.phaseMs.profileTab, outcome === 'ok' ? 90 : 70);
  assert.equal(snapshot.phaseMs.firstNavigate, outcome === 'ok' ? 30 : 0);
  assert.equal(Object.values(snapshot.phaseMs).reduce((a, b) => a + b), now);
  if (outcome === 'deadline') {
    now += 100;
    assert.equal(snapshot.phaseMs.profileTab, 70);
    assert.equal(phases.snapshot().phaseMs.profileTab, 170);
  }
});

for (const [inventoryReads, sweepChanged, accepted] of [[0, false, true], [1, true, true], [2, false, true], [-1, 'true', false], ['2', 1, false], [Infinity, null, false]]) {
  test(`create inventory metadata validates ${inventoryReads}/${sweepChanged}`, () => {
    const row = safeLine({ component: 'mcp', name: 'tool.call', kind: 'perf', props: {
      tool: 'dia_window_create', phaseMs: { profileTab: 1 }, inventoryReads, sweepChanged
    } });
    assert.equal(Object.hasOwn(row.props, 'inventoryReads'), accepted);
    assert.equal(Object.hasOwn(row.props, 'sweepChanged'), accepted);
    if (accepted) { assert.equal(row.props.inventoryReads, inventoryReads); assert.equal(row.props.sweepChanged, sweepChanged); }
  });
}

for (const tool of Object.keys(WINDOW_PHASES)) test(`${tool} hard deadline includes unfinished inventory wait exactly once`, async t => {
  const handlers = new Map(), rows = [];
  let started;
  const reached = new Promise(resolve => started = resolve);
  createBridge({ toolTimeoutMs: 100, logger: row => rows.push(safeLine(row)),
    sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(),
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    windows: { readRegistry: () => [] }, dia: { frontmostApp: async () => null },
    readInventory: () => { started(); return new Promise(() => {}); }
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = handlers.get(tool)({ profileName: 'Alpha', windowId: 'window' });
  await reached; t.mock.timers.tick(101);
  assert.equal((await running).isError, true);
  const calls = rows.filter(row => row.name === 'tool.call');
  assert.equal(calls.length, 1); assert.equal(calls[0].props.deadlineHit, true);
  assert.ok(calls[0].props.phaseMs.inventoryWait > 0);
  assert.ok(Object.values(calls[0].props.phaseMs).reduce((a, b) => a + b) <= calls[0].durationMs + .001);
});

test('nested registry writes do not double count seed time; deadline snapshots include unfinished work and stay immutable', () => {
  let now = 0;
  const phases = createWindowPhases('dia_window_create', { now: () => now });
  const seed = phases.start('seedOpen'); now = 10;
  const registry = phases.start('registryWrite'); now = 15; registry();
  now = 20; seed();
  const poll = phases.start('nativePoll'); phases.poll(); now = 80;
  const snapshot = phases.snapshot();
  assert.deepEqual(snapshot, { phaseMs: { ...Object.fromEntries(WINDOW_PHASES.dia_window_create.map(name => [name, 0])), seedOpen: 15, nativePoll: 60, registryWrite: 5 }, attempts: 1, inventoryReads: 0, sweepChanged: false });
  assert.equal(Object.values(snapshot.phaseMs).reduce((a, b) => a + b), 80);
  now = 100; poll(); poll();
  assert.equal(snapshot.phaseMs.nativePoll, 60);
  assert.equal(phases.snapshot().phaseMs.nativePoll, 80);
});

for (const tool of Object.keys(WINDOW_PHASES)) for (const outcome of ['ok', 'isError', 'throw', 'deadline']) {
  test(`${tool} emits one complete summary on ${outcome}`, async () => {
    const rows = [], handlers = new Map();
    const server = instrumentTools({ tool: (name, _d, _s, handler) => handlers.set(name, handler) }, {
      write: row => rows.push(safeLine(row)), scriptActivity: () => ({ appleScriptInFlightMachine: 3 })
    });
    let end;
    server.tool(tool, '', {}, async () => {
      if (outcome === 'deadline') {
        end = logContext.getStore().windowPhases.start('inventoryWait');
        logContext.getStore().deadlineHit = true;
        return { isError: true };
      }
      await windowPhase('inventoryWait', async () => {
        if (outcome === 'throw') throw Error('test');
      });
      return { isError: outcome === 'isError' };
    });
    if (outcome === 'throw') await assert.rejects(handlers.get(tool)({}), /test/);
    else await handlers.get(tool)({});
    end?.();
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.name, 'tool.call'); assert.equal(row.ok, outcome === 'ok');
    assert.deepEqual(Object.keys(row.props.phaseMs), WINDOW_PHASES[tool]);
    assert.ok(Object.values(row.props.phaseMs).every(value => value >= 0));
    assert.ok(Object.values(row.props.phaseMs).reduce((a, b) => a + b) <= row.durationMs + .001);
    assert.equal(row.props.inFlightMachine, 3); assert.ok(Object.hasOwn(row.props, 'screenLocked'));
  });
}

for (const [value, accepted] of [[0, true], [.25, true], [10, true], [-1, false], [NaN, false], [Infinity, false], ['10', false], [null, false], [{ secret: 1 }, false]]) {
  test(`phase durations accept only finite nonnegative numbers: ${String(value)}`, () => {
    const row = safeLine({ component: 'mcp', name: 'tool.call', kind: 'perf', props: {
      tool: 'dia_window_create', phaseMs: { inventoryWait: value, secret: 'SECRET' }, inFlightMachine: 0
    } });
    assert.equal(Boolean(row.props.phaseMs), accepted);
    if (accepted) assert.deepEqual(row.props.phaseMs, { inventoryWait: value });
    assert.doesNotMatch(JSON.stringify(row), /SECRET/);
  });
}

test('phase report splits outcomes, caps slow calls, filters origin/tool/profile, retains legacy uncertainty and rebuilds v26/v29 caches', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-phases-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const day = '2026-11-18', now = new Date('2026-11-19T12:00:00Z');
  const fixture = fs.readFileSync(new URL('./fixtures/window-phases.ndjson', import.meta.url), 'utf8');
  fs.writeFileSync(join(dir, `${day}.ndjson`), fixture);
  const result = await summarizeDay(day, dir, { now, origin: 'live' });
  const create = result.windowPhases.dia_window_create;
  assert.equal(create.outcomes.ok.count, 4); assert.equal(create.outcomes.ok.legacy, 1);
  assert.deepEqual(create.outcomes.ok.phases.inventoryWait, { count: 3, p50: 10, p95: 100, max: 100 });
  assert.equal(create.outcomes.failed.phases.inventoryWait.max, 1000);
  assert.deepEqual(create.outcomes.ok.phases.profileTab, { count: 1, p50: 20, p95: 20, max: 20 });
  assert.deepEqual(create.outcomes.ok.phases.focusGuardAfter, { count: 1, p50: 30, p95: 30, max: 30 });
  assert.deepEqual(create.outcomes.ok.phases.unattributed, { count: 3, p50: 81, p95: 85, max: 85 });
  assert.deepEqual(create.outcomes.failed.phases.unattributed, { count: 2, p50: 86, p95: 100, max: 100 });
  assert.equal(result.windowPhases.dia_window_close.outcomes.failed.phases.unattributed.count, 0);
  assert.equal(create.slowest.length, 5); assert.equal(create.slowest[0].callId, safeLine({ component: 'mcp', kind: 'perf', name: 'tool.call', ids: { callId: 'failed-inventory' } }).ids.callId);
  assert.equal(create.slowest[0].unattributed, 100);
  assert.equal(create.slowest.find(row => row.outcome === 'ok' && row.durationMs === 300).unattributed, null);
  assert.equal(create.slowest[0].inFlightMachine, 9); assert.equal(create.slowest[0].screenLocked, true);
  assert.equal(result.windowPhases.dia_window_close.outcomes.failed.legacy, 1);
  for (const row of fixture.trim().split('\n').map(JSON.parse)) if (row.props.phaseMs) {
    assert.ok(Object.values(row.props.phaseMs).reduce((a, b) => a + b) <= row.durationMs);
  }
  const report = formatReport(result);
  assert.match(report, /Window create phases/); assert.match(report, /Window close phases/);
  assert.match(report, /ok  profileTab  1  20\.0  20\.0  20\.0/);
  assert.match(report, /ok  focusGuardBefore  -  -  -  -/);
  assert.match(report, /ok  unattributed  3  81\.0  85\.0  85\.0/);
  assert.match(report, /unattributed ms  polls/);
  assert.match(report, /legacy: no phases 1/); assert.ok(report.includes(create.slowest[0].callId));
  const dev = await summarizeDay(day, dir, { now, origin: 'dev' });
  assert.equal(dev.windowPhases.dia_window_create.outcomes.ok.count, 1);
  const filtered = await summarizeDay(day, dir, { now, origin: 'live', tool: 'dia_window_close', profile: 'lima' });
  assert.deepEqual(filtered.windowPhases.dia_window_create.outcomes, {});
  assert.equal(filtered.windowPhases.dia_window_close.outcomes.ok.count, 1);
  for (const version of [26, 29]) {
    const old = await rollupDay(day, dir, { now });
    old.version = version;
    delete old.windowPhases.dia_window_create.outcomes.ok.phases.profileTab;
    delete old.windowPhases.dia_window_create.outcomes.ok.phases.unattributed;
    for (const row of old.windowPhases.dia_window_create.slowest) delete row.unattributed;
    fs.writeFileSync(join(dir, `rollup-${day}.json`), JSON.stringify(old));
    await rollupPending(day, dir, { now });
    const rebuilt = JSON.parse(fs.readFileSync(join(dir, `rollup-${day}.json`)));
    assert.ok(ROLLUP_VERSION > version); assert.equal(rebuilt.version, ROLLUP_VERSION);
    assert.equal(rebuilt.windowPhases.dia_window_create.outcomes.ok.count, 5);
    assert.equal(rebuilt.windowPhases.dia_window_create.outcomes.ok.phases.profileTab.count, 1);
    assert.equal(rebuilt.windowPhases.dia_window_create.outcomes.ok.phases.unattributed.count, 4);
    assert.ok(Object.hasOwn(rebuilt.windowPhases.dia_window_create.slowest[0], 'unattributed'));
  }
});
