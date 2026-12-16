import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridgeActivity, readBridgeActivity, readBridgeCountAtFailure } from '../src/bridge-activity.js';
import { createResourceSampler } from '../src/resource-sample.js';
import { instrumentTools, safeLine } from '../src/toollog.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-activity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, now: 100000, bridge: { pid: 123, elapsed: 20 }, file: join(dir, 'bridges', '123.json') };
}

test('failure-time bridge count probes registered PIDs and omits dead entries without ps', t => {
  const f = fixture(t), probed = [];
  for (const pid of [123, 124, 125]) createBridgeActivity({ dir: f.dir, pid, startedAt: 80000 });
  writeFileSync(join(f.dir, 'bridges', '123.json.tmp'), '{');
  const result = readBridgeCountAtFailure({ dir: f.dir, now: f.now, probe: pid => {
    probed.push(pid);
    if (pid !== 123) throw Object.assign(new Error('probe'), { code: pid === 124 ? 'ESRCH' : 'EPERM' });
  } });
  assert.deepEqual(result, { bridgeCountAtFailure: 2, bridgeCountAtFailureSource: 'activity_registry_pid_probe', bridgeCountAtFailureAt: f.now });
  assert.deepEqual(probed.sort(), [123, 124, 125]);
});

for (const shape of ['missing directory', 'corrupt record', 'wrong pid', 'future start', 'probe error', 'empty']) test(`failure-time count: ${shape}`, t => {
  const f = fixture(t);
  if (shape !== 'missing directory') mkdirSync(join(f.dir, 'bridges'));
  if (!['empty', 'missing directory'].includes(shape)) writeFileSync(f.file, shape === 'corrupt record' ? '{' : JSON.stringify({
    pid: shape === 'wrong pid' ? 999 : 123, startedAt: shape === 'future start' ? f.now + 1 : 80000, used: false }));
  const result = readBridgeCountAtFailure({ dir: f.dir, now: f.now, probe: () => { throw Object.assign(new Error('probe'), { code: 'EIO' }); } });
  assert.equal(result.bridgeCountAtFailure, shape === 'empty' ? 0 : null);
});

test('a bridge is idle until its first tool starts, including failed calls, and normal exit removes its record', async t => {
  const f = fixture(t), activity = createBridgeActivity({ dir: f.dir, pid: 123, startedAt: 80000 });
  const read = () => readBridgeActivity([f.bridge], f);
  assert.deepEqual(read(), { bridgeIdleCount: 1, bridgeUnknownCount: 0 });
  const handlers = {}, server = { tool: (name, _description, _schema, handler) => { handlers[name] = handler; } };
  const tools = instrumentTools(server, { beforeCall: () => activity.markUsed(), write: () => {} });
  tools.tool('dia_test', '', {}, async () => {
    assert.deepEqual(read(), { bridgeIdleCount: 0, bridgeUnknownCount: 0 });
    throw new Error('failed tool');
  });
  await assert.rejects(handlers.dia_test({}), /failed tool/);
  assert.deepEqual(read(), { bridgeIdleCount: 0, bridgeUnknownCount: 0 });
  activity.close(); assert.equal(existsSync(f.file), false);
  assert.deepEqual(read(), { bridgeIdleCount: 0, bridgeUnknownCount: 1 });
});

test('activity write failures cannot fail a tool and a later call retries the first-use stamp', async t => {
  const f = fixture(t), blocked = join(f.dir, 'blocked'); writeFileSync(blocked, 'not a directory');
  const activity = createBridgeActivity({ dir: blocked, pid: 123, startedAt: 80000 });
  assert.doesNotThrow(() => activity.markUsed());
  rmSync(blocked); mkdirSync(blocked);
  activity.markUsed();
  assert.equal(JSON.parse(readFileSync(join(blocked, 'bridges', '123.json'))).used, true);
  let call;
  instrumentTools({ tool: (_name, _description, _schema, handler) => { call = handler; } },
    { beforeCall: () => { throw new Error('metadata unavailable'); }, write: () => {} }).tool('dia_test', '', {}, async () => 'reply');
  assert.equal(await call({}), 'reply');
  activity.close();
});

for (const [name, entry, elapsed] of [
  ['missing', null, 20], ['corrupt', '{', 20],
  ['PID reuse', { pid: 123, startedAt: 1000, used: false }, 20],
  ['wrong PID', { pid: 999, startedAt: 80000, used: false }, 20],
  ['invalid state', { pid: 123, startedAt: 80000, used: 'false' }, 20],
  ['missing elapsed', { pid: 123, startedAt: 80000, used: false }, null],
  ['missing start', { pid: 123, used: false }, 20]
]) test(`${name} activity is unknown, never reported idle`, t => {
  const f = fixture(t); mkdirSync(join(f.dir, 'bridges'));
  if (entry !== null) writeFileSync(f.file, typeof entry === 'string' ? entry : JSON.stringify(entry));
  assert.deepEqual(readBridgeActivity([{ ...f.bridge, elapsed }], f), { bridgeIdleCount: 0, bridgeUnknownCount: 1 });
});

test('PS rounding is tolerated; an old generation cannot remove a newer record on exit', t => {
  const f = fixture(t), old = createBridgeActivity({ dir: f.dir, pid: 123, startedAt: 80000 });
  const current = createBridgeActivity({ dir: f.dir, pid: 123, startedAt: 81000 });
  old.close(); assert.equal(existsSync(f.file), true);
  assert.deepEqual(readBridgeActivity([f.bridge], f), { bridgeIdleCount: 1, bridgeUnknownCount: 0 });
  current.close(); assert.deepEqual(readdirSync(join(f.dir, 'bridges')), []);
});

test('sampler combines shared first-use metadata and RSS from the same process snapshot', async t => {
  const f = fixture(t);
  const idle = createBridgeActivity({ dir: f.dir, pid: 123, startedAt: 80000 });
  const used = createBridgeActivity({ dir: f.dir, pid: 124, startedAt: 70000 }); used.markUsed();
  const events = [];
  const sample = createResourceSampler({ dir: f.dir, now: () => f.now, emit: (name, fields) => events.push(safeLine({ component: 'resources', kind: 'event', name, ...fields })), ps: async () => ({ stdout:
    '123 1 0 0.0 1000 00:20 node /work/pill-dia-mcp/src/server.js\n124 1 0 0.0 3000 00:30 node --max-semi-space-size=1 /work/pill-dia-mcp/src/server.js\n125 1 0 0.0 2000 00:40 node /work/pill-dia-mcp/src/server.js' }) });
  await sample({ trigger: 'startup', windows: [] });
  assert.equal(events[0].ok, true);
  for (const [field, value] of Object.entries({ bridgeCount: 3, bridgeIdleCount: 1, bridgeUnknownCount: 1, bridgeRssKiB: 6000, bridgeRssP50KiB: 2000, bridgeRssMaxKiB: 3000 })) assert.equal(events[0].props[field], value);
  assert.doesNotMatch(JSON.stringify(events), /\/work|server\.js|startedAt/);
  idle.close(); used.close();
});

test('a CDP timeout does not age the PS snapshot into a different process generation', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: f.now });
  const idle = createBridgeActivity({ dir: f.dir, pid: 123, startedAt: 79500 });
  let entered;
  const waiting = new Promise(resolve => { entered = resolve; }), events = [];
  const sample = createResourceSampler({ dir: f.dir, emit: (name, fields) => events.push({ name, ...fields }),
    ps: async () => ({ stdout: '123 1 0 0.0 1000 00:20 node /work/pill-dia-mcp/src/server.js' }),
    processInfo: () => { entered(); return new Promise(() => {}); } });
  const work = sample({ trigger: 'startup', windows: [] });
  await waiting; t.mock.timers.tick(3000); await work;
  assert.equal(events[0].ok, true);
  assert.equal(events[0].props.failureCode, 'cdp_timeout');
  assert.equal(events[0].props.bridgeIdleCount, 1); assert.equal(events[0].props.bridgeUnknownCount, 0);
  idle.close();
});
