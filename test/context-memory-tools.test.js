import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBridge } from "../src/server.js";
import { loadContextMemory, rememberProfileContexts } from "../src/context-memory.js";

function fixture(memoryStore) {
  const handlers = new Map();
  let url = "about:blank", seed;
  const calls = [];
  const context = "lima-context";
  const native = () => [{ id: "window", profiles: [{ name: "lima", index: 1, tabs: [{ id: "blank", url }] }] }];
  const target = () => ({ type: "page", targetId: "target", browserContextId: context, url });
  createBridge({ memoryStore, logger: () => {}, creationLog: () => {},
    server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    readInventory: async () => ({ inventory: seed ? [{ id: "agent", profiles: [{ name: "lima", index: 1, tabs: [{ id: "seed", url: seed }] }] }, ...native()] : native() }),
    windows: { readRegistry: () => [], resolvePendingWindows: async () => ({ registry: [], targets: [] }),
      sweepAgentWindows: async () => [], registerWindow: () => {}, registerPendingWindow: () => ({}), unregisterPendingWindow: () => {} },
    tabs: { tabBindings: new Map() },
    dia: { frontmostApp: async () => null, getDiaActiveProfile: async () => ({ profile: "lima" }),
      createDiaTab: async (_name, nextUrl) => { url = nextUrl; return { tabId: "blank" }; } },
    cdp: { getBrowserTargets: async () => [target()], getVersion: async () => ({}), getBrowserContexts: async () => [],
      createWindowTarget: async nextUrl => { seed = nextUrl; return { targetId: "seed-target" }; },
      closeTarget: async targetId => { calls.push(["close", targetId]); return { success: true }; },
      navigateTarget: async (page, nextUrl) => { calls.push(["navigate", page.targetId]); url = nextUrl; return {}; },
      evaluateTarget: async page => { calls.push(["evaluate", page.targetId]); return { result: { value: "ok" } }; },
      callTarget: async (page, method) => { calls.push(["cdp", page.targetId]); return method === "Page.getNavigationHistory" ? { currentIndex: 0, entries: [{ id: 1, url }] } : {}; },
      screenshotTarget: async page => { calls.push(["screenshot", page.targetId]); return ""; },
      uploadFilesTarget: async page => { calls.push(["upload", page.targetId]); return {}; },
      activateTarget: async targetId => { calls.push(["activate", targetId]); return {}; } }
  });
  return { calls, url: nextUrl => url = nextUrl, run: async (name, args = {}) => {
    const result = await handlers.get(name)(args);
    assert.equal(result.isError, undefined, result.content[0].text);
    return JSON.parse(result.content[0].text);
  } };
}

function store(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "dia-memory-tools-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "state", "contexts.json");
  return { load: () => loadContextMemory(file), remember: profiles => rememberProfileContexts(profiles, file) };
}

for (const tool of ["dia_navigate", "dia_evaluate", "dia_page_state", "dia_cdp", "dia_screenshot", "dia_upload", "dia_tab_activate", "dia_tab_close"]) {
  test(`${tool} reaches a remembered blank target from a fresh bridge`, async t => {
    const memoryStore = store(t);
    const first = fixture(memoryStore); first.url("https://lima.test/");
    await first.run("dia_profiles");
    const next = fixture(memoryStore);
    const result = await next.run(tool, { profileName: "lima", tabId: "blank", targetId: "target", url: "https://next.test/", expression: "1", method: "Page.enable", format: "png", selector: "input", paths: [join(tmpdir(), "fake-upload.txt")] });
    if (tool === "dia_screenshot") t.after(() => fs.rmSync(result.path, { force: true }));
    assert.equal(next.calls.length, 1);
    assert.equal(next.calls[0][1], "target");
  });
}

for (const [tool, args] of [
  ["dia_tab_create", { target: "main", windowId: "window" }],
  ["dia_tab_create", { target: "agent" }],
  ["dia_window_create", {}]
]) {
  test(`${tool} ${args.target || "window"} remembers its creation binding before any mapped read`, async t => {
    const memoryStore = store(t);
    const first = fixture(memoryStore);
    await first.run(tool, { profileName: "lima", url: "about:blank", ...args });
    assert.equal(memoryStore.load().lima.source, "created_tab_binding");
    const next = fixture(memoryStore);
    await next.run("dia_navigate", { profileName: "lima", tabId: "blank", url: "https://next.test/" });
    assert.equal(next.calls[0][1], "target");
  });
}

for (const remember of [() => { throw Error("store unavailable"); }, async () => { throw Error("store unavailable"); }]) {
test(`a ${remember.constructor.name} store failure cannot turn successful tab creation into an error`, async () => {
  const first = fixture({ load: () => ({}), remember });
  const result = await first.run("dia_tab_create", { profileName: "lima", url: "about:blank", target: "main", windowId: "window" });
  assert.equal(result.targetId, "target");
  // The trailing cdp call is the navigation guard's baseline history read.
  assert.deepEqual(first.calls, [["navigate", "target"], ["cdp", "target"]]);
});
}
