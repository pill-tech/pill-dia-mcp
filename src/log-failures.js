const cdpMetadata = line => ({ errorClass: line.props?.cdpFailure || line.props?.errorClass || 'other',
  step: line.props?.cdpStep || line.props?.step || (line.name === 'cdp.connect' ? 'ws_open' : line.name.slice(4)) });
const scriptMetadata = line => ({ errorClass: line.props?.errorClass || 'other', step: line.props?.step || line.name });
const componentMappings = {
  cdp: line => line.name.startsWith('cdp.') ? cdpMetadata(line) : null,
  osascript: line => line.name === 'osascript.call' ? scriptMetadata(line) : null,
  inventory: line => line.name === 'inventory.read' ? scriptMetadata(line)
    : line.name === 'inventory.recovery' && (line.props?.step || line.props?.recovery)
      ? { step: line.props.step || 'read_inventory' } : null,
  mcp: line => line.name === 'tool.call' ? { errorClass: line.props?.cdpFailure || line.props?.errorClass || 'other',
    step: line.props?.cdpStep || line.props?.step || line.props?.tool || 'tool.call' } : null,
  resources: line => line.name === 'resource.sample' ? {
    errorClass: line.props?.failureCode || 'resource_sample_failed', step: line.props?.failedStep || 'unknown'
  } : null,
  windows: line => {
    if (line.name !== 'windows.sweep') return null;
    let errorClass = line.props?.errorCode && !/^(?:.*Error|NonError)$/.test(line.props.errorCode)
      ? line.props.errorCode.toLowerCase() : line.props?.failures?.[0] || 'windows_sweep_failed';
    // Lines with a logged lock cause (#81) name it instead of the catch-all.
    if (errorClass === 'unexpected' && line.props?.failedStep === 'acquire_lock' && line.props?.lockCause?.class) errorClass = line.props.lockCause.class;
    return { errorClass, step: line.props?.failedStep || 'unknown' };
  }
};

// Consume sanitized lines only. Keep component attribution here so other sources
// can extend it without changing the report's error grouping or counting.
export function componentFailureMetadata(line) {
  return line.ok === false ? componentMappings[line.component]?.(line) ?? null : null;
}
const causeFields = props => ({ errorClass: props?.cdpFailure || props?.errorClass,
  step: props?.cdpStep || (props?.step !== props?.tool && props?.step !== 'tool.call' ? props?.step : undefined),
  cdpMethod: props?.cdpMethod });
function targetClosedPropagation(wrapper, cause) {
  const outer = wrapper.props || {}, inner = cause.props || {};
  // cdpCall logs before callTarget amends a closed target to tab_lookup.
  // errorProps initially classifies the closure as a navigation failure.
  return cause.component === 'cdp' && cause.name === 'cdp.command' && wrapper.component === 'mcp'
    && cause.error?.tag === 'navigation_error' && wrapper.error?.tag === 'tab_not_found'
    && outer.errorClass === 'target_closed' && outer.step === 'tab_lookup'
    && inner.cdpStep === 'command' && outer.cdpStep === 'command' && inner.cdpFailure === 'other' && outer.cdpFailure === 'other'
    && (!cause.ids?.targetId || !wrapper.ids?.targetId || cause.ids.targetId === wrapper.ids.targetId)
    && inner.errorClass === 'target_closed' && ['navigate', 'wait_load'].includes(inner.step);
}
function compatibleCause(wrapper, cause, progressed) {
  if (wrapper.error?.tag !== cause.error?.tag && (progressed || !targetClosedPropagation(wrapper, cause))) return false;
  const outer = causeFields(wrapper.props), inner = causeFields(cause.props);
  if (Object.keys(outer).some(key => outer[key] && outer[key] !== inner[key])) return false;
  // A later successful operation may be a diagnostic, but a tag alone cannot
  // tie a subsequent terminal error back to the earlier failed operation.
  return !progressed || (outer.errorClass && outer.errorClass !== 'other' && outer.step && outer.step !== 'other');
}
export function createWrapperCorrelation(callKey) {
  const calls = new Map();
  return {
    add(line) {
      if (!line.ids?.callId) return;
      const key = callKey(line);
      if (!calls.has(key)) calls.set(key, []);
      calls.get(key).push(line);
    },
    finish() {
      const causes = new Map();
      for (const lines of calls.values()) {
        let active = [];
        // Millisecond ties retain this writer's file order. Reordering earlier
        // connection successes after a failure would invent successful progress.
        for (const line of lines.sort((a, b) => a.ts.localeCompare(b.ts))) {
          if (line.name === 'tool.call') {
            if (line.ok === false) {
              const cause = active.at(-1);
              if (cause && compatibleCause(line, cause.line, cause.progressed)) causes.set(line, cause.line);
            }
            active = [];
          } else if (line.ok === true) {
            const recoveredInventory = line.name === 'inventory.read' || (line.name === 'inventory.recovery' && line.props?.recovered === true);
            active = active.filter(candidate => candidate.line.name !== line.name &&
              !(recoveredInventory && ['inventory', 'osascript'].includes(candidate.line.component)));
            for (const candidate of active) candidate.progressed = true;
          } else if (line.ok === false && line.error && line.name !== 'inventory.recovery') {
            active.push({ line, progressed: false });
          }
        }
      }
      return causes;
    }
  };
}
const distribution = values => {
  values.sort((a, b) => a - b);
  return { count: values.length, p50: values[Math.ceil(values.length * .5) - 1] ?? null,
    p95: values[Math.ceil(values.length * .95) - 1] ?? null, max: values.at(-1) ?? null };
};
const measured = value => Number.isFinite(value) && value >= 0;
const identity = line => line.ids?.pid ? JSON.stringify([line.ids.origin, line.ids.pid, line.ids.build]) : null;
const example = line => ({ callId: line.ids?.callId ?? null, pid: line.ids?.pid ?? null });
const finishRows = groups => [...groups.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
  .map(({ key, durations, ...row }) => ({ ...row, durationMs: distribution(durations) }));
function group(groups, fields, line) {
  const key = JSON.stringify(fields);
  if (!groups.has(key)) groups.set(key, { key, ...fields, count: 0, durations: [], sample: example(line) });
  const row = groups.get(key);
  row.count++;
  if (measured(line.durationMs)) row.durations.push(line.durationMs);
  return row;
}

// acquire_lock failures by cause. Lines from before #81 have no lockCause: if the
// same writer logged bridge.exit while that sweep ran, its own shutdown aborted
// the acquire (#79 names this sweep_stopped on newer builds).
function sweepLockSummary(sweeps, exits) {
  const groups = new Map();
  const exitsByWriter = new Map();
  for (const exit of exits) {
    const key = identity(exit);
    if (!key) continue;
    if (!exitsByWriter.has(key)) exitsByWriter.set(key, []);
    exitsByWriter.get(key).push(Date.parse(exit.ts));
  }
  for (const line of sweeps) {
    const props = line.props || {};
    if (props.failedStep !== 'acquire_lock') continue;
    const cause = props.lockCause;
    let fields;
    if (cause?.class) fields = { class: cause.class, source: 'logged', causeCode: cause.causeCode ?? null, stage: cause.stage ?? null };
    else {
      // A class the old line already named (lock_held: the guard stayed busy) is kept.
      const logged = props.failures?.[0] && props.failures[0] !== 'unexpected' ? props.failures[0] : null;
      const end = Date.parse(line.ts), start = end - (measured(line.durationMs) ? line.durationMs : 0);
      // Log timestamps are millisecond-rounded; allow one tick before the start.
      const exited = !logged && exitsByWriter.get(identity(line))?.some(at => at >= start - 1 && at <= end);
      fields = logged ? { class: logged, source: 'legacy_logged_class' }
        : exited ? { class: 'sweep_stopped', source: 'legacy_exit_during_sweep' } : { class: 'other', source: 'legacy' };
      Object.assign(fields, { causeCode: null, stage: null });
    }
    const row = group(groups, fields, line);
    row.holderAlive ||= { true: 0, false: 0, unknown: 0 };
    row.holderAlive[typeof cause?.holderAlive === 'boolean' ? String(cause.holderAlive) : 'unknown']++;
    (row.lockAges ||= []);
    if (measured(cause?.lockAgeMs)) row.lockAges.push(cause.lockAgeMs);
    row.sample.ts ||= line.ts;
  }
  return finishRows(groups).map(({ lockAges, ...row }) => ({ ...row, lockAgeMs: distribution(lockAges) }));
}

export function createFailureSummary() {
  const sweeps = [], samples = [], counts = [], exits = [];
  return {
    add(line) {
      if (line.name === 'bridge.exit') exits.push(line);
      if (line.name === 'resource.sample') {
        if (measured(line.props?.bridgeCount)) counts.push(line);
        if (line.ok === false) samples.push(line);
      } else if (line.name === 'windows.sweep' && line.ok === false) sweeps.push(line);
    },
    finish() {
      const sweepGroups = new Map(), sampleGroups = new Map(), intervals = new Map(), matched = new Set();
      // Logs from several writers can arrive out of order. Pair each aborted
      // sweep to one sample, never multiply a failure by overlapping intervals.
      for (const sweep of [...sweeps].sort((a, b) => a.ts.localeCompare(b.ts))) {
        const key = identity(sweep);
        if (!key || sweep.props?.failedStep !== 'resource_sample' || !measured(sweep.durationMs)) continue;
        if (!intervals.has(key)) intervals.set(key, []);
        intervals.get(key).push({ start: Date.parse(sweep.ts) - sweep.durationMs, end: Date.parse(sweep.ts) });
      }
      const samplesByWriter = new Map();
      for (const sample of [...samples].sort((a, b) => a.ts.localeCompare(b.ts))) {
        const key = identity(sample);
        if (!samplesByWriter.has(key)) samplesByWriter.set(key, []);
        samplesByWriter.get(key).push(sample);
      }
      for (const [key, rows] of intervals) for (const interval of rows) {
        const sample = samplesByWriter.get(key)?.find(line => !matched.has(line)
          && interval.start <= Date.parse(line.ts) && Date.parse(line.ts) <= interval.end);
        if (sample) matched.add(sample);
      }
      for (const line of sweeps) {
        const props = line.props || {};
        const row = group(sweepGroups, { failedStep: props.failedStep || 'unknown', errorCode: props.errorCode || 'unknown', trigger: props.trigger || 'unknown' }, line);
        row.closedZero = (row.closedZero || 0) + (props.closed === 0 ? 1 : 0);
      }
      const countsByOrigin = new Map();
      for (const line of counts.sort((a, b) => a.ts.localeCompare(b.ts))) {
        const origin = line.ids?.origin;
        if (!countsByOrigin.has(origin)) countsByOrigin.set(origin, []);
        countsByOrigin.get(origin).push(line);
      }
      for (const line of samples) {
        const props = line.props || {}, ts = Date.parse(line.ts);
        const row = group(sampleGroups, { failureCode: props.failureCode || 'unknown', failedStep: props.failedStep || 'unknown', trigger: props.trigger || 'unknown' }, line);
        row.steps ||= {};
        for (const [step, ms] of Object.entries(props.stepMs || {})) {
          if (measured(ms)) (row.steps[step] ||= []).push(ms);
        }
        row.abortedSweeps = (row.abortedSweeps || 0) + Number(matched.has(line));
        row.bridgeCounts ||= []; row.bridgeCountAges ||= []; row.bridgeCountDirect ||= 0;
        if (props.bridgeCountAtFailureSource === 'activity_registry_pid_probe') {
          row.registryCounts ||= []; row.registryAges ||= [];
          if (measured(props.bridgeCountAtFailure)) row.registryCounts.push(props.bridgeCountAtFailure);
          if (measured(props.bridgeCountAtFailureAt) && props.bridgeCountAtFailureAt <= ts) row.registryAges.push(ts - props.bridgeCountAtFailureAt);
        }
        // A ps timeout has no fresh process census. Show the latest preceding
        // sample's count with its age rather than inventing a current count.
        const context = measured(props.bridgeCount) ? line
          : countsByOrigin.get(line.ids?.origin)?.findLast(value => Date.parse(value.ts) <= ts);
        if (context) {
          row.bridgeCounts.push(context.props.bridgeCount);
          row.bridgeCountAges.push(ts - Date.parse(context.ts));
          row.bridgeCountDirect += Number(context === line);
        }
      }
      return {
        sweepLockFailures: sweepLockSummary(sweeps, exits),
        windowSweepFailures: finishRows(sweepGroups),
        resourceSampleFailures: finishRows(sampleGroups).map(({ steps, bridgeCounts, bridgeCountAges, bridgeCountDirect, registryCounts, registryAges, abortedSweeps, ...row }) => ({ ...row,
          stepMs: Object.fromEntries(Object.entries(steps).sort(([a], [b]) => a.localeCompare(b)).map(([step, values]) => [step, distribution(values)])),
          bridgesAlive: { ...distribution(bridgeCounts), direct: bridgeCountDirect, unavailable: row.count - bridgeCounts.length,
            observationAgeMs: distribution(bridgeCountAges) },
          ...(registryCounts ? { bridgeCountAtFailure: { ...distribution(registryCounts), source: 'activity_registry_pid_probe',
            unavailable: row.count - registryCounts.length, observationAgeMs: distribution(registryAges) } } : {}),
          abortedSweeps: { count: abortedSweeps, fraction: abortedSweeps / row.count }
        }))
      };
    }
  };
}
