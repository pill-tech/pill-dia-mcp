export function createBusyEpisodes() {
  const failures = [];
  return {
    add(line, historicalError) {
      if (line.ok !== false) return;
      const props = line.props || {}, tag = line.error?.tag;
      const script = props.errorClass === 'apple_event_timeout' || ['apple_event_timeout', 'osascript_timeout'].includes(tag);
      const timeout = tag === 'cdp_timeout' || (tag === 'cdp_unreachable' && props.cdpFailure === 'timeout') ||
        (tag === 'cdp_unreachable' && /timed out|timeout/i.test(historicalError || ''));
      // Old logs redacted the exception text. Preserve that uncertainty rather
      // than inventing a timeout diagnosis for every historical unreachable tag.
      const legacy = tag === 'cdp_unreachable' && !props.cdpFailure && !timeout;
      if (script || timeout || legacy) failures.push({ line, script, timeout, legacy });
    },
    finish() {
      failures.sort((a, b) => a.line.ts.localeCompare(b.line.ts));
      const episodes = [];
      for (const { line, script, timeout, legacy } of failures) {
        let episode = episodes.at(-1);
        if (!episode || Date.parse(line.ts) - Date.parse(episode.end) > 60_000) {
          episode = { start: line.ts, end: line.ts, durationMs: 0, cdpTimeoutsByStep: {}, appleScriptTimeouts: 0,
            legacyCdpUnreachable: 0, maxInFlightMachine: null, bridgePids: [], tools: [], screenLocked: null, screenLockStates: [] };
          episodes.push(episode);
        }
        episode.end = line.ts; episode.durationMs = Date.parse(episode.end) - Date.parse(episode.start);
        if (timeout) { const step = line.props?.cdpStep || 'unknown'; episode.cdpTimeoutsByStep[step] = (episode.cdpTimeoutsByStep[step] || 0) + 1; }
        if (script) episode.appleScriptTimeouts++;
        if (legacy) episode.legacyCdpUnreachable++;
        for (const value of [line.props?.inFlightMachine, line.props?.appleScriptInFlightMachine]) {
          if (Number.isFinite(value)) episode.maxInFlightMachine = Math.max(episode.maxInFlightMachine ?? 0, value);
        }
        for (const [key, value] of [['bridgePids', line.ids?.pid], ['tools', line.props?.tool]]) {
          if (value && !episode[key].includes(value)) episode[key].push(value);
        }
        const locked = line.props?.screenLocked;
        if (typeof locked === 'boolean' && !episode.screenLockStates.includes(locked)) episode.screenLockStates.push(locked);
        episode.screenLocked = episode.screenLockStates.includes(true) ? true : episode.screenLockStates.includes(false) ? false : null;
      }
      return episodes;
    }
  };
}
