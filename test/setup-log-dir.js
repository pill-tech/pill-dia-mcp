import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The runner and its children share one directory, including shell launcher helpers.
if (!process.env.DIA_TOOL_LOG_DIR) {
  try { process.env.DIA_TOOL_LOG_DIR = mkdtempSync(join(tmpdir(), 'dia-suite-log-')); }
  catch { /* Test children still have the logger's NODE_TEST_CONTEXT guard. */ }
}
if (!process.env.DIA_AGENT_WINDOW_DIR) process.env.DIA_AGENT_WINDOW_DIR = mkdtempSync(join(tmpdir(), 'dia-suite-windows-'));
if (!process.env.XDG_STATE_HOME) process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), 'dia-suite-state-'));
// Screenshots would otherwise go to the real ~/Library/Caches on macOS. The process
// that made the folder, the runner, removes it; test children inherit the path.
if (!process.env.DIA_CAPTURE_DIR?.trim()) {
  const captures = process.env.DIA_CAPTURE_DIR = mkdtempSync(join(tmpdir(), 'dia-suite-captures-'));
  process.once('exit', () => { try { rmSync(captures, { recursive: true, force: true }); } catch { /* Best effort. */ } });
}
// Synthetic fixture profile names are logged verbatim; real installs log every profile as "other" unless opted in.
if (process.env.DIA_LOG_PROFILES === undefined) process.env.DIA_LOG_PROFILES = 'Alpha,Bravo,Charlie,Kilo,lima';
// Tests stand in for osascript; read-only calls must not look for a real Dia process.
if (process.env.DIA_ASSUME_RUNNING === undefined) process.env.DIA_ASSUME_RUNNING = '1';
// Tests name logical owners themselves; one inherited from the shell running them
// would make every plain test window another conversation's.
delete process.env.DIA_OWNER_ID;
delete process.env.PILL_THREAD_ID;
