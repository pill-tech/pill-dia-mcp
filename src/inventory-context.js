import { emit } from "./toollog.js";
import { AsyncLocalStorage } from "node:async_hooks";
export const inventoryCall = new AsyncLocalStorage();
export const withInventoryCaller = (caller, fn) => inventoryCall.run({ ...inventoryCall.getStore(), caller }, fn);
// Bumped after every native or CDP window/tab change, so a read that began before
// the change never answers as the hot shared snapshot for a caller after it. In the
// HTTP daemon one session's close would otherwise show up in another's dia_windows.
let inventoryEpochValue = 0;
export const inventoryEpoch = () => inventoryEpochValue;
export const markInventoryChanged = () => { inventoryEpochValue++; };
export async function changesInventory(operation) {
  try { return await operation(); } finally { markInventoryChanged(); }
}
export const isScriptTimeout = error => /osascript timed out/.test(error?.message || "");
export function logInventory({ tool = inventoryCall.getStore()?.tool || "unknown", durationMs, event, recovered, recovery, source, ageMs, reason, step = 'read_inventory', errorClass, causeErrorClass, errorName, errorCode }) {
  emit("inventory", "inventory.recovery", { durationMs, ok: recovered, props: { recovered, tool, event, recovery, source, ageMs, reason, step,
    ...(!recovered ? { errorClass: errorClass || (event === 'timeout' ? 'apple_event_timeout' : 'other'),
      causeErrorClass: causeErrorClass || errorClass || (event === 'timeout' ? 'apple_event_timeout' : 'other'), errorName: errorName ?? null, errorCode: errorCode ?? null } : {}) }, ...(recovered ? {} : { error: { tag: event === "timeout" ? "osascript_timeout" : "operation_failed" } }) });
}

export function throwIfCancelled() {
  inventoryCall.getStore()?.signal?.throwIfAborted();
}

export function withinCall(promise) {
  const signal = inventoryCall.getStore()?.signal;
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
