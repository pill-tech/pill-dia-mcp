import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createInventoryReader } from '../src/inventory.js';
import { inventorySnapshotFile, inventorySnapshot, saveInventorySnapshot, loadInventorySnapshot } from '../src/inventory-snapshot.js';
import { logContext, safeLine } from '../src/toollog.js';

const inventory = [{ id: 'w', profiles: [{ name: 'Alpha', index: 1, tabs: [
  { id: 't', title: 'PRIVATE_TITLE', url: 'https://example.test/PRIVATE_URL', loading: false }
] }] }];
const timeout = () => new Error('osascript timed out after 15000ms');
function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dia-snapshot-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = inventorySnapshotFile({ XDG_STATE_HOME: dir });
  let time = 10000;
  const logs = [];
  const reader = (options = {}) => createInventoryReader({ hotMs: 0, file, now: () => time, wait: async () => {},
    log: line => logs.push(line), read: async () => inventory, ...options });
  const put = value => { fs.mkdirSync(dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 }); };
  return { file, reader, logs, put, at: value => time = value };
}

test('snapshot paths use the context-memory state overrides', () => {
  assert.equal(inventorySnapshotFile({ XDG_STATE_HOME: '/state' }), '/state/pill-dia-mcp/inventory-last-good.json');
  assert.equal(inventorySnapshotFile({ DIA_CONTEXT_MEMORY_FILE: '/custom/contexts.json' }), '/custom/inventory-last-good.json');
});

test('fresh reader and fresh process recover a private shared snapshot with its age', async t => {
  const f = fixture(t); await f.reader()();
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dirname(f.file)).sort(), ['inventory-last-good.json', 'inventory-last-good.json.guard']);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(f.file))), ['readAt', 'pid', 'build', 'inventory']);
  f.at(52000);
  const recovered = await f.reader({ read: async () => { throw timeout(); } })({ allowStale: true });
  assert.deepEqual(recovered.inventory, inventory);
  assert.equal(recovered.inventoryStale, true); assert.equal(recovered.inventoryAgeMs, 42000);
  assert.equal(f.logs.at(-1).source, 'shared_file'); assert.equal(f.logs.at(-1).ageMs, 42000);
  const code = `import { createInventoryReader } from './src/inventory.js';
    const read = createInventoryReader({ hotMs: 0, file: process.argv[1], now: () => 52000, log: () => {}, read: async () => { throw Error('osascript timed out'); } });
    const value = await read({ allowStale: true }); console.log(JSON.stringify({ stale: value.inventoryStale, age: value.inventoryAgeMs }));`;
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code, f.file], { encoding: 'utf8' })), { stale: true, age: 42000 });
});

for (const age of [750000, 1799999, 1800000, 1800001]) test(`default 30-minute stale boundary: ${age}`, async t => {
  const f = fixture(t); await f.reader()(); f.at(10000 + age);
  const error = timeout(), read = f.reader({ read: async () => { throw error; } });
  if (age < 1800000) assert.equal((await read({ allowStale: true })).inventoryAgeMs, age);
  else { await assert.rejects(read({ allowStale: true }), e => e === error); assert.equal(f.logs.at(-1).reason, 'too_old'); }
});

test('explicit stale window is respected', async t => {
  const f = fixture(t); await f.reader()(); f.at(10001);
  const error = timeout();
  await assert.rejects(f.reader({ staleMs: 1, read: async () => { throw error; } })({ allowStale: true }), e => e === error);
});

test('DIA_INVENTORY_STALE_MS still overrides the default', t => {
  const f = fixture(t); f.put(inventorySnapshot(inventory, 10000));
  const code = `import { createInventoryReader } from './src/inventory.js';
    const read = createInventoryReader({ hotMs: 0, file: process.argv[1], now: () => 11000, log: () => {}, read: async () => { throw Error('osascript timed out'); } });
    try { await read({ allowStale: true }); console.log('stale'); } catch { console.log('expired'); }`;
  assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', code, f.file], {
    encoding: 'utf8', env: { ...process.env, DIA_INVENTORY_STALE_MS: '1000' }
  }).trim(), 'expired');
});

for (const options of [{}, { retry: true }, { retry: true, allowStale: true }]) test(`shared data never reaches a mutation or non-opted-in read ${JSON.stringify(options)}`, async t => {
  const f = fixture(t); await f.reader()();
  const error = timeout(), read = f.reader({ read: async () => { throw error; } });
  await assert.rejects(read(options), e => e === error);
  assert.ok(f.logs.every(line => line.recovery !== 'stale'));
});

test('ordinary failures cannot recover shared data', async t => {
  const f = fixture(t); await f.reader()();
  const error = Error('CDP unavailable');
  await assert.rejects(f.reader({ read: async () => { throw error; } })({ allowStale: true }), e => e === error);
});

const malformed = [
  ['partial', '{"readAt":'], ['null', 'null'], ['array', '[]'], ['missing inventory', { readAt: 10000, pid: 1, build: 'abcdef01' }],
  ['bad date', { ...inventorySnapshot(inventory, 10000), readAt: '10000' }],
  ['bad pid', { ...inventorySnapshot(inventory, 10000), pid: -1 }],
  ['bad build', { ...inventorySnapshot(inventory, 10000), build: 'PRIVATE_TITLE' }],
  ['bad windows', { ...inventorySnapshot(inventory, 10000), inventory: [null] }],
  ['bad profiles', { ...inventorySnapshot(inventory, 10000), inventory: [{ id: 'w', profiles: [null] }] }],
  ['bad tabs', { ...inventorySnapshot(inventory, 10000), inventory: [{ id: 'w', profiles: [{ name: 'Alpha', index: 1, tabs: [null] }] }] }]
];
for (const [field, value] of [['id', 123], ['title', null], ['url', []], ['loading', 'false']]) {
  const changed = structuredClone(inventory); changed[0].profiles[0].tabs[0][field] = value;
  malformed.push([`tab ${field}`, inventorySnapshot(changed, 10000)]);
}
for (const [name, value] of malformed) test(`invalid shared snapshot is ignored: ${name}`, async t => {
  const f = fixture(t); f.put(value); const error = timeout();
  await assert.rejects(f.reader({ read: async () => { throw error; } })({ allowStale: true }), e => e === error);
  assert.equal(f.logs.at(-1).reason, 'no_snapshot');
});

test('missing or unreadable snapshot keeps the original error', async t => {
  const f = fixture(t), error = timeout(), read = f.reader({ read: async () => { throw error; } });
  await assert.rejects(read({ allowStale: true }), e => e === error);
  fs.mkdirSync(f.file, { recursive: true });
  await assert.rejects(read({ allowStale: true }), e => e === error);
});

test('older memory yields to newer shared data and remains usable after a corrupt file', async t => {
  const f = fixture(t); let error;
  const read = f.reader({ read: async () => { if (error) throw error; return inventory; } });
  await read(); f.at(20000); f.put(inventorySnapshot([], 15000)); error = timeout();
  assert.deepEqual((await read({ allowStale: true })).inventory, []);
  f.put('{');
  assert.equal((await read({ allowStale: true })).inventoryAgeMs, 5000);
  assert.equal(f.logs.at(-1).source, 'shared_file');
});

test('per-process write throttling keeps memory fresh and admits writes at 5s', async t => {
  const f = fixture(t); let error;
  const read = f.reader({ read: async () => { if (error) throw error; return inventory; } });
  await read(); const first = fs.statSync(f.file).ino;
  for (let at = 10001; at < 15000; at += 100) { f.at(at); await read(); }
  assert.equal(fs.statSync(f.file).ino, first); assert.equal(loadInventorySnapshot(f.file).readAt, 10000);
  error = timeout(); assert.equal((await read({ allowStale: true })).inventoryAgeMs, 0);
  error = undefined; f.at(15000); await read();
  assert.equal(loadInventorySnapshot(f.file).readAt, 15000);
});

test('independent readers in one process share the write limiter', async t => {
  const f = fixture(t); await f.reader()();
  // Even if the file is removed, a second reader must not produce a write burst.
  fs.unlinkSync(f.file); f.at(14999); await f.reader()(); assert.ok(!fs.existsSync(f.file));
  f.at(15000); await f.reader()(); assert.ok(fs.existsSync(f.file));
  assert.equal(loadInventorySnapshot(f.file).readAt, 15000);
  assert.deepEqual(loadInventorySnapshot(f.file).inventory, inventory);
});

test('memory recovery logs its source and latest age', async t => {
  const f = fixture(t); let error;
  const read = f.reader({ read: async () => { if (error) throw error; return inventory; } });
  await read(); f.at(12000); await read(); error = timeout(); f.at(14000);
  assert.equal((await read({ allowStale: true })).inventoryAgeMs, 2000);
  assert.equal(f.logs.at(-1).source, 'memory'); assert.equal(f.logs.at(-1).ageMs, 2000);
});

test('older and equal snapshots cannot overwrite newer data', async t => {
  const f = fixture(t); f.put(inventorySnapshot([], 20000));
  await saveInventorySnapshot(inventorySnapshot(inventory, 10000), f.file, () => 30000);
  await saveInventorySnapshot(inventorySnapshot(inventory, 20000), f.file, () => 35000);
  assert.deepEqual(loadInventorySnapshot(f.file).inventory, []);
  assert.equal(loadInventorySnapshot(f.file).readAt, 20000);
});

test('competing processes never regress readAt; shared throttle coalesces a bridge burst', async t => {
  const f = fixture(t); f.put(inventorySnapshot([], 20000));
  const code = `import { saveInventorySnapshot, inventorySnapshot } from './src/inventory-snapshot.js';
    await saveInventorySnapshot(inventorySnapshot([], Number(process.argv[2])), process.argv[1], () => 60000);`;
  await Promise.all([55000, 50000, 10000, 20000, 30000, 40000, 45000, 60000].map(at => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, f.file, String(at)], { stdio: 'ignore' });
    child.on('error', reject); child.on('exit', status => status === 0 ? resolve() : reject(Error(`writer exit ${status}`)));
  })));
  const first = loadInventorySnapshot(f.file).readAt;
  assert.ok(first >= 20000);
  execFileSync(process.execPath, ['--input-type=module', '-e', code, f.file, '60000']);
  assert.equal(loadInventorySnapshot(f.file).readAt, 60000);
  const inode = fs.statSync(f.file).ino;
  execFileSync(process.execPath, ['--input-type=module', '-e', code, f.file, '60001']);
  assert.equal(fs.statSync(f.file).ino, inode);
});

test('snapshot permissions reject broad access and replacement restores 0600', async t => {
  const f = fixture(t); f.put(inventorySnapshot(inventory, 10000)); fs.chmodSync(f.file, 0o644);
  assert.equal(loadInventorySnapshot(f.file), null);
  await saveInventorySnapshot(inventorySnapshot(inventory, 20000), f.file, () => 20000);
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
});

test('persistence failures never fail live reads and logs contain only safe metadata', async t => {
  const f = fixture(t), lines = [];
  fs.mkdirSync(dirname(f.file), { recursive: true }); fs.writeFileSync(f.file, '{', { mode: 0o600 });
  await logContext.run({ write: line => lines.push(safeLine(line)) }, async () => {
    const read = f.reader({ log: undefined }); await read(); f.at(30000);
    await f.reader({ log: undefined, read: async () => { throw timeout(); } })({ allowStale: true });
  });
  assert.doesNotMatch(JSON.stringify(lines), /PRIVATE_TITLE|PRIVATE_URL|inventory-last-good/);
  const line = lines.find(line => line.name === 'inventory.recovery');
  assert.equal(line.props.source, 'shared_file'); assert.equal(line.props.ageMs, 20000); assert.equal(line.props.recovery, 'stale');
  assert.ok(lines.some(line => line.name === 'inventory.snapshot' && line.props.outcome === 'invalid_snapshot'));
  const blocked = join(f.file, 'cannot-create');
  assert.equal((await f.reader({ file: blocked })()).inventoryStale, false);
});
