import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireSweepLock } from '../src/window-sweep.js';
import { inventoryCall } from '../src/inventory-context.js';
import { execFileAsync } from '../src/dia.js';

for (const row of [
  { name: 'output', script: "process.stdout.write('héllo');process.stderr.write('metadata');", result: { stdout: 'héllo', stderr: 'metadata' } },
  { name: 'nonzero exit', script: "process.stdout.write('partial');process.stderr.write('failure');process.exitCode=2;", code: 2, stdout: 'partial', stderr: 'failure' },
  { name: 'spawn failure', file: '/nonexistent/dia-native-guard-test', code: 'ENOENT' },
  { name: 'output limit', script: "process.stdout.write('x'.repeat(4096));setInterval(()=>{},60000);", maxBuffer: 128, code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' },
  { name: 'timeout', script: 'setInterval(()=>{},60000);', timeout: 50, killed: true }
]) test(`guarded native execution preserves ${row.name}`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dia-native-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = await acquireSweepLock({ dir }); t.after(() => lock.release());
  const pending = inventoryCall.run({ mutationGuardFd: lock.guardFd }, () =>
    execFileAsync(row.file || process.execPath, ['-e', row.script || ''], { maxBuffer: row.maxBuffer || 1024, timeout: row.timeout, killSignal: 'SIGKILL' }));
  if (row.result) assert.deepEqual(await pending, row.result);
  else await assert.rejects(pending, error => {
    if (row.code !== undefined) assert.equal(error.code, row.code);
    if (row.killed) assert.equal(error.killed, true);
    if (row.stdout) assert.equal(error.stdout, row.stdout);
    if (row.stderr) assert.equal(error.stderr, row.stderr);
    if (row.maxBuffer) assert.ok(Buffer.byteLength(error.stdout) <= row.maxBuffer);
    return true;
  });
});
