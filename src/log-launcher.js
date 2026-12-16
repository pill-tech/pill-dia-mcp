import { log } from './toollog.js';
import { isMainModule } from "./main-module.js";
import { probeScreenLocked } from './screen-lock.js';
import { mkdirSync, writeFileSync, renameSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { WINDOW_STATE_DIR } from './windows.js';

export async function logLauncherRun(args, { write = log, readScreenLock = probeScreenLocked, stateDir = WINDOW_STATE_DIR } = {}) {
  const [mode, code, ms, relaunched, probeCause, probeMs, waitOutcome, waitMs, waitCause] = args;
  const ok = code === '0';
  if (relaunched === '1' && ok) {
    const file = join(stateDir, 'launcher-relaunch.state'), temp = `${file}.${randomUUID()}.tmp`;
    try {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(temp, JSON.stringify({ at: new Date().toISOString() }), { mode: 0o600 });
      renameSync(temp, file);
    } catch { /* Launcher success must not depend on diagnostic state. */ }
    finally { try { rmSync(temp, { force: true }); } catch {} }
  }
  // The shell passes empty probe args when the first probe passed or Dia lacked the debug flag.
  const probe = probeCause ? { probeCause, probeMs: Number(probeMs), waitOutcome, waitMs: Number(waitMs), ...(waitCause ? { waitCause } : {}) } : {};
  // A failed run is a busy/unreachable episode in the report. This process exits
  // right after logging, so it awaits one bounded read; the bridge's cached reader
  // would still be null here (#74 made it background-only).
  const failed = !ok && code !== '3';
  const props = { mode, exitCode: Number(code), ...(relaunched === '1' ? { reason: 'port_down' } : {}), ...probe,
    ...(failed ? { screenLocked: await readScreenLock() } : {}) };
  write({ component: 'launcher', name: 'launcher.run', kind: code === '3' ? 'event' : ok ? 'perf' : 'error', ...(code !== '3' ? { ok } : {}), durationMs: Number(ms), props,
    ...(failed ? { error: { tag: 'cdp_unreachable' } } : {}) });
  if (relaunched === '1') write({ component: 'launcher', name: 'launcher.relaunch', kind: ok ? 'perf' : 'error', ok, durationMs: Number(ms), props,
    ...(!ok ? { error: { tag: 'cdp_unreachable' } } : {}) });
}

const isMain = isMainModule(import.meta.url, "log-launcher");
if (isMain) await logLauncherRun(process.argv.slice(2));
