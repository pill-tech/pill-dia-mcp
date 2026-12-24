import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

// Screenshots of signed-in pages: one private folder per server process under
// captureBaseDir(), 0700, files 0600, old captures pruned.
export const CAPTURE_PREFIX = 'pill-dia-';
export const CAPTURE_MAX_AGE_MS = Number(process.env.DIA_CAPTURE_MAX_AGE_MS) || 60 * 60 * 1000;
export const CAPTURE_MAX_FILES = 50;
// In every capture folder. A name alone cannot tell one from a user's own folder
// beside it, such as pill-dia-backup, so pruning in DIA_CAPTURE_DIR needs this file too.
export const CAPTURE_MARKER = '.pill-dia-capture';
// What mkdtemp and writeCapture name things.
const CAPTURE_FOLDER = /^pill-dia-[A-Za-z0-9]{6}$/;
const CAPTURE_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpeg)$/i;
let current = null;
let currentBase = null;

// `owned` lists the folders on the way to `base` that are this server's to create
// and make private, outermost first. A shared temp folder is not. `chosen` is set
// when the user named the folder, which may then be one they share.
function captureBase(env, platform) {
  const explicit = env.DIA_CAPTURE_DIR?.trim();
  if (explicit) {
    const base = resolve(explicit === '~' || explicit.startsWith('~/') ? join(homedir(), explicit.slice(1)) : explicit);
    return { base, owned: [base], chosen: true };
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

// By device and inode, so another spelling of a path (a trailing slash, a symlinked
// parent, other letter case on macOS) still matches.
function sameFolder(a, b) {
  try {
    const left = statSync(a), right = statSync(b);
    return left.dev === right.dev && left.ino === right.ino;
  } catch { return false; }
}

// lstat, not stat: a symlink planted at the path must not lend its target's owner
// to the check, nor have a later chmod, write or prune follow it.
function ownFolder(dir) {
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== process.getuid()) throw new Error(`Capture folder is not a directory owned by this user: ${dir}`);
  return st;
}

// Creates `dir` if absent and makes it 0700.
function ensurePrivateDir(dir, { chosen = false } = {}) {
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  // Not recursive: that would accept a symlink to a folder, or fail unclearly on a dangling one.
  try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error?.code !== 'EEXIST') throw error; }
  const { mode } = ownFolder(dir);
  if (chosen) {
    // Sticky or world-writable: others use it too, so it is not ours to make private.
    if (mode & 0o1002) throw new Error(`DIA_CAPTURE_DIR is a shared folder; choose a private one: ${dir}`);
    // It may be the home or cache folder itself; their modes are the user's.
    if (sameFolder(dir, homedir()) || sameFolder(dir, join(homedir(), 'Library', 'Caches'))) return;
  }
  chmodSync(dir, 0o700);
}

function ensureBaseDir({ owned, chosen }) {
  for (const dir of owned) ensurePrivateDir(dir, { chosen });
}

// 'wx' never follows or truncates what is already at the path.
function markCaptureFolder(dir) {
  try { writeFileSync(join(dir, CAPTURE_MARKER), '', { mode: 0o600, flag: 'wx' }); } catch (error) { if (error?.code !== 'EEXIST') throw error; }
}

function isMarked(dir) {
  try {
    const st = lstatSync(join(dir, CAPTURE_MARKER));
    return st.isFile() && st.uid === process.getuid();
  } catch { return false; }
}

export function captureDir() {
  if (current) return current;
  const found = captureBase(process.env, process.platform), { base } = found;
  ensureBaseDir(found);
  currentBase = found;
  const now = Date.now();
  // Versions up to 0.1.12 wrote no marker. Only a folder the user chose is likely
  // to hold their own look-alikes, so only there must a folder have one.
  pruneSiblings(base, now, { unmarked: !found.chosen });
  // Versions up to 0.1.11 kept captures under TMPDIR on macOS too.
  if (process.platform === 'darwin' && !sameFolder(tmpdir(), base)) pruneSiblings(tmpdir(), now, { unmarked: true });
  current = mkdtempSync(join(base, CAPTURE_PREFIX));
  chmodSync(current, 0o700);
  process.once('exit', () => { try { rmSync(current, { recursive: true, force: true }); } catch { /* Best effort. */ } });
  markCaptureFolder(current);
  return current;
}

export async function writeCapture(image, format, { now = Date.now() } = {}) {
  const dir = captureDir();
  const path = join(dir, `${randomUUID()}.${format}`);
  try {
    // Before pruning or writing: neither may go through a symlink put here since.
    for (const folder of [...currentBase.owned, dir]) ownFolder(folder);
    markCaptureFolder(dir); // a temp cleaner may have taken it from a long-lived server
    pruneCaptures(dir, now);
    await writeFile(path, image, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    // Another server's pruneSiblings removes a folder idle for over an hour, and
    // macOS may clear the temp or cache folder: recreate them, private.
    ensureBaseDir(currentBase);
    ensurePrivateDir(dir);
    markCaptureFolder(dir);
    await writeFile(path, image, { mode: 0o600, flag: 'wx' });
  }
  return path;
}

export function pruneCaptures(dir, now = Date.now(), { maxAgeMs = CAPTURE_MAX_AGE_MS, maxFiles = CAPTURE_MAX_FILES } = {}) {
  let files;
  try {
    files = readdirSync(dir).filter(name => name !== CAPTURE_MARKER).map(name => { const path = join(dir, name); const stat = lstatSync(path); return { path, mtimeMs: stat.mtimeMs, file: stat.isFile() }; })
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

// Folders left by servers that were killed before their exit handler ran. Only
// captures are deleted, and a folder holding anything else stays, marker included.
function pruneSiblings(base, now, { unmarked = false } = {}) {
  let names = [];
  try { names = readdirSync(base).filter(name => CAPTURE_FOLDER.test(name)); } catch { return; }
  for (const name of names) {
    const path = join(base, name);
    try {
      if (now - ownFolder(path).mtimeMs <= CAPTURE_MAX_AGE_MS || !(unmarked || isMarked(path))) continue;
      for (const file of readdirSync(path)) {
        if (CAPTURE_FILE.test(file) && lstatSync(join(path, file)).isFile()) rmSync(join(path, file), { force: true });
      }
      if (readdirSync(path).every(name => name === CAPTURE_MARKER)) rmSync(join(path, CAPTURE_MARKER), { force: true });
      rmdirSync(path);
    } catch { /* Best effort. */ }
  }
}
