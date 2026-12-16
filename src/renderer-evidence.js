import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';

// Frame -> renderer evidence that outlives the trace that saw it. Chromium's
// browser-target trace has no frame table, so an idle or frozen renderer is
// tied to its frames only while it runs. A pairing stays valid while both
// halves are unchanged: the target keeps its URL hash and parent, and the PID
// keeps its ps start time. No URLs are stored.
export const EVIDENCE_FILE = 'renderer-evidence.state';
const MAX_ENTRIES = 1000;
// Every renderer lands in exactly one bucket, so retained memory is never dropped silently.
export const RENDERER_BUCKETS = ['window', 'shared', 'hidden_window', 'extension', 'worker_only', 'no_window_target', 'no_frame_evidence'];

export const urlHash = url => createHash('sha256').update(url || '').digest('hex');
const parentOf = target => target.parentId || target.parentFrameId || null;

export function readEvidence(file) {
  if (!file) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed?.entries) ? parsed.entries : [];
  } catch { return []; }
}

// A frozen window's baseline (captured with a trace right before the freeze)
// already pairs its targets with one renderer and that renderer's start time.
export function registryEvidence(registry = []) {
  return registry.filter(entry => !entry.pending).flatMap(entry => {
    const baseline = entry.frozen?.verification;
    if (!Array.isArray(baseline?.processes) || baseline.processes.length !== 1 || !Array.isArray(baseline.targets)) return [];
    const [process] = baseline.processes;
    return baseline.targets.filter(target => typeof target?.targetId === 'string' && typeof target.urlHash === 'string')
      .map(target => ({ targetId: target.targetId, urlHash: target.urlHash, parentId: target.parentId ?? null, pid: process.id, startTime: process.startTime }));
  });
}

// Entries whose target and process are both still the ones they were recorded with.
export function validEvidence(entries, { targets = [], starts = new Map() } = {}) {
  const byId = new Map(targets.filter(target => ['page', 'iframe'].includes(target.type)).map(target => [target.targetId, target]));
  const seen = new Set();
  return entries.filter(entry => {
    const target = byId.get(entry?.targetId);
    if (!target || seen.has(entry.targetId) || !Number.isSafeInteger(entry.pid) || !Number.isFinite(entry.startTime)) return false;
    if (starts.get(entry.pid) !== entry.startTime || urlHash(target.url) !== entry.urlHash || parentOf(target) !== (entry.parentId ?? null)) return false;
    seen.add(entry.targetId);
    return true;
  });
}

// Last writer wins: a lost merge only loses evidence, never claims a window.
export function writeEvidence(file, entries) {
  if (!file) return;
  const temporary = `${file}.${randomUUID()}.tmp`;
  const rows = entries.slice(0, MAX_ENTRIES).map(({ targetId, urlHash: hash, parentId, pid, startTime }) => ({ targetId, urlHash: hash, parentId: parentId ?? null, pid, startTime }));
  try { writeFileSync(temporary, JSON.stringify({ version: 1, entries: rows }), { mode: 0o600 }); renameSync(temporary, file); }
  finally { try { unlinkSync(temporary); } catch { /* Renamed. */ } }
}
