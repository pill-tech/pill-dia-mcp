import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

// Screenshots of signed-in pages: one private folder per server process under
// captureBaseDir(), 0700, files 0600, old captures pruned.
export const CAPTURE_PREFIX = 'pill-dia-';
export const CAPTURE_MAX_AGE_MS = Number(process.env.DIA_CAPTURE_MAX_AGE_MS) || 60 * 60 * 1000;
export const CAPTURE_MAX_FILES = 50;
let current = null;
let currentOwned = [];

// `owned` lists the folders on the way to `base` that are this server's to create
// and make private, outermost first. A shared temp folder is not.
function captureBase(env, platform) {
  const explicit = env.DIA_CAPTURE_DIR?.trim();
  if (explicit) {
    const base = resolve(explicit === '~' || explicit.startsWith('~/') ? join(homedir(), explicit.slice(1)) : explicit);
    return { base, owned: [base] };
  }
  if (platform === 'darwin') {
    // Ahead of TMPDIR, which macOS always sets and a host may point inside its
    // own private data, where the client asking for the screenshot cannot read.
    const root = join(homedir(), 'Library', 'Caches', 'pill-dia-mcp'), base = join(root, 'captures');
    return { base, owned: [root, base] };
  }
  return { base: tmpdir(), owned: [] };
}

export function captureBaseDir(env = process.env, platform = process.platform) {
  return captureBase(env, platform).base;
}

// Creates `dir` if absent and makes it 0700. lstat, not stat: a symlink planted at
// the path must not lend its target's owner to the check, nor have chmod follow it.
function ensurePrivateDir(dir) {
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  // Not recursive: that would accept a symlink to a folder, or fail unclearly on a dangling one.
  try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error?.code !== 'EEXIST') throw error; }
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== process.getuid()) throw new Error(`Capture folder is not a directory owned by this user: ${dir}`);
  // DIA_CAPTURE_DIR may name the home or cache folder itself; their modes are the user's.
  if (dir !== homedir() && dir !== join(homedir(), 'Library', 'Caches')) chmodSync(dir, 0o700);
}

function ensureBaseDir(owned) {
  for (const dir of owned) ensurePrivateDir(dir);
}

export function captureDir() {
  if (current) return current;
  const { base, owned } = captureBase(process.env, process.platform);
  ensureBaseDir(owned);
  currentOwned = owned;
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
    // macOS may clear the temp or cache folder: recreate them, private.
    ensureBaseDir(currentOwned);
    ensurePrivateDir(dir);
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
      const stat = lstatSync(path); // Never through a planted symlink.
      if (stat.isDirectory() && stat.uid === process.getuid() && now - stat.mtimeMs > CAPTURE_MAX_AGE_MS) rmSync(path, { recursive: true, force: true });
    } catch { /* Best effort. */ }
  }
}
