export function createBridgeSummary(from, to) {
  const starts = new Map(), exits = new Map(), disappeared = new Map(), lastSeen = new Map(), daemonEmpty = [];
  const writer = line => `${line.ids?.origin}:${line.ids?.pid}:${line.ids?.build}`;
  const seen = line => {
    const at = Date.parse(line?.ts);
    if (!Number.isFinite(at) || at > to || line.component === 'launcher') return;
    const key = writer(line);
    if (!(lastSeen.get(key) >= at)) lastSeen.set(key, at);
  };
  return {
    seen,
    add(line) {
      const at = Date.parse(line.ts), props = line.props || {};
      if (at > to) return;
      seen(line);
      // ps found no stdio bridge while the shared daemon served sessions: a
      // start still open by then ended with the #43 move without logging an exit.
      if (line.name === 'resource.sample' && line.ok === true && props.bridgeCount === 0 && Number.isInteger(props.liveSessions)) daemonEmpty.push(at);
      if (line.name === 'bridge.start' && Number.isFinite(Date.parse(props.startedAt))) {
        const start = Date.parse(props.startedAt);
        starts.set(`${writer(line)}:${start}`, { at, start, writer: writer(line), pid: Number(line.ids?.pid), build: line.ids?.build || 'unknown' });
      }
      if (line.name === 'bridge.exit' && Number.isFinite(props.uptimeMs)) {
        exits.set(`${writer(line)}:${line.ts}`, { at, start: at - props.uptimeMs, writer: writer(line), reason: props.reason || 'unknown' });
      }
      if (line.name === 'resource.sample') for (const row of props.bridgeExited || []) {
        const key = `${row.pid}:${row.startTime}`;
        disappeared.set(key, Math.max(disappeared.get(key) || 0, at));
      }
    },
    finish() {
      const hoursByBuild = {}, exitReasons = {}, fallbacks = { sample: 0, rangeEnd: 0, legacy: 0 };
      daemonEmpty.sort((a, b) => a - b);
      const byWriter = new Map();
      for (const exit of exits.values()) {
        if (exit.at >= from) exitReasons[exit.reason] = (exitReasons[exit.reason] || 0) + 1;
        if (!byWriter.has(exit.writer)) byWriter.set(exit.writer, []);
        byWriter.get(exit.writer).push(exit);
      }
      for (const row of starts.values()) {
        // uptime disambiguates reused PIDs; ps lstart has whole-second precision.
        const exit = (byWriter.get(row.writer) || []).filter(exit => exit.at >= row.start && Math.abs(exit.start - row.start) < 1000)
          .sort((a, b) => a.at - b.at)[0];
        const sampled = disappeared.get(`${row.pid}:${Math.floor(row.start / 1000)}`);
        const last = Math.max(row.at, lastSeen.get(row.writer) ?? row.at);
        const legacy = !exit && sampled === undefined && daemonEmpty.some(at => at >= last);
        const end = Math.min(to, exit?.at ?? sampled ?? (legacy ? last : to)), start = Math.max(from, row.start);
        // Count legacy starts even when the cap leaves them no hours in range.
        if (legacy && row.start < to) fallbacks.legacy++;
        if (end <= start) continue;
        hoursByBuild[row.build] = (hoursByBuild[row.build] || 0) + (end - start) / 3_600_000;
        if (!exit && !legacy) fallbacks[sampled === undefined ? 'rangeEnd' : 'sample']++;
      }
      return { started: [...starts.values()].filter(row => row.at >= from).length,
        exited: Object.values(exitReasons).reduce((sum, n) => sum + n, 0), exitReasons, hoursByBuild, fallbacks };
    }
  };
}
