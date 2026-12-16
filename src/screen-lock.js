import { execFile } from 'node:child_process';

// The probe never runs inside a caller. A synchronous ioreg in the failure log
// path blocked the event loop for up to 5.6 s on a loaded Mac and delayed the
// very AppleScript timeout it was describing (#74). Callers get the latest
// completed reading (up to maxAgeMs old) and a stale reading starts one
// background refresh. warm() lets a slow call refresh before it fails.
// Even spawn() blocks for tens of ms on a loaded Mac, so the probe starts after
// the current failure has been logged and returned to its caller.
const nextTurn = fn => { setImmediate(fn).unref?.(); };
const IOREG = ['/usr/sbin/ioreg', ['-n', 'Root', '-d1', '-a']];
export function parseConsoleLocked(stdout) {
  const match = typeof stdout === 'string' ? /<key>IOConsoleLocked<\/key>\s*<(true|false)\s*\/>/.exec(stdout) : null;
  return match ? match[1] === 'true' : null;
}

// One bounded read for one-shot processes (log-launcher.js) that exit before the
// cached reader's background refresh could finish. Never rejects; null = unknown.
export function probeScreenLocked({ platform = process.platform, execute = execFile, timeoutMs = 1000 } = {}) {
  if (platform !== 'darwin') return Promise.resolve(null);
  return new Promise(resolve => {
    try {
      execute(IOREG[0], IOREG[1], { encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 },
        (error, stdout) => resolve(error ? null : parseConsoleLocked(stdout)));
    } catch { resolve(null); }
  });
}
export function createScreenLockReader({ now = Date.now, platform = process.platform, execute = execFile,
  freshMs = 5000, maxAgeMs = 60_000, defer = nextTurn } = {}) {
  let readAt = -Infinity, value = null, running = false;
  const refresh = () => {
    if (running || platform !== 'darwin') return;
    running = true;
    const settle = (error, stdout) => {
      running = false; readAt = now();
      value = error ? null : parseConsoleLocked(stdout);
    };
    defer(() => {
      try {
        const child = execute(IOREG[0], IOREG[1],
          { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 }, settle);
        child?.unref?.();
      } catch (error) { settle(error); }
    });
  };
  const warm = () => { if (now() - readAt >= freshMs) refresh(); };
  const read = () => {
    warm();
    const age = now() - readAt;
    return age >= 0 && age < maxAgeMs ? value : null;
  };
  read.warm = warm;
  return read;
}

export const screenLocked = createScreenLockReader();
