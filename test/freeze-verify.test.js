import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { checkFreezeProcesses, readFreezeProcessSample, captureFreezeBaseline } from '../src/process-attribution.js';
import { safeLine } from '../src/toollog.js';
import { summarizeDay, rollupDay, rollupPending, ROLLUP_VERSION } from '../src/log-rollup.js';
import { formatReport } from '../src/log-report.js';

const targets = [{ targetId: 'aa', type: 'page', url: 'https://canvas.test/private', parentId: null },
  { targetId: 'bb', type: 'iframe', url: 'https://child.test/private', parentId: 'aa' }];
const processes = [{ id: 10, type: 'renderer', cpuTime: 1, startTime: 123 }, { id: 11, type: 'renderer', cpuTime: 2, startTime: 456 }];
const baseline = { at: 1000, targets: targets.map(({ url, ...rest }) => ({ ...rest, urlHash: createHash('sha256').update(url).digest('hex') })), processes };
const mapping = () => ({ targetProcesses: baseline.targets.map((target, n) => ({ ...target, pid: 10 + n, windowId: 'abcd' })),
  perRenderer: processes.map(p => ({ pid: p.id, windowIds: ['abcd'], unmappedFrames: 0 })) });
const current = delta => ({ at: 61000, targets, processes: processes.map((p, n) => ({ ...p, cpuTime: p.cpuTime + (n ? delta : 0) })) });

test('CPU threshold is strictly greater than the configured percent, including iframe CPU', () => {
  for (const [delta, threshold, ineffective] of [[1.2, 2, false], [1.201, 2, true], [.6, 1, false], [.601, 1, true], [0, 0, false], [.01, 0, true]]) {
    const result = checkFreezeProcesses(baseline, current(delta), threshold);
    assert.equal(result.verify, 'ok'); assert.equal(result.ineffective, ineffective, `${delta} CPU sec / threshold ${threshold}`);
    assert.deepEqual(result.rendererPids, [10, 11]);
  }
});

test('missing, migrated, added, navigated or reused processes never produce a false success', () => {
  for (const change of [
    r => { r.targets = r.targets.slice(0, 1); },
    r => { r.targets = r.targets.map(t => ({ ...t, url: t.url + '/new' })); },
    r => { r.targets = [...r.targets, { targetId: 'cc', type: 'iframe', parentId: 'bb' }]; },
    r => { r.processes = r.processes.slice(0, 1); },
    r => { r.processes[1].startTime++; },
    r => { r.processes[1].cpuTime = .5; },
    r => { r.processes[1].cpuTime = NaN; },
    r => { r.processes[1].type = 'GPU'; },
    r => { r.processes[1].startTime = NaN; },
    r => { r.targets = r.targets.map(t => ({ ...t, parentId: 'other' })); },
    r => { r.at = baseline.at; }
  ]) {
    const next = structuredClone(current(2)); change(next);
    const result = checkFreezeProcesses(baseline, next);
    assert.equal(result.verify, 'unavailable'); assert.equal(result.cpuPct, undefined);
  }
  assert.equal(checkFreezeProcesses(null, current(2)).reason, 'baseline_missing');
});

test('frozen sampling sends only browser process/target commands and reads PID start identity', async () => {
  const calls = [];
  const result = await readFreezeProcessSample({ now: () => 1000,
    browser: async fn => fn({ call: async method => { calls.push(method); return method === 'Target.getTargets' ? { targetInfos: targets } : { processInfo: processes }; } }),
    run: async (cmd, args) => { assert.equal(cmd, '/bin/ps'); assert.deepEqual(args, ['-p', '10,11', '-o', 'pid=,rss=,lstart=,command=']);
      return { stdout: '10 2048 Sat Nov 21 01:00:00 2026\n11 4096 Sat Nov 21 01:00:01 2026\n' }; } });
  assert.deepEqual(calls, ['Target.getTargets', 'SystemInfo.getProcessInfo']);
  assert.equal(result.processes[1].startTime - result.processes[0].startTime, 1000);
  assert.deepEqual(result.processes.map(row => row.rssKiB), [2048, 4096]);
});

test('frozen sampling still reads start identity from ps output without an rss column', async () => {
  const result = await readFreezeProcessSample({ now: () => 1000,
    browser: async fn => fn({ call: async method => method === 'Target.getTargets' ? { targetInfos: targets } : { processInfo: processes } }),
    run: async () => ({ stdout: '10 Sat Nov 21 01:00:00 2026\n11 Sat Nov 21 01:00:01 2026\n' }) });
  assert.equal(result.processes[1].startTime - result.processes[0].startTime, 1000);
  assert.deepEqual(result.processes.map(row => row.rssKiB), [undefined, undefined]);
});

test('baseline reuses process attribution and refuses incomplete or ambiguous mapping', async () => {
  const window = { id: 'abcd', profiles: [{ tabs: [{ url: 'PRIVATE' }] }] };
  const entry = { lifecycleTargets: [{ targetId: 'aa' }] };
  const attribution = mapping();
  const options = { window, entry, pages: [targets[0]], sample: async () => ({ at: 1000, targets, processes }),
    attribute: async input => { assert.deepEqual(input.inventory[0].profiles, []); return attribution; } };
  const result = await captureFreezeBaseline(options);
  assert.deepEqual(result.processes.map(p => p.id), [10, 11]);
  assert.doesNotMatch(JSON.stringify(result), /private|https:/);
  assert.equal((await captureFreezeBaseline({ ...options, pages: [targets[0], { targetId: 'owner' }] })).reason, 'target_ownership_unavailable');
  assert.equal((await captureFreezeBaseline({ ...options, attribute: async () => ({ ...attribution, targetProcesses: attribution.targetProcesses.slice(0, 1) }) })).reason, 'frame_pid_mapping_missing');
  attribution.perRenderer[1].windowIds.push('owner');
  assert.equal((await captureFreezeBaseline(options)).reason, 'shared_renderer');
});

for (const [name, change] of [
  ['top navigation', rows => { rows[0].url = 'https://new.test/'; }],
  ['iframe navigation', rows => { rows[1].url = 'https://new.test/'; }],
  ['iframe added', rows => { rows.push({ targetId: 'cc', type: 'iframe', parentId: 'bb', url: 'https://new.test/' }); }],
  ['iframe removed', rows => { rows.pop(); }],
  ['parent changed', rows => { rows[1].parentId = 'other'; }],
  ['type changed', rows => { rows[1].type = 'page'; }]
]) test(`baseline rejects ${name} between process snapshots even when the old renderer survives`, async () => {
  let samples = 0;
  const changed = structuredClone(targets); change(changed);
  const result = await captureFreezeBaseline({ window: { id: 'abcd' }, entry: { seedTargetId: 'aa' }, pages: [targets[0]],
    sample: async () => ({ at: ++samples * 1000, targets: samples === 1 ? targets : changed,
      processes: [...processes, { id: 12, type: 'renderer', cpuTime: 0, startTime: 789 }] }), attribute: async () => mapping() });
  assert.equal(result.reason, 'targets_changed');
  const checked = checkFreezeProcesses(result, { at: 62000, targets: changed,
    processes: [...processes, { id: 12, type: 'renderer', cpuTime: 12, startTime: 789 }] });
  assert.equal(checked.verify, 'unavailable'); assert.equal(checked.ineffective, undefined); assert.equal(checked.cpuPct, undefined);
});

test('baseline rejects document metadata changed only in the attribution snapshot', async () => {
  const attribution = mapping(); attribution.targetProcesses[1].urlHash = 'changed';
  const result = await captureFreezeBaseline({ window: { id: 'abcd' }, entry: { seedTargetId: 'aa' }, pages: [targets[0]],
    sample: async () => ({ at: 1000, targets, processes }), attribute: async () => attribution });
  assert.equal(result.reason, 'targets_changed');
});

test('verify log/report keeps metadata, counts unavailable separately and rebuilds old rollups', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dia-freeze-verify-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const day = '2026-11-20', now = new Date('2026-11-21T12:00:00Z');
  const line = (origin, result) => safeLine({ name: 'window.freeze_verify', component: 'windows', kind: 'event',
    ts: `${day}T12:00:00Z`, ids: { origin, windowId: 'abcd' }, props: { windowId: 'abcd', owner: 'this_session', keepOpen: true,
      host: 'https://canvas.test/private?secret=1', frozenForSec: 60, private: 'PRIVATE', ...result } }, new Date(`${day}T12:00:00Z`));
  const valid = checkFreezeProcesses(baseline, current(2));
  const rows = [line('live', valid), line('live', checkFreezeProcesses(baseline, current(0))),
    line('live', { verify: 'unavailable', reason: 'frame_pid_mapping_missing', cpuPct: 99, ineffective: true }), line('dev', valid)];
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE|private|secret/);
  assert.equal(rows[0].props.freeze_ineffective, true); assert.equal(rows[2].props.cpuPct, undefined);
  writeFileSync(join(dir, `${day}.ndjson`), rows.map(JSON.stringify).join('\n'));
  const summary = await summarizeDay(day, dir, { now, origin: 'live' });
  assert.deepEqual(summary.resources.freezeVerify, { checked: 2, ineffective: 1, unavailable: 1, topHosts: [{ host: 'canvas.test', count: 1 }] });
  assert.match(formatReport(summary), /Freeze verify: 2 checked, 1 ineffective \(top hosts: canvas.test 1\); 1 unavailable/);
  const prior = await rollupDay(day, dir, { now, origin: 'live' });
  writeFileSync(join(dir, `rollup-${day}.json`), JSON.stringify({ ...prior, version: ROLLUP_VERSION - 1, resources: {} }));
  assert.deepEqual((await rollupPending(day, dir, { now, origin: 'live' }))[0].resources.freezeVerify, summary.resources.freezeVerify);
});
