import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createInventoryReader } from '../src/inventory.js';
import { inventorySnapshotFile, inventorySnapshot, saveInventorySnapshot, loadInventorySnapshot, forgetInventoryWindow,
  inventoryTimeoutFile, loadInventoryTimeout, saveInventoryTimeout } from '../src/inventory-snapshot.js';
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

const SECRET = 'S3CR3Tvalue';
const secretTabs = [
  { id: 'preview', title: `preview.test/app?_token=${SECRET}`, url: `https://preview.test/app?_token=${SECRET}#k=hpk_public&t=pd_${SECRET}`, loading: false },
  { id: 'oauth', title: 'Signed in', url: `https://app.test/cb#access_token=${SECRET}&token_type=bearer`, loading: false },
  { id: 'callback', title: `127.0.0.1:51180/callback?code=${SECRET}`, url: `http://127.0.0.1:51180/callback?code=${SECRET}&state=${SECRET}`, loading: true },
  { id: 'userinfo', title: 'Admin', url: `https://admin:${SECRET}@h.test/p`, loading: false },
  { id: 'form', title: 'Form', url: `https://h.test/?user%5Bpassword%5D=${SECRET}`, loading: false },
  { id: 'plain', title: 'Issues', url: 'https://h.test/issues?state=open&key=PROJ-1#t=120', loading: false }
];
const secretInventory = [{ id: 'w', name: `preview.test/app?_token=${SECRET}`, activeProfile: 'Alpha', activeTabId: 'preview', frontmost: true, profiles: [{ name: 'Alpha', index: 1, tabs: secretTabs }] },
  { id: 'w2', profiles: [{ name: 'Alpha', index: 1, tabs: secretTabs }] }];
const cutTabs = [
  { ...secretTabs[0], title: 'preview.test/app?_token=[redacted]', url: 'https://preview.test/app?_token=[redacted]#k=hpk_public&t=[redacted]' },
  { ...secretTabs[1], url: 'https://app.test/cb#access_token=[redacted]&token_type=bearer' },
  { ...secretTabs[2], title: '127.0.0.1:51180/callback?code=[redacted]', url: 'http://127.0.0.1:51180/callback?code=[redacted]&state=[redacted]' },
  { ...secretTabs[3], url: 'https://[redacted]@h.test/p' },
  { ...secretTabs[4], url: 'https://h.test/?user%5Bpassword%5D=[redacted]' },
  { ...secretTabs[5], url: 'https://h.test/issues?state=open&key=[redacted]#t=120' }
];
const cutInventory = [{ ...secretInventory[0], name: 'preview.test/app?_token=[redacted]', profiles: [{ name: 'Alpha', index: 1, tabs: cutTabs }] },
  { id: 'w2', profiles: [{ name: 'Alpha', index: 1, tabs: cutTabs }] }];

test('the shared file never holds a secret of an address, while the reader keeps its own rows whole', async t => {
  const f = fixture(t), given = structuredClone(secretInventory); let error;
  const read = f.reader({ read: async () => { if (error) throw error; return given; } });
  assert.equal((await read()).inventory, given);
  assert.deepEqual(given, secretInventory, 'what was read is not changed');
  assert.ok(!fs.readFileSync(f.file, 'utf8').includes(SECRET));
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file, 'utf8')).inventory, cutInventory);
  // Another bridge recovers every window and tab from it by id, and this one its own rows.
  f.at(11000); error = timeout();
  const peer = await f.reader({ read: async () => { throw error; } })({ allowStale: true });
  assert.equal(peer.inventoryStale, true); assert.deepEqual(peer.inventory, cutInventory);
  assert.deepEqual((await read({ allowStale: true })).inventory, secretInventory);
});

// A window with this tab, as it is on disk. The other tab only shares the profile.
async function stored(t, { url, title, name = title, activeTabId = 'x' }) {
  const f = fixture(t), tabs = [{ id: 'other', title: 'Other', url: 'https://other.test/', loading: false }, { id: 'x', title, url, loading: false }];
  await saveInventorySnapshot(inventorySnapshot([{ id: 'w', name, ...(activeTabId === undefined ? {} : { activeTabId }), profiles: [{ name: 'Alpha', index: 1, tabs }] }], 10000), f.file, () => 10000);
  const window = loadInventorySnapshot(f.file).inventory[0], tab = window.profiles[0].tabs[1];
  assert.deepEqual(window.profiles[0].tabs[0], tabs[0]);
  assert.ok(!fs.readFileSync(f.file, 'utf8').includes('S3CR3T'), `${url} ${title} ${name}`);
  return { name: window.name, title: tab.title, url: tab.url };
}

test('a window named after its active tab loses what the title loses', async t => {
  for (const [url, title, cut] of [
    ['https://app.test/login', 'app.test/login?code=S3CR3T', 'app.test/login?code=[redacted]'],
    ['http://127.0.0.1:5000/?code=S3CR3T', 'Redirecting http://127.0.0.1:5000/?code=S3CR3T', 'Redirecting http://127.0.0.1:5000/?code=[redacted]'],
    ['https://app.test/oauth/callback?code=S3CR3T', 'Loading app.test/oauth/callback?code=S3CR3T', 'Loading app.test/oauth/callback?code=[redacted]'],
    // Only the address tells that these are a sign-in's: ?state=open is an everyday parameter.
    ['https://app.test/login', 'app.test/login?state=S3CR3T', 'app.test/login?state=[redacted]'],
    ['http://127.0.0.1:5000/?state=S3CR3T', 'Redirecting http://127.0.0.1:5000/?state=S3CR3T', 'Redirecting http://127.0.0.1:5000/?state=[redacted]']
  ]) {
    // Known by its id, by its title when Dia named no active tab, or the one before it.
    for (const activeTabId of ['x', '', undefined, 'other']) {
      const row = await stored(t, { url, title, activeTabId });
      assert.equal(row.title, cut); assert.equal(row.name, cut);
    }
    // A name of its own, or one the title has since moved on from.
    assert.equal((await stored(t, { url, title: 'Signed in', name: title })).name, cut);
  }
  assert.deepEqual(await stored(t, { url: 'https://h.test/issues?state=open', title: 'h.test/issues?state=open' }),
    { url: 'https://h.test/issues?state=open', title: 'h.test/issues?state=open', name: 'h.test/issues?state=open' });
});

const HUB = 'a2'.repeat(16);
test('a window name is read next to its tabs before a download link in it is cut', async t => {
  const title = `app.test/d/${HUB}/S3CR3TS3CR3TS3CR3T?state=S3CR3T`, cut = `app.test/d/${HUB}/[redacted]?state=[redacted]`;
  const url = `https://app.test/d/${HUB}/S3CR3TS3CR3TS3CR3T`;
  for (const activeTabId of ['x', undefined, 'other']) assert.deepEqual(await stored(t, { url, title, activeTabId }), { url: `https://app.test/d/${HUB}/[redacted]`, title: cut, name: cut });
  // A second tab of the same title, whose address tells nothing.
  const named = [{ id: 'y', title, url: 'https://elsewhere.test/', loading: false }], row = { id: 'w', name: title, activeTabId: 'y', profiles: [{ name: 'Alpha', index: 1, tabs: [...named, { id: 'x', title, url, loading: false }] }] };
  const f = fixture(t); await saveInventorySnapshot(inventorySnapshot([row], 10000), f.file, () => 10000);
  assert.equal(loadInventorySnapshot(f.file).inventory[0].name, cut);
});

test('a window name that no tab explains loses what may be a secret', async t => {
  for (const [name, cut] of [['app.test/login?state=S3CR3T', 'app.test/login?state=[redacted]'], [`app.test/d/${HUB}/S3CR3TS3CR3TS3CR3T?state=S3CR3T`, `app.test/d/${HUB}/[redacted]?state=[redacted]`],
    ['data:text/html,<p>S3CR3T</p>', 'data:[redacted]'], ['javascript:"S3CR3T"', 'javascript:[redacted]'], ['Inbox (3)', 'Inbox (3)'], ['', '']]) {
    for (const activeTabId of ['x', undefined, 'gone']) assert.equal((await stored(t, { url: 'https://moved.test/', title: 'Moved on', name, activeTabId })).name, cut);
  }
  // With no tabs at all, too.
  const f = fixture(t); await saveInventorySnapshot(inventorySnapshot([{ id: 'w', name: 'data:,S3CR3T', profiles: [] }], 10000), f.file, () => 10000);
  assert.equal(loadInventorySnapshot(f.file).inventory[0].name, 'data:[redacted]');
});

test('card details in a title are masked on disk, and numbers in an address are kept', async t => {
  assert.deepEqual(await stored(t, { url: 'https://h.test/orders/4111111111111111', title: 'Card 4111 1111 1111 1111, CVC 123' }),
    { url: 'https://h.test/orders/4111111111111111', title: 'Card •••• 1111, CVC •••', name: 'Card •••• 1111, CVC •••' });
  assert.equal((await stored(t, { url: 'https://h.test/', title: 'Paid', name: 'Card 4111 1111 1111 1111' })).name, 'Card •••• 1111');
});

test('what a sighting leaves out of an address is cut from the shared file too', async t => {
  for (const [url, cut] of [
    ['https://maps.test/js?key=AIzaS3CR3T&v=3', 'https://maps.test/js?key=[redacted]&v=3'], ['https://h.test/?a=1&Session=S3CR3T,S3CR3T', 'https://h.test/?a=1&Session=[redacted]'],
    ['https://h.test/promo?code=S3CR3T#key=S3CR3T', 'https://h.test/promo?code=[redacted]#key=[redacted]'], ['https://h.test/#/in?auth=S3CR3T', 'https://h.test/#/in?auth=[redacted]'],
    ['data:text/html,<p>S3CR3T</p>', 'data:[redacted]'], ['view-source:data:text/html,S3CR3T', 'view-source:data:[redacted]'], ['javascript:"S3CR3T"', 'javascript:[redacted]']
  ]) {
    assert.deepEqual(await stored(t, { url, title: url }), { url: cut, title: cut, name: cut });
    assert.deepEqual(await stored(t, { url, title: 'Page' }), { url: cut, title: 'Page', name: 'Page' });
  }
  for (const [url, title] of [['https://h.test/?monkey=1&keys=2&code=&filter[key]=x', 'data: the new oil'], ['about:blank#dia-agent-window-1', ''], ['chrome://version/', 'About Version'], ['', '']]) {
    assert.deepEqual(await stored(t, { url, title }), { url, title, name: title });
  }
});

test('addresses and titles that join to the same text keep to their own tab', async t => {
  const f = fixture(t), tabs = [{ id: 'a', url: 'https://h.test/\nx', title: 'y', loading: false }, { id: 'b', url: 'https://h.test/', title: 'x\ny', loading: false }];
  await saveInventorySnapshot(inventorySnapshot([{ id: 'w', profiles: [{ name: 'Alpha', index: 1, tabs }] }], 10000), f.file, () => 10000);
  assert.deepEqual(loadInventorySnapshot(f.file).inventory[0].profiles[0].tabs, tabs);
});

test('forgetting a window also cuts what an older bridge wrote whole', async t => {
  const f = fixture(t); f.put(inventorySnapshot(secretInventory, 10000));
  await forgetInventoryWindow('w2', f.file);
  assert.ok(!fs.readFileSync(f.file, 'utf8').includes(SECRET));
  assert.deepEqual(loadInventorySnapshot(f.file).inventory, [cutInventory[0]]);
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
});

test('a listing of many windows is cut without a long pause', async t => {
  const f = fixture(t), tabs = Array.from({ length: 500 }, (_, n) => ({ id: `t${n}`, title: `Page ${n}`, url: `https://h.test/${n}?a=${'x'.repeat(200)}&_token=${SECRET}${n}`, loading: false }));
  const many = Array.from({ length: 40 }, (_, n) => ({ id: `w${n}`, profiles: [{ name: 'Alpha', index: 1, tabs }] }));
  const started = performance.now();
  await saveInventorySnapshot(inventorySnapshot(many, 10000), f.file, () => 10000);
  assert.ok(performance.now() - started < 2000);
  assert.ok(!fs.readFileSync(f.file, 'utf8').includes(SECRET)); assert.equal(loadInventorySnapshot(f.file).inventory.length, 40);
});

test('fresh reader and fresh process recover a private shared snapshot with its age', async t => {
  const f = fixture(t); await f.reader()();
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dirname(f.file)).sort(), ['inventory-last-good.json', 'inventory-last-good.json.guard', 'inventory-last-good.json.read.guard']);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(f.file))), ['readAt', 'startedAt', 'pid', 'build', 'inventory']);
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
  // No read guard: it is let go a turn after its read, so back-to-back reads can queue
  // behind their own last one, and a queued read lifts the throttle.
  const read = f.reader({ readGuardFile: null, read: async () => { if (error) throw error; return inventory; } });
  await read(); const first = fs.statSync(f.file).ino;
  for (let at = 10001; at < 15000; at += 100) { f.at(at); await read(); }
  assert.equal(fs.statSync(f.file).ino, first); assert.equal(loadInventorySnapshot(f.file).readAt, 10000);
  error = timeout(); assert.equal((await read({ allowStale: true })).inventoryAgeMs, 0);
  error = undefined; f.at(15000); await read();
  assert.equal(loadInventorySnapshot(f.file).readAt, 15000);
});

test('independent readers in one process share the write limiter', async t => {
  // No read guard, as above: the next reader could queue behind the last one's, and so lift the throttle.
  const f = fixture(t), reader = () => f.reader({ readGuardFile: null }); await reader()();
  // Even if the file is removed, a second reader must not produce a write burst.
  fs.unlinkSync(f.file); f.at(14999); await reader()(); assert.ok(!fs.existsSync(f.file));
  f.at(15000); await reader()(); assert.ok(fs.existsSync(f.file));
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

test('the shared timeout record sits beside the snapshot, and no snapshot file means no record', () => {
  assert.equal(inventoryTimeoutFile('/state/pill-dia-mcp/inventory-last-good.json'), '/state/pill-dia-mcp/inventory-timeout.json');
  assert.equal(inventoryTimeoutFile(null), null);
  assert.equal(loadInventoryTimeout(null), null); assert.doesNotThrow(() => saveInventoryTimeout({ timeoutAt: 1, pid: 1 }, null));
});

test('a timeout record is private, atomic and never regresses', t => {
  const f = fixture(t), file = inventoryTimeoutFile(f.file);
  assert.equal(loadInventoryTimeout(file), null);
  saveInventoryTimeout({ timeoutAt: 20000, pid: 7, url: 'PRIVATE_URL' }, file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dirname(file)), ['inventory-timeout.json'], 'no temporary file stays');
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { timeoutAt: 20000, pid: 7 });
  const inode = fs.statSync(file).ino;
  for (const timeoutAt of [10000, 20000]) saveInventoryTimeout({ timeoutAt, pid: 8 }, file);
  assert.equal(fs.statSync(file).ino, inode); assert.deepEqual(loadInventoryTimeout(file), { timeoutAt: 20000, pid: 7 });
  saveInventoryTimeout({ timeoutAt: 20001, pid: 8 }, file);
  assert.deepEqual(loadInventoryTimeout(file), { timeoutAt: 20001, pid: 8 });
  saveInventoryTimeout({ timeoutAt: 15000, pid: 9 }, file, () => 20001);
  assert.deepEqual(loadInventoryTimeout(file), { timeoutAt: 20001, pid: 8 }, 'dated now, not after');
  saveInventoryTimeout({ timeoutAt: 15000, pid: 9 }, file, () => 20000);
  assert.deepEqual(loadInventoryTimeout(file), { timeoutAt: 15000, pid: 9 }, 'a record from the future blocks no new one');
});

const badTimeouts = [['partial', '{"timeoutAt":'], ['null', null], ['array', []], ['no pid', { timeoutAt: 1 }], ['text date', { timeoutAt: '1', pid: 1 }],
  ['negative date', { timeoutAt: -1, pid: 1 }], ['fractional date', { timeoutAt: 1.5, pid: 1 }], ['zero pid', { timeoutAt: 1, pid: 0 }]];
for (const [name, value] of badTimeouts) test(`an invalid timeout record is ignored and replaced: ${name}`, t => {
  const f = fixture(t), file = inventoryTimeoutFile(f.file);
  if (typeof value !== 'string') { saveInventoryTimeout(value, file); assert.equal(fs.existsSync(file), false, 'never written'); }
  fs.mkdirSync(dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
  assert.equal(loadInventoryTimeout(file), null);
  saveInventoryTimeout({ timeoutAt: 5, pid: 1 }, file); assert.deepEqual(loadInventoryTimeout(file), { timeoutAt: 5, pid: 1 });
});

test('a timeout record with broad access, behind a symlink or not a file is refused', t => {
  const f = fixture(t), file = inventoryTimeoutFile(f.file), other = join(dirname(file), 'other.json');
  saveInventoryTimeout({ timeoutAt: 5, pid: 1 }, file); fs.chmodSync(file, 0o644);
  assert.equal(loadInventoryTimeout(file), null);
  fs.chmodSync(file, 0o600); fs.renameSync(file, other); fs.symlinkSync(other, file);
  assert.equal(loadInventoryTimeout(file), null);
  saveInventoryTimeout({ timeoutAt: 9, pid: 1 }, file);
  assert.equal(fs.lstatSync(file).isSymbolicLink(), false, 'replaced, never written through');
  assert.equal(JSON.parse(fs.readFileSync(other)).timeoutAt, 5);
  fs.unlinkSync(file); fs.mkdirSync(file);
  assert.equal(loadInventoryTimeout(file), null); assert.doesNotThrow(() => saveInventoryTimeout({ timeoutAt: 9, pid: 1 }, file));
  assert.deepEqual(fs.readdirSync(dirname(file)).sort(), ['inventory-timeout.json', 'other.json'], 'a failed write leaves no temporary file');
});

test('timeout record logs hold only safe metadata, and a missing record logs nothing', async t => {
  const f = fixture(t), file = inventoryTimeoutFile(f.file), lines = [];
  await logContext.run({ write: line => lines.push(safeLine(line)) }, async () => {
    loadInventoryTimeout(file); assert.deepEqual(lines, []);
    fs.mkdirSync(dirname(file), { recursive: true }); fs.writeFileSync(file, 'PRIVATE_TITLE', { mode: 0o600 });
    loadInventoryTimeout(file); saveInventoryTimeout({ timeoutAt: 1, pid: 1 }, join(file, 'cannot-create'));
  });
  assert.deepEqual(lines.map(line => line.props.outcome), ['invalid_snapshot', 'read_failed', 'write_failed']);
  assert.doesNotMatch(JSON.stringify(lines), /PRIVATE_TITLE|inventory-timeout|cannot-create/);
});

test('a timeout in one process cools down a new process, which answers from the shared snapshot', async t => {
  const f = fixture(t); await f.reader()(); f.at(20000);
  await assert.rejects(f.reader({ read: async () => { throw timeout(); } })());
  const code = `import { createInventoryReader } from './src/inventory.js';
    let reads = 0; const logs = [];
    const read = createInventoryReader({ hotMs: 0, file: process.argv[1], now: () => 30000, log: line => logs.push(line), read: async () => { reads++; return []; } });
    const value = await read({ allowStale: true }); console.log(JSON.stringify({ reads, stale: value.inventoryStale, timeout: value.inventoryTimeout, age: value.inventoryAgeMs, recovery: logs[0].recovery }));`;
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code, f.file], { encoding: 'utf8' })),
    { reads: 0, stale: true, timeout: true, age: 20000, recovery: 'stale_cooldown' });
});

test('a forgotten window leaves memory and the shared file, whose age and other windows stay', async t => {
  const f = fixture(t), other = { ...inventory[0], id: 'other' }, error = timeout(); let fail = false;
  const read = f.reader({ read: async () => { if (fail) throw error; return [...inventory, other]; } });
  await read(); await read.forgetWindow('w');
  assert.deepEqual(read.freshSnapshot().inventory, [other]);
  const saved = loadInventorySnapshot(f.file);
  assert.deepEqual(saved.inventory, [other]); assert.equal(saved.readAt, 10000); assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  fail = true; f.at(12000);
  assert.deepEqual((await read({ allowStale: true })).inventory, [other]);
  const inode = fs.statSync(f.file).ino; await read.forgetWindow('absent'); assert.equal(fs.statSync(f.file).ino, inode);
  await f.reader({ file: null }).forgetWindow('w');
});

for (const [when, startedAt, closedAt, listed] of [['before the close', 9000, 9500, false], ['in the same millisecond', 9500, 9500, false], ['after the close', 9600, 9500, true]]) {
  test(`a stale snapshot whose read began ${when} ${listed ? 'still lists' : 'does not list'} a window a bridge closed`, async t => {
    const f = fixture(t); f.put(inventorySnapshot(inventory, 10000, startedAt)); f.at(12000);
    const read = f.reader({ closedWindows: () => new Map([['w', { closedAt }]]), read: async () => { throw timeout(); } });
    const result = await read({ allowStale: true });
    assert.equal(result.inventoryStale, true); assert.deepEqual(result.inventory.map(window => window.id), listed ? ['w'] : []);
  });
}

test("an older bridge's snapshot without a start time counts from when it ended; an unreadable close record hides nothing", async t => {
  const f = fixture(t); f.put(inventorySnapshot(inventory, 10000)); f.at(12000);
  const stale = closedWindows => f.reader({ closedWindows, read: async () => { throw timeout(); } })({ allowStale: true });
  assert.deepEqual((await stale(() => new Map([['w', { closedAt: 10000 }]]))).inventory, []);
  assert.equal((await stale(() => new Map([['w', { closedAt: 9999 }]]))).inventory.length, 1);
  assert.equal((await stale(() => { throw new Error('unreadable'); })).inventory.length, 1);
});
