import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reportLongLivedWindows } from '../src/long-lived-windows.js';
import { measureWindowCpu, attributeProcesses, collectProcessAttribution, readFreezeProcessSample } from '../src/process-attribution.js';
import { createWindowSweeper } from '../src/window-sweep.js';
import { classifyWindows, readRegistry, registerWindow } from '../src/windows.js';
import { safeLine } from '../src/toollog.js';
import { summarizeDay } from '../src/log-rollup.js';
import { formatReport } from '../src/log-report.js';
const at = Date.parse('2026-11-22T12:00:00Z');
const old = new Date(at - 10_800_000).toISOString();
const page = id => ({ id, profiles: [{ name: 'Alpha', tabs: [{ id: `${id}-tab`, url: `https://${id}.test/private?secret=1` }] }] });
const owner = (id, extra = {}) => ({ windowId: id, pid: 99, createdAt: old, lastUsedAt: at - 3_600_000, profileName: 'Alpha', ...extra });
const options = { now: () => at, pid: 50, alive: pid => pid !== 99, assertLeader() {} };
const temp = t => { const dir = mkdtempSync(join(tmpdir(), 'dia-long-lived-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };

for (const keepOpen of [true, false]) for (const alive of [true, false]) test(`reports aged idle agent: keepOpen=${keepOpen}, live=${alive}`, async () => {
  let calls = 0;
  const result = await reportLongLivedWindows({ ...options, inventory: [page('aaaa')], registry: [owner('aaaa', { keepOpen })], alive: () => alive,
    measure: async ({ windowIds }) => { calls++; assert.deepEqual(windowIds, ['aaaa']); return { attribution: 'ok', perWindow: [{ windowId: 'aaaa', rendererPids: [10], cpuPct: 20 }] }; } });
  assert.equal(calls, 1); assert.equal(result.props.flagged, 1); assert.equal(result.props.hot, 1);
  assert.equal(result.rows[0].keepOpen, keepOpen); assert.equal(result.rows[0].owner, alive ? 'other_agent' : 'orphaned_agent');
  assert.deepEqual(result.rows[0].hosts, ['aaaa.test']);
  assert.doesNotMatch(JSON.stringify(result), /private|secret|https:|label/);
});

test('age/idle boundaries, dead owner, current bridge, malformed times, user and conflicting ownership', async () => {
  const entries = [owner('dead', { lastUsedAt: at }), owner('live', { pid: 1, lastUsedAt: at }), owner('self', { pid: 50 }),
    owner('young', { createdAt: new Date(at - 7_200_000).toISOString() }), owner('idle', { pid: 1, lastUsedAt: at - 1_800_000 }),
    owner('bad', { createdAt: 'invalid' }), { pending: true, pid: 98, seed: 'about:blank#dia-agent-window-12345678', profileName: 'Mystery', createdAt: old }];
  const inventory = [...new Set(entries.filter(row => !row.pending).map(row => row.windowId)), 'user'].map(page);
  inventory.push({ id: 'unknown', profiles: [{ name: 'Mystery', tabs: [] }] });
  const result = await reportLongLivedWindows({ ...options, registry: entries, inventory,
    measure: async ({ windowIds }) => { assert.deepEqual(windowIds, ['dead']); return { attribution: 'unavailable', attributionReason: 'frame_pid_mapping_missing' }; } });
  assert.equal(result.props.userOrUnknown, 2); assert.equal(result.props.flagged, 1);
  assert.equal(result.rows[0].cpuPct, undefined); assert.equal(result.rows[0].hot, undefined);
  assert.doesNotMatch(JSON.stringify(result), /user\.test|unknown\.test/);
});

test('frozen stock and failure metadata are read without waking; logs bounded to 20 with complete counts', async () => {
  const registry = Array.from({ length: 23 }, (_, i) => owner(`a${i}`, { keepOpen: true, frozen: { at: at - 60_000 },
    bridgeBuild: 'abcdef01', lastFreezeFailure: { at: at - 90_000, tag: 'renderer_unresponsive' } }));
  const result = await reportLongLivedWindows({ ...options, inventory: registry.map(row => page(row.windowId)), registry,
    measure: async () => ({ attribution: 'ok', perWindow: registry.map(row => ({ windowId: row.windowId, rendererPids: [10], cpuPct: 0 })) }) });
  assert.equal(result.props.flagged, 23); assert.equal(result.props.keepOpen, 23); assert.equal(result.props.windows.length, 20);
  assert.equal(result.props.windowsTruncated, 3); assert.equal(result.props.hot, 0);
  assert.equal(result.rows[0].frozenForMs, 60_000); assert.equal(result.rows[0].bridgeBuild, 'abcdef01');
  assert.deepEqual(result.rows[0].lastFreezeFailure, registry[0].lastFreezeFailure);
});

function cpuFixture({ shared = false, extraExclusive = false, delta = 1, change = () => {} } = {}) {
  let clock = at, samples = 0;
  const inventory = [page('aaaa'), page('bbbb')], registry = [owner('aaaa', { seedTargetId: 'aa' }), owner('bbbb', { seedTargetId: 'bb' })];
  const targets = [{ targetId: 'aa', type: 'page', url: inventory[0].profiles[0].tabs[0].url },
    { targetId: 'bb', type: 'page', url: inventory[1].profiles[0].tabs[0].url }];
  const processes = [{ id: 10, type: 'renderer', cpuTime: 1, startTime: 123 }];
  const traceEvents = [{ name: 'frame', args: { frame: 'aa', processId: 10 } }];
  if (shared) traceEvents.push({ name: 'frame', args: { frame: 'bb', processId: 10 } });
  if (extraExclusive) { targets.push({ targetId: 'cc', type: 'iframe', parentId: 'aa' }); processes.push({ id: 11, type: 'renderer', cpuTime: 1, startTime: 124 }); traceEvents.push({ name: 'frame', args: { frame: 'cc', parent: 'aa', processId: 11 } }); }
  const f = { inventory, registry, targets, traceEvents, processes, options: { inventory, registry, windowIds: ['aaaa'], now: () => clock,
    wait: async ms => { assert.equal(ms, 10_000); clock += ms; },
    sample: async () => { const value = { at: clock, targets: structuredClone(targets), processes: processes.map(row => ({ ...row, cpuTime: samples ? row.cpuTime + delta : row.cpuTime })) }; if (samples++) change(value); return value; },
    attribute: async () => attributeProcesses({ inventory, registry, targets: [...targets, ...targets], traceEvents: [...traceEvents, ...traceEvents], before: processes, after: processes }) } };
  return f;
}
for (const [delta, expected] of [[1, 10], [0, 0], [.5, 5]]) test(`CPU delta ${delta} is independent of CSS animations or paint counts`, async () => {
  const f = cpuFixture({ delta });
  const measured = await measureWindowCpu(f.options);
  assert.equal(measured.perWindow[0].cpuPct, expected); assert.deepEqual(measured.perWindow[0].rendererPids, [10]);
  const report = await reportLongLivedWindows({ ...options, inventory: f.inventory, registry: f.registry,
    measure: async () => measured });
  assert.equal(report.rows.find(row => row.windowId === 'aaaa').hot, expected > 5);
});
for (const extraExclusive of [false, true]) test(`shared renderer alone cannot mark hot; exclusive contribution=${extraExclusive}`, async () => {
  const result = await measureWindowCpu(cpuFixture({ shared: true, extraExclusive }).options);
  assert.equal(result.perWindow[0].shared, true); assert.equal(result.perWindow[0].cpuPct, extraExclusive ? 10 : undefined);
});
for (const [name, change] of [
  ['PID reuse', r => r.processes[0].startTime++], ['navigation', r => r.targets[0].url += '/changed'],
  ['process exit', r => r.processes.pop()], ['CPU reset', r => r.processes[0].cpuTime = 0],
  ['iframe added', r => r.targets.push({ targetId: 'cc', type: 'iframe', parentId: 'aa' })]
]) test(`CPU unavailable after ${name}`, async () => {
  const result = await measureWindowCpu(cpuFixture({ change }).options);
  assert.equal(result.attribution, 'unavailable'); assert.equal(result.perWindow[0].cpuPct, undefined);
});

const crossWindowChanges = [
  { name: 'agent page navigates', change: r => { r.targets[1].url = 'https://aaaa.test/busy'; } },
  { name: 'user page navigates', owner: 'user', change: r => { r.targets[1].url = 'https://aaaa.test/busy'; } },
  { name: 'unknown page navigates', owner: 'unknown', change: r => { r.targets[1].url = 'https://aaaa.test/busy'; } },
  { name: 'page opens', change: r => r.targets.push({ targetId: 'dd', type: 'page', url: 'https://aaaa.test/busy' }) },
  { name: 'page closes', change: r => { r.targets = r.targets.filter(row => row.targetId !== 'bb'); } },
  { name: 'page target is replaced', change: r => { r.targets[1].targetId = 'replacement'; } },
  { name: 'target type changes', change: r => { r.targets[1].type = 'iframe'; } },
  { name: 'iframe opens', change: r => r.targets.push({ targetId: 'dd', type: 'iframe', parentId: 'bb', url: 'https://aaaa.test/busy' }) },
  { name: 'iframe closes', change: r => { r.targets = r.targets.filter(row => row.targetId !== 'cc'); } },
  { name: 'iframe navigates', change: r => { r.targets[2].url = 'https://aaaa.test/busy'; } },
  { name: 'iframe parent changes', change: r => { r.targets[2].parentId = 'aa'; } },
  { name: 'iframe parentFrameId changes', change: r => { delete r.targets[2].parentId; r.targets[2].parentFrameId = 'aa'; } },
  { name: 'unmapped page navigates', unmapped: true, change: r => { r.targets[3].url = 'https://aaaa.test/busy'; } }
];
for (const phase of [0, 1]) for (const scenario of crossWindowChanges) test(`cross-window ${scenario.name} before CPU snapshot ${phase + 1} invalidates exclusivity`, async () => {
  const f = cpuFixture({ delta: 5 });
  f.processes.push({ id: 20, type: 'renderer', cpuTime: 1, startTime: 125 });
  f.traceEvents.push({ name: 'frame', args: { frame: 'bb', processId: 20 } },
    { name: 'frame', args: { frame: 'cc', parent: 'bb', processId: 20 } });
  f.targets.push({ targetId: 'cc', type: 'iframe', parentId: 'bb', url: 'https://bbbb.test/frame' });
  if (scenario.unmapped) f.targets.push({ targetId: 'dd', type: 'page', url: 'https://unmapped.test/' });
  if (scenario.owner) f.registry.pop();
  if (scenario.owner === 'unknown') {
    f.inventory[1].profiles[0].name = 'Mystery';
    f.registry.push({ pending: true, pid: 98, profileName: 'Mystery', createdAt: old, seed: 'about:blank#dia-agent-window-12345678' });
  }
  let snapshot = 0, attempts = 0;
  const { sample, attribute } = f.options;
  const measured = await measureWindowCpu({ ...f.options,
    attribute: async input => { attempts++; return attribute(input); },
    sample: async input => { const row = await sample(input); if (snapshot++ >= phase) scenario.change(row); return row; } });
  assert.equal(attempts, 1);
  assert.equal(measured.attribution, 'unavailable');
  assert.equal(measured.attributionReason, 'targets_changed');
  assert.equal(measured.perWindow[0].reason, 'targets_changed');
  assert.equal(measured.perWindow[0].cpuPct, undefined);
  const report = await reportLongLivedWindows({ ...options, inventory: f.inventory, registry: f.registry, measure: async () => measured });
  assert.equal(report.rows[0].cpuPct, undefined);
  assert.equal(report.rows[0].hot, undefined);
  assert.equal(report.props.hot, 0);
});

test('cross-window unchanged targets may be reordered or repeated without losing CPU attribution', async () => {
  const f = cpuFixture({ delta: 5, change: r => { r.targets.reverse(); r.targets.push({ ...r.targets[0] }); } });
  const measured = await measureWindowCpu(f.options);
  assert.equal(measured.attribution, 'ok');
  assert.equal(measured.perWindow[0].cpuPct, 50);
});

test('ten-second sampler and mapper use browser socket only; no page attach or unfreeze', async () => {
  const f = cpuFixture(); let receive;
  const methods = [], allowed = new Set(['Target.getTargets', 'SystemInfo.getProcessInfo', 'Tracing.start', 'Tracing.end', 'IO.read']);
  const browser = async fn => fn({ onMessage: cb => { receive = cb; return () => {}; }, cleanup: async (method, params) => { methods.push(method); assert.equal(method, 'IO.close'); assert.equal(params.handle, 's'); },
    call: async (method, params) => { assert.ok(allowed.has(method), method); methods.push(method); if (method === 'IO.read') assert.equal(params.handle, 's');
      if (method === 'Target.getTargets') return { targetInfos: f.targets };
      if (method === 'SystemInfo.getProcessInfo') return { processInfo: f.processes };
      if (method === 'Tracing.end') receive({ method: 'Tracing.tracingComplete', params: { stream: 's' } });
      if (method === 'IO.read') return { eof: true, data: JSON.stringify({ traceEvents: f.traceEvents }) };
      return {}; } });
  await measureWindowCpu({ ...f.options,
    sample: () => readFreezeProcessSample({ browser, run: async () => ({ stdout: '10 Sat Nov 21 01:00:00 2026\n' }) }),
    attribute: input => collectProcessAttribution({ ...input, browser, wait: async () => {} }), wait: async () => {} });
  assert.ok(methods.includes('Target.getTargets')); assert.ok(methods.includes('SystemInfo.getProcessInfo'));
  assert.ok(methods.every(method => !/Page|Runtime|attach|activate/.test(method)));
});

test('hourly machine-wide admission survives new leaders, startup/create, and lock losers', async t => {
  const dir = temp(t); let clock = at, reports = 0;
  const entry = registerWindow('aaaa', { dir, pid: 99, createdAt: old, keepOpen: true });
  const logs = [], make = extra => createWindowSweeper({ dir, now: () => clock, intervalMs: 60_000, alive: options.alive,
    readInventory: async () => ({ inventory: [page('aaaa')] }), readRegistry: () => readRegistry(dir), sweepAgentWindows: async () => [],
    targets: async () => [], logger: line => logs.push(line),
    longLived: async () => { reports++; return { at: clock, rows: [{ windowId: 'aaaa', hot: true, cpuPct: 20 }], props: { flagged: 1 } }; }, ...extra });
  await make().run('startup'); await make().run('create'); assert.equal(reports, 0);
  clock += 60_000; await make().run('timer'); assert.equal(reports, 1);
  assert.equal(readRegistry(dir)[0].longLived.hot, true);
  const listed = classifyWindows([page('aaaa')], readRegistry(dir), { now: clock, alive: options.alive })[0];
  assert.equal(listed.ageMs, clock - Date.parse(old)); assert.equal(listed.idleMs, listed.ageMs); assert.equal(listed.longLived.cpuPct, 20);
  clock += 60_000; await make().run('timer'); assert.equal(reports, 1);
  clock += 3_600_000; await make({ acquire: async () => null }).run('timer'); assert.equal(reports, 1);
  await make().run('timer'); assert.equal(reports, 2);
  assert.equal(logs.filter(line => line.name === 'windows.long_lived').length, 2);
  assert.ok(logs.every(line => line.name !== 'window.unfreeze'));
  writeFileSync(join(dir, 'aaaa.json'), JSON.stringify({ ...entry, createdAt: new Date(clock).toISOString() }));
  assert.equal(readRegistry(dir)[0].longLived, undefined, 'observation cannot cross owner identity');
});

test('long-lived log privacy and additive resource report, including truncated keepOpen count', async t => {
  const dir = temp(t), day = '2026-11-22';
  const line = safeLine({ component: 'windows', kind: 'event', name: 'windows.long_lived', ids: { origin: 'dev', windowId: 'PRIVATE' },
    props: { checked: 24, flagged: 23, hot: 1, keepOpen: 23, userOrUnknown: 2, attribution: 'ok', windows: [
      { windowId: 'aaaa', owner: 'other_agent', profile: 'Alpha', keepOpen: true, hosts: ['https://canvas.test/private?secret=1'], ageMs: 10_800_000, cpuPct: 12.5, title: 'PRIVATE' },
      { windowId: 'PRIVATE', owner: 'user' }, { windowId: 'PRIVATE', owner: 'unknown' }] } }, new Date(at));
  assert.doesNotMatch(JSON.stringify(line), /PRIVATE|private|secret|https:/); assert.equal(line.ids.windowId, undefined);
  writeFileSync(join(dir, `${day}.ndjson`), JSON.stringify(line) + '\n');
  const result = await summarizeDay(day, dir, { origin: 'dev', now: new Date(at + 1000) });
  assert.equal(result.calls.count, 0); assert.equal(result.resources.longLived.flagged, 23);
  assert.match(formatReport(result), /Long-lived agent windows: flagged 23 \(keepOpen 23\), hot 1; top: canvas.test other_agent 3.0h 12.5%/);
});

for (const [message, reason] of [['Tracing has already been started', 'trace_busy'], ['trace unavailable', 'trace_failed']]) test(`one failed trace attempt: ${reason}`, async () => {
  let attempts = 0;
  const measured = await measureWindowCpu({ inventory: [page('aaaa')], registry: [owner('aaaa')], windowIds: ['aaaa'],
    attribute: async () => { attempts++; throw new Error(message); }, sample: () => assert.fail('no CPU sample after failed trace') });
  assert.equal(attempts, 1); assert.equal(measured.attributionReason, reason); assert.ok(measured.traceMs >= 0);
  const result = await reportLongLivedWindows({ ...options, inventory: [page('aaaa')], registry: [owner('aaaa')], measure: async () => measured });
  assert.equal(result.props.attribution, 'unavailable'); assert.equal(result.props.hot, 0);
  assert.equal(result.rows[0].hot, undefined); assert.equal(result.rows[0].cpuPct, undefined);
});

test('no candidates skip trace with zero checked, flagged and trace cost', async () => {
  const result = await reportLongLivedWindows({ ...options, inventory: [page('aaaa'), page('user')], registry: [owner('aaaa', { createdAt: new Date(at).toISOString() })],
    measure: () => assert.fail('no trace without candidates') });
  assert.equal(result.props.checked, 0); assert.equal(result.props.flagged, 0); assert.equal(result.props.traceMs, 0);
});

test('parallel leaders admit only one hourly pass under the existing kernel guard', async t => {
  const dir = temp(t); let reports = 0, release, enter;
  const entered = new Promise(resolve => enter = resolve), gate = new Promise(resolve => release = resolve);
  const config = { dir, now: () => at, readInventory: async () => ({ inventory: [] }), readRegistry: () => [],
    targets: async () => [], sweepAgentWindows: async () => [], logger() {},
    longLived: async () => { reports++; enter(); await gate; return { at, rows: [], props: {} }; } };
  const first = createWindowSweeper(config).run('timer'); await entered;
  await createWindowSweeper(config).run('timer'); release(); await first;
  assert.equal(reports, 1);
});

for (const shape of ['same window twice', 'other agent', 'user', 'unknown']) test(`repeated native tab IDs: ${shape}`, async () => {
  const own = page('aaaa'), repeated = { id: 'global-tab', url: 'https://unrelated.test/private' };
  own.profiles[0].tabs.push(repeated);
  const registry = [owner('aaaa')], inventory = [own];
  if (shape === 'same window twice') own.profiles[0].tabs.push(repeated);
  else {
    const other = page('bbbb'); other.profiles[0].tabs.push(repeated); inventory.push(other);
    if (shape === 'other agent') registry.push(owner('bbbb'));
    if (shape === 'unknown') { other.profiles[0].name = 'Mystery'; registry.push({ pending: true, pid: 98, createdAt: old, seed: 'about:blank#dia-agent-window-12345678', profileName: 'Mystery' }); }
  }
  const result = await reportLongLivedWindows({ ...options, inventory, registry,
    measure: async () => ({ attribution: 'unavailable', attributionReason: 'trace_byte_cap' }) });
  assert.deepEqual(result.rows.find(row => row.windowId === 'aaaa').hosts, shape === 'same window twice' ? ['aaaa.test', 'unrelated.test'] : ['aaaa.test']);
});

test('daemon sweeper reports HTTP-session windows at its own pid but still skips its stdio windows', async t => {
  const dir = temp(t);
  const registry = [owner('stdio', { pid: 50 }), owner('http', { pid: 50, sessionId: 's', daemonStartedAt: 'd' })];
  const result = await reportLongLivedWindows({ ...options, dir, inventory: registry.map(row => page(row.windowId)), registry,
    measure: async ({ windowIds }) => { assert.deepEqual(windowIds, ['http']); return { attribution: 'ok', perWindow: [] }; } });
  assert.equal(result.props.flagged, 1); assert.equal(result.rows[0].windowId, 'http');
});
