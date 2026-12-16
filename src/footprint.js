import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
// ps RSS leaves out compressed pages, so under memory pressure Dia's RSS reads
// ~3x below the phys_footprint that Mac Guard and Activity Monitor report. Node
// cannot call proc_pid_rusage itself; this read-only ctypes call can (~0.2 s).
const SCRIPT = `import ctypes, json, sys
lib = ctypes.CDLL('/usr/lib/libproc.dylib')
class RU(ctypes.Structure):
    _fields_ = [('uuid', ctypes.c_uint8 * 16)] + [(name, ctypes.c_uint64) for name in ('user_time', 'system_time', 'pkg_idle_wkups', 'interrupt_wkups', 'pageins', 'wired_size', 'resident_size', 'phys_footprint')] + [('rest', ctypes.c_uint64 * 40)]
out = {}
for arg in sys.argv[1:]:
    ru = RU()
    if lib.proc_pid_rusage(int(arg), 4, ctypes.byref(ru)) == 0: out[arg] = ru.phys_footprint // 1024
print(json.dumps(out))`;
export const FOOTPRINT_ERRORS = ['timeout', 'error'];

// Map of pid -> phys_footprint KiB. Gone or denied pids are simply absent.
export async function readFootprints(pids, { signal, run = execute, timeoutMs = 2000 } = {}) {
  const list = [...new Set(pids)].filter(pid => Number.isSafeInteger(pid) && pid > 0).slice(0, 4096);
  if (!list.length) return new Map();
  const { stdout } = await run('/usr/bin/python3', ['-I', '-c', SCRIPT, ...list.map(String)], {
    signal, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } });
  const parsed = JSON.parse(stdout);
  const wanted = new Set(list);
  return new Map(Object.entries(parsed && typeof parsed === 'object' ? parsed : {}).flatMap(([pid, kib]) =>
    wanted.has(Number(pid)) && Number.isSafeInteger(kib) && kib >= 0 ? [[Number(pid), kib]] : []));
}

export const footprintError = error => error?.killed || error?.code === 'ETIMEDOUT' || error?.signal === 'SIGKILL' ? 'timeout' : 'error';
