import { createPhases, safePhases, createPhaseSummary } from './window-phases.js';

export const EVALUATE_PHASES = ['tabLookup', 'inventoryWait', 'cdpAttach', 'scriptRun'];
export const createEvaluatePhases = options => createPhases(EVALUATE_PHASES, options);
export const safeEvaluatePhases = input => safePhases(EVALUATE_PHASES, input);
export const createEvaluatePhaseSummary = () => createPhaseSummary({ dia_evaluate: EVALUATE_PHASES });

export const INVENTORY_REUSE = ['reused', 'fresh', 'no_binding', 'too_old', 'disabled', 'not_in_snapshot', 'mismatch'];

export function createInventoryReuseSummary() {
  const counts = Object.fromEntries([...INVENTORY_REUSE, 'legacy'].map(reason => [reason, 0]));
  const durations = { reused: [], fresh: [] };
  return {
    add(line) {
      if (line.name !== 'tool.call' || line.props?.tool !== 'dia_evaluate') return;
      const reason = INVENTORY_REUSE.includes(line.props.inventoryReuse) ? line.props.inventoryReuse : 'legacy';
      counts[reason]++;
      if (reason !== 'legacy' && Number.isFinite(line.durationMs) && line.durationMs >= 0) {
        durations[reason === 'reused' ? 'reused' : 'fresh'].push(line.durationMs);
      }
    },
    finish() {
      return { counts, durationMs: Object.fromEntries(Object.entries(durations).map(([key, values]) => {
        values.sort((a, b) => a - b);
        return [key, { count: values.length, p50: values[Math.ceil(values.length * .5) - 1] ?? null,
          p95: values[Math.ceil(values.length * .95) - 1] ?? null }];
      })) };
    }
  };
}
