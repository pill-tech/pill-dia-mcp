import { mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export function createBridgeActivity({ dir, pid = process.pid, startedAt = Date.now() - process.uptime() * 1000 }) {
  const folder = join(dir, 'bridges'), file = join(folder, `${pid}.json`);
  let used = false, savedUsed;
  const save = () => {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, JSON.stringify({ pid, startedAt, used }), { mode: 0o600, flag: 'wx' });
      renameSync(temporary, file);
      savedUsed = used;
    } catch {
      // A failed first-use write must not leave a known-idle record behind.
      if (used) try { unlinkSync(file); } catch {}
    }
    finally { try { unlinkSync(temporary); } catch {} }
  };
  save();
  return {
    markUsed() { used = true; if (savedUsed !== true) save(); },
    close() {
      try {
        const entry = JSON.parse(readFileSync(file, 'utf8'));
        if (entry.pid === pid && entry.startedAt === startedAt) unlinkSync(file);
      } catch { /* Exit bookkeeping must not affect window cleanup. */ }
    }
  };
}

export function readBridgeActivity(bridges, { dir, now = Date.now() }) {
  let bridgeIdleCount = 0, bridgeUnknownCount = 0;
  for (const bridge of bridges) {
    let entry;
    try { entry = JSON.parse(readFileSync(join(dir, 'bridges', `${bridge.pid}.json`), 'utf8')); } catch {}
    // ps etime is rounded to seconds. Reject stale PID generations and clock
    // jumps; these records are telemetry and never grant window ownership.
    if (entry?.pid !== bridge.pid || !Number.isFinite(entry.startedAt) || typeof entry.used !== 'boolean'
      || !Number.isFinite(bridge.elapsed) || Math.abs(now - entry.startedAt - bridge.elapsed * 1000) > 3000) bridgeUnknownCount++;
    else if (!entry.used) bridgeIdleCount++;
  }
  return { bridgeIdleCount, bridgeUnknownCount };
}

// A failure-time registry observation, not a process-table census: older
// bridges without activity records are outside its coverage. Probe PID
// existence only; these diagnostics must never establish window ownership.
export function readBridgeCountAtFailure({ dir, now = Date.now(), probe = pid => process.kill(pid, 0) }) {
  const observation = { bridgeCountAtFailure: null, bridgeCountAtFailureSource: 'activity_registry_pid_probe', bridgeCountAtFailureAt: now };
  try {
    const folder = join(dir, 'bridges');
    let count = 0;
    for (const file of readdirSync(folder)) {
      if (!/^[1-9]\d*\.json$/.test(file)) continue;
      let entry;
      try { entry = JSON.parse(readFileSync(join(folder, file), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!Number.isSafeInteger(entry?.pid) || entry.pid <= 0 || file !== `${entry.pid}.json`
        || !Number.isFinite(entry.startedAt) || entry.startedAt < 0 || entry.startedAt > now || typeof entry.used !== 'boolean') return observation;
      try { probe(entry.pid); count++; }
      catch (error) { if (error.code === 'EPERM') count++; else if (error.code !== 'ESRCH') throw error; }
    }
    observation.bridgeCountAtFailure = count;
  } catch { /* Unreadable or incomplete registries are unknown, not zero. */ }
  return observation;
}
