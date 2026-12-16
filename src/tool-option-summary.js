import { safeCdpMethod, CAPTURE_FORMATS, CAPTURE_MODES, CAPTURE_ROUTES } from './tool-telemetry.js';
import { GPU_BURST_TRIGGERS, GPU_BURST_ACTIVITY, GPU_BURST_BASELINES } from './gpu-burst-props.js';

// #93 rollup fields: which CDP methods agents send through dia_cdp, how pages are
// captured, and GPU footprint bursts. Lines from before #93 count as 'unlogged' or
// 'legacy' so old days print plain zeros instead of NaN or missing rows.
const finite = value => Number.isFinite(value) && value >= 0;
function spread(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { count: sorted.length, p50: sorted[Math.ceil(sorted.length / 2) - 1] ?? null, max: sorted.at(-1) ?? null };
}
export function createToolOptionSummary() {
  const methods = new Map(), captures = new Map(), bursts = [];
  let cdpCalls = 0, cdpUnlogged = 0;
  return {
    add(line) {
      const props = line.props || {};
      if (line.name === 'tool.call' && props.tool === 'dia_cdp') {
        cdpCalls++;
        const method = safeCdpMethod(props.cdpMethod, { other: true });
        if (!method) { cdpUnlogged++; return; }
        const row = methods.get(method) || { calls: 0, failed: 0 };
        row.calls++; if (line.ok === false) row.failed++;
        methods.set(method, row);
      } else if (line.name === 'page.screenshot') {
        const key = JSON.stringify([CAPTURE_ROUTES.includes(props.captureRoute) ? props.captureRoute : 'legacy',
          CAPTURE_MODES.includes(props.captureMode) ? props.captureMode : 'unknown', CAPTURE_FORMATS.includes(props.format) ? props.format : 'unknown']);
        const row = captures.get(key) || { count: 0, failed: 0, bytes: [], megapixels: [], durations: [], clipMpx: [] };
        row.count++; if (line.ok === false) row.failed++;
        if (line.ok !== false && finite(props.bytes)) row.bytes.push(props.bytes);
        if (finite(props.imageWidth) && finite(props.imageHeight)) row.megapixels.push(props.imageWidth * props.imageHeight / 1e6);
        if (finite(props.clipMpx)) row.clipMpx.push(props.clipMpx);
        if (finite(line.durationMs)) row.durations.push(line.durationMs);
        captures.set(key, row);
      } else if (line.name === 'resource.gpu_burst' && line.ok !== false && finite(props.gpuFootprintKiB)) {
        bursts.push({ ts: line.ts, trigger: GPU_BURST_TRIGGERS.includes(props.trigger) ? props.trigger : 'unknown', checkSource: props.checkSource ?? null,
          gpuFootprintKiB: props.gpuFootprintKiB, baselineKiB: props.baselineKiB ?? null, deltaKiB: Number.isFinite(props.deltaKiB) ? props.deltaKiB : null,
          baselineSource: GPU_BURST_BASELINES.includes(props.baselineSource) ? props.baselineSource : null, baselineAgeMs: finite(props.baselineAgeMs) ? props.baselineAgeMs : null,
          suppressedSinceLast: props.suppressedSinceLast ?? 0,
          activity: Object.fromEntries(GPU_BURST_ACTIVITY.map(key => [key, finite(props.activity?.[key]) ? props.activity[key] : 0])),
          topCdpMethods: Array.isArray(props.activity?.topCdpMethods) ? props.activity.topCdpMethods : [] });
      }
    },
    finish() {
      bursts.sort((a, b) => b.ts.localeCompare(a.ts));
      return {
        cdpMethods: { calls: cdpCalls, unlogged: cdpUnlogged,
          methods: [...methods].sort(([a, x], [b, y]) => y.calls - x.calls || a.localeCompare(b)).slice(0, 15).map(([method, row]) => ({ method, ...row })) },
        screenshots: [...captures].map(([key, row]) => {
          const [route, mode, format] = JSON.parse(key);
          return { route, mode, format, count: row.count, failed: row.failed, bytes: spread(row.bytes), megapixels: spread(row.megapixels),
            clipMpx: spread(row.clipMpx), durationMs: spread(row.durations) };
        }).sort((a, b) => b.count - a.count || `${a.route}${a.mode}${a.format}`.localeCompare(`${b.route}${b.mode}${b.format}`)),
        gpuBursts: { count: bursts.length, byTrigger: Object.fromEntries(GPU_BURST_TRIGGERS.map(trigger => [trigger, bursts.filter(row => row.trigger === trigger).length])),
          peakKiB: bursts.length ? Math.max(...bursts.map(row => row.gpuFootprintKiB)) : null,
          maxDeltaKiB: bursts.some(row => row.deltaKiB !== null) ? Math.max(...bursts.filter(row => row.deltaKiB !== null).map(row => row.deltaKiB)) : null,
          latest: bursts.slice(0, 10) }
      };
    }
  };
}
