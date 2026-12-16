export const CAPTURE_STEPS = ['state', 'ps.before', 'inventory', 'registry', 'browser.connect', 'Target.getTargets', 'Browser.getWindowForTarget',
  'SystemInfo.before', 'Tracing.start', 'Tracing.record', 'Tracing.end', 'Tracing.complete', 'IO.read', 'IO.close',
  'trace.parse', 'SystemInfo.after', 'pid_window_map', 'ps.after', 'sample.gpu', 'sample.renderer', 'capture.file'];
const classes = ['Error', 'TimeoutError', 'AbortError', 'SyntaxError', 'TypeError', 'SystemError', 'ProtocolError'];
export function captureError(error) {
  const text = String(error?.message || '');
  const timeout = error?.killed || error?.timeoutMs || /timeout|timed out|deadline/i.test(text);
  const errorClass = timeout ? 'TimeoutError' : error?.code === 'ABORT_ERR' || error?.name === 'AbortError' ? 'AbortError'
    : error?.code ? 'SystemError' : classes.includes(error?.name) ? error.name : 'Error';
  // Fixed messages: child-process errors include argv/stdout and protocol errors
  // can echo page data. Neither belongs in capture files or the shared log.
  const errorMessage = timeout ? 'Step exceeded its time limit' : errorClass === 'AbortError' ? 'Capture cancelled'
    : errorClass === 'SyntaxError' ? 'Invalid trace JSON' : /already.*(started|trac)|trac.*(already|progress)/i.test(text) ? 'Another trace is active'
      : /stream missing/i.test(text) ? 'Trace stream missing' : /empty trace/i.test(text) ? 'Empty trace stream'
        : /Target closed \(socket/.test(text) ? 'Browser connection closed'
        : error?.code === 'ENOENT' ? 'Required file or executable missing' : /permission|not permitted|EACCES/i.test(text) ? 'Permission denied'
          : 'Step failed';
  return { errorClass, errorMessage };
}
export function captureStepProps(input = {}) {
  const step = value => CAPTURE_STEPS.includes(value);
  const rows = value => Array.isArray(value) ? value : [];
  const failure = row => ({ step: row.step, errorClass: classes.includes(row.errorClass) ? row.errorClass : 'Error',
    errorMessage: captureErrorMessages.has(row.errorMessage) ? row.errorMessage : 'Step failed' });
  const primary = failure({ ...input, step: input.failedStep });
  return { ...(step(input.failedStep) ? { failedStep: input.failedStep, errorClass: primary.errorClass, errorMessage: primary.errorMessage } : {}),
    completedSteps: rows(input.completedSteps).filter(step).slice(0, CAPTURE_STEPS.length),
    steps: rows(input.steps).filter(row => row && step(row.step)).slice(0, 80).map(row => ({ step: row.step,
      durationMs: Number.isFinite(row.durationMs) ? Math.max(0, row.durationMs) : 0,
      status: row.status === 'ok' ? 'ok' : 'error', ...(row.status === 'ok' ? {} : failure(row)) })),
    failures: rows(input.failures).filter(row => row && step(row.step)).slice(0, CAPTURE_STEPS.length).map(failure) };
}
const captureErrorMessages = new Set(['Step exceeded its time limit', 'Capture cancelled', 'Invalid trace JSON',
  'Another trace is active', 'Trace stream missing', 'Empty trace stream', 'Browser connection closed', 'Required file or executable missing', 'Permission denied', 'Step failed']);

export function captureSteps(result, { now = () => performance.now(), signal } = {}) {
  result.steps = []; result.completedSteps = []; result.failures = [];
  const origin = now(), running = new Set();
  const inFlight = () => [...running].map(entry => ({ step: entry.step, elapsedMs: Math.max(0, Math.round(now() - entry.started)) }));
  // The first cause wins: a deadline abort is often followed by a closed socket.
  const markAbort = source => {
    if (!result.abort) result.abort = { source: ABORT_SOURCES.includes(source) ? source : 'caller', atMs: Math.max(0, Math.round(now() - origin)), inFlight: inFlight() };
  };
  const record = async (step, operation, { retry = false, optional = false } = {}) => {
    for (let attempt = 0; ; attempt++) {
      const started = now(), entry = { step, started };
      running.add(entry);
      try {
        let value;
        try { value = await operation(); } finally { running.delete(entry); }
        result.steps.push({ step, durationMs: Math.max(0, now() - started), status: 'ok' });
        if (!result.completedSteps.includes(step)) result.completedSteps.push(step);
        return value;
      } catch (error) {
        const failed = { step, ...captureError(error) };
        if (failed.errorMessage === 'Browser connection closed' && !signal?.aborted) {
          running.add(entry); markAbort('peer_closed'); running.delete(entry);
        }
        result.steps.push({ ...failed, durationMs: Math.max(0, now() - started), status: 'error' });
        if (retry && attempt === 0 && !signal?.aborted) continue;
        result.failures.push(failed);
        if (!optional) result.partial = true;
        if (!result.failedStep) Object.assign(result, { failedStep: step, errorClass: failed.errorClass, errorMessage: failed.errorMessage });
        throw error;
      }
    }
  };
  return Object.assign(record, { inFlight, markAbort });
}

export const ABORT_SOURCES = ['capture_deadline', 'shutdown', 'sweep_deadline', 'peer_closed', 'caller'];
// Maps an AbortSignal reason to who stopped the capture. Reasons come from the
// capture's own timer or the window sweeper (window-sweep.js), never page data.
export function abortSource(reason) {
  if (reason?.tag === 'cdp_cancelled') return 'capture_deadline';
  const text = String(reason?.message || '');
  return text === 'Sweep stopped' ? 'shutdown' : text === 'Sweep deadline exceeded' ? 'sweep_deadline' : 'caller';
}
