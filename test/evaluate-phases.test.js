import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridge } from '../src/server.js';
import { socketTransport, closeDownloadSubscriptions, evaluateTarget } from '../src/cdp.js';
import { createEvaluatePhases, EVALUATE_PHASES } from '../src/evaluate-phases.js';
import { instrumentTools, logContext, safeLine } from '../src/toollog.js';
import { summarizeDay, rollupDay, rollupPending, ROLLUP_VERSION } from '../src/log-rollup.js';
import { formatReport } from '../src/log-report.js';
import { isolatedSweep, isolatedLifecycle } from './sweep-fixture.js';

for (const outcome of ['ok', 'script error', 'inventory error']) for (const awaitPromise of [true, false]) {
  test(`evaluate measures the requested script without content: ${outcome}, awaitPromise=${awaitPromise}`, async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const rows = [], handlers = new Map(), sent = [];
    const reply = { result: { type: 'string', value: 'RESULT_SECRET 🦊' } };
    class Socket extends EventTarget {
      readyState = 1;
      constructor() { super(); now += 7; queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
      terminate() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
      send(text) {
        const { id, method, params } = JSON.parse(text); sent.push({ method, params });
        now += method === 'Runtime.evaluate' ? 101 : 11;
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id,
          ...(method === 'Runtime.evaluate' && outcome === 'script error' ? { error: { message: 'RESULT_SECRET' } } :
            { result: method === 'Runtime.evaluate' ? reply : {} }) }) })));
      }
    }
    t.mock.method(socketTransport, 'create', () => new Socket());
    t.after(closeDownloadSubscriptions);
    const target = { type: 'page', targetId: 'abc', browserContextId: 'def', url: 'https://example.test/', webSocketDebuggerUrl: 'ws://example.test/' };
    createBridge({ logger: row => rows.push(safeLine(row)), server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
      sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(),
      windows: { readRegistry: () => [] }, tabs: { tabBindings: new Map() },
      readInventory: async () => {
        now += 23;
        if (outcome === 'inventory error') throw Error('INVENTORY_SECRET');
        return { inventory: [{ id: '123', profiles: [{ name: 'Alpha', tabs: [{ id: '456', url: target.url }] }] }] };
      },
      cdp: { getBrowserTargets: async () => { now += 5; return [target]; } }
    });
    const result = await handlers.get('dia_evaluate')({ profileName: 'Alpha', tabId: '456', expression: 'SCRIPT_SECRET', awaitPromise, returnByValue: true });
    assert.equal(Boolean(result.isError), outcome !== 'ok');
    const calls = rows.filter(row => row.name === 'tool.call'); assert.equal(calls.length, 1);
    const props = calls[0].props;
    assert.equal(props.awaitPromise, awaitPromise);
    assert.equal(props.phaseMs.inventoryWait, 23);
    assert.equal(props.phaseMs.tabLookup, outcome === 'inventory error' ? 0 : 5);
    assert.equal(props.phaseMs.cdpAttach, outcome === 'inventory error' ? 0 : 25);
    assert.equal(props.phaseMs.scriptRun, outcome === 'inventory error' ? 0 : 101);
    assert.equal(props.resultBytes, outcome === 'ok' ? Buffer.byteLength(JSON.stringify(reply)) : undefined);
    assert.ok(Object.values(props.phaseMs).reduce((a, b) => a + b) <= calls[0].durationMs);
    if (outcome !== 'inventory error') assert.equal(sent.find(row => row.method === 'Runtime.evaluate').params.awaitPromise, awaitPromise);
    assert.doesNotMatch(JSON.stringify(rows), /SCRIPT_SECRET|RESULT_SECRET|INVENTORY_SECRET|🦊/);
  });
}

test('internal evaluate calls do not populate the requested script phases or result size', async t => {
  let now = 0;
  const phases = createEvaluatePhases({ now: () => now });
  class Socket extends EventTarget {
    readyState = 1;
    constructor() { super(); now += 5; queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    terminate() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
    send(text) { const { id } = JSON.parse(text); now += 10; queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result: {} }) }))); }
  }
  t.mock.method(socketTransport, 'create', () => new Socket()); t.after(closeDownloadSubscriptions);
  const context = { tool: 'dia_evaluate', evaluatePhases: phases, write: () => {} };
  await logContext.run(context, () => evaluateTarget({ targetId: 'abc', webSocketDebuggerUrl: 'ws://example.test/' }, 'INTERNAL'));
  assert.deepEqual(phases.snapshot().phaseMs, Object.fromEntries(EVALUATE_PHASES.map(name => [name, 0])));
  assert.equal(context.resultBytes, undefined);
});

for (const phase of EVALUATE_PHASES) test(`evaluate deadline snapshots pending ${phase} once`, async t => {
  let now = 0, end;
  t.mock.method(performance, 'now', () => now);
  const rows = [], handlers = new Map();
  instrumentTools({ tool: (name, _d, _s, handler) => handlers.set(name, handler) }, { write: row => rows.push(safeLine(row)), scriptActivity: () => ({ appleScriptInFlightMachine: 4 }) })
    .tool('dia_evaluate', '', {}, async () => {
      const context = logContext.getStore();
      end = context.evaluatePhases.start(phase); now = 40;
      context.deadlineHit = true;
      return { isError: true };
    });
  await handlers.get('dia_evaluate')({});
  const row = rows[0]; now = 100; end();
  assert.equal(rows.length, 1); assert.equal(row.props.deadlineHit, true);
  assert.equal(row.props.phaseMs[phase], 40);
  assert.equal(row.props.inFlightMachine, 4);
});

test('hard tool deadline records unfinished inventory wait and no script result', async t => {
  const rows = [], handlers = new Map();
  let entered;
  const reached = new Promise(resolve => entered = resolve);
  createBridge({ toolTimeoutMs: 100, logger: row => rows.push(safeLine(row)),
    server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) }, sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(),
    windows: { readRegistry: () => [] }, tabs: { tabBindings: new Map() },
    readInventory: () => { entered(); return new Promise(() => {}); }
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = handlers.get('dia_evaluate')({ profileName: 'Alpha', tabId: '456', expression: 'SECRET' });
  await reached; t.mock.timers.tick(101);
  assert.equal((await running).isError, true);
  const calls = rows.filter(row => row.name === 'tool.call'); assert.equal(calls.length, 1);
  assert.equal(calls[0].props.deadlineHit, true);
  assert.ok(calls[0].props.phaseMs.inventoryWait > 0);
  assert.equal(calls[0].props.phaseMs.scriptRun, 0);
  assert.equal(calls[0].props.resultBytes, undefined);
});

for (const value of [-1, .5, NaN, Infinity, 'PRIVATE', null, {}]) test(`evaluate metadata rejects invalid result byte count ${String(value)}`, () => {
  const row = safeLine({ component: 'mcp', name: 'tool.call', kind: 'perf', props: {
    tool: 'dia_evaluate', phaseMs: { scriptRun: 5, secret: 'PRIVATE' }, resultBytes: value, awaitPromise: 'PRIVATE', expression: 'PRIVATE', result: 'PRIVATE'
  } });
  assert.deepEqual(row.props.phaseMs, { scriptRun: 5 });
  assert.equal(row.props.resultBytes, undefined); assert.equal(row.props.awaitPromise, undefined);
  assert.doesNotMatch(JSON.stringify(row), /PRIVATE/);
});

test('evaluate rollup/report include partial failures, legacy calls, filters, top five and rebuild v25 caches', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-evaluate-report-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const day = '2026-11-19', now = new Date('2026-11-20T12:00:00Z');
  const line = (id, durationMs, phaseMs, extra = {}, ok = true, origin = 'live', profile = 'Alpha') => safeLine({
    component: 'mcp', name: 'tool.call', kind: ok ? 'perf' : 'error', ok, durationMs,
    ids: { callId: id, origin }, props: { tool: 'dia_evaluate', profile, phaseMs, inFlightMachine: 3, screenLocked: false, ...extra }
  }, new Date(`${day}T12:00:00Z`));
  const rows = [line('1', 100, { tabLookup: 10, inventoryWait: 20, cdpAttach: 30, scriptRun: 40 }, { resultBytes: 10, awaitPromise: true }),
    line('2', 300, { tabLookup: 30, inventoryWait: 60, cdpAttach: 90, scriptRun: 120 }, { resultBytes: 0, awaitPromise: false }),
    line('3', 200, { tabLookup: 20, inventoryWait: 40, cdpAttach: 60, scriptRun: 80 }),
    line('4', 400, undefined), line('5', 500, { tabLookup: 5, inventoryWait: 450 }, {}, false),
    line('6', 600, { scriptRun: 550 }, { awaitPromise: true }, false), line('7', 700, undefined, {}, false),
    line('8', 1000, { scriptRun: 950 }, {}, true, 'dev'), line('9', 800, { scriptRun: 750 }, {}, true, 'live', 'lima')];
  fs.writeFileSync(join(dir, `${day}.ndjson`), rows.map(JSON.stringify).join('\n') + '\n');
  const result = await summarizeDay(day, dir, { now, origin: 'live', profile: 'Alpha' });
  const summary = result.evaluatePhases;
  assert.equal(summary.outcomes.ok.count, 4); assert.equal(summary.outcomes.ok.legacy, 1);
  assert.deepEqual(summary.outcomes.ok.phases.scriptRun, { count: 3, p50: 80, p95: 120, max: 120 });
  assert.equal(summary.outcomes.failed.legacy, 1);
  assert.deepEqual(summary.outcomes.failed.phases.inventoryWait, { count: 1, p50: 450, p95: 450, max: 450 });
  assert.equal(summary.outcomes.failed.phases.cdpAttach.count, 0);
  assert.equal(summary.slowest.length, 5); assert.equal(summary.slowest[0].callId, '7');
  assert.equal(summary.slowest[0].phaseMs, null); assert.equal(summary.slowest[0].screenLocked, null);
  assert.equal(summary.slowest[1].inFlightMachine, 3); assert.equal(summary.slowest[1].screenLocked, false);
  const report = formatReport(result);
  assert.match(report, /dia_evaluate phases\nOutcome  phase  samples  p50 ms  p95 ms  max ms/);
  assert.match(report, /ok  scriptRun  3  80.0  120.0  120.0/); assert.match(report, /failed: 3 calls; legacy: no phases 1/);
  assert.match(report, /600.0  failed  6  scriptRun:550.0  -  true  3  false/);
  const dev = await summarizeDay(day, dir, { now, origin: 'dev' }); assert.equal(dev.evaluatePhases.outcomes.ok.count, 1);
  const filtered = await summarizeDay(day, dir, { now, origin: 'live', tool: 'dia_window_close' }); assert.deepEqual(filtered.evaluatePhases.outcomes, {});
  const lima = await summarizeDay(day, dir, { now, origin: 'live', profile: 'lima' }); assert.equal(lima.evaluatePhases.outcomes.ok.count, 1);
  const old = await rollupDay(day, dir, { now }); old.version = 25; delete old.evaluatePhases;
  fs.writeFileSync(join(dir, `rollup-${day}.json`), JSON.stringify(old));
  await rollupPending(day, dir, { now });
  const rebuilt = JSON.parse(fs.readFileSync(join(dir, `rollup-${day}.json`)));
  assert.ok(ROLLUP_VERSION > 25); assert.equal(rebuilt.version, ROLLUP_VERSION); assert.equal(rebuilt.evaluatePhases.outcomes.ok.count, 6);
});
