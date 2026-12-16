import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createMappedStateReader } from '../src/inventory.js';
import { createToolLogger, emit, instrumentTools, logContext, safeLine, sourceBuild } from '../src/toollog.js';
import { rollupDay } from '../src/log-rollup.js';

const date = new Date('2026-11-13T00:00:00Z');
const event = { component: 'mcp', name: 'tool.call', kind: 'perf', ok: true };
const expectedOrigin = fs.existsSync(new URL('../.git', import.meta.url)) ? 'dev' : 'live';
function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-volume-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, '2026-11-13.ndjson');
  return { dir, file, write: createToolLogger({ dir, now: () => date, rollup: () => {} }),
    lines: () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse) };
}
function mappedFixture() {
  const names = [
    ['Alpha', 'Bravo', 'Charlie', 'Kilo', 'lima'],
    ['Alpha', 'Bravo', 'PRIVATE_PROFILE', 'Kilo', 'lima'],
    ['Alpha', 'Bravo', 'PRIVATE_PROFILE', 'Kilo', 'lima']
  ];
  const inventory = names.map((names, window) => ({ id: String(100 + window), profiles: names.map((name, index) => ({
    name, tabs: [{ id: String(1000 + 10 * window + index), url: `https://example.com/${name}` }]
  })) }));
  const targets = ['Alpha', 'Kilo', 'lima', 'PRIVATE_PROFILE'].map((name, index) => ({
    type: 'page', targetId: String(2000 + index), browserContextId: String(3000 + index), url: `https://example.com/${name}`
  }));
  let stale = false;
  return { setStale: () => { stale = true; }, reader: createMappedStateReader({
    inventory: async () => ({ inventory, inventoryStale: stale }), targets: async () => targets, bindings: new Map(), prune: () => {}
  }) };
}
function assertStamp(line) {
  assert.match(line.ids.pid, /^\d+$/);
  assert.match(line.ids.build, /^[a-f0-9]{8}$/);
  assert.equal(line.ids.origin, expectedOrigin);
}

test('3 windows of 5 entries emit one mapping summary; fresh and stale passes preserve behavior', async t => {
  const f = fixture(t), { reader, setStale } = mappedFixture();
  for (const stale of [false, true]) {
    if (stale) setStale();
    const state = await logContext.run({ write: f.write, callId: '123', tool: 'dia_profiles' }, () => reader.readMappedState());
    assert.equal(state.profiles.length, 15);
    const lines = f.lines();
    assert.equal(lines.length, stale ? 2 : 1);
    const summary = lines.at(-1);
    assert.equal(summary.name, 'profile.lookup'); assert.equal(summary.kind, 'perf'); assert.equal(summary.ok, true);
    assert.ok(summary.durationMs >= 0);
    assert.deepEqual(summary.props, { entries: 15, mapped: 11, unmapped: 4, remembered: 0,
      mappedProfiles: 'Alpha,Kilo,lima,other', unmappedProfiles: 'Bravo,Charlie', rememberedProfiles: '', tool: 'dia_profiles' });
    assert.equal(summary.ids.callId, '123'); assert.equal(summary.ids.browserContextId, undefined); assertStamp(summary);
    assert.doesNotMatch(JSON.stringify(summary), /PRIVATE_PROFILE|https:/);
  }
});

test('empty and wholly unmapped inventories have one successful summary, unknown names become other', async t => {
  for (const names of [[], ['PRIVATE_PROFILE', 'PRIVATE_PROFILE', 'Bravo']]) {
    const f = fixture(t);
    const reader = createMappedStateReader({ inventory: async () => ({ inventory: [{ id: '100',
      profiles: names.map(name => ({ name, tabs: [] })) }] }), targets: async () => [], bindings: new Map(), prune: () => {} });
    await logContext.run({ write: f.write }, () => reader.readMappedState());
    const [line] = f.lines(); assert.equal(f.lines().length, 1);
    assert.equal(line.ok, true); assert.equal(line.kind, 'perf');
    assert.deepEqual(line.props, { entries: names.length, mapped: 0, unmapped: names.length, remembered: 0,
      mappedProfiles: '', unmappedProfiles: names.length ? 'Bravo,other' : '', rememberedProfiles: '' });
  }
});

test('remembered entries stay mapped and their summary names are sorted, distinct and allowlisted', async t => {
  const f = fixture(t), calls = [];
  let stale = false;
  const inventory = Array.from({ length: 2 }, (_, index) => ({ id: String(index),
    profiles: ['Kilo', 'PRIVATE_PROFILE', 'Bravo', 'Alpha'].map(name => ({ name,
      tabs: [{ id: `${name}-${index}`, url: name === 'Alpha' ? 'https://alpha.test/' : 'about:blank' }] })) }));
  const targets = [
    { type: 'page', targetId: '1', browserContextId: 'a', url: 'about:blank' },
    { type: 'page', targetId: '2', browserContextId: 'b', url: 'about:blank' },
    { type: 'page', targetId: '3', browserContextId: 'c', url: 'https://alpha.test/' }
  ];
  const reader = createMappedStateReader({ inventory: async () => ({ inventory, inventoryStale: stale }),
    targets: async () => targets, bindings: new Map(), prune: () => {}, memoryStore: {
      load: () => { calls.push('load'); return { Kilo: { browserContextId: 'a' }, PRIVATE_PROFILE: { browserContextId: 'b' } }; },
      remember: async profiles => { calls.push('remember'); assert.equal(profiles.filter(profile => profile.mappingSource === 'remembered').length, 4); }
    } });
  for (const useStale of [false, true]) {
    stale = useStale;
    await logContext.run({ write: f.write }, () => reader.readMappedState());
    const line = f.lines().at(-1);
    assert.deepEqual(line.props, { entries: 8, mapped: 6, unmapped: 2, remembered: 4,
      mappedProfiles: 'Alpha,Kilo,other', unmappedProfiles: 'Bravo', rememberedProfiles: 'Kilo,other' });
    assert.equal(line.kind, 'perf'); assert.equal(line.ok, true); assertStamp(line);
    assert.doesNotMatch(JSON.stringify(line), /PRIVATE_PROFILE/);
  }
  assert.equal(f.lines().length, 2); assert.deepEqual(calls, ['load', 'remember'], 'stale reads do not access context memory');
});

test('navigation entry ids and lookup outcomes survive alongside the new summary fields', () => {
  for (const outcome of ['hit', 'miss', 'remembered']) {
    const line = safeLine({ ...event, props: { entryId: 42, outcome, remembered: 1, rememberedProfiles: 'lima' } });
    assert.deepEqual(line.props, { entryId: 42, outcome, remembered: 1, rememberedProfiles: 'lima' });
  }
});

test('specific tab lookup still emits exactly one error with hit:false alongside its summary', async t => {
  const f = fixture(t), { reader } = mappedFixture();
  await assert.rejects(logContext.run({ write: f.write, callId: '123' },
    () => reader.tabTarget({ profileName: 'Alpha', tabId: '9999' })), /Unknown tab/);
  const lines = f.lines(); assert.equal(lines.length, 2);
  const errors = lines.filter(line => line.kind === 'error'); assert.equal(errors.length, 1);
  assert.equal(errors[0].name, 'profile.lookup'); assert.equal(errors[0].ok, false);
  assert.equal(errors[0].props.hit, false); assert.equal(errors[0].ids.tabId, '9999');
  lines.forEach(assertStamp);
});

test('direct, emitted and tool-call lines are stamped, preserving caller and context ids', async t => {
  const f = fixture(t), handlers = new Map();
  f.write(event);
  await logContext.run({ write: f.write, callId: '123' }, async () => {
    emit('tabs', 'tab.close', { ids: { tabId: '456' }, ok: true });
  });
  instrumentTools({ tool: (name, _description, _schema, handler) => handlers.set(name, handler) }, { write: f.write })
    .tool('dia_profiles', '', {}, async () => ({}));
  await handlers.get('dia_profiles')({});
  f.lines().forEach(assertStamp);
  assert.equal(f.lines()[1].ids.callId, '123'); assert.equal(f.lines()[1].ids.tabId, '456');
  const supplied = { pid: '321', build: 'abcdef01', origin: 'live', callId: '456', windowId: '789' };
  logContext.run({ write: f.write, callId: '123' }, () => emit('mcp', 'tool.call', { ids: supplied }));
  assert.deepEqual(f.lines().at(-1).ids, supplied);
  const raw = [];
  logContext.run({ write: line => raw.push(line) }, () => emit('mcp', 'tool.call'));
  raw.forEach(assertStamp);
});

test('build hash is content and filename based, independent of creation order and non-JS files', t => {
  const a = fixture(t), b = fixture(t);
  fs.writeFileSync(join(a.dir, 'b.js'), 'second'); fs.writeFileSync(join(a.dir, 'a.js'), 'first');
  fs.writeFileSync(join(b.dir, 'a.js'), 'first'); fs.writeFileSync(join(b.dir, 'b.js'), 'second');
  fs.writeFileSync(join(b.dir, 'ignored.txt'), 'private text');
  const build = sourceBuild(a.dir); assert.match(build, /^[a-f0-9]{8}$/); assert.equal(sourceBuild(b.dir), build);
  fs.writeFileSync(join(b.dir, 'b.js'), 'changed'); assert.notEqual(sourceBuild(b.dir), build);
  fs.writeFileSync(join(b.dir, 'b.js'), 'second'); fs.renameSync(join(b.dir, 'a.js'), join(b.dir, 'c.js'));
  assert.notEqual(sourceBuild(b.dir), build);
  assert.equal(sourceBuild(join(b.dir, 'missing')), 'unknown');
});

for (const [shape, origin, env] of [['release install', 'live', {}], ['source checkout', 'dev', {}],
  ['override live', 'live', { DIA_LOG_ORIGIN: 'live' }], ['override dev', 'dev', { DIA_LOG_ORIGIN: 'dev' }], ['invalid override', 'live', { DIA_LOG_ORIGIN: 'SECRET' }]]) {
  test(`writer origin: ${shape}`, t => {
    const f = fixture(t), root = join(f.dir, 'bridge');
    fs.cpSync(new URL('../src/', import.meta.url), join(root, 'src'), { recursive: true });
    const module = join(root, 'src/toollog.js');
    fs.writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    if (shape === 'source checkout') fs.mkdirSync(join(root, '.git'));
    const childEnv = { ...process.env, DIA_TOOL_LOG_DIR: f.dir, ...env };
    if (!env.DIA_LOG_ORIGIN) delete childEnv.DIA_LOG_ORIGIN;
    const line = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
      `const { safeLine } = await import(${JSON.stringify(pathToFileURL(module).href)}); process.stdout.write(JSON.stringify(safeLine(${JSON.stringify(event)})));`],
    { env: childEnv, encoding: 'utf8', timeout: 10000 }));
    assert.equal(line.ids.origin, origin); assert.match(line.ids.pid, /^\d+$/); assert.match(line.ids.build, /^[a-f0-9]{8}$/);
  });
}

for (const [label, value, valid] of [
  ['zero', 0, true], ['cap', 1e6, true], ['negative', -1, false], ['fraction', 1.5, false],
  ['over cap', 1e6 + 1, false], ['numeric string', '15', false], ['infinity', Infinity, false], ['NaN', NaN, false]
]) test(`mapping counts allowlist: ${label}`, () => {
  const props = safeLine({ ...event, props: { entries: value, mapped: value, unmapped: value, remembered: value } }).props;
  assert.deepEqual(props, valid ? { entries: value, mapped: value, unmapped: value, remembered: value } : undefined);
});

for (const [label, value, valid] of [
  ['empty', '', true], ['all names', 'Bravo,Charlie,Kilo,Alpha,lima,other', true],
  ['unknown', 'SECRET', false], ['substring', 'AlphaSECRET', false], ['spaces', 'Bravo, Charlie', false],
  ['empty item', 'Bravo,,Kilo', false], ['trailing comma', 'Bravo,', false], ['wrong separator', 'Bravo;Kilo', false],
  ['too long', Array(21).fill('other').join(','), false], ['non-string', ['Bravo'], false]
]) test(`mapping profile allowlist: ${label}`, () => {
  const props = safeLine({ ...event, props: { mappedProfiles: value, unmappedProfiles: value, rememberedProfiles: value } }).props;
  assert.deepEqual(props, valid ? { mappedProfiles: value, unmappedProfiles: value, rememberedProfiles: value } : undefined);
});

test('new stamp fields reject arbitrary content without weakening banned-field rules', () => {
  const line = safeLine({ ...event, ids: { pid: 'SECRET', build: 'SECRET', origin: 'SECRET', cookie: 'SECRET' },
    props: { mappedProfiles: 'Bravo,SECRET', unmappedProfiles: 'SECRET', rememberedProfiles: 'SECRET', remembered: 'SECRET', entries: 'SECRET', script: 'SECRET' } });
  assertStamp(line); assert.equal(line.props, undefined); assert.doesNotMatch(JSON.stringify(line), /SECRET|cookie|script/);
});

test('mixed historical and stamped lines roll up without attributing old writers to this process', async t => {
  const f = fixture(t);
  const old = fields => ({ ts: date.toISOString(), tool: 'dia', ...event, ...fields });
  fs.writeFileSync(f.file, [old({ ids: { callId: '123' }, durationMs: 10 }),
    old({ component: 'profiles', name: 'profile.lookup', kind: 'error', ok: false, props: { profile: 'Bravo', hit: false } })
  ].map(JSON.stringify).join('\n') + '\n');
  f.write({ ...event, ids: { pid: '101', build: 'abcdef01', origin: 'live' }, durationMs: 20 });
  f.write({ ...event, kind: 'error', ok: false, ids: { pid: '102', build: 'abcdef01', origin: 'live', callId: '456' },
    durationMs: 30, error: { tag: 'deadline' } });
  f.write({ ...event, ids: { pid: '102', build: 'abcdef02', origin: 'dev' } });
  for (const [unmapped, unmappedProfiles, remembered] of [[4, 'Bravo,Charlie', 2], [2, 'Bravo,other', undefined], [0, '', 3]]) {
    f.write({ component: 'profiles', name: 'profile.lookup', kind: 'perf', ok: true,
      ids: { pid: '101', build: 'abcdef01', origin: 'live' }, props: { entries: 15, mapped: 15 - unmapped, unmapped, remembered, mappedProfiles: 'Alpha', unmappedProfiles } });
  }
  fs.appendFileSync(f.file, 'broken\n' + JSON.stringify(old({ name: 'invalid' })) + '\n');
  const rollup = await rollupDay('2026-11-13', f.dir);
  assert.deepEqual(rollup.builds, { unknown: { lines: 2, calls: 1, failed: 0 },
    abcdef01: { lines: 5, calls: 2, failed: 1 }, abcdef02: { lines: 1, calls: 1, failed: 0 } });
  assert.deepEqual(rollup.origins, { unknown: 2, live: 5, dev: 1 }); assert.equal(rollup.pids, 3);
  assert.deepEqual(rollup.profileMapping, { lookups: 3, entries: 45, unmapped: 6, remembered: 5, unmappedByProfile: { Bravo: 2, Charlie: 1, other: 1 } });
  assert.equal(rollup.total, 8); assert.equal(rollup.invalid, 2); assert.equal(rollup.ok, 6); assert.equal(rollup.failed, 2);
  assert.deepEqual(rollup.kinds, { perf: 6, error: 2 }); assert.equal(rollup.errorRate, 2 / 8); assert.equal(rollup.okRate, 6 / 8);
  assert.deepEqual(rollup.names['tool.call'], { count: 4, kinds: { perf: 3, error: 1 }, ok: 3, failed: 1,
    expectedOk: 0, expectedFailed: 0,
    okRate: 3 / 4, errorRate: 1 / 4, durationMs: { count: 3, p50: 20, p95: 30, max: 30 } });
  assert.deepEqual(rollup.errorTags, [{ tag: 'deadline', count: 1, sampleId: '456' }]);
});
