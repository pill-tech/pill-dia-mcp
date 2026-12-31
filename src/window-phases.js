export const WINDOW_PHASES = {
  dia_window_create: ['callDiagnostics', 'focusGuardBefore', 'inventoryWait', 'windowPrepare', 'seedOpen', 'nativePoll', 'registryWrite', 'profileTab', 'firstNavigate', 'navigationBaseline', 'seedClose', 'focusGuardAfter'],
  dia_window_close: ['inventoryWait', 'cdpClose', 'nativeClose', 'verify']
};
// dia_tab_create (#81) stays out of WINDOW_PHASES so the windowPhases rollup keeps
// its shape. Shared tab/window helpers start window_create names; the aliases map
// them onto this tool's names. Names a tool does not list accrue to the parent.
export const TAB_CREATE_PHASES = ['callDiagnostics', 'inventoryWait', 'profileLookup', 'wake', 'newWindow', 'focusGuardBefore', 'tabOpen', 'navigate',
  'navigationBaseline', 'focusGuardAfter', 'registryWrite', 'inventoryRefresh', 'seedClose', 'activeProfile'];
const PHASE_ALIASES = { dia_tab_create: { profileTab: 'tabOpen', firstNavigate: 'navigate' } };
export const phaseNames = tool => WINDOW_PHASES[tool] || (tool === 'dia_tab_create' ? TAB_CREATE_PHASES : undefined);
// Why a CDP request was cancelled. deadline: a bridge step budget (wake/discovery);
// tool_deadline: the tool's hard deadline; caller_abort: the caller or shutdown
// aborted; socket: the transport closed under it.
export const CANCEL_CAUSES = ['deadline', 'tool_deadline', 'caller_abort', 'socket', 'other'];
export function cancelCause(reason) {
  try {
    const message = typeof reason?.message === 'string' ? reason.message : '';
    if (reason?.tag === 'deadline' || /^(?:Wake|Sweep) deadline exceeded$/.test(message)) return 'deadline';
    if (/^dia_[a-z_]+ timed out after \d+ms/.test(message)) return 'tool_deadline';
    if (['ECONNRESET', 'EPIPE', 'ECONNREFUSED'].includes(reason?.code) || reason?.tag === 'cdp_unreachable' || /socket (?:closed|hang up)|WebSocket is not open/i.test(message)) return 'socket';
    if (reason?.name === 'AbortError' || reason?.code === 'SWEEP_STOPPED' || reason?.code === 'ABORT_ERR') return 'caller_abort';
  } catch { /* A hostile reason object must not fail logging. */ }
  return 'other';
}
const ATTEMPT_MS_CAP = 20;
const round = value => Math.round(value * 10) / 10;

// Focus guard reads (#78). guardMs is the frontmost read alone. The fixed settle
// before the after-read starts at the native tab creation, so it overlaps the phases
// after it; focusGuardAfter holds only what is left. guardSkipped null means the
// after-read ran; a reason says why it did not.
export const GUARD_READS = ['before', 'after'];
export const GUARD_SOURCES = ['lsappinfo', 'jxa', 'failed'];
export const GUARD_SKIPPED = ['dia_frontmost', 'before_unavailable', 'create_failed'];

export function createWindowPhases(tool, { now = () => performance.now() } = {}) {
  const phases = createPhases(phaseNames(tool), { now, countPolls: tool === 'dia_window_create', aliases: PHASE_ALIASES[tool] });
  if (tool === 'dia_tab_create') return createTabCreateExtras(phases);
  if (tool !== 'dia_window_create') return phases;
  let inventoryReads = 0, sweepChanged = false, guardSkipped;
  const guardMs = {}, guardSource = {};
  return { ...phases,
    inventoryRead() { inventoryReads++; },
    sweepChanged() { sweepChanged = true; },
    focusGuardRead(read, ms, source) {
      if (!GUARD_READS.includes(read) || !Number.isFinite(ms) || ms < 0) return;
      guardMs[read] = ms;
      if (GUARD_SOURCES.includes(source)) guardSource[read] = source;
    },
    // The first decision wins: a later create failure must not relabel a skip.
    focusGuardSkipped(reason) { if (guardSkipped === undefined && (reason === null || GUARD_SKIPPED.includes(reason))) guardSkipped = reason; },
    snapshot() {
      return { ...phases.snapshot(), inventoryReads, sweepChanged,
        ...(Object.keys(guardMs).length ? { guardMs: { ...guardMs }, guardSource: { ...guardSource } } : {}),
        ...(guardSkipped !== undefined ? { guardSkipped } : {}) };
    }
  };
}

// Version fetches can repeat inside other phases (wake discovery polls), so they
// are counted, not timed as a phase. Cancellations are summarised once per call.
function createTabCreateExtras(phases) {
  const fetches = { attempts: 0, ok: 0, failed: 0, cancelled: 0, totalMs: 0, maxMs: 0, attemptMs: [], attemptsTruncated: 0 };
  const cancels = { count: 0, causes: {}, steps: {} };
  let tabRef;
  return { ...phases,
    versionFetch(ms, ok, cdpFailure) {
      const value = Number.isFinite(ms) && ms >= 0 ? ms : 0;
      fetches.attempts++;
      if (ok) fetches.ok++; else if (cdpFailure === 'cancelled') fetches.cancelled++; else fetches.failed++;
      fetches.totalMs += value; fetches.maxMs = Math.max(fetches.maxMs, value);
      // Keep the latest attempts: the ones nearest a deadline explain the call.
      fetches.attemptMs.push(round(value));
      if (fetches.attemptMs.length > ATTEMPT_MS_CAP) { fetches.attemptMs.shift(); fetches.attemptsTruncated++; }
    },
    cdpCancel(step, cause) {
      cancels.count++;
      const key = CANCEL_CAUSES.includes(cause) ? cause : 'other';
      cancels.causes[key] = (cancels.causes[key] || 0) + 1;
      if (typeof step === 'string' && /^[a-z_]{1,40}$/.test(step)) cancels.steps[step] = (cancels.steps[step] || 0) + 1;
    },
    tabRef(value) { if (value && tabRef === undefined) tabRef = value; },
    tabRefValue() { return tabRef; },
    snapshot() {
      return { ...phases.snapshot(),
        versionFetch: { ...fetches, totalMs: round(fetches.totalMs), maxMs: round(fetches.maxMs), attemptMs: [...fetches.attemptMs] },
        ...(cancels.count ? { cdpCancelled: { count: cancels.count, causes: { ...cancels.causes }, steps: { ...cancels.steps } } } : {}),
        ...(tabRef ? tabRef : {}) };
    }
  };
}

const counter = value => Number.isSafeInteger(value) && value >= 0;
const msValue = value => Number.isFinite(value) && value >= 0;
export function safeTabCreateExtras(props) {
  const out = {};
  const fetch = props?.versionFetch;
  if (fetch && typeof fetch === 'object' && !Array.isArray(fetch) && ['attempts', 'ok', 'failed', 'cancelled', 'attemptsTruncated'].every(key => counter(fetch[key]))
    && msValue(fetch.totalMs) && msValue(fetch.maxMs) && Array.isArray(fetch.attemptMs)) {
    out.versionFetch = { attempts: fetch.attempts, ok: fetch.ok, failed: fetch.failed, cancelled: fetch.cancelled, totalMs: fetch.totalMs, maxMs: fetch.maxMs,
      attemptMs: fetch.attemptMs.slice(0, ATTEMPT_MS_CAP).filter(msValue), attemptsTruncated: fetch.attemptsTruncated };
  }
  const cancelled = props?.cdpCancelled;
  if (cancelled && typeof cancelled === 'object' && counter(cancelled.count) && cancelled.count > 0) {
    const pick = (input, keys) => Object.fromEntries(Object.entries(input && typeof input === 'object' ? input : {})
      .filter(([key, value]) => keys(key) && counter(value) && value > 0).slice(0, 10));
    out.cdpCancelled = { count: cancelled.count, causes: pick(cancelled.causes, key => CANCEL_CAUSES.includes(key)),
      steps: pick(cancelled.steps, key => /^[a-z_]{1,40}$/.test(key)) };
  }
  return out;
}

export function safeFocusGuard(props) {
  const out = {};
  const guardMs = props?.guardMs, guardSource = props?.guardSource;
  if (guardMs && typeof guardMs === 'object' && !Array.isArray(guardMs)) {
    const ms = Object.fromEntries(GUARD_READS.flatMap(read => Number.isFinite(guardMs[read]) && guardMs[read] >= 0 ? [[read, guardMs[read]]] : []));
    if (Object.keys(ms).length) {
      out.guardMs = ms;
      out.guardSource = Object.fromEntries(Object.keys(ms).flatMap(read => GUARD_SOURCES.includes(guardSource?.[read]) ? [[read, guardSource[read]]] : []));
    }
  }
  if (props?.guardSkipped === null || GUARD_SKIPPED.includes(props?.guardSkipped)) out.guardSkipped = props.guardSkipped;
  return out;
}

export function createPhases(names, { now = () => performance.now(), countPolls = false, aliases = {} } = {}) {
  if (!names) return null;
  const phaseMs = Object.fromEntries(names.map(name => [name, 0]));
  const stack = [];
  let at = now(), attempts = 0;
  const accrue = () => {
    const next = now(), name = stack.at(-1);
    if (name) phaseMs[name] += Math.max(0, next - at);
    at = next;
  };
  return {
    start(name) {
      if (Object.hasOwn(aliases, name)) name = aliases[name];
      if (!Object.hasOwn(phaseMs, name)) return () => {};
      accrue(); stack.push(name);
      let ended = false;
      return () => {
        if (ended) return;
        ended = true; accrue(); stack.splice(stack.lastIndexOf(name), 1);
      };
    },
    poll() { attempts++; },
    // A deadline may return while native work is still pending. Snapshot the
    // active phase at the caller's boundary; never mutate the emitted summary.
    snapshot() { accrue(); return { phaseMs: { ...phaseMs }, ...(countPolls ? { attempts } : {}) }; }
  };
}

export function safeWindowPhases(tool, input) {
  return safePhases(phaseNames(tool), input);
}

export function safePhases(names, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !names) return undefined;
  const entries = names.flatMap(name => Number.isFinite(input[name]) && input[name] >= 0 ? [[name, input[name]]] : []);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function createWindowPhaseSummary() {
  const phases = createPhaseSummary(WINDOW_PHASES, { unattributed: true });
  const guard = createFocusGuardSummary();
  return {
    add(line) { phases.add(line); guard.add(line); },
    finish() { const result = phases.finish(); result.dia_window_create.focusGuard = guard.finish(); return result; }
  };
}

export function createTabCreatePhaseSummary() {
  const phases = createPhaseSummary({ dia_tab_create: TAB_CREATE_PHASES }, { unattributed: true });
  const fetches = { calls: 0, attempts: [], cancelled: 0, failed: 0, maxMs: [] }, causes = {};
  return {
    add(line) {
      phases.add(line);
      if (line.name !== 'tool.call' || line.props?.tool !== 'dia_tab_create') return;
      const extras = safeTabCreateExtras(line.props);
      if (extras.versionFetch) {
        fetches.calls++; fetches.attempts.push(extras.versionFetch.attempts); fetches.maxMs.push(extras.versionFetch.maxMs);
        fetches.cancelled += extras.versionFetch.cancelled; fetches.failed += extras.versionFetch.failed;
      }
      for (const [cause, count] of Object.entries(extras.cdpCancelled?.causes || {})) causes[cause] = (causes[cause] || 0) + count;
    },
    finish() {
      return { ...phases.finish().dia_tab_create, versionFetch: { calls: fetches.calls, attemptsPerCall: distribution(fetches.attempts),
        maxAttemptMs: distribution(fetches.maxMs), cancelled: fetches.cancelled, failed: fetches.failed },
      cdpCancelledCauses: Object.fromEntries(Object.entries(causes).sort(([a], [b]) => a.localeCompare(b))) };
    }
  };
}

// Lines from bridges before #78 have phases but no guard fields: counted as legacy.
function createFocusGuardSummary() {
  const reads = Object.fromEntries(GUARD_READS.map(read => [read, { values: [], sources: Object.fromEntries(GUARD_SOURCES.map(source => [source, 0])) }]));
  const afterRead = { ran: 0, ...Object.fromEntries(GUARD_SKIPPED.map(reason => [reason, 0])) };
  let legacy = 0;
  return {
    add(line) {
      if (line.name !== 'tool.call' || line.props?.tool !== 'dia_window_create' || !safeWindowPhases('dia_window_create', line.props?.phaseMs)) return;
      const guard = safeFocusGuard(line.props);
      if (!guard.guardMs && guard.guardSkipped === undefined) { legacy++; return; }
      for (const [read, value] of Object.entries(guard.guardMs || {})) {
        reads[read].values.push(value);
        if (guard.guardSource[read]) reads[read].sources[guard.guardSource[read]]++;
      }
      if (guard.guardSkipped === null) afterRead.ran++;
      else if (guard.guardSkipped) afterRead[guard.guardSkipped]++;
    },
    finish() {
      return { reads: Object.fromEntries(Object.entries(reads).map(([read, row]) => [read, { ...distribution(row.values), sources: row.sources }])), afterRead, legacy };
    }
  };
}

function distribution(values) {
  values = [...values].sort((a, b) => a - b);
  return { count: values.length, p50: values[Math.ceil(values.length * .5) - 1] ?? null,
    p95: values[Math.ceil(values.length * .95) - 1] ?? null, max: values.at(-1) ?? null };
}

export function createPhaseSummary(definitions, { unattributed = false } = {}) {
  const groups = Object.fromEntries(Object.entries(definitions).map(([tool, names]) => [tool, {
    names, outcomes: {}, slowest: []
  }]));
  const distribution = values => {
    values.sort((a, b) => a - b);
    return { count: values.length, p50: values[Math.ceil(values.length * .5) - 1] ?? null,
      p95: values[Math.ceil(values.length * .95) - 1] ?? null, max: values.at(-1) ?? null };
  };
  return {
    add(line) {
      const group = groups[line.props?.tool];
      if (line.name !== 'tool.call' || !group) return;
      const outcome = line.ok === true ? 'ok' : line.ok === false ? 'failed' : 'unknown';
      const row = group.outcomes[outcome] ||= { count: 0, legacy: 0, phases: Object.fromEntries([...group.names, ...(unattributed ? ['unattributed'] : [])].map(name => [name, []])) };
      row.count++;
      const phaseMs = safePhases(group.names, line.props?.phaseMs);
      if (!phaseMs) row.legacy++;
      else for (const name of group.names) if (Number.isFinite(phaseMs[name])) row.phases[name].push(phaseMs[name]);
      const gap = unattributed && phaseMs && Number.isFinite(line.durationMs) ?
        line.durationMs - Object.values(phaseMs).reduce((sum, value) => sum + value, 0) : null;
      if (gap !== null) row.phases.unattributed.push(gap);
      group.slowest.push({ callId: line.ids?.callId ?? null, durationMs: line.durationMs ?? null, outcome,
        phaseMs: phaseMs ?? null, attempts: line.props?.attempts ?? null,
        ...(unattributed ? { unattributed: gap } : {}),
        inFlightMachine: phaseMs ? line.props?.inFlightMachine ?? null : null,
        screenLocked: phaseMs ? line.props?.screenLocked ?? null : null,
        ...(line.props?.tool === 'dia_evaluate' ? { resultBytes: line.props.resultBytes ?? null, awaitPromise: line.props.awaitPromise ?? null } : {}),
        ...(line.props?.tool === 'dia_tab_create' ? { versionFetch: line.props.versionFetch ?? null, cdpCancelled: line.props.cdpCancelled ?? null,
          tabAgeBucket: line.props.tabAgeBucket ?? null } : {}) });
      group.slowest.sort((a, b) => (b.durationMs ?? -1) - (a.durationMs ?? -1));
      group.slowest.length = Math.min(5, group.slowest.length);
    },
    finish() {
      return Object.fromEntries(Object.entries(groups).map(([tool, group]) => [tool, {
        outcomes: Object.fromEntries(Object.entries(group.outcomes).map(([outcome, row]) => [outcome, {
          ...row, phases: Object.fromEntries(Object.entries(row.phases).map(([name, values]) => [name, distribution(values)]))
        }])), slowest: group.slowest
      }]));
    }
  };
}
