import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import lockfile from "proper-lockfile";
import { resolvePageProfile, resolveProfileContexts, resolveTabTarget } from "../src/cdp.js";
import { contextMemoryFile, loadContextMemory, rememberProfileContexts, saveContextMemory } from "../src/context-memory.js";
import { createMappedStateReader } from "../src/inventory.js";
import { logContext, safeLine } from "../src/toollog.js";

const tab = (id, url) => ({ id, url, title: "New Tab" });
const profile = (name, tabs) => ({ name, tabs });
const inventory = (...profiles) => [{ id: "window", profiles }];
const page = (targetId, browserContextId, url) => ({ targetId, browserContextId, url, type: "page" });
const entry = (browserContextId, source = "exclusive_url") => ({ browserContextId, seenAt: "2026-11-05T00:00:00.000Z", source });
const blankState = inventory(profile("lima", [tab("blank", "about:blank")]));
const blankTargets = [page("blank-target", "lima-context", "about:blank")];
const mapped = (name, context, source = "exclusive_url") => ({ profile: name, browserContextId: context, mappingStatus: "mapped", mappingSource: source });

function temporaryFile(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "dia-context-memory-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return join(dir, "state", "contexts.json");
}

for (const url of ["about:blank", "about:blank#seed", "dia://newtab", "chrome://newtab/", ""]) {
  test(`a remembered live context maps a blank/new-tab profile (${JSON.stringify(url)})`, () => {
    const state = inventory(profile("lima", [tab("blank", url)]));
    const targets = [page("blank-target", "lima-context", url)];
    const rows = resolveProfileContexts(state, targets, new Map(), { lima: entry("lima-context") });
    assert.equal(rows[0].mappingStatus, "mapped");
    assert.equal(rows[0].mappingSource, "remembered");
    assert.equal(rows[0].browserContextId, "lima-context");
    const p = resolvePageProfile(rows, "lima");
    assert.equal(resolveTabTarget({ profile: p, targetInfos: targets, targetId: "blank-target" }).target.targetId, "blank-target");
    if (url) assert.equal(resolveTabTarget({ profile: p, targetInfos: targets, tabId: "blank" }).target.targetId, "blank-target");
  });
}

test("a remembered dead context, or one with only a non-page target, stays unresolved", () => {
  for (const targets of [blankTargets, [{ ...page("worker", "dead", "about:blank"), type: "service_worker" }]]) {
    const [row] = resolveProfileContexts(blankState, targets, new Map(), { lima: entry("dead") });
    assert.equal(row.browserContextId, null);
    assert.equal(row.mappingSource, null);
    assert.throws(() => resolvePageProfile([row], "lima"), /run dia_tab_create for this profile once to bind it/);
  }
});

for (const source of ["exclusive_url", "created_tab_binding"]) {
  test(`another profile's ${source} claim blocks memory, regardless of inventory order`, () => {
    const other = profile("Alpha", [tab("alpha", source === "exclusive_url" ? "https://alpha.test/" : "about:blank")]);
    const targets = [...blankTargets, page("alpha-target", "lima-context", other.tabs[0].url)];
    const bindings = source === "created_tab_binding" ? new Map([["alpha", { profileName: "Alpha", targetId: "alpha-target", browserContextId: "lima-context" }]]) : new Map();
    for (const profiles of [[blankState[0].profiles[0], other], [other, blankState[0].profiles[0]]]) {
      const rows = resolveProfileContexts(inventory(...profiles), targets, bindings, { lima: entry("lima-context") });
      assert.equal(rows.find(row => row.profile === "lima").browserContextId, null);
      assert.equal(rows.find(row => row.profile === "Alpha").mappingSource, source);
    }
  });

  test(`${source} for a different live context beats memory`, () => {
    const url = source === "exclusive_url" ? "https://lima.test/" : "about:blank";
    const targets = [...blankTargets, page("current", "current-context", url)];
    const bindings = source === "created_tab_binding" ? new Map([["blank", { profileName: "lima", targetId: "current", browserContextId: "current-context" }]]) : new Map();
    const [row] = resolveProfileContexts(inventory(profile("lima", [tab("blank", url)])), targets, bindings, { lima: entry("lima-context") });
    assert.equal(row.browserContextId, "current-context");
    assert.equal(row.mappingSource, source);
  });
}

test("two profiles remembering the same context both stay unresolved", () => {
  const other = profile("Alpha", [tab("alpha", "about:blank")]);
  for (const profiles of [[blankState[0].profiles[0], other], [other, blankState[0].profiles[0]]]) {
    const rows = resolveProfileContexts(inventory(...profiles), blankTargets, new Map(), { lima: entry("lima-context"), Alpha: entry("lima-context") });
    assert.deepEqual(rows.map(row => row.browserContextId), [null, null]);
  }
});

test("memory cannot resolve conflicting evidence or bindings", () => {
  const state = inventory(profile("lima", [tab("one", "https://one.test/"), tab("two", "https://two.test/")]));
  const targets = [page("one", "first", "https://one.test/"), page("two", "second", "https://two.test/")];
  const bindings = new Map([ ["one", { profileName: "lima", targetId: "one", browserContextId: "first" }], ["two", { profileName: "lima", targetId: "two", browserContextId: "second" }] ]);
  for (const bound of [new Map(), bindings]) {
    assert.equal(resolveProfileContexts(state, targets, bound, { lima: entry("first") })[0].browserContextId, null);
  }
});

test("conflicting live claims cannot be bypassed by a third profile's memory", () => {
  const state = inventory(...blankState[0].profiles, profile("One", [tab("one", "https://one.test/")]), profile("Two", [tab("two", "https://two.test/")]));
  const targets = [page("one", "shared", "https://one.test/"), page("two", "shared", "https://two.test/")];
  assert.deepEqual(resolveProfileContexts(state, targets, new Map(), { lima: entry("shared") }).map(row => row.browserContextId), [null, null, null]);
});

test("memory works for duplicate URLs and repeated windows of the same profile", () => {
  const state = [
    { id: "one", profiles: [profile("lima", [tab("shared", "https://shared.test/")]), profile("Alpha", [tab("alpha", "https://shared.test/")])] },
    { id: "two", profiles: [profile("lima", [tab("blank", "about:blank")])] }
  ];
  const targets = [...blankTargets, page("shared", "lima-context", "https://shared.test/")];
  const rows = resolveProfileContexts(state, targets, new Map(), { lima: entry("lima-context") });
  assert.deepEqual(rows.map(row => row.browserContextId), ["lima-context", null, "lima-context"]);
  assert.equal(resolvePageProfile(rows, "lima").tabCount, 2);
});

test("targets without a context use the existing default-context sentinel", () => {
  assert.equal(resolveProfileContexts(blankState, [page("blank-target", undefined, "about:blank")], new Map(), { lima: entry("default") })[0].browserContextId, "default");
});

test("store path honors overrides and the XDG/default state directories", () => {
  assert.equal(contextMemoryFile({ DIA_CONTEXT_MEMORY_FILE: "/custom/memory.json", XDG_STATE_HOME: "/state" }), "/custom/memory.json");
  assert.equal(contextMemoryFile({ XDG_STATE_HOME: "/state" }), "/state/pill-dia-mcp/contexts.json");
  assert.equal(contextMemoryFile({}), join(homedir(), ".local/state/pill-dia-mcp/contexts.json"));
});

test("store round-trip atomically replaces a complete JSON file", t => {
  const file = temporaryFile(t);
  const before = { Alpha: entry("alpha") };
  const after = { ...before, lima: entry("lima-context", "created_tab_binding") };
  assert.deepEqual(loadContextMemory(file), {});
  saveContextMemory(before, file);
  assert.deepEqual(loadContextMemory(file), before);
  const rename = fs.renameSync;
  let renames = 0;
  t.mock.method(fs, "renameSync", (temporary, destination) => {
    renames++;
    assert.equal(destination, file);
    assert.notEqual(temporary, file);
    assert.equal(dirname(temporary), dirname(file));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), before);
    assert.deepEqual(JSON.parse(fs.readFileSync(temporary, "utf8")), after);
    assert.equal(fs.statSync(temporary).mode & 0o777, 0o600);
    rename(temporary, destination);
  });
  saveContextMemory(after, file);
  assert.equal(renames, 1);
  assert.deepEqual(loadContextMemory(file), after);
  assert.equal(fs.statSync(dirname(file)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dirname(file)), ["contexts.json"]);
});

test("failed atomic replacement preserves the previous file and cleans up the temporary file", t => {
  const file = temporaryFile(t);
  const before = { lima: entry("old") };
  saveContextMemory(before, file);
  t.mock.method(fs, "renameSync", () => { throw new Error("rename failed"); });
  assert.throws(() => saveContextMemory({ lima: entry("new") }, file), /rename failed/);
  assert.deepEqual(loadContextMemory(file), before);
  assert.deepEqual(fs.readdirSync(dirname(file)), ["contexts.json"]);
});

test("missing, corrupt or invalid cache entries do not break mapping", t => {
  const file = temporaryFile(t);
  fs.mkdirSync(dirname(file), { recursive: true });
  for (const content of ["{broken", "null", "[]", "42", JSON.stringify({ bad: {}, wrongSource: entry("bad", "remembered") })]) {
    fs.writeFileSync(file, content);
    assert.deepEqual(loadContextMemory(file), {});
  }
  fs.writeFileSync(file, JSON.stringify({ lima: entry("lima-context"), bad: null }));
  assert.deepEqual(loadContextMemory(file), { lima: entry("lima-context") });
});

test("authoritative observations persist, remembered/unresolved ones do not refresh the cache", async t => {
  const file = temporaryFile(t);
  await rememberProfileContexts([mapped("Alpha", "alpha"), mapped("lima", "lima-context", "created_tab_binding")], file);
  const memory = loadContextMemory(file);
  assert.equal(memory.Alpha.source, "exclusive_url");
  assert.equal(memory.lima.source, "created_tab_binding");
  assert.ok(Number.isFinite(Date.parse(memory.lima.seenAt)));
  await rememberProfileContexts([mapped("lima", "wrong", "remembered"), { ...mapped("Alpha", "wrong"), mappingStatus: "unresolved" }], file);
  assert.deepEqual(loadContextMemory(file), memory);
  const rows = resolveProfileContexts(blankState, blankTargets, new Map(), loadContextMemory(file));
  assert.equal(rows[0].mappingSource, "remembered");
  await rememberProfileContexts([mapped("Other", "lima-context")], file);
  const reassigned = loadContextMemory(file);
  assert.equal(reassigned.lima, undefined);
  assert.equal(reassigned.Alpha.browserContextId, "alpha");
  assert.equal(reassigned.Other.browserContextId, "lima-context");
});

test("cache write failures do not turn a successful live mapping into a tool failure", async t => {
  const file = temporaryFile(t);
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, "not a directory");
  await assert.doesNotReject(() => rememberProfileContexts([mapped("lima", "lima-context")], join(file, "contexts.json")));
});

test("unreadable memory is empty and all persistence I/O failures are best effort", async t => {
  const file = temporaryFile(t);
  saveContextMemory({ lima: entry("old") }, file);
  t.mock.method(fs, "readFileSync", () => { throw Object.assign(Error("unreadable"), { code: "EACCES" }); });
  assert.deepEqual(loadContextMemory(file), {});
  t.mock.restoreAll();
  for (const operation of ["mkdirSync", "chmodSync", "writeFileSync", "renameSync"]) {
    t.mock.method(fs, operation, () => { throw Error("disk unavailable"); });
    await assert.doesNotReject(() => rememberProfileContexts([mapped("lima", "new")], file));
    t.mock.restoreAll();
    assert.equal(loadContextMemory(file).lima.browserContextId, "old");
    assert.deepEqual(fs.readdirSync(dirname(file)), ["contexts.json"]);
  }
});

function storeAt(file) {
  return { load: () => loadContextMemory(file), remember: profiles => rememberProfileContexts(profiles, file) };
}

function mappedReader(state, targets, memoryStore) {
  return createMappedStateReader({ inventory: async () => state, targets: async () => targets, bindings: new Map(), memoryStore });
}

for (const source of ["exclusive_url", "created_tab_binding"]) {
  test(`fresh inventory updates ${source} memory, and a new reader resolves only-blank tabs`, async t => {
    const file = temporaryFile(t);
    saveContextMemory({ lima: entry("old-context") }, file);
    const url = source === "exclusive_url" ? "https://lima.test/" : "about:blank";
    const bindings = source === "created_tab_binding" ? new Map([["native", { profileName: "lima", targetId: "current", browserContextId: "lima-context" }]]) : new Map();
    const reader = createMappedStateReader({
      inventory: async () => ({ inventory: inventory(profile("lima", [tab("native", url)])) }),
      targets: async () => [...blankTargets, page("current", "lima-context", url)],
      bindings, memoryStore: storeAt(file)
    });
    assert.equal((await reader.readMappedState()).profiles[0].mappingSource, source);
    const saved = loadContextMemory(file);
    assert.equal(saved.lima.browserContextId, "lima-context");
    assert.equal(saved.lima.source, source);
    const next = mappedReader({ inventory: blankState }, blankTargets, storeAt(file));
    const lines = [];
    const result = await logContext.run({ write: line => lines.push(safeLine(line)) }, () => next.tabTarget({ profileName: "lima", tabId: "blank" }));
    assert.equal(result.target.targetId, "blank-target");
    assert.equal(result.profile.mappingSource, "remembered");
    const summaries = lines.filter(line => line.name === "profile.lookup" && line.props?.entries !== undefined);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].kind, "perf"); assert.equal(summaries[0].ok, true);
    assert.deepEqual(summaries[0].props, { entries: 1, mapped: 1, unmapped: 0, remembered: 1,
      mappedProfiles: "lima", unmappedProfiles: "", rememberedProfiles: "lima" });
    assert.ok(lines.some(line => line.name === "profile.lookup" && line.props.hit === true), "tabTarget still reports a hit");
    assert.deepEqual(loadContextMemory(file), saved, "remembered reads do not refresh authoritative observations");
  });
}

test("store read/write exceptions cannot fail a live mapped-state lookup", async () => {
  for (const operation of ["load", "remember"]) {
    const memoryStore = { load: () => ({}), remember: () => {} };
    memoryStore[operation] = () => { throw Error("store unavailable"); };
    const reader = mappedReader({ inventory: inventory(profile("lima", [tab("native", "https://lima.test/")])) },
      [page("live", "lima-context", "https://lima.test/")], memoryStore);
    assert.equal((await reader.tabTarget({ profileName: "lima", tabId: "native" })).target.targetId, "live");
  }
});

test("stale inventory neither loads nor persists context memory", async () => {
  const calls = [];
  const memoryStore = { load: () => { calls.push("load"); return { lima: entry("lima-context") }; }, remember: () => calls.push("remember") };
  const reader = mappedReader({ inventory: blankState, inventoryStale: true }, blankTargets, memoryStore);
  await assert.rejects(reader.tabTarget({ profileName: "lima", targetId: "blank-target" }), /could not be mapped/);
  assert.deepEqual(calls, []);
});

test("remembered lookups log hit, miss and remembered outcomes through the existing allowlist", async () => {
  for (const outcome of ["hit", "miss", "remembered", "https://secret.test/?token=PRIVATE"]) {
    const line = safeLine({ component: "profiles", kind: "event", name: "profile.lookup", props: { outcome } });
    assert.equal(line.props?.outcome, outcome.includes("PRIVATE") ? undefined : outcome);
  }
  const lines = [];
  await logContext.run({ write: line => lines.push(safeLine(line)) }, async () => {
    const reader = mappedReader({ inventory: blankState }, blankTargets);
    await assert.rejects(reader.tabTarget({ profileName: "lima", targetId: "blank-target" }));
  });
  const summaries = lines.filter(line => line.name === "profile.lookup" && line.props?.entries !== undefined);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].kind, "perf"); assert.equal(summaries[0].ok, true);
  assert.deepEqual(summaries[0].props, { entries: 1, mapped: 0, unmapped: 1, remembered: 0,
    mappedProfiles: "", unmappedProfiles: "lima", rememberedProfiles: "" });
  const misses = lines.filter(line => line.name === "profile.lookup" && line.props?.hit === false);
  assert.equal(misses.length, 1); assert.equal(misses[0].kind, "error"); assert.equal(misses[0].ok, false);
});

function writer(t, file, observation) {
  const script = join(dirname(dirname(file)), "writer.mjs");
  fs.writeFileSync(script, `
import fs from 'node:fs';
import io from ${JSON.stringify(import.meta.resolve("graceful-fs"))};
import { rememberProfileContexts } from ${JSON.stringify(new URL("../src/context-memory.js", import.meta.url).href)};
const [file, observation] = process.argv.slice(2);
let blocked = false, read = false;
const mkdir = io.mkdir;
io.mkdir = (path, callback) => mkdir(path, (error, ...args) => {
  if (path === file + '.lock' && error?.code === 'EEXIST' && !blocked) {
    blocked = true; fs.writeSync(1, 'blocked\\n');
  }
  callback(error, ...args);
});
const readFile = fs.readFileSync;
fs.readFileSync = (path, ...args) => {
  const value = readFile(path, ...args);
  if (path === file && !read) {
    read = true; fs.writeSync(1, 'read\\n');
    fs.readSync(0, Buffer.alloc(1), 0, 1, null);
  }
  return value;
};
await rememberProfileContexts([JSON.parse(observation)], file);
`);
  const child = spawn(process.execPath, [script, file, JSON.stringify(observation)], { stdio: ["pipe", "pipe", "pipe"] });
  const messages = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", text => errors += text);
  const closed = once(child, "close");
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  return { next: async () => {
    const message = await messages.next();
    assert.equal(message.done, false, errors);
    return message.value;
  }, resume: () => child.stdin.write("1"), done: async () => {
    const [code, signal] = await closed;
    assert.equal(code, 0, errors || signal);
  } };
}

const concurrentWrites = [
  ["different profiles", mapped("lima", "lima-context"), mapped("Alpha", "alpha-context"), { lima: "lima-context", Alpha: "alpha-context" }],
  ["same profile reassigned", mapped("lima", "old-context"), mapped("lima", "lima-context", "created_tab_binding"), { lima: "lima-context" }],
  ["same context reassigned", mapped("lima", "shared-context"), mapped("Alpha", "shared-context", "created_tab_binding"), { Alpha: "shared-context" }]
];
for (const [name, first, second, expected] of concurrentWrites) {
  test(`concurrent writers serialize the full read/merge/save: ${name}`, { timeout: 10_000 }, async t => {
    const file = temporaryFile(t);
    saveContextMemory({}, file);
    const one = writer(t, file, first);
    assert.equal(await one.next(), "read");
    const two = writer(t, file, second);
    // The old store reaches its read before the first writer commits; the locked
    // store waits at acquisition instead. Either path is released without sleeps.
    const state = await two.next();
    assert.ok(["read", "blocked"].includes(state));
    one.resume(); await one.done();
    if (state === "blocked") assert.equal(await two.next(), "read");
    two.resume(); await two.done();
    const memory = loadContextMemory(file);
    assert.deepEqual(Object.fromEntries(Object.entries(memory).map(([name, entry]) => [name, entry.browserContextId])), expected);
    const names = [...new Set([first.profile, second.profile])];
    const rows = resolveProfileContexts(inventory(...names.map(name => profile(name, [tab(name, "about:blank")]))),
      Object.values(expected).map((context, i) => page(`live-${i}`, context, "about:blank")), new Map(), memory);
    assert.deepEqual(Object.fromEntries(rows.map(row => [row.profile, row.browserContextId])),
      Object.fromEntries(names.map(name => [name, expected[name] || null])));
    assert.equal(memory[second.profile].source, second.mappingSource);
    assert.deepEqual(fs.readdirSync(dirname(file)), ["contexts.json"]);
  });
}

test("held locks stop retrying after a bounded wait without changing the cache", { timeout: 5000 }, async t => {
  const file = temporaryFile(t);
  const before = { Alpha: entry("alpha-context") };
  saveContextMemory(before, file);
  const release = await lockfile.lock(file, { realpath: false });
  t.after(() => release().catch(() => {}));
  const start = performance.now();
  await assert.doesNotReject(() => rememberProfileContexts([mapped("lima", "lima-context")], file));
  assert.ok(performance.now() - start < 2000, "lock contention must not wait indefinitely");
  assert.deepEqual(loadContextMemory(file), before);
  assert.ok(fs.existsSync(`${file}.lock`), "a waiting writer must not remove the live owner's lock");
  await release();
  await rememberProfileContexts([mapped("lima", "lima-context")], file);
  assert.equal(loadContextMemory(file).lima.browserContextId, "lima-context");
});

test("an abandoned lock expires and does not permanently disable context memory", async t => {
  const file = temporaryFile(t);
  fs.mkdirSync(`${file}.lock`, { recursive: true });
  const old = new Date(Date.now() - 20_000);
  fs.utimesSync(`${file}.lock`, old, old);
  await rememberProfileContexts([mapped("lima", "lima-context")], file);
  assert.equal(loadContextMemory(file).lima.browserContextId, "lima-context");
  assert.equal(fs.existsSync(`${file}.lock`), false);
});

test("asynchronous persistence errors cannot fail an inventory lookup", async () => {
  const reader = mappedReader({ inventory: inventory(profile("lima", [tab("native", "https://lima.test/")])) },
    [page("live", "lima-context", "https://lima.test/")], { load: () => ({}), remember: async () => { throw Error("lock failed"); } });
  assert.equal((await reader.tabTarget({ profileName: "lima", tabId: "native" })).target.targetId, "live");
});
