import { captureStepProps, CAPTURE_STEPS, ABORT_SOURCES } from './gpu-capture-steps.js';
import { logProfileName } from "./paths.js";
import { RENDERER_BUCKETS } from './renderer-evidence.js';
const number = value => Number.isFinite(value) && value >= 0;
const id = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value) ? value : null;
const owners = ['this_session', 'other_agent', 'orphaned_agent', 'user', 'unknown'];
const host = value => typeof value === 'string' && value.length <= 253 && /^[a-z0-9.-]+(?::\d+)?$/i.test(value) ? value : null;
const metrics = input => Object.fromEntries(['cpuSecDelta', 'paints', 'rasters', 'frames', 'compositorFrames', 'wallMs'].flatMap(key =>
  input?.[key] === null || number(input?.[key]) ? [[key, input[key]]] : []));
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const label = (value, pattern) => typeof value === 'string' && pattern.test(value) ? value : 'other';
const groups = (rows, pattern, limit) => (Array.isArray(rows) ? rows : []).filter(row => row && typeof row === 'object').slice(0, limit)
  .map(row => ({ name: label(row.name, pattern), bytes: number(row.bytes) ? row.bytes : null, events: count(row.events) }));
// Bounded copies of the trace, abort and candidate detail: closed vocabularies,
// counts and PIDs only (no hosts, URLs, titles or error text).
function traceProps(trace) {
  if (!trace || typeof trace !== 'object') return {};
  return { trace: { bytes: count(trace.bytes), capped: trace.capped === true, readCalls: count(trace.readCalls),
    bufferPercentFull: number(trace.bufferPercentFull) && trace.bufferPercentFull <= 1 ? trace.bufferPercentFull : null,
    bufferFullAtMs: number(trace.bufferFullAtMs) ? trace.bufferFullAtMs : null,
    dataLoss: typeof trace.dataLoss === 'boolean' ? trace.dataLoss : null,
    events: count(trace.events), spanMs: number(trace.spanMs) ? trace.spanMs : null,
    ...(trace.capped === true ? { capAtMs: number(trace.capAtMs) ? trace.capAtMs : null } : {}),
    categories: groups(trace.categories, /^[A-Za-z0-9_.,-]{1,100}$/, 5), phases: groups(trace.phases, /^[A-Za-z]$/, 5),
    names: groups(trace.names, /^[A-Za-z0-9_:. -]{1,60}$/, 3) } };
}
function abortProps(abort) {
  if (!abort || typeof abort !== 'object') return {};
  return { abort: { source: ABORT_SOURCES.includes(abort.source) ? abort.source : 'caller', atMs: number(abort.atMs) ? abort.atMs : null,
    inFlight: (Array.isArray(abort.inFlight) ? abort.inFlight : []).filter(row => CAPTURE_STEPS.includes(row?.step)).slice(0, 8)
      .map(row => ({ step: row.step, elapsedMs: number(row.elapsedMs) ? row.elapsedMs : null })) } };
}
function candidateProps(candidates) {
  if (!candidates || typeof candidates !== 'object') return {};
  const keys = ['renderers', 'mappedRenderers', 'sharedRenderers', 'withUnmappedFrames', 'unmappedFrames', 'cpuUnknown', 'identityChanged', 'windowsMapped', 'windowsCpuUnknown', 'ties'];
  return { candidates: { ...Object.fromEntries(keys.map(key => [key, count(candidates[key])])),
    top: (Array.isArray(candidates.top) ? candidates.top : []).filter(row => Number.isSafeInteger(row?.pid) && row.pid > 0).slice(0, 5)
      .map(row => ({ pid: row.pid, cpuSecDelta: number(row.cpuSecDelta) ? row.cpuSecDelta : null, windows: count(row.windows),
        unmappedFrames: count(row.unmappedFrames), identity: row.identity === 'stable' ? 'stable' : 'changed' })) } };
}
// Renderer counts per bucket and Chromium-window anchoring: closed keys, counts only.
function bucketProps(input) {
  const buckets = input.rendererBuckets, windows = input.cdpWindows;
  return { ...(buckets && typeof buckets === 'object' ? { rendererBuckets: Object.fromEntries(RENDERER_BUCKETS.map(key => [key, count(buckets[key])])) } : {}),
    ...(windows && typeof windows === 'object' ? { cdpWindows: Object.fromEntries(['total', 'anchored', 'ambiguous', 'hidden'].map(key => [key, count(windows[key])])) } : {}) };
}
export function gpuCaptureProps(input = {}) {
  if (!input || typeof input !== 'object') input = {};
  const top = input.topAttribution || {};
  return { reason: input.reason === 'auto' ? 'auto' : 'manual',
    ...captureStepProps(input), ...(input.partial === true ? { partial: true } : {}),
    ...abortProps(input.abort), ...traceProps(input.trace), ...candidateProps(input.candidates), ...bucketProps(input),
    trigger: Object.fromEntries(['gpuPcpu', 'windowServerPcpu', 'streak'].filter(key => number(input.trigger?.[key])).map(key => [key, input.trigger[key]])),
    ...Object.fromEntries(['durationMs', 'traceBytes', 'gpuCpuSecDelta', 'windowServerCpuSecDelta'].filter(key => number(input[key]) || input[key] === null).map(key => [key, input[key]])),
    perWindow: (Array.isArray(input.perWindow) ? input.perWindow : []).slice(0, 20).filter(row => row && typeof row === 'object').map(row => ({ windowId: id(row.windowId),
      owner: owners.includes(row.owner) ? row.owner : 'unknown', keepOpen: row.keepOpen === true,
      profile: logProfileName(row.profile),
      hosts: (Array.isArray(row.hosts) ? row.hosts : []).map(host).filter(Boolean).slice(0, 20), frozen: typeof row.frozen === 'boolean' ? row.frozen : null,
      rendererPids: (Array.isArray(row.rendererPids) ? row.rendererPids : []).filter(value => Number.isSafeInteger(value) && value > 0).slice(0, 100), ...metrics(row) })),
    topAttribution: { windowId: id(top.windowId), owner: owners.includes(top.owner) ? top.owner : 'unknown', host: host(top.host),
      share: number(top.share) && top.share <= 1 ? top.share : null, basis: 'renderer_cpu' },
    sample: Object.fromEntries(['gpu', 'renderer'].map(key => [key, input.sample?.[key] === 'ok' ? 'ok' : 'unavailable'])),
    attribution: input.attribution === 'ok' ? 'ok' : 'unavailable',
    ...(/^[a-z_]{1,80}$/.test(input.attributionReason || '') ? { attributionReason: input.attributionReason } : {}),
    ...(/^captures\/[0-9TZ.-]+-(auto|manual)\.json$/.test(input.file || '') ? { file: input.file } : {}) };
}
