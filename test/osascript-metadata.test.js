import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDiaWindow, getDiaInventory, makeDiaWindow, runOsascript, scriptFailureDetail } from '../src/dia.js';
import { createInventoryReader } from '../src/inventory.js';
import { createToolLogger, instrumentTools, logContext, safeLine } from '../src/toollog.js';
import { scriptFailureMetadata, wrappedScriptMetadata } from '../src/osascript-metadata.js';
import { inventoryCall } from '../src/inventory-context.js';
import { logReport } from '../src/log-report.js';

const sentinel = 'PRIVATE_STDERR_SCRIPT_URL_COOKIE_SENTINEL';
for (const [number, errorClass] of [[-600, 'app_not_running'], [-609, 'app_not_running'], [-1728, 'no_such_window'], [-1719, 'no_such_window'], [-1712, 'apple_event_timeout'], [-2740, 'script_syntax'], [-2741, 'script_syntax'], [-2752, 'script_syntax'], [-2753, 'script_syntax'], [-2760, 'script_syntax'], [-1743, 'permission_denied'], [-10004, 'permission_denied'], [-123456, 'other']]) {
  test(`native failure ${number}: ${errorClass}, metadata only`, async () => {
    const lines = [];
    const failure = Object.assign(new Error(sentinel), { code: 1, signal: null, stderr: `${sentinel}: execution error: ${sentinel} (${number})\n` });
    await logContext.run({ write: value => lines.push(safeLine(value)) }, async () => {
      await assert.rejects(runOsascript(['-e', sentinel], 1024, 100, sentinel, async () => { throw failure; }, 'close'), error => {
        assert.equal(error.step, 'close'); assert.equal(error.errorClass, errorClass); return true;
      });
    });
    assert.equal(lines.length, 1);
    const { dispatchedAt, inFlightProcess, inFlightMachine, caller, screenLocked, ...failureProps } = lines[0].props;
    assert.deepEqual(failureProps, { exitCode: 1, signal: null, errorNumber: errorClass === 'other' ? null : number, errorClass, step: 'close', killPath: null, killLagMs: null, ...(errorClass === 'other' ? { errorName: 'Error', errorCode: 1 } : {}) });
    if (errorClass === 'apple_event_timeout') assert.ok(screenLocked === null || typeof screenLocked === 'boolean');
    else assert.equal(screenLocked, undefined);
    assert.ok(Number.isFinite(Date.parse(dispatchedAt))); assert.equal(inFlightProcess, 1);
    assert.ok(inFlightMachine >= 1); assert.equal(caller, 'other');
    assert.doesNotMatch(JSON.stringify(lines), new RegExp(sentinel));
  });
}

for (const mode of ['outer_deadline', 'child_timeout']) test(`native ${mode} keeps streamed step and last inventory counts`, async t => {
  const lines = [], stderr = new PassThrough();
  await createInventoryReader({ read: async () => [{ id: '1', profiles: [{ tabs: [{ id: '2' }, { id: '2' }] }, { tabs: [{ id: '3' }] }] }] })();
  let ready, rejectChild;
  const started = new Promise(resolve => { ready = resolve; });
  const execute = () => {
    const pending = new Promise((_, reject) => { rejectChild = reject; }); pending.child = { stderr };
    queueMicrotask(() => {
      stderr.write(`${sentinel}\nDIA_SCRIPT_ST`); stderr.write('EP:execute\n');
      ready();
    });
    return pending;
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = logContext.run({ write: value => lines.push(safeLine(value)) }, () => runOsascript([], 1024, 100, 'execute', execute, 'find_tab'));
  const rejected = assert.rejects(pending, error => {
    assert.equal(error.step, 'execute'); assert.equal(error.windowCount, 1); assert.equal(error.tabCount, 2);
    assert.equal(error.errorClass, 'apple_event_timeout'); return /osascript timed out/.test(error.message);
  });
  await started;
  if (mode === 'outer_deadline') t.mock.timers.tick(1101);
  else rejectChild(Object.assign(new Error(sentinel), { killed: true, signal: 'SIGKILL' }));
  await rejected;
  const line = lines.find(line => line.name === 'osascript.call');
  assert.equal(line.props.step, 'execute'); assert.equal(line.props.windowCount, 1); assert.equal(line.props.tabCount, 2);
  assert.equal(line.error.tag, 'osascript_timeout'); assert.equal(line.props.errorNumber, null);
  assert.doesNotMatch(JSON.stringify(lines), new RegExp(sentinel));
  assert.equal(stderr.listenerCount('data'), 0);
});

test('metadata allow-list rejects arbitrary values and error numbers', () => {
  const line = safeLine({ component: 'osascript', kind: 'error', name: 'osascript.call', props: {
    step: sentinel, errorClass: sentinel, signal: sentinel, errorNumber: -123456, stderr: sentinel, source: sentinel
  } });
  assert.equal(line.props, undefined);
});

for (const [stderr, number, errorClass] of [
  [`execution error: SyntaxError: ${sentinel} (-2700)`, -2700, 'script_syntax'],
  [`execution error: Error: ${sentinel} (-2700)`, -2700, 'other'],
  [`execution error: ${sentinel} (-1728)\r\n`, -1728, 'no_such_window'],
  [`${sentinel} (-1728) trailing text`, null, 'other'],
  [`${sentinel} (-123456)`, null, 'other'],
  [undefined, null, 'other']
]) test(`stderr diagnostic shape: ${String(stderr)}`, () => {
  const metadata = scriptFailureMetadata({ stderr }, 'find_tab');
  assert.equal(metadata.errorNumber, number); assert.equal(metadata.errorClass, errorClass);
  assert.doesNotMatch(JSON.stringify(metadata), new RegExp(sentinel));
});

test('forced failure writes only metadata to a temp log and reports a resolved window-close', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dia-native-failure-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const day = '2026-11-13', logger = createToolLogger({ dir, now: () => new Date(`${day}T00:01:00Z`) });
  t.after(() => logger.close());
  const handlers = new Map();
  const server = instrumentTools({ tool: (name, _d, _s, handler) => handlers.set(name, handler) }, {
    write: logger, resolveProfile: () => ({ profile: 'Alpha', profileSource: 'registry' })
  });
  server.tool('dia_window_close', '', {}, () => runOsascript(['-e', sentinel], 1024, 100, sentinel,
    async () => { throw Object.assign(Error(sentinel), { code: 1, stderr: `${sentinel} (-1728)` }); }, 'close'));
  await assert.rejects(handlers.get('dia_window_close')({ windowId: '100' }));
  const raw = readFileSync(join(dir, `${day}.ndjson`), 'utf8');
  assert.doesNotMatch(raw, new RegExp(sentinel));
  const lines = raw.trim().split('\n').map(JSON.parse);
  assert.equal(lines.length, 2);
  for (const line of lines) {
    assert.equal(line.props.errorClass, 'no_such_window'); assert.equal(line.props.errorNumber, -1728); assert.equal(line.props.step, 'close');
  }
  const report = JSON.parse(await logReport(['--day', day, '--origin', 'all', '--json'], dir));
  assert.equal(report.unresolvedProfileFailures, 0); assert.equal(report.calls.failed, 1);
  assert.equal(report.errorDetails[0].count, 1);
  assert.equal(report.errorWrappers[0].causeErrorClass, 'no_such_window');
});

for (const [reason, code, retried, skipped] of [[null, null, false, false], ['identity_changed', null, true, false], ['identity_changed', null, false, true], ['unsupported_shape', -1700, false, false], ['native_timeout', -1712, false, false], ['native_error', -1728, true, false]]) {
  for (const failed of [false, true]) test(`bulk metadata streams through ${failed ? 'failure' : 'success'}: ${reason}`, async () => {
    const lines = [], stderr = new PassThrough();
    const marker = 'DIA_BULK_METADATA:' + JSON.stringify({ fallbackReason: reason, nativeCode: code, bulkRetried: retried, bulkFirstMs: 5012, bulkRetrySkipped: skipped, private: sentinel }) + '\n';
    const execute = () => {
      const result = new Promise((resolve, reject) => queueMicrotask(() => {
        stderr.write(marker.slice(0, 12)); stderr.write(marker.slice(12));
        if (failed) reject(Object.assign(new Error(sentinel), { stderr: 'execution error: bulk_failed:' + reason + ' (-2700)', code: 1 }));
        else resolve({ stdout: '[]', stderr: marker });
      })); result.child = { stderr }; return result;
    };
    await logContext.run({ write: line => lines.push(safeLine(line)) }, async () => {
      const promise = runOsascript([], 1024, 100, 'read profile inventory', execute, 'bulk_read');
      const check = value => { assert.equal(value.fallbackReason, reason); assert.equal(value.bulkRetried, retried); assert.equal(value.nativeCode, code); assert.equal(value.bulkFirstMs, 5012); assert.equal(value.bulkRetrySkipped, skipped); return true; };
      if (failed) await assert.rejects(promise, check); else check(await promise);
    });
    const props = lines[0].props;
    assert.equal(props.fallbackReason, reason); assert.equal(props.nativeCode, code); assert.equal(props.bulkRetried, retried);
    assert.equal(props.bulkFirstMs, 5012); assert.equal(props.bulkRetrySkipped, skipped);
    assert.ok(props.dispatchedAt); assert.equal(props.inFlightProcess, 1); assert.equal(props.caller, 'other');
    assert.doesNotMatch(JSON.stringify(lines), new RegExp(sentinel));
    assert.equal(stderr.listenerCount('data'), 0);
  });
}

for (const body of ['{', JSON.stringify({ fallbackReason: sentinel, bulkRetried: true, nativeCode: -1712 }),
  JSON.stringify({ fallbackReason: 'native_error', extra: 'x'.repeat(300) })]) test(`unknown/malformed/oversized bulk marker is ignored (${body.length})`, async () => {
  const lines = [];
  await logContext.run({ write: line => lines.push(safeLine(line)) }, () => runOsascript([], 1024, 100, 'read profile inventory',
    async () => ({ stdout: '[]', stderr: `DIA_BULK_METADATA:${body}\n` }), 'bulk_read'));
  assert.equal(lines[0].props.fallbackReason, null); assert.equal(lines[0].props.bulkRetried, false); assert.equal(lines[0].props.nativeCode, null);
  assert.equal(lines[0].props.bulkFirstMs, null); assert.equal(lines[0].props.bulkRetrySkipped, false);
  assert.doesNotMatch(JSON.stringify(lines), new RegExp(sentinel));
});

for (const nativeCode of [sentinel, 1.5, 2147483648, -2147483649, NaN, Infinity, {}, null]) test(`bulk nativeCode boundary ${String(nativeCode)}`, () => {
  const line = safeLine({ component: 'inventory', kind: 'perf', name: 'inventory.read', props: { fallbackReason: 'native_error', nativeCode, bulkRetried: sentinel } });
  assert.equal(line.props.nativeCode, null); assert.equal(line.props.bulkRetried, false);
  assert.doesNotMatch(JSON.stringify(line), new RegExp(sentinel));
});

test('inventory.read gets fallback metadata on both fresh results and native failures', async () => {
  const lines = [], metadata = { fallbackReason: 'identity_changed', bulkRetried: true, nativeCode: null, bulkFirstMs: 1234, bulkRetrySkipped: false };
  let fail = false;
  const read = createInventoryReader({ file: null, read: async () => {
    if (fail) throw Object.assign(new Error('Unable to read profile inventory through Dia scripting: bulk_failed:identity_changed'), { fallbackReason: 'identity_changed', bulkRetried: false, nativeCode: null, bulkFirstMs: 6000, bulkRetrySkipped: true });
    return Object.assign([], metadata);
  }, log() {} });
  await logContext.run({ write: line => lines.push(safeLine(line)) }, async () => { await read(); fail = true; await assert.rejects(read()); });
  const reads = lines.filter(line => line.name === 'inventory.read'); assert.equal(reads.length, 2);
  assert.equal(reads[0].props.fallbackReason, 'identity_changed'); assert.equal(reads[0].props.bulkRetried, true);
  assert.equal(reads[0].props.bulkFirstMs, 1234); assert.equal(reads[0].props.bulkRetrySkipped, false);
  assert.equal(reads[1].props.fallbackReason, 'identity_changed'); assert.equal(reads[1].props.nativeCode, null);
  assert.equal(reads[1].props.bulkFirstMs, 6000); assert.equal(reads[1].props.bulkRetrySkipped, true);
});

for (const bulkFirstMs of [sentinel, '5000', -1, 1.5, 2147483648, NaN, Infinity, {}, null]) {
  test(`first bulk duration rejects nonnumeric/out-of-range metadata: ${String(bulkFirstMs)}`, async () => {
    const props = { fallbackReason: null, bulkFirstMs, bulkRetrySkipped: sentinel };
    for (const name of ['inventory.read', 'osascript.call']) {
      const line = safeLine({ component: 'inventory', kind: 'perf', name, props });
      assert.equal(line.props.bulkFirstMs, null); assert.equal(line.props.bulkRetrySkipped, false);
      assert.doesNotMatch(JSON.stringify(line), new RegExp(sentinel));
    }
    const value = await runOsascript([], 1024, 100, 'read profile inventory',
      async () => ({ stdout: '[]', stderr: `DIA_BULK_METADATA:${JSON.stringify(props)}\n` }), 'bulk_read');
    assert.equal(value.bulkFirstMs, null); assert.equal(value.bulkRetrySkipped, false);
  });
}

for (const bulkFirstMs of [0, 5000, 2147483647]) test(`first bulk duration accepts integer boundary ${bulkFirstMs}`, () => {
  const line = safeLine({ component: 'inventory', kind: 'perf', name: 'inventory.read', props: { fallbackReason: null, bulkFirstMs, bulkRetrySkipped: true } });
  assert.equal(line.props.bulkFirstMs, bulkFirstMs); assert.equal(line.props.bulkRetrySkipped, true);
});

for (const retryStarted of [false, true]) test(`bulk deadline keeps first duration only after it finishes (retry ${retryStarted})`, async t => {
  const stderr = new PassThrough(), lines = [];
  let ready;
  const reached = new Promise(resolve => { ready = resolve; });
  const execute = () => {
    const pending = new Promise(() => {}); pending.child = { stderr };
    queueMicrotask(() => {
      if (retryStarted) stderr.write('DIA_BULK_METADATA:{"fallbackReason":"identity_changed","nativeCode":null,"bulkRetried":true,"bulkFirstMs":4500,"bulkRetrySkipped":false}\n');
      ready();
    });
    return pending;
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const read = createInventoryReader({ file: null, log() {}, read: () => runOsascript([], 1024, 100, 'read profile inventory', execute, 'bulk_read') });
  const pending = logContext.run({ write: line => lines.push(safeLine(line)) }, () => read());
  const rejected = assert.rejects(pending, error => error.bulkFirstMs === (retryStarted ? 4500 : null));
  await reached; t.mock.timers.tick(1101); await rejected;
  for (const name of ['osascript.call', 'inventory.read']) {
    const props = lines.find(line => line.name === name).props;
    assert.equal(props.bulkFirstMs, retryStarted ? 4500 : null); assert.equal(props.bulkRetrySkipped, false);
    assert.equal(props.bulkRetried, retryStarted); assert.equal(props.step, 'bulk_read');
  }
  assert.equal(stderr.listenerCount('data'), 0);
});

test('bulk outer deadline preserves streamed fallback reason without waiting for the child', async t => {
  const stderr = new PassThrough(), lines = [];
  let ready;
  const reached = new Promise(resolve => { ready = resolve; });
  const execute = () => {
    const pending = new Promise(() => {}); pending.child = { stderr };
    queueMicrotask(() => { stderr.write('DIA_BULK_METADATA:{"fallbackReason":"unsupported_shape","nativeCode":-1700,"bulkRetried":false}\nDIA_SCRIPT_STEP:inventory_walk\n'); ready(); });
    return pending;
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = logContext.run({ write: line => lines.push(safeLine(line)) }, () => runOsascript([], 1024, 100, 'read profile inventory', execute, 'bulk_read'));
  const rejected = assert.rejects(pending, error => error.fallbackReason === 'unsupported_shape' && error.nativeCode === -1700 && error.step === 'inventory_walk');
  await reached; t.mock.timers.tick(1101); await rejected;
  assert.equal(lines[0].props.fallbackReason, 'unsupported_shape'); assert.equal(lines[0].props.nativeCode, -1700);
  assert.equal(stderr.listenerCount('data'), 0);
});

const identityStderr = 'DIA_SCRIPT_STEP:bulk_read\nDIA_BULK_METADATA:{"fallbackReason":"identity_changed","bulkRetried":false,"nativeCode":null,"bulkFirstMs":23063,"bulkRetrySkipped":true}\nexecution error: Error: Error: bulk_failed:identity_changed (-2700)\n';
const assertIdentityMetadata = error => {
  assert.equal(error.step, 'bulk_read'); assert.equal(error.fallbackReason, 'identity_changed'); assert.equal(error.bulkRetried, false);
  assert.equal(error.nativeCode, null); assert.equal(error.bulkFirstMs, 23063); assert.equal(error.bulkRetrySkipped, true);
  assert.equal(error.errorNumber, -2700); assert.equal(error.errorClass, 'other');
};

test('failed osascript strips step and bulk markers from stderr but keeps their metadata', async () => {
  const lines = [];
  await logContext.run({ write: line => lines.push(safeLine(line)) }, () => assert.rejects(runOsascript([], 1024, 1000, 'read profile inventory',
    async () => { throw Object.assign(new Error(sentinel), { code: 1, stderr: `DIA_PROFILE_METADATA:{"profile":"Alpha"}\nDIA_INVENTORY_BULK_TO_WALK\n${identityStderr}` }); }, 'bulk_read'), error => {
    assertIdentityMetadata(error);
    assert.equal(error.stderr, 'DIA_INVENTORY_BULK_TO_WALK\nexecution error: Error: Error: bulk_failed:identity_changed (-2700)\n');
    return true;
  }));
  const props = lines.find(line => line.name === 'osascript.call').props;
  assert.equal(props.step, 'bulk_read'); assert.equal(props.errorNumber, -2700); assert.equal(props.bulkRetrySkipped, true);
});

for (const [stderr, number, errorClass] of [['DIA_SCRIPT_STEP:close\nexecution error: Error: missing (-1728)\nDIA_SCRIPT_STEP:find_window', -1728, 'no_such_window'],
  ['execution error: SyntaxError: bad\nDIA_BULK_METADATA:{"fallbackReason":null}\nexecution error: (-2700)', -2700, 'script_syntax']]) {
  test(`failure classification reads stderr without trailing protocol lines (${number})`, async () => {
    await assert.rejects(runOsascript([], 1024, 1000, 'close window', async () => { throw Object.assign(new Error(sentinel), { code: 1, stderr }); }, 'bulk_read'), error => {
      assert.equal(error.errorNumber, number); assert.equal(error.errorClass, errorClass);
      assert.doesNotMatch(error.stderr, /DIA_SCRIPT_STEP|DIA_BULK_METADATA/); return true;
    });
  });
}

test('timed-out osascript failure keeps its own error without a stderr copy', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stderr = new PassThrough();
  const execute = () => { const pending = new Promise(() => {}); pending.child = { stderr }; return pending; };
  const timedOut = assert.rejects(runOsascript([], 1024, 100, 'read profile inventory', execute, 'bulk_read'), error => {
    assert.match(error.message, /osascript timed out/); assert.equal(error.stderr, undefined); return true;
  });
  t.mock.timers.tick(1101); await timedOut;
  assert.equal(stderr.listenerCount('data'), 0);
});

// Returns a reader for the arguments of the last call, one per line.
function standInOsascript(t, stderr, exit = 'exit 1', { stdout = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-osascript-stub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'stderr.txt'), stderr);
  writeFileSync(join(dir, 'stdout.txt'), stdout);
  writeFileSync(join(dir, 'osascript'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(dir, 'args.txt')}"\ncat "${join(dir, 'stdout.txt')}"\ncat "${join(dir, 'stderr.txt')}" >&2\n${exit}\n`);
  chmodSync(join(dir, 'osascript'), 0o755);
  const path = process.env.PATH, running = process.env.DIA_ASSUME_RUNNING;
  process.env.PATH = `${dir}:${path}`; process.env.DIA_ASSUME_RUNNING = '1';
  t.after(() => { process.env.PATH = path; if (running === undefined) delete process.env.DIA_ASSUME_RUNNING; else process.env.DIA_ASSUME_RUNNING = running; });
  return () => readFileSync(join(dir, 'args.txt'), 'utf8').split('\n');
}

// Every other success test injects run, so only this one covers the default runner.
test('closeDiaWindow runs its script as JavaScript by default and reads the answer', async t => {
  const args = standInOsascript(t, '', 'exit 0', { stdout: '{"confirmedAbsent":true}\n' });
  assert.deepEqual(await closeDiaWindow('100'), { windowId: '100', closed: true, confirmedAbsent: true });
  assert.deepEqual(args().slice(0, 3), ['-l', 'JavaScript', '-e']);
});

test('script output that is no JSON is reported by its length, never quoted', async t => {
  standInOsascript(t, '', 'exit 0', { stdout: 'S3CR3T:x@h\n' });
  await assert.rejects(getDiaInventory(), error => {
    // The words "invalid JSON" are what tells a script's failure from others.
    assert.equal(error.message, 'Unable to read profile inventory through Dia scripting: Dia read profile inventory returned invalid JSON (10 characters)');
    return true;
  });
});

test('wrapped JXA inventory failure message carries no protocol markers and keeps bulk metadata', async t => {
  standInOsascript(t, identityStderr);
  await assert.rejects(getDiaInventory(), error => {
    assert.equal(error.message, 'Unable to read profile inventory through Dia scripting: execution error: Error: Error: bulk_failed:identity_changed (-2700)');
    assertIdentityMetadata(error); assert.equal(error.bulkFallback, false);
    return true;
  });
});

test('wrapped JXA failure keeps bulk-to-walk evidence while stripping markers', async t => {
  standInOsascript(t, `DIA_SCRIPT_STEP:inventory_walk\nDIA_INVENTORY_BULK_TO_WALK\nexecution error: Error: walk failed (-2700)\n`);
  await assert.rejects(getDiaInventory(), error => {
    assert.equal(error.message, 'Unable to read profile inventory through Dia scripting: execution error: Error: walk failed (-2700)');
    assert.equal(error.bulkFallback, true); assert.equal(error.step, 'inventory_walk'); return true;
  });
});

// execFile's own message is "Command failed: osascript -l JavaScript -e <the whole script>".
const echoesScript = /Command failed|-l JavaScript|JSON\.stringify|tell application|DIA_SCRIPT_STEP|DIA_BULK_METADATA/;

test('wrapped JXA failure with only protocol lines reports the exit code, never the script source', async t => {
  standInOsascript(t, 'DIA_SCRIPT_STEP:bulk_read\nDIA_BULK_METADATA:{"fallbackReason":"identity_changed","bulkRetrySkipped":true}\n');
  await assert.rejects(getDiaInventory(), error => {
    assert.equal(error.message, 'Unable to read profile inventory through Dia scripting: osascript exited with code 1 without an error message');
    assert.doesNotMatch(error.message, echoesScript);
    assert.equal(error.exitCode, 1); assert.equal(error.signal, null); assert.equal(error.step, 'bulk_read');
    assert.equal(error.fallbackReason, 'identity_changed'); assert.equal(error.bulkRetrySkipped, true); return true;
  });
});

test('wrapped JXA failure ended by an outside SIGTERM reports the signal, never the script source', async t => {
  standInOsascript(t, 'DIA_SCRIPT_STEP:bulk_read\n', 'kill -TERM $$');
  await assert.rejects(getDiaInventory(), error => {
    assert.equal(error.message, 'Unable to read profile inventory through Dia scripting: osascript was terminated by SIGTERM without an error message');
    assert.doesNotMatch(error.message, echoesScript);
    assert.equal(error.signal, 'SIGTERM'); assert.equal(error.exitCode, null); assert.equal(error.step, 'bulk_read'); return true;
  });
});

test('wrapped AppleScript failure with only a step marker reports the exit code, never the script source', async t => {
  standInOsascript(t, 'DIA_SCRIPT_STEP:find_window\n', 'exit 3');
  await assert.rejects(makeDiaWindow(), error => {
    assert.equal(error.message, 'Unable to create Dia window through Dia scripting: osascript exited with code 3 without an error message');
    assert.doesNotMatch(error.message, echoesScript);
    assert.equal(error.exitCode, 3); assert.equal(error.step, 'find_window'); return true;
  });
});

test('scriptFailureDetail keeps a native detail and non-exit messages, and never echoes a Command failed line', () => {
  const exit = (props, message = 'Command failed: osascript -l JavaScript -e (() => { secret source })()\n') => Object.assign(new Error(message), { stderr: '' }, props);
  assert.equal(scriptFailureDetail(exit({ code: 1 }), 'execution error: boom (-2700)'), 'execution error: boom (-2700)');
  assert.equal(scriptFailureDetail(exit({ code: 1, signal: null })), 'osascript exited with code 1 without an error message');
  assert.equal(scriptFailureDetail(exit({ code: null, signal: 'SIGSEGV' })), 'osascript was terminated by SIGSEGV without an error message');
  // A spawn-path exit has its own short message, which is summarized the same way.
  assert.equal(scriptFailureDetail(exit({ code: 2, signal: null }, 'Native command failed')), 'osascript exited with code 2 without an error message');
  // An execFile exit message with no code or signal still never reaches the caller.
  assert.equal(scriptFailureDetail(Object.assign(new Error('Command failed: osascript -e tell application id "x"'), {})), 'osascript failed without an error message');
  assert.equal(scriptFailureDetail(exit({ code: 1, signal: 'not a signal; rm -rf' })), 'osascript exited with code 1 without an error message');
  // Errors that are not a process exit keep their own message.
  assert.equal(scriptFailureDetail(Object.assign(new Error('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', stderr: '' })), 'stdout maxBuffer length exceeded');
  assert.equal(scriptFailureDetail(new Error('osascript timed out after 25000ms')), 'osascript timed out after 25000ms');
  assert.equal(scriptFailureDetail(new Error('Dia read profile inventory returned invalid JSON: Unexpected token')), 'Dia read profile inventory returned invalid JSON: Unexpected token');
  assert.equal(scriptFailureDetail('plain'), 'plain');
});

test('wrapped AppleScript failure message carries no step marker', async t => {
  standInOsascript(t, 'DIA_SCRIPT_STEP:find_window\nexecution error: Dia got an error: Can’t get window id "100". (-1728)\n');
  await assert.rejects(makeDiaWindow(), error => {
    assert.match(error.message, /through Dia scripting: execution error: Dia got an error/);
    assert.doesNotMatch(error.message, /DIA_SCRIPT_STEP/);
    assert.equal(error.step, 'find_window'); assert.equal(error.errorNumber, -1728); assert.equal(error.errorClass, 'no_such_window'); return true;
  });
});

// scriptFailureMetadata limits the logged signal to a fixed set; the exit summary
// must still name any other signal the child really died from.
for (const name of ['SIGBUS', 'SIGILL', 'SIGTRAP', 'SIGHUP', 'SIGQUIT', 'SIGPIPE']) {
  test(`wrapped JXA failure ended by ${name} names it while the logged signal stays whitelisted`, async t => {
    // ulimit -c 0: a host with a core limit and a file core_pattern must not drop core files here.
    standInOsascript(t, 'DIA_SCRIPT_STEP:bulk_read\n', `ulimit -c 0; kill -${name.slice(3)} $$`);
    await assert.rejects(getDiaInventory(), error => {
      assert.equal(error.message, `Unable to read profile inventory through Dia scripting: osascript was terminated by ${name} without an error message`);
      assert.doesNotMatch(error.message, echoesScript);
      assert.equal(error.signal, null); assert.equal(error.exitSignal, undefined); assert.equal(error.step, 'bulk_read'); return true;
    });
  });
}

test('wrapped AppleScript failure ended by SIGBUS names it, never the script source', async t => {
  standInOsascript(t, 'DIA_SCRIPT_STEP:find_window\n', 'ulimit -c 0; kill -BUS $$');
  await assert.rejects(makeDiaWindow(), error => {
    assert.equal(error.message, 'Unable to create Dia window through Dia scripting: osascript was terminated by SIGBUS without an error message');
    assert.doesNotMatch(error.message, echoesScript);
    assert.equal(error.signal, null); assert.equal(error.step, 'find_window'); return true;
  });
});

test('runOsascript keeps the raw exit signal out of logged and enumerable metadata', async () => {
  const lines = [];
  // The guarded spawn path rejects with this shape (src/dia.js spawn close handler).
  const crash = Object.assign(new Error('Native command failed'), { code: null, signal: 'SIGBUS', killed: false, stdout: '', stderr: '' });
  await logContext.run({ write: value => lines.push(safeLine(value)) }, async () => {
    await assert.rejects(runOsascript(['-e', sentinel], 1024, 1000, 'close Dia window', async () => { throw crash; }, 'close'), error => {
      assert.equal(error, crash);
      assert.equal(error.signal, null); assert.equal(error.exitSignal, 'SIGBUS');
      assert.equal(Object.keys(error).includes('exitSignal'), false);
      assert.equal(scriptFailureDetail(error, ''), 'osascript was terminated by SIGBUS without an error message');
      return true;
    });
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].props.signal, null); assert.equal('exitSignal' in lines[0].props, false);
  assert.equal(JSON.stringify(lines).includes('SIGBUS'), false);
});

test('scriptFailureDetail prefers a valid raw exit signal and ignores an invalid one', () => {
  const exit = props => Object.assign(new Error('Native command failed'), { stderr: '' }, props);
  assert.equal(scriptFailureDetail(exit({ code: null, signal: null, exitSignal: 'SIGILL' })), 'osascript was terminated by SIGILL without an error message');
  assert.equal(scriptFailureDetail(exit({ code: null, signal: 'SIGTERM', exitSignal: 'SIGTERM' })), 'osascript was terminated by SIGTERM without an error message');
  assert.equal(scriptFailureDetail(exit({ code: 1, signal: null, exitSignal: 'not a signal; rm -rf' })), 'osascript exited with code 1 without an error message');
  assert.equal(scriptFailureDetail(Object.assign(new Error('Command failed: osascript -e tell application id "x"'), { code: null, signal: null, exitSignal: 'bad' })), 'osascript failed without an error message');
  // A spawn-path error with no code and no valid signal keeps its own short message.
  assert.equal(scriptFailureDetail(exit({ code: null, signal: null, exitSignal: 'bad' })), 'Native command failed');
});

test('wrappedScriptMetadata accepts a primitive or null abort reason', () => {
  for (const reason of ['stopped by client', 42, null, undefined, Symbol('abort')]) {
    const metadata = wrappedScriptMetadata(reason, 'execute');
    assert.equal(metadata.step, 'execute'); assert.equal(metadata.errorClass, 'other'); assert.equal(metadata.signal, null);
    assert.equal('windowCount' in metadata, false); assert.equal('fallbackReason' in metadata, false);
  }
});

test('a primitive abort reason mid-call surfaces as a wrapped failure, not a TypeError', async t => {
  // exec: under dash the abort SIGKILL reaches only the shell, so a child sleep would hold the pipes open.
  standInOsascript(t, 'DIA_SCRIPT_STEP:bulk_read\n', 'exec sleep 5');
  const controller = new AbortController();
  const pending = inventoryCall.run({ signal: controller.signal }, () => getDiaInventory());
  setTimeout(() => controller.abort('stopped by client'), 100);
  await assert.rejects(pending, error => {
    assert.ok(!(error instanceof TypeError), error?.stack);
    assert.equal(error.message, 'Unable to read profile inventory through Dia scripting: stopped by client');
    assert.equal(error.step, 'bulk_read'); return true;
  });
});

test('a caller abort whose reason carries a signal never gains exitSignal', async () => {
  // A sweep aborts with the error that stopped it, which may carry a crash signal.
  const reason = Object.assign(new Error('sweep stopped'), { code: null, signal: 'SIGBUS' });
  const controller = new AbortController();
  // Like execFile when the child has already exited (the kill is a no-op), settle only on close,
  // so the cancelled race wins and runOsascript sees the caller's own reason as the error.
  const execute = (_file, _args, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => setTimeout(() => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), 10), { once: true }));
  const pending = inventoryCall.run({ signal: controller.signal }, () => runOsascript(['-e', sentinel], 1024, 1000, 'close Dia window', execute, 'close'));
  setTimeout(() => controller.abort(reason), 20);
  await assert.rejects(pending, error => {
    assert.equal(error, reason);
    assert.equal(error.exitSignal, undefined); assert.equal('exitSignal' in error, false);
    assert.equal(error.killPath, 'abort'); return true;
  });
});
