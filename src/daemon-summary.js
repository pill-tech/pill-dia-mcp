// The shared HTTP daemon (#43) has no stdio bridge rows; judge it by its own
// samples, sessions and lifecycle events.
const count = value => Number.isSafeInteger(value) && value >= 0;
function spread(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const q = p => sorted.length ? sorted[Math.ceil(sorted.length * p) - 1] : null;
  return { count: sorted.length, p50: q(.5), p95: q(.95), max: sorted.at(-1) ?? null };
}
const iso = at => Number.isFinite(at) ? new Date(at).toISOString() : null;

export function createDaemonSummary() {
  const writers = new Map();
  const row = line => {
    const key = JSON.stringify([line.ids?.origin || 'unknown', line.ids?.pid || 'unknown', line.ids?.build || 'unknown']);
    if (!writers.has(key)) writers.set(key, { origin: line.ids?.origin || 'unknown', pid: line.ids?.pid || 'unknown', build: line.ids?.build || 'unknown',
      daemon: false, firstAt: null, lastAt: null, startedAt: null, startSource: null, exit: null, samples: [] });
    return writers.get(key);
  };
  const touch = (writer, at) => {
    writer.firstAt = writer.firstAt === null ? at : Math.min(writer.firstAt, at);
    writer.lastAt = writer.lastAt === null ? at : Math.max(writer.lastAt, at);
  };
  return {
    add(line) {
      const at = Date.parse(line.ts), props = line.props || {};
      if (!Number.isFinite(at) || line.component === 'launcher') return;
      const http = line.ids?.transport === 'http';
      if (line.name === 'daemon.start') {
        const writer = row(line); writer.daemon = true; touch(writer, at);
        const started = Date.parse(props.startedAt);
        if (Number.isFinite(started)) { writer.startedAt = started; writer.startSource = 'daemon.start'; }
      } else if (line.name === 'daemon.exit') {
        const writer = row(line); writer.daemon = true; touch(writer, at);
        writer.exit = { at, reason: props.reason || 'unknown', uptimeMs: Number.isFinite(props.uptimeMs) ? props.uptimeMs : null };
      } else if (line.name === 'resource.sample' && line.ok === true) {
        // Samples without liveSessions predate it, or come from a stdio leader;
        // they count only for a writer proven to be the daemon.
        const writer = row(line); touch(writer, at);
        if (count(props.liveSessions)) writer.daemon = true;
        writer.samples.push({ at, liveSessions: count(props.liveSessions) ? props.liveSessions : null,
          rssKiB: Number.isFinite(props.daemonRssKiB) && props.daemonRssKiB >= 0 ? props.daemonRssKiB : null,
          uptimeSec: Number.isFinite(props.daemonUptimeSec) && props.daemonUptimeSec >= 0 ? props.daemonUptimeSec : null });
        if (writer.startSource !== 'daemon.start' && writer.samples.at(-1).uptimeSec !== null) {
          const started = at - writer.samples.at(-1).uptimeSec * 1000;
          // ps-style uptime is floored; keep the earliest estimate.
          if (writer.startedAt === null || started < writer.startedAt) { writer.startedAt = started; writer.startSource = 'sample_uptime'; }
        }
      } else if (http) {
        const writer = row(line); writer.daemon = true; touch(writer, at);
      }
    },
    finish() {
      const daemons = [...writers.values()].filter(writer => writer.daemon).sort((a, b) => a.firstAt - b.firstAt || String(a.pid).localeCompare(String(b.pid)));
      const sessions = [], rss = [], hours = {};
      const previous = new Map();
      let restarts = 0;
      const rows = daemons.map(writer => {
        const before = previous.get(writer.origin);
        previous.set(writer.origin, writer);
        if (before) restarts++;
        const own = writer.samples;
        for (const sample of own) {
          if (sample.liveSessions !== null) sessions.push(sample.liveSessions);
          if (sample.rssKiB !== null) rss.push(sample.rssKiB);
          const hour = hours[iso(sample.at).slice(0, 13)] ||= { samples: 0, sessions: [], rss: [] };
          hour.samples++;
          if (sample.liveSessions !== null) hour.sessions.push(sample.liveSessions);
          if (sample.rssKiB !== null) hour.rss.push(sample.rssKiB);
        }
        const ownSessions = own.map(sample => sample.liveSessions).filter(value => value !== null);
        const ownRss = own.map(sample => sample.rssKiB).filter(value => value !== null);
        const { p50, p95, max } = spread(ownSessions), memory = spread(ownRss);
        return { origin: writer.origin, pid: writer.pid, build: writer.build,
          startedAt: iso(writer.startedAt), startSource: writer.startSource,
          // A start after another daemon of the same origin is a restart; say how the previous one ended.
          start: !before ? 'first_seen' : before.exit ? `after_exit_${before.exit.reason}` : 'after_unlogged_exit',
          firstAt: iso(writer.firstAt), lastAt: iso(writer.lastAt),
          uptimeSecAtLast: writer.startedAt === null ? null : Math.max(0, Math.round((writer.lastAt - writer.startedAt) / 1000)),
          exit: writer.exit ? { at: iso(writer.exit.at), reason: writer.exit.reason, uptimeMs: writer.exit.uptimeMs } : null,
          samples: own.length, liveSessions: { count: ownSessions.length, unknown: own.length - ownSessions.length, p50, p95, max },
          rssKiB: { count: memory.count, p50: memory.p50, max: memory.max } };
      });
      const all = spread(sessions), memory = spread(rss);
      return { daemons: rows, restarts, liveSessions: all, rssKiB: { count: memory.count, p50: memory.p50, max: memory.max },
        hours: Object.fromEntries(Object.entries(hours).sort(([a], [b]) => a.localeCompare(b)).map(([hour, row]) => {
          const live = spread(row.sessions), held = spread(row.rss);
          return [hour, { samples: row.samples, liveSessions: { count: live.count, p50: live.p50, max: live.max }, rssKiB: { count: held.count, p50: held.p50, max: held.max } }];
        })) };
    }
  };
}
