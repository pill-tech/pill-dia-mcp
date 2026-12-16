import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';

const sentinel = 'PRIVATE_NATIVE_SCRIPT_STDERR_SENTINEL';
let nativeCode = -1728, bulkDenied = false;
const execute = async () => { throw Object.assign(Error(sentinel), { code: 1, stderr: bulkDenied
  ? `DIA_BULK_METADATA:{"fallbackReason":"automation_denied","nativeCode":-1743}\n${sentinel} (-2700)\n`
  : `${sentinel} (${nativeCode})\n` }); };
const fakeExec = mock.fn(() => assert.fail('native subprocess forbidden'));
fakeExec[promisify.custom] = execute;
childProcess.execFile = fakeExec;
syncBuiltinESMExports();
const { closeDiaWindow, focusDiaTab, getDiaInventory } = await import('../src/dia.js');
const { logContext, safeLine } = await import('../src/toollog.js');

for (const [step, invoke] of [['close', () => closeDiaWindow('100')], ['find_tab', () => focusDiaTab('101')], ['bulk_read', () => getDiaInventory()]]) {
  test(`native ${step} wrapper preserves failure metadata`, async () => {
    const lines = [];
    await logContext.run({ write: value => lines.push(safeLine(value)) }, () => assert.rejects(invoke(), error => {
      assert.equal(error.errorClass, 'no_such_window'); assert.equal(error.errorNumber, -1728); assert.equal(error.step, step); return true;
    }));
    assert.equal(lines[0].props.step, step); assert.equal(lines[0].props.errorNumber, -1728);
    assert.doesNotMatch(JSON.stringify(lines), new RegExp(sentinel));
  });
}

for (const [step, invoke] of [['close', () => closeDiaWindow('100')], ['find_tab', () => focusDiaTab('101')], ['bulk_read', () => getDiaInventory()]]) {
  test(`native ${step} wrapper explains Automation refusal without diagnostic source`, async () => {
    nativeCode = -1743; bulkDenied = step === 'bulk_read';
    try {
      const lines = [];
      await logContext.run({ write: value => lines.push(safeLine(value)) }, () => assert.rejects(invoke(), error => {
        assert.match(error.message, /Automation permission was refused \(-1743\)/);
        assert.match(error.message, /Privacy & Security > Automation > Dia/);
        assert.doesNotMatch(error.message, new RegExp(sentinel));
        assert.equal(error.errorNumber, bulkDenied ? -2700 : -1743);
        if (bulkDenied) {
          assert.equal(error.nativeCode, -1743); assert.equal(error.fallbackReason, 'automation_denied');
          assert.equal(error.ppid, process.ppid); assert.equal(error.execPath, process.execPath);
        }
        return true;
      }));
    } finally { nativeCode = -1728; bulkDenied = false; }
  });
}
