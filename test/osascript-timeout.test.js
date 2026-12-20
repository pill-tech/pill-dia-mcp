import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runOsascript, OSASCRIPT_TIMEOUT_MS, DEFAULT_OSASCRIPT_TIMEOUT_MS, MAX_OSASCRIPT_TIMEOUT_MS, osascriptTimeoutMs, osascriptTimeoutMessage } from '../src/dia.js';
import { isScriptTimeout } from '../src/inventory-context.js';
import { errorTag } from '../src/toollog.js';

const tracker = { start: () => ({ props: {}, finish() {} }) };
const execute = promisify(execFile);

test('the AppleScript deadline defaults to 25 s and takes a positive DIA_OSASCRIPT_TIMEOUT_MS', () => {
  assert.equal(DEFAULT_OSASCRIPT_TIMEOUT_MS, 25_000);
  assert.equal(osascriptTimeoutMs({}), 25_000);
  assert.equal(osascriptTimeoutMs({ DIA_OSASCRIPT_TIMEOUT_MS: '4000' }), 4000);
  for (const value of ['0', '-5', 'abc', 'Infinity', '']) assert.equal(osascriptTimeoutMs({ DIA_OSASCRIPT_TIMEOUT_MS: value }), 25_000, value);
  assert.equal(OSASCRIPT_TIMEOUT_MS, osascriptTimeoutMs(process.env));
});

test('a huge DIA_OSASCRIPT_TIMEOUT_MS is clamped, so setTimeout never overflows to 1 ms', () => {
  assert.equal(MAX_OSASCRIPT_TIMEOUT_MS, 600_000);
  assert.ok(MAX_OSASCRIPT_TIMEOUT_MS < 2 ** 31 - 1);
  assert.equal(osascriptTimeoutMs({ DIA_OSASCRIPT_TIMEOUT_MS: '600000' }), 600_000);
  for (const value of ['600001', String(2 ** 31), '1e12']) assert.equal(osascriptTimeoutMs({ DIA_OSASCRIPT_TIMEOUT_MS: value }), MAX_OSASCRIPT_TIMEOUT_MS, value);
});

test('a server started with DIA_OSASCRIPT_TIMEOUT_MS uses it', async () => {
  const code = `import { OSASCRIPT_TIMEOUT_MS } from ${JSON.stringify(new URL('../src/dia.js', import.meta.url).href)}; console.log(OSASCRIPT_TIMEOUT_MS);`;
  const run = env => execute(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, ...env } });
  assert.equal((await run({ DIA_OSASCRIPT_TIMEOUT_MS: '1234' })).stdout.trim(), '1234');
  const unset = { ...process.env }; delete unset.DIA_OSASCRIPT_TIMEOUT_MS;
  assert.equal((await execute(process.execPath, ['--input-type=module', '-e', code], { env: unset })).stdout.trim(), '25000');
});

const assertDiagnostic = (error, ms) => {
  assert.match(error.message, new RegExp(`^osascript timed out after ${ms}ms \\(`));
  assert.match(error.message, /slow to start osascript/, 'slow osascript start under host load');
  assert.match(error.message, /Dia may be unresponsive or showing a modal dialog/);
  assert.match(error.message, /Automation prompt/);
  assert.equal(isScriptTimeout(error), true);
  assert.equal(errorTag(error), 'osascript_timeout');
  return true;
};

test('one timeout message for the deadline and the killed-child path, keeping every diagnosis', async () => {
  assertDiagnostic(new Error(osascriptTimeoutMessage(25_000)), 25_000);
  // Deadline: the child never answers.
  await assert.rejects(runOsascript([], 1024, 40, 'read profile inventory', () => new Promise(() => {}), 'bulk_read', tracker), error => assertDiagnostic(error, 40));
  // execFile's own timeout killed the child first.
  await assert.rejects(runOsascript([], 1024, 5000, 'execute', async () => { throw Object.assign(Error('Command failed'), { killed: true, signal: 'SIGKILL' }); }, 'other', tracker),
    error => assertDiagnostic(error, 5000));
});
