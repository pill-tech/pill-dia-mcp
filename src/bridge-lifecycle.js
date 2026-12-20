import { emit } from './toollog.js';
import { readRegistry } from './windows.js';
import { ownerForPid, sameProcess } from './session-owner.js';

export function createBridgeShutdown({ stopSweeps, closeOwnWindows, deferOwnWindows,
  read = () => readRegistry(undefined, { strict: true }), log = fields => emit('mcp', fields.name, fields),
  runtime = process, now = Date.now, schedule = setTimeout, owner = () => ownerForPid(runtime.pid) }) {
  log({ name: 'bridge.start', props: { startedAt: new Date(now() - runtime.uptime() * 1000).toISOString(),
    ppid: runtime.ppid, node: runtime.version } });
  let shuttingDown = false;
  return reason => {
    if (shuttingDown) return;
    shuttingDown = true;
    let ownedAgentWindows = null, ownedWindows = null, ownedAgentWindowsTruncated = 0;
    try {
      // Windows this process opened: a record left by an earlier holder of the
      // PID, or by an HTTP session, is not counted as this bridge's.
      const self = owner();
      const own = read().filter(entry => !entry.pending && entry.windowId && sameProcess(entry, self));
      ownedAgentWindows = own.length;
      ownedWindows = own.slice(0, 20).map(entry => ({ windowId: entry.windowId, profile: entry.profileName || null, keepOpen: Boolean(entry.keepOpen) }));
      ownedAgentWindowsTruncated = Math.max(0, own.length - ownedWindows.length);
    } catch { /* Unavailable ownership must not prevent the existing cleanup. */ }
    log({ name: 'bridge.exit', props: { reason, uptimeMs: runtime.uptime() * 1000,
      ownedAgentWindows, ownedWindows, ownedAgentWindowsTruncated } });
    const stopped = stopSweeps();
    closeOwnWindows().finally(() => runtime.exit(0));
    // Preserve the existing exit budget and wait for dispatched sweep mutations.
    schedule(() => { deferOwnWindows(); Promise.resolve(stopped).finally(() => runtime.exit(0)); }, 5_000).unref();
  };
}
