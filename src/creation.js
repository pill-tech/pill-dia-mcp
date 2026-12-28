import { emit } from "./toollog.js";
import { inventoryCall, throwIfCancelled, withinCall } from "./inventory-context.js";

export function logCreation(event) {
  emit("creation", event.event === "late_creation_identity" ? "creation.late_identity" : "creation.cleanup", { ok: event.event !== "creation_cleanup_failed", ids: { tabId: event.tabId, windowId: event.windowId, targetId: event.targetId || event.seedTargetId }, ...(event.event === "creation_cleanup_failed" ? { error: { tag: "operation_failed" } } : {}) });
}

// Keep observing the original mutation after the caller stops waiting. A late
// result supplies the exact identity to close; it must never start another create.
export function trackCreation(create, { kind, identify, cleanup, identity = {} }) {
  const call = inventoryCall.getStore();
  const resource = { kind, identity, pending: true, status: "open" };
  let closing;
  const record = event => (call?.creationLog || logCreation)({ tool: call?.tool || "unknown", event, kind, ...resource.identity });
  const close = () => {
    if (resource.committed || resource.disposed || resource.pending || resource.status === "creation failed") return Promise.resolve();
    if (!closing) {
      resource.status = "cleanup pending";
      // Cleanup needs its own transport timeouts after the tool signal aborts.
      closing = Promise.resolve().then(() => inventoryCall.run({ ...call, signal: undefined }, () => cleanup(resource.identity))).then(() => {
        resource.status = "closed";
        if (call?.signal.aborted) record("creation_cleanup_closed");
      }, error => {
        resource.status = "cleanup failed";
        record("creation_cleanup_failed");
        throw error;
      });
      // The caller may already have returned its deadline error.
      closing.catch(() => {});
    }
    return closing;
  };
  const abort = () => { close().catch(() => {}); };
  // The caller verified this resource and keeps it: a later deadline must not close it.
  const commit = () => {
    resource.committed = true;
    call?.signal?.removeEventListener("abort", abort);
  };
  Object.assign(resource, { close, commit });
  call?.creations?.push(resource);
  call?.signal?.addEventListener("abort", abort, { once: true });
  const original = Promise.resolve().then(() => {
    throwIfCancelled();
    // Once sent, a create must retain its bounded transport response so a late
    // identity reaches cleanup. Only the caller's wait uses the tool signal.
    return inventoryCall.run({ ...call, signal: undefined }, create);
  }).then(value => {
    resource.pending = false;
    Object.assign(resource.identity, identify(value));
    if (call?.signal.aborted && !resource.committed) {
      record("late_creation_identity");
      close().catch(() => {});
    }
    return value;
  }, error => {
    resource.pending = false;
    resource.status = "creation failed";
    throw error;
  });
  return { result: withinCall(original), close, commit, resource };
}

// Everything this call created so far stays, whatever happens to the rest of the call.
export function commitCreations(call = inventoryCall.getStore()) {
  for (const resource of call?.creations || []) resource.commit?.();
}

export function creationTimeoutMessage(call, label, timeoutMs) {
  const resources = call.creations.map(resource => {
    const ids = Object.entries(resource.identity).map(([key, value]) => `${key}=${value}`).join(", ");
    if (resource.pending) return `${resource.kind} creation result pending (identity not yet known${ids ? `; ${ids}` : ""})`;
    const state = resource.kind === "agent window" && resource.status === "closed" ? "agent window closed" : `${resource.kind} ${resource.status}`;
    return `${state}${ids ? ` (${ids})` : ""}`;
  });
  return `${label} timed out after ${timeoutMs}ms${resources.length ? `; ${resources.join("; ")}` : ""}; do not repeat ${call.creations.some(resource => resource.kind === "agent window") ? "window creation" : "creation"} blindly. Late creation identities are recorded and cleaned up by the bridge.`;
}
