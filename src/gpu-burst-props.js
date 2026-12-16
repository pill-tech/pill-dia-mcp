import { safeCdpMethod } from './tool-telemetry.js';

export const GPU_BURST_TRIGGERS = ['delta', 'high_water', 'escalation'];
export const GPU_BURST_SOURCES = ['tool', 'sample'];
export const GPU_BURST_BASELINES = ['trough', 'previous'];
export const GPU_BURST_ACTIVITY = ['windowCreate', 'windowClose', 'tabCreate', 'navigate', 'screenshot', 'cdp', 'cdpCapture', 'cdpBeyondViewport', 'evaluate', 'other'];
const count = value => Number.isSafeInteger(value) && value >= 0;

// resource.gpu_burst carries numbers, closed vocabularies and CDP method names only.
export function gpuBurstProps(input = {}) {
  const props = {};
  if (GPU_BURST_TRIGGERS.includes(input.trigger)) props.trigger = input.trigger;
  if (GPU_BURST_SOURCES.includes(input.checkSource)) props.checkSource = input.checkSource;
  if (GPU_BURST_BASELINES.includes(input.baselineSource)) props.baselineSource = input.baselineSource;
  else if (input.baselineSource === null) props.baselineSource = null;
  for (const key of ['gpuPid', 'gpuFootprintKiB', 'browserFootprintKiB', 'baselineKiB', 'baselineAgeMs', 'readings', 'highWaterKiB', 'deltaThresholdKiB',
    'cooldownMs', 'suppressedSinceLast', 'peakSinceLastKiB', 'previousEmitAgeMs', 'escalations']) {
    if (count(input[key])) props[key] = input[key];
    else if (input[key] === null && key !== 'gpuPid') props[key] = null;
  }
  if (Number.isSafeInteger(input.deltaKiB)) props.deltaKiB = input.deltaKiB;
  else if (input.deltaKiB === null) props.deltaKiB = null;
  const activity = input.activity;
  if (activity && typeof activity === 'object') {
    props.activity = { scope: 'process', ...(count(activity.windowMs) ? { windowMs: activity.windowMs } : {}),
      ...Object.fromEntries(GPU_BURST_ACTIVITY.filter(key => count(activity[key])).map(key => [key, activity[key]])),
      topCdpMethods: (Array.isArray(activity.topCdpMethods) ? activity.topCdpMethods : []).slice(0, 5).flatMap(row => {
        const method = safeCdpMethod(row?.method, { other: true });
        return method && count(row.count) ? [{ method, count: row.count }] : [];
      }) };
  }
  return props;
}
