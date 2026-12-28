import { readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { pidAlive } from './session-owner.js';
import { CLOSED_WINDOW_TTL_MS } from './windows.js';

export const PRUNE_LIMIT = Number(process.env.DIA_STATE_PRUNE_LIMIT) || 100;
const GUARD_MIN_AGE_MS = 600_000;
const SESSION_MAX_AGE_MS = 86_400_000;
// Well past entryAlive's 30 s crash grace for a dead daemon's windows.
const SESSION_GRACE_MS = 120_000;
// Settled window creations are only listed (windowCreationRecords, at most 100).
const CREATION_MAX_AGE_MS = 86_400_000;
const CREATION_KEEP = 100;
const read = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
// identity is the record's owner proof, so a recycled PID cannot keep it.
const deadPid = (pid, identity) => !pidAlive(pid, identity);
const list = folder => { try { return readdirSync(folder); } catch { return []; } };

// One helper takes each guard's flock non-blocking and unlinks it while holding
// it, so a guard some process holds is never removed (window-sweep.js explains
// why guard inodes are otherwise permanent).
export function unlinkUnheldGuards(files, { signal } = {}) {
  if (!files.length) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    const helper = spawn('/usr/bin/perl', ['-MFcntl=:flock', '-e',
      'for my $f (@ARGV) { open(my $g, "+<", $f) or next; if (flock($g, LOCK_EX | LOCK_NB)) { print "$f\\0" if unlink $f; } close $g; }', ...files],
    { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const abort = () => { helper.kill(); reject(signal.reason); };
    const timer = setTimeout(() => { helper.kill(); reject(new Error('Guard prune helper timed out')); }, 5000);
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
    helper.stdout.on('data', chunk => { out += chunk; });
    helper.once('error', error => { cleanup(); reject(error); });
    helper.once('close', code => { cleanup(); code === 0 ? resolve(out.split('\0').filter(Boolean)) : reject(new Error('Guard prune helper failed')); });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

// Leader timer housekeeping for files no reader needs any more. Each kind is
// capped per tick so a backlog drains over a few ticks without slowing one.
export async function pruneBridgeState({ dir, inventory, registry, now = Date.now(), dead = deadPid,
  limit = PRUNE_LIMIT, assertLeader = () => {}, signal, unlinkGuards = unlinkUnheldGuards } = {}) {
  const pruned = { guards: 0, bridges: 0, sessions: 0, creations: 0 };
  const known = new Set([...registry.filter(entry => !entry.pending && entry.windowId).map(entry => entry.windowId),
    ...inventory.map(window => window.id)].map(id => String(id).replace(/[^A-Za-z0-9-]/g, '_')));
  const guards = list(dir).flatMap(name => {
    const id = /^lifecycle-([A-Za-z0-9_-]+)\.guard$/.exec(name)?.[1];
    if (!id || known.has(id)) return [];
    try { return now - statSync(join(dir, name)).mtimeMs >= GUARD_MIN_AGE_MS ? [join(dir, name)] : []; } catch { return []; }
  }).slice(0, limit);
  assertLeader();
  pruned.guards = (await unlinkGuards(guards, { signal })).length;
  // Telemetry only (bridge-activity.js); a live or reused pid keeps its file.
  for (const name of list(join(dir, 'bridges')).filter(name => /^[1-9]\d*\.json$/.test(name)).slice(0, limit * 4)) {
    if (pruned.bridges >= limit) break;
    const file = join(dir, 'bridges', name), entry = read(file);
    if (entry?.pid !== Number(name.slice(0, -5)) || !dead(entry.pid, { createdAt: entry.startedAt })) continue;
    assertLeader();
    if (read(file)?.startedAt !== entry.startedAt) continue;
    try { unlinkSync(file); pruned.bridges++; } catch {}
  }
  // A dead daemon's heartbeat keeps its windows alive for a short grace and
  // lets the next daemon report its lost sessions; neither lasts a day.
  for (const name of list(join(dir, 'sessions')).filter(name => /^[1-9]\d*\.json$/.test(name)).slice(0, limit * 4)) {
    if (pruned.sessions >= limit) break;
    const file = join(dir, 'sessions', name), state = read(file);
    if (state?.pid !== Number(name.slice(0, -5)) || !dead(state.pid, { createdAt: state.daemonStartedAt, ownerStartTime: state.ownerStartTime })) continue;
    const silentMs = Number.isFinite(state.heartbeatAt) ? now - state.heartbeatAt : -1;
    if (silentMs < SESSION_GRACE_MS || (!state.recoveredAt && silentMs < SESSION_MAX_AGE_MS)) continue;
    assertLeader();
    if (read(file)?.heartbeatAt !== state.heartbeatAt) continue;
    try { unlinkSync(file); pruned.sessions++; } catch {}
  }
  // History of closed or adopted creations, dated by when it settled. A live
  // creation is a pending-*.json record and is never touched here.
  const settledAt = file => { try { return statSync(file).mtimeMs; } catch { return null; } };
  const creations = list(dir).filter(name => /^creation-[A-Za-z0-9-]+\.state$/.test(name)).map(name => join(dir, name))
    .map(file => ({ file, at: settledAt(file) })).filter(row => row.at !== null).sort((a, b) => b.at - a.at);
  for (const { file, at } of creations.filter((row, index) => index >= CREATION_KEEP || now - row.at >= CREATION_MAX_AGE_MS).reverse().slice(0, limit)) {
    assertLeader();
    if (settledAt(file) !== at) continue;
    try { unlinkSync(file); pruned.creations++; } catch {}
  }
  // Closed-window records past their use. Readers already ignore them, so they are not counted.
  for (const name of list(dir).filter(name => /^closed-[A-Za-z0-9_-]+\.state$/.test(name)).slice(0, limit)) {
    const file = join(dir, name);
    if (Math.abs(now - (read(file)?.closedAt ?? settledAt(file))) < CLOSED_WINDOW_TTL_MS) continue;
    assertLeader();
    try { unlinkSync(file); } catch {}
  }
  return pruned;
}
