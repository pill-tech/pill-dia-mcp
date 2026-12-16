export const CDP_STEPS = new Set(['version_fetch', 'ws_open', 'target_list', 'command']);
export const CDP_FAILURES = new Set(['cancelled', 'timeout', 'refused', 'reset', 'closed_before_open', 'no_ws_url', 'other']);
export const CDP_UNREACHABLE = /fetch failed|ECONNREFUSED|ECONNRESET|CDP.*unreachable|Unable to open|Timed out opening|WebSocket|socket closed|socket not open/i;

export function cdpFailure(error, { cancelled = false } = {}) {
  if (cancelled || error?.cdpFailure === 'cancelled') return 'cancelled';
  const text = [error?.message, error?.code, error?.cause?.message, error?.cause?.code].join(' ');
  if (/ECONNREFUSED/i.test(text)) return 'refused';
  if (/ECONNRESET|EPIPE/i.test(text)) return 'reset';
  if (/timed out|timeout|deadline|ETIMEDOUT/i.test(text) || ['TimeoutError', 'AbortError'].includes(error?.name)) return 'timeout';
  if (/socket closed before open/i.test(text)) return 'closed_before_open';
  if (/has no WebSocket debugger URL|did not provide a browser WebSocket URL/i.test(text)) return 'no_ws_url';
  return 'other';
}

export function cdpErrorTag(error) {
  if (!CDP_STEPS.has(error?.cdpStep) || (error.cdpStep === 'command' && error.cdpFailure === 'other')) return null;
  if (error.cdpFailure === 'cancelled') return 'cdp_cancelled';
  return error.cdpFailure === 'timeout' && error.portListening === true ? 'cdp_timeout' : 'cdp_unreachable';
}
