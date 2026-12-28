import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLOSED_WINDOW_TTL_MS, classifyWindows, closedWindowRecords, createClosedWindows, mainWindowId, readRegistry, recordClosedWindow, registerWindow, sessionWindowFor, sweepAgentWindows, unregisterWindow } from "../src/windows.js";
import { pruneBridgeState } from "../src/state-prune.js";

const dir = () => mkdtempSync(join(tmpdir(), "dia-windows-"));

test("register, read and unregister agent windows atomically", () => {
  const d = dir();
  registerWindow("W-1", { label: "probe", profileName: "lima", pid: 111, dir: d });
  registerWindow("W-2", { profileName: "Alpha", pid: 222, keepOpen: true, dir: d });
  const entries = readRegistry(d);
  assert.deepEqual(entries.map(entry => entry.windowId).sort(), ["W-1", "W-2"]);
  assert.equal(entries.find(entry => entry.windowId === "W-2").keepOpen, true);
  assert.ok(!readdirSync(d).some(name => name.endsWith(".tmp")));
  unregisterWindow("W-1", d);
  assert.deepEqual(readRegistry(d).map(entry => entry.windowId), ["W-2"]);
});

test("missing registry dir reads as empty", () => {
  assert.deepEqual(readRegistry(join(dir(), "absent")), []);
});

test("windows are classified by owner", () => {
  const registry = [
    { windowId: "mine", pid: 1, profileName: "lima" },
    { windowId: "theirs", pid: 2 },
    { windowId: "dead", pid: 3 }
  ];
  const windows = ["mine", "theirs", "dead", "user"].map(id => ({ id }));
  const owners = Object.fromEntries(classifyWindows(windows, registry, { pid: 1, alive: pid => pid !== 3 }).map(w => [w.id, w.owner]));
  assert.deepEqual(owners, { mine: "this_session", theirs: "other_agent", dead: "orphaned_agent", user: "user" });
});

test("main window is the first window no agent registered, even if an agent window is listed first", () => {
  const windows = [{ id: "agent" }, { id: "user-a" }, { id: "user-b" }];
  assert.equal(mainWindowId(windows, [{ windowId: "agent", pid: 1 }]), "user-a");
  assert.equal(mainWindowId([{ id: "agent" }], [{ windowId: "agent", pid: 1 }]), null);
});

test("session window reuse picks this session's newest live window for the profile", () => {
  const registry = [
    { windowId: "old", pid: 1, profileName: "lima", createdAt: "2026-11-06T10:00:00Z" },
    { windowId: "new", pid: 1, profileName: "lima", createdAt: "2026-11-06T11:00:00Z" },
    { windowId: "gone", pid: 1, profileName: "lima", createdAt: "2026-11-06T12:00:00Z" },
    { windowId: "other", pid: 2, profileName: "lima", createdAt: "2026-11-06T13:00:00Z" },
    { windowId: "alpha", pid: 1, profileName: "Alpha", createdAt: "2026-11-06T14:00:00Z" }
  ];
  const windows = ["old", "new", "other", "alpha"].map(id => ({ id }));
  assert.equal(sessionWindowFor("lima", windows, registry, 1).windowId, "new");
  assert.equal(sessionWindowFor("Charlie", windows, registry, 1), null);
});

test("sweep closes orphaned windows, keeps live and keepOpen ones, forgets vanished entries", async () => {
  const registry = [
    { windowId: "live", pid: 1 },
    { windowId: "orphan", pid: 2 },
    { windowId: "kept", pid: 3, keepOpen: true },
    { windowId: "vanished", pid: 4 },
    { windowId: "stuck", pid: 5 }
  ];
  const closed = [];
  const forgotten = [];
  const result = await sweepAgentWindows({
    windows: ["live", "orphan", "kept", "stuck", "user"].map(id => ({ id })),
    registry,
    alive: pid => pid === 1,
    close: async id => { if (id === "stuck") throw new Error("dialog"); closed.push(id); },
    unregister: id => forgotten.push(id)
  });
  assert.deepEqual(result, ["orphan"]);
  assert.deepEqual(closed, ["orphan"]);
  assert.deepEqual(forgotten.sort(), ["orphan", "vanished"]);
});

const listed = id => ({ id, profiles: [{ name: "Alpha", tabs: [] }] });
test("a window the bridge closed keeps its agent owner and is never the main window, only for its own state dir", () => {
  const d = dir(), entry = registerWindow("W-1", { label: "task", profileName: "Alpha", dir: d });
  recordClosedWindow(entry, { dir: d }); unregisterWindow("W-1", d);
  const inventory = [listed("W-1"), listed("user")];
  const [closed, user] = classifyWindows(inventory, readRegistry(d), { dir: d });
  assert.deepEqual([closed.owner, closed.closing, closed.label, user.owner, user.closing], ["this_session", true, "task", "user", undefined]);
  assert.equal(mainWindowId(inventory, readRegistry(d), { dir: d }), "user");
  assert.equal(mainWindowId([listed("W-1")], [], { closedWindows: closedWindowRecords({ dir: d }) }), null);
  for (const options of [undefined, { dir: dir() }]) assert.equal(classifyWindows(inventory, [], options)[0].owner, "user");
  assert.equal(statSync(join(d, "closed-W-1.state")).mode & 0o777, 0o600);
});

test("a closed-window record ends with its time, a new registration or the prune, and a broken one is ignored", async () => {
  const d = dir(), now = Date.now(), closed = at => closedWindowRecords({ dir: d, now: at });
  for (const id of ["old", "new", "again"]) recordClosedWindow({ windowId: id, pid: 1 }, { dir: d, closedAt: id === "old" ? now - CLOSED_WINDOW_TTL_MS : now });
  assert.deepEqual([...closed(now).keys()].sort(), ["again", "new"]); assert.equal(closed(now + CLOSED_WINDOW_TTL_MS).size, 0);
  registerWindow("again", { pid: 1, dir: d }); assert.deepEqual([...closed(now).keys()], ["new"]);
  writeFileSync(join(d, "closed-broken.state"), "{"); assert.deepEqual([...closed(now).keys()], ["new"]);
  await pruneBridgeState({ dir: d, inventory: [], registry: [], now });
  assert.deepEqual(readdirSync(d).filter(name => name.startsWith("closed-")).sort(), ["closed-broken.state", "closed-new.state"]);
  await pruneBridgeState({ dir: d, inventory: [], registry: [], now: now + CLOSED_WINDOW_TTL_MS + 1000 });
  assert.deepEqual(readdirSync(d).filter(name => name.startsWith("closed-")), []);
  assert.equal(closedWindowRecords({ dir: join(d, "absent") }).size, 0);
});

test("a bridge without a state dir keeps closed windows to itself", () => {
  let now = 1000; const own = createClosedWindows({ now: () => now }), other = createClosedWindows({ now: () => now });
  own.record({ windowId: "W-1", pid: 1 });
  assert.deepEqual([own.active().size, other.active().size], [1, 0]);
  now += CLOSED_WINDOW_TTL_MS; assert.equal(own.active().size, 0);
});
