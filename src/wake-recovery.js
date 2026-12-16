import { inventoryCall, withinCall } from './inventory-context.js';
import { errorTag } from './toollog.js';

export const WAKE_BUDGET_MS = 15_000;

// Each scope cancels the transport, not just its waiter. Cleanup may ignore a
// tool cancellation, but can never extend the original wake's wall-clock budget.
export function wakeBudget({ timeoutMs = WAKE_BUDGET_MS, clock = performance.now.bind(performance) } = {}) {
  const end = clock() + Math.min(timeoutMs, WAKE_BUDGET_MS);
  const context = inventoryCall.getStore();
  async function scope(fn, limit, cleanup = false, reserveMs = 0) {
    const remaining = Math.min(limit, end - clock() - reserveMs);
    if (remaining <= 0) throw Object.assign(new Error('Wake deadline exceeded'), { tag: 'deadline' });
    const controller = new AbortController();
    const parent = cleanup ? undefined : inventoryCall.getStore()?.signal;
    const abort = () => controller.abort(parent.reason);
    if (parent?.aborted) abort();
    else parent?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(Object.assign(new Error('Wake deadline exceeded'), { tag: 'deadline' })), remaining);
    try {
      return await inventoryCall.run({ ...context, signal: controller.signal, noAutoHeal: true }, () => withinCall(Promise.resolve().then(() => { controller.signal.throwIfAborted(); return fn(); })));
    } finally { clearTimeout(timer); parent?.removeEventListener('abort', abort); }
  }
  async function command(steps, step, cdpMethod, fn, limit = 1000, cleanup = false) {
    const started = clock();
    let error;
    try { return await scope(fn, limit, cleanup); }
    catch (failure) { error = failure; throw failure; }
    finally { steps.push({ step, cdpMethod, ms: Math.max(0, clock() - started), ok: !error, tag: error ? errorTag(error) : null }); }
  }
  return { scope, command };
}

export function frozenWakeError(frozenForMs, cause) {
  return Object.assign(new Error(`frozen_wake_failed: this tab was frozen by Dia's idle freeze ${(frozenForMs / 3_600_000).toFixed(1)} h ago and did not wake. Dia itself is fine; no restart is needed. Use dia_tab_recreate in your own agent window and rebind. For a busy script, use dia_page_state with breakHang:true, then dia_window_close.`, { cause }), { tag: 'frozen_wake_failed', frozenForMs });
}
