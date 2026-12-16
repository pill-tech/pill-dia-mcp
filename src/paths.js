import { homedir } from 'node:os';
import { join } from 'node:path';

// All persistent state lives under one directory:
// $DIA_STATE_DIR, else $XDG_STATE_HOME/pill-dia-mcp, else ~/.local/state/pill-dia-mcp.
export function stateDir(env = process.env) {
  return env.DIA_STATE_DIR || join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'pill-dia-mcp');
}

// Structured tool logs default to <state>/logs. DIA_TOOL_LOG_DIR overrides it; "off" disables logging.
export function defaultLogDir(env = process.env) {
  return join(stateDir(env), 'logs');
}

// Profile names are user data, so logs record them only when the user opts in by listing them
// in DIA_LOG_PROFILES (comma-separated). Every other profile is logged as "other".
export function logProfileSet(env = process.env) {
  const names = String(env.DIA_LOG_PROFILES || '').split(',').map(name => name.trim())
    .filter(name => /^[\p{L}\p{N} _.-]{1,40}$/u.test(name) && name !== 'other' && name !== 'unresolved');
  return new Set(names.slice(0, 20));
}

const loggedProfiles = logProfileSet();
export const logProfileName = name => loggedProfiles.has(name) ? name : 'other';
export const isLoggedProfile = name => loggedProfiles.has(name);
