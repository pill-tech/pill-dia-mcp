import { Script } from 'node:vm';

// Runtime.evaluate also accepts scripts. Moving declarations/direct eval into
// a function would change their scope or completion value, so leave them raw.
export function captureEvaluate(expression, callId) {
  const leading = expression.replace(/^(?:\s|\/\/[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '');
  if (/^(?:\{|function\b|class\b|async\b)/.test(leading) || /\beval\b|<!--|-->/.test(expression)) return null;
  try { new Script(`(\n${expression}\n)`); } catch { return null; }
  return `(${startResult.toString()})(${JSON.stringify(callId)}, () => (\n${expression}\n))`;
}

// No inspection or observation of the return value here: even descriptor reads
// can execute Proxy traps, and Promise.then can execute constructor/species hooks.
// CDP awaits the original value and supplies the eventual settlement instead.
function startResult(callId, run) {
  try {
    const entries = globalThis.__diaEval ||= Object.create(null);
    entries[callId] = { state: 'pending', startedAt: Date.now() };
    const keys = Object.keys(entries);
    for (const key of keys.slice(0, Math.max(0, keys.length - 20))) delete entries[key];
  } catch { /* A page may reserve or freeze __diaEval. */ }
  return run();
}

// Input is parsed CDP JSON in Node, never a live page value. In particular a
// remote object handle is not serialized by evaluating anything against it.
export function settledEvaluateExpression(callId, reply) {
  let budget = 8000, nodes = 0;
  const copy = (value, depth = 0) => {
    if (++nodes > 1000 || budget <= 0 || depth > 12) return '[truncated]';
    if (typeof value === 'string') {
      const text = value.slice(0, Math.max(0, budget)); budget -= text.length;
      return text.length < value.length ? text + '[truncated]' : text;
    }
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
      const result = [];
      // Never assign a source index to the snapshot. A sparse source must not
      // create billions of holes for JSON.stringify to visit.
      for (let i = 0; i < Math.min(value.length, 1000) && nodes < 1000 && budget > 0; i++) result.push(copy(value[i], depth + 1) ?? null);
      if (result.length < value.length) result.push('[truncated]');
      return result;
    }
    const result = Object.create(null);
    for (const key of Object.keys(value)) {
      if (nodes >= 1000 || budget <= 0) { result.__truncated = true; break; }
      const name = key.slice(0, Math.max(0, budget)); budget -= name.length;
      result[name] = copy(value[key], depth + 1);
    }
    return result;
  };
  const remote = reply.exceptionDetails?.exception || reply.result || {};
  const state = reply.exceptionDetails ? 'rejected' : 'fulfilled';
  let value, captureUnavailable;
  if (reply.exceptionDetails) value = copy(Object.hasOwn(remote, 'value') ? remote.value : remote.description || reply.exceptionDetails.text || 'Script rejected');
  else if (Object.hasOwn(remote, 'value')) value = copy(remote.value);
  else if (remote.type === 'undefined') value = '[undefined]';
  else if (remote.unserializableValue) value = copy(remote.unserializableValue);
  else { value = '[capture unavailable: remote object]'; captureUnavailable = 'remote_object'; }
  if (Buffer.byteLength(JSON.stringify(value)) > 64000) value = '[truncated]';
  // A native protocol failure does not tell us whether the script settled.
  const record = reply.error ? { state: 'pending', captureUnavailable: 'native_reply_unavailable' }
    : { state, [state === 'rejected' ? 'error' : 'value']: value, ...(captureUnavailable ? { captureUnavailable } : {}) };
  // Parse JSON rather than embedding an object literal: __proto__ is data here.
  return `(${settleResult.toString()})(${JSON.stringify(callId)}, JSON.parse(${JSON.stringify(JSON.stringify(record))}))`;
}

function settleResult(callId, record) {
  try {
    const entry = globalThis.__diaEval?.[callId];
    // An evicted pending call must not reappear when it finally settles.
    if (!entry) return false;
    Object.assign(entry, record, record.state === 'pending' ? {} : { settledAt: Date.now() });
    return true;
  } catch { return false; }
}
