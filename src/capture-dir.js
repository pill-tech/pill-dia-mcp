import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// Screenshots of signed-in pages: one private folder per server process under
// os.tmpdir() (honors TMPDIR), 0700, files 0600, old captures pruned.
export const CAPTURE_PREFIX = 'pill-dia-';
export const CAPTURE_MAX_AGE_MS = Number(process.env.DIA_CAPTURE_MAX_AGE_MS) || 60 * 60 * 1000;
export const CAPTURE_MAX_FILES = 50;
let current = null;

export function captureDir() {
  if (current) return current;
  const base = tmpdir();
  pruneSiblings(base, Date.now());
  current = mkdtempSync(join(base, CAPTURE_PREFIX));
  chmodSync(current, 0o700);
  process.once('exit', () => { try { rmSync(current, { recursive: true, force: true }); } catch { /* Best effort. */ } });
  return current;
}

export async function writeCapture(image, format, { now = Date.now() } = {}) {
  const dir = captureDir();
  pruneCaptures(dir, now);
  const path = join(dir, `${randomUUID()}.${format}`);
  try {
    await writeFile(path, image, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    // Another server's pruneSiblings removes a folder idle for over an hour, and
    // macOS may clear the temp folder: recreate this server's own folder, private.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // lstat, not stat: a symlink planted at the path must not lend its target's
    // owner to the check, nor have chmod follow it.
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== process.getuid()) throw new Error('Capture folder is not a directory owned by this user');
    chmodSync(dir, 0o700);
    await writeFile(path, image, { mode: 0o600, flag: 'wx' });
  }
  return path;
}

export function pruneCaptures(dir, now = Date.now(), { maxAgeMs = CAPTURE_MAX_AGE_MS, maxFiles = CAPTURE_MAX_FILES } = {}) {
  let files;
  try {
    files = readdirSync(dir).map(name => { const path = join(dir, name); const stat = statSync(path); return { path, mtimeMs: stat.mtimeMs, file: stat.isFile() }; })
      .filter(entry => entry.file).sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch { return 0; }
  let removed = 0;
  files.forEach((entry, index) => {
    if (index >= maxFiles - 1 || now - entry.mtimeMs > maxAgeMs) {
      try { rmSync(entry.path, { force: true }); removed++; } catch { /* Best effort. */ }
    }
  });
  return removed;
}

// Folders left by servers that were killed before their exit handler ran.
function pruneSiblings(base, now) {
  let names = [];
  try { names = readdirSync(base).filter(name => name.startsWith(CAPTURE_PREFIX)); } catch { return; }
  for (const name of names) {
    const path = join(base, name);
    try {
      const stat = statSync(path);
      if (stat.isDirectory() && stat.uid === process.getuid() && now - stat.mtimeMs > CAPTURE_MAX_AGE_MS) rmSync(path, { recursive: true, force: true });
    } catch { /* Best effort. */ }
  }
}
