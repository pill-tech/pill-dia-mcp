import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyWindows, mainWindowId, readRegistry, registerWindow, sessionWindowFor, sweepAgentWindows, unregisterWindow } from "../src/windows.js";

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
