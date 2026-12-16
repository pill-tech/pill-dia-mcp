import fs from "node:fs";
import { stateDir } from "./paths.js";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import lockfile from "proper-lockfile";

const SOURCES = new Set(["created_tab_binding", "exclusive_url"]);

export function contextMemoryFile(env = process.env) {
  return env.DIA_CONTEXT_MEMORY_FILE || join(stateDir(env), "contexts.json");
}

export function loadContextMemory(file = contextMemoryFile()) {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([, entry]) =>
      entry && typeof entry.browserContextId === "string" && entry.browserContextId &&
      typeof entry.seenAt === "string" && SOURCES.has(entry.source)
    ));
  } catch {
    // A missing, corrupt or unreadable cache must not break live URL/binding mapping.
    return {};
  }
}

export function saveContextMemory(memory, file = contextMemoryFile()) {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  fs.chmodSync(dirname(file), 0o700);
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(memory, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

export async function rememberProfileContexts(profiles, file = contextMemoryFile()) {
  const mapped = profiles.filter(profile => profile.mappingStatus === "mapped" &&
    typeof profile.browserContextId === "string" && profile.browserContextId && SOURCES.has(profile.mappingSource));
  if (!mapped.length) return;
  let release;
  try {
    fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    fs.chmodSync(dirname(file), 0o700);
    // Serialize the entire merge across MCP processes, not just the final rename.
    // A crashed writer's lock expires; ordinary contention gets at most 500ms.
    release = await lockfile.lock(file, { realpath: false,
      retries: { retries: 20, minTimeout: 25, maxTimeout: 25, factor: 1, randomize: false },
      onCompromised: () => {} });
    const memory = loadContextMemory(file);
    const seenAt = new Date().toISOString();
    for (const profile of mapped) {
      // An authoritative reassignment also invalidates a previous profile's claim.
      for (const [name, entry] of Object.entries(memory)) {
        if (name !== profile.profile && entry.browserContextId === profile.browserContextId) delete memory[name];
      }
      Object.defineProperty(memory, profile.profile, {
        value: { browserContextId: profile.browserContextId, seenAt, source: profile.mappingSource },
        enumerable: true, configurable: true, writable: true
      });
    }
    saveContextMemory(memory, file);
  } catch { /* Persistence must never turn successful tab creation into a retry. */ }
  finally {
    try { await release?.(); } catch { /* Lock cleanup is also best effort. */ }
  }
}
