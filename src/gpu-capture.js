import { execFile } from 'node:child_process';
import { isMainModule } from "./main-module.js";
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, readdirSync, unlinkSync, closeSync, rmSync, openSync, readSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { collectProcessAttribution, validateRendererIdentities, explainAttribution } from './process-attribution.js';
import { loadInventorySnapshot } from './inventory-snapshot.js';
import { WINDOW_STATE_DIR, readRegistry } from './windows.js';
import { acquireKernelGuard } from './window-sweep.js';
import { emit, getLogDir } from './toollog.js';
import { gpuCaptureProps } from './gpu-capture-props.js';
import { EVIDENCE_FILE } from './renderer-evidence.js';
import { captureSteps, abortSource } from './gpu-capture-steps.js';
const execute = promisify(execFile);
const numeric = value => Number.isFinite(value) && value >= 0;

export function cpuSeconds(text) {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text);
  return match && +match[4] < 60 && (!match[2] || +match[3] < 60)
    ? +(match[1] || 0) * 86400 + +(match[2] || 0) * 3600 + +match[3] * 60 + +match[4] : null;
}
export function parseCapturePs(text) {
  const rows = text.split('\n').flatMap(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(\d+(?:\.\d+)?)\s+([\d:.-]+)\s+(.+)$/.exec(line);
    return m ? [{ pid: +m[1], ppid: +m[2], startTime: Date.parse(m[3]), pcpu: +m[4], cpuTime: cpuSeconds(m[5]), command: m[6] }] : [];
  });
  const dia = rows.find(row => /^\/Applications\/Dia\.app\/Contents\/MacOS\/Dia(?:\s|$)/.test(row.command));
  const byPid = new Map(rows.map(row => [row.pid, row]));
  return rows.flatMap(row => {
    const visited = new Set(); let isDia = row === dia;
    for (let pid = row.ppid; pid && !visited.has(pid); pid = byPid.get(pid)?.ppid) {
      if (pid === dia?.pid) { isDia = true; break; } visited.add(pid);
    }
    const ws = /^(?:\S*\/)?WindowServer(?:\s|$)/.test(row.command);
    if (!isDia && !ws) return [];
    return [{ pid: row.pid, startTime: numeric(row.startTime) ? row.startTime : null, pcpu: row.pcpu, cpuTime: row.cpuTime,
      type: ws ? 'windowserver' : row === dia ? 'browser' : /(?:^|\s)--type=gpu-process(?:\s|$)/.test(row.command) ? 'gpu'
        : /(?:^|\s)--type=renderer(?:\s|$)/.test(row.command) ? 'renderer' : 'other' }];
  });
}
export function psCpuDeltas(before, after) {
  return after.map(row => {
    const prior = before.find(item => item.pid === row.pid && item.startTime !== null && item.startTime === row.startTime && item.type === row.type);
    return { ...row, cpuSecDelta: prior && numeric(prior.cpuTime) && numeric(row.cpuTime) && row.cpuTime >= prior.cpuTime ? row.cpuTime - prior.cpuTime : null };
  });
}

export function sampleFrames(text) {
  const threads = []; let frames = [];
  const flush = () => { if (frames.length) threads.push({ thread: threads.length, frames: frames.sort((a, b) => b.weight - a.weight).slice(0, 30) }); frames = []; };
  for (const line of text.split('\n')) {
    if (/Thread_\d+/.test(line)) flush();
    const match = /^[\s+|!:]*(\d+)\s+(.+?)\s+\(in ([^)]+)\)/.exec(line);
    if (!match) continue;
    const symbol = match[2].replace(/0x[0-9a-f]+/ig, '').replace(/[^A-Za-z0-9_:<>~.* ()-]/g, '').slice(0, 160);
    const module = match[3].split('/').at(-1).replace(/[^A-Za-z0-9_. -]/g, '').slice(0, 80);
    frames.push({ weight: +match[1], symbol, module });
  }
  flush(); return threads.slice(0, 30);
}
async function sampleProcess(pid, { signal, run, validatePid, measure = run => run() }) {
  if (!pid) return { status: 'unavailable', reason: 'pid_missing' };
  const dir = mkdtempSync(join(tmpdir(), 'dia-gpu-sample-')), file = join(dir, 'sample.txt');
  try {
    return await measure(async () => {
      if (!await validatePid(pid)) return { status: 'unavailable', reason: 'pid_identity_changed' };
      await run('/usr/bin/sample', [String(pid), '3', '-file', file], { timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, signal });
      const fd = openSync(file, 'r'); let text;
      try { const buffer = Buffer.alloc(2 * 1024 * 1024); text = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8'); }
      finally { closeSync(fd); }
      return { status: 'ok', threads: sampleFrames(text) };
    });
  } catch (error) {
    const first = String(error.stderr || '').trim().split('\n')[0];
    return { status: 'unavailable', stderrFirstLine: first.replace(/https?:\/\/\S+/g, '[url]').replace(/\/[^\s)]+/g, '[path]').slice(0, 200), reason: signal.aborted ? 'cdp_cancelled' :
      error.killed ? 'sample_timeout' : /task_for_pid|permission|not permitted|cannot sample/i.test(first) ? 'sample_permission_denied' : 'sample_failed' };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export async function captureGpu({ reason = 'manual', out = join(getLogDir(), 'captures'), dir = WINDOW_STATE_DIR, trigger = {}, signal,
  run = execute, attribute = collectProcessAttribution, snapshot = loadInventorySnapshot, registry = readRegistry,
  log = fields => emit('resources', 'resource.gpu_capture', fields), now = Date.now, budgetMs = 15000,
  samples = true, acquire = acquireKernelGuard } = {}) {
  reason = reason === 'auto' ? 'auto' : 'manual';
  const started = now(), controller = new AbortController(); let guard;
  const cleanupDeadline = performance.now() + Math.min(15000, budgetMs) - 200;
  const cancelled = Object.assign(new Error('GPU capture deadline'), { tag: 'cdp_cancelled' });
  const childSignal = controller.signal;
  const result = { reason, trigger, traceBytes: 0, perWindow: [], attribution: 'unavailable',
    topAttribution: { windowId: null, owner: 'unknown', host: null, share: null }, sample: { gpu: 'unavailable', renderer: 'unavailable' } };
  const step = captureSteps(result, { signal: childSignal });
  // Registered first so the in-flight steps are read before their promises reject.
  childSignal.addEventListener('abort', () => step.markAbort(abortSource(childSignal.reason)), { once: true });
  const abort = () => controller.abort(signal.reason);
  if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  // Reserve the last second for trace cleanup and persistence.
  const timer = setTimeout(() => controller.abort(cancelled), Math.max(1, Math.min(15000, budgetMs) - 1000));
  const optional = async (name, operation, fallback, options) => {
    try { return await step(name, operation, options); } catch { return fallback; }
  };
  const ps = async () => parseCapturePs((await run('/bin/ps', ['-Ao', 'pid,ppid,lstart,pcpu,time,command'], {
    timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' }, signal: childSignal })).stdout);
  try {
    await step('state', async () => {
      childSignal.throwIfAborted(); mkdirSync(dir, { recursive: true, mode: 0o700 });
      guard = await acquire(join(dir, 'gpu-capture.guard'), { signal: childSignal });
      if (guard === null) return;
      const stamp = join(dir, 'gpu-capture-last'); let last;
      try { last = JSON.parse(readFileSync(stamp, 'utf8')).at; } catch { /* No previous capture. */ }
      if (reason === 'auto' && numeric(last) && started - last < 60 * 60_000) { result.skipped = 'cooldown'; return; }
      writeFileSync(stamp, JSON.stringify({ at: started }), { mode: 0o600 });
    });
    if (guard === null || result.skipped) {
      if (guard !== null && guard !== undefined) closeSync(guard);
      return { ...result, skipped: result.skipped || 'capture_busy' };
    }
    result.psBefore = await optional('ps.before', ps, [], { retry: true });
    const stored = await optional('inventory', snapshot, null);
    result.inventoryAgeMs = stored ? Math.max(0, started - stored.readAt) : null;
    const entries = await optional('registry', () => registry(dir), []);
    const attribution = await attribute({ signal: childSignal, cleanupDeadline, inventory: stored?.inventory || [], registry: entries, diagnostics: step, salvageCapped: true,
      windowMap: true, evidenceFile: join(dir, EVIDENCE_FILE) });
    Object.assign(result, validateRendererIdentities(attribution, result.psBefore, []));
    result.psAfter = await optional('ps.after', ps, [], { retry: true }); result.processDeltas = psCpuDeltas(result.psBefore, result.psAfter);
    delete result.attributionReason;
    Object.assign(result, validateRendererIdentities(attribution, result.psBefore, result.psAfter));
    // Same rule as collectProcessAttribution's capFailed, on the final result: the
    // ps identity check can still drop the salvaged winner, and frames past the
    // cut may belong to the renderer doing the work.
    if (result.trace?.capped && !result.topAttribution.windowId) Object.assign(result, { attribution: 'unavailable', attributionReason: 'trace_byte_cap' });
    if (childSignal.aborted) result.attributionReason = 'cdp_cancelled';
    result.gpuCpuSecDelta = result.processDeltas.find(row => row.type === 'gpu')?.cpuSecDelta ?? null;
    result.windowServerCpuSecDelta = result.processDeltas.find(row => row.type === 'windowserver')?.cpuSecDelta ?? null;
    const gpu = result.psBefore.find(row => row.type === 'gpu')?.pid;
    const renderer = result.perRenderer?.filter(row => row.cpuSecDelta > 0).sort((a, b) => b.cpuSecDelta - a.cpuSecDelta)[0]?.pid;
    if (samples) {
      const validatePid = async pid => {
        const previous = result.psBefore.find(row => row.pid === pid), current = (await ps()).find(row => row.pid === pid);
        return previous && current && previous.startTime !== null && previous.startTime === current.startTime && previous.type === current.type;
      };
      const [gpuSample, rendererSample] = await Promise.all(['gpu', 'renderer'].map(type => sampleProcess(type === 'gpu' ? gpu : renderer,
        { signal: childSignal, run, validatePid, measure: operation => step(`sample.${type}`, operation, { optional: true }) })));
      result.stacks = { gpu: gpuSample, renderer: rendererSample };
      result.sample = { gpu: gpuSample.status, renderer: rendererSample.status };
    }
  } catch (error) {
    if (!result.failedStep) await optional('pid_window_map', () => { throw error; });
    result.attributionReason = childSignal.aborted ? 'cdp_cancelled' : 'capture_step_failed';
    result.partial = true;
  } finally {
    clearTimeout(timer); signal?.removeEventListener('abort', abort);
  }
  if (!result.topAttribution?.windowId) result.candidates = explainAttribution(result, result.psBefore || [], result.psAfter || []).candidates;
  result.durationMs = Math.max(0, now() - started);
  const name = `${new Date(started).toISOString().replaceAll(':', '-')}-${reason}.json`;
  try {
    await step('capture.file', () => {
      mkdirSync(out, { recursive: true, mode: 0o700 }); result.file = `captures/${name}`;
      writeFileSync(join(out, name), JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      const files = readdirSync(out).filter(file => /^[0-9TZ.-]+-(auto|manual)\.json$/.test(file)).sort().reverse();
      for (const file of files.slice(20)) unlinkSync(join(out, file));
    });
    writeFileSync(join(out, name), JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  } catch (error) {
    if (!result.failures.some(row => row.step === 'capture.file')) await optional('capture.file', () => { throw error; });
    delete result.file; result.partial = true; result.attributionReason = 'capture_file_failed';
  }
  const summary = gpuCaptureProps(result);
  try { log({ ok: !result.partial, durationMs: result.durationMs, props: summary }); return summary; }
  finally { if (guard !== undefined && guard !== null) closeSync(guard); }
}
if (isMainModule(import.meta.url, "gpu-capture")) {
  const args = process.argv.slice(2), outIndex = args.indexOf('--out');
  if (args.includes('--reason') && args[args.indexOf('--reason') + 1] !== 'manual') throw new Error('CLI reason must be manual');
  console.log(JSON.stringify(await captureGpu({ reason: 'manual', ...(outIndex >= 0 ? { out: args[outIndex + 1] } : {}) })));
}
