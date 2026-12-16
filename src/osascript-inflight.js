import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { contextMemoryFile } from './context-memory.js';
import { pidAlive } from './windows.js';

export const scriptMarkerDir = (env = process.env) => join(dirname(contextMemoryFile(env)), 'osascript-inflight');

export function readScriptActivity({ dir = scriptMarkerDir(), at = Date.now(), alive = pidAlive } = {}) {
  let count = 0, stalled = false;
  try {
    for (const name of fs.readdirSync(dir)) {
      const match = /^([1-9]\d*)-([1-9]\d*)$/.exec(name);
      if (!match) continue;
      const file = join(dir, name);
      try {
        const age = at - fs.statSync(file).mtimeMs;
        if (!alive(Number(match[1])) || age > 60_000) fs.unlinkSync(file);
        else { count++; if (age > 5000) stalled = true; }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return { appleScriptInFlightMachine: count, appleScriptStallActive: stalled };
  } catch (error) {
    return error.code === 'ENOENT' ? { appleScriptInFlightMachine: 0, appleScriptStallActive: false }
      : { appleScriptInFlightMachine: null, appleScriptStallActive: null };
  }
}

export function createScriptTracker({ dir = scriptMarkerDir(), pid = process.pid, now = Date.now, alive = pidAlive } = {}) {
  let active = 0, sequence = 0;
  const remove = file => { try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; } };
  return {
    start() {
      const at = now();
      const props = { dispatchedAt: new Date(at).toISOString(), inFlightProcess: ++active, inFlightMachine: null };
      let marker, finished = false;
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const candidate = join(dir, `${pid}-${++sequence}`);
        fs.writeFileSync(candidate, '', { flag: 'wx', mode: 0o600 });
        marker = candidate;
        fs.utimesSync(marker, at / 1000, at / 1000);
        props.inFlightMachine = readScriptActivity({ dir, at, alive }).appleScriptInFlightMachine;
      } catch { /* Diagnostics must never change AppleScript success or failure. */ }
      return { props, finish() {
        if (finished) return;
        finished = true; active--;
        try { if (marker) remove(marker); } catch { /* Dead-pid / 60s pruning covers abandoned markers. */ }
      } };
    }
  };
}

export const scriptTracker = createScriptTracker();
