import { createConnection } from 'node:net';
import { cdpFailure, cdpErrorTag } from './cdp-metadata.js';
import { readScriptActivity } from './osascript-inflight.js';
import { screenLocked } from './screen-lock.js';

export function probeCdpPort(endpoint) {
  return new Promise(resolve => {
    let socket, timer;
    const done = value => { clearTimeout(timer); socket?.destroy(); resolve(value); };
    try {
      const url = new URL(endpoint);
      socket = createConnection({ host: url.hostname, port: Number(url.port) || (['https:', 'wss:'].includes(url.protocol) ? 443 : 80) });
      timer = setTimeout(() => done(null), 300);
      socket.once('connect', () => done(true));
      socket.once('error', error => done(['ECONNREFUSED', 'ECONNRESET'].includes(error.code) ? false : null));
    } catch { done(null); }
  });
}

export async function diagnoseCdpFailure(error, step, endpoint, timeoutMs, { probe = probeCdpPort, activity = readScriptActivity, locked = screenLocked, classify = true, cancelled = false } = {}) {
  if (error?.cdpStep) return error;
  error.cdpStep = step;
  error.cdpFailure = cdpFailure(error, { cancelled });
  if (error.cdpFailure === 'timeout') {
    error.timeoutMs = timeoutMs;
    // Snapshot concurrent native work at the failure, before awaiting the port probe.
    try { Object.assign(error, activity()); } catch { error.appleScriptInFlightMachine = null; error.appleScriptStallActive = null; }
    try { error.screenLocked = locked(); } catch { error.screenLocked = null; }
    try { error.portListening = await probe(endpoint); } catch { error.portListening = null; }
  }
  if (classify) applyCdpDiagnosis(error, timeoutMs);
  return error;
}

export function applyCdpDiagnosis(error, timeoutMs = error.timeoutMs) {
  if (!['frozen_wake_failed', 'evaluate_pending', 'renderer_unresponsive', 'tab_not_found', 'cdp_unreachable'].includes(error.tag)) {
    const tag = cdpErrorTag(error);
    if (tag) error.tag = tag;
    if (error.tag === 'cdp_timeout') error.message += `; Dia is running but busy (CDP did not answer in ${timeoutMs}ms); wait and retry, do not restart Dia.`;
  }
  return error;
}
