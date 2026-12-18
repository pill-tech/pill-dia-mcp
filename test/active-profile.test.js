import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { getDiaActiveProfile } from "../src/dia.js";
import { createBridge } from "../src/server.js";

const active = (profile = "Alpha", tabId = "tab") => ({ windowId: "main", profile, tabId });
const readError = () => new Error("Unable to read active profile through Dia scripting: null active tab");

function fixture({ activeProfile = "Alpha", activeTabId = "tab", before = active(), after = active(), agentFirst = false,
  inventoryStale = false, agentOnly = false, toolTimeoutMs, onActiveRead = () => {} } = {}) {
  const handlers = new Map();
  const calls = { active: [], created: [], navigated: [], closed: [] };
  const main = { id: "main", activeProfile, activeTabId, profiles: [{ name: "Alpha", index: 1, tabs: [] }] };
  const inventory = agentOnly ? [{ ...main, id: "agent" }] : agentFirst ? [{ ...main, id: "agent" }, main] : [main];
  let seed;
  createBridge({ logger: () => {}, creationLog: () => {}, toolTimeoutMs,
    server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    readInventory: async () => ({ inventory, inventoryStale }),
    windows: { readRegistry: () => agentFirst || agentOnly ? [{ windowId: "agent", pid: process.pid, profileName: "Alpha" }] : [] },
    tabs: { tabBindings: new Map() },
    dia: {
      getDiaActiveProfile: async windowId => {
        calls.active.push(windowId);
        onActiveRead(calls.active.length);
        const value = calls.created.length ? after : before;
        if (value instanceof Error) throw value;
        return value;
      },
      createDiaTab: async (profileName, url, windowId) => {
        calls.created.push({ profileName, windowId }); seed = url;
        return { tabId: "created", profileName, url };
      },
      closeDiaTab: async tabId => { calls.closed.push(tabId); return { closed: true }; }
    },
    cdp: {
      getVersion: async () => ({ Browser: "fake" }), getBrowserContexts: async () => [],
      getBrowserTargets: async () => seed ? [{ type: "page", targetId: "new-target", browserContextId: "alpha", url: seed }] : [],
      callTarget: async () => ({ currentIndex: 0, entries: [{ id: 1, url: seed }] }),
      navigateTarget: async (target, url) => { calls.navigated.push({ targetId: target.targetId, url }); return {}; }
    }
  });
  return { calls, runRaw: (name, args) => handlers.get(name)(args), run: async (name, args = {}) => {
    const result = await handlers.get(name)(["dia_profiles", "dia_windows"].includes(name) ? { detail: "full", ...args } : args);
    assert.notEqual(result.isError, true, result.content[0].text);
    return JSON.parse(result.content[0].text);
  } };
}

test("dia_profiles returns inventory when its fallback active read rejects", async () => {
  const f = fixture({ activeProfile: null, activeTabId: null, before: readError() });
  const result = await f.run("dia_profiles");
  assert.equal(result.active, null);
  assert.equal(result.activeError, readError().message);
  assert.deepEqual(result.profiles.map(profile => profile.profile), ["Alpha"]);
  assert.equal(result.windows[0].id, "main");
  assert.equal(result.cdp.version.Browser, "fake");
  assert.deepEqual(f.calls.active, ["main"]);
});

test("dia_profiles uses known inventory active fields without an extra script read", async () => {
  const f = fixture({ before: readError(), agentFirst: true });
  const result = await f.run("dia_profiles");
  assert.deepEqual(result.active, active());
  assert.equal(result.activeError, undefined);
  assert.deepEqual(f.calls.active, []);
});

test("dia_profiles can return a null active tab from its fallback read", async () => {
  const f = fixture({ activeProfile: "", activeTabId: "", before: active("Alpha", null) });
  const result = await f.run("dia_profiles");
  assert.deepEqual(result.active, active("Alpha", null));
  assert.equal(result.activeError, undefined);
});

test("dia_profiles preserves a known profile when inventory has no active tab", async () => {
  const f = fixture({ activeTabId: null, before: readError() });
  assert.deepEqual((await f.run("dia_profiles")).active, active("Alpha", null));
  assert.deepEqual(f.calls.active, []);
});

test("dia_profiles does not retry active reads against stale empty inventory", async () => {
  const f = fixture({ activeProfile: null, activeTabId: null, inventoryStale: true, before: readError() });
  assert.deepEqual((await f.run("dia_profiles")).active, active(null, null));
  assert.deepEqual(f.calls.active, []);
});

test("dia_profiles has no active user window when every window belongs to an agent", async () => {
  const f = fixture({ agentOnly: true, before: readError() });
  assert.equal((await f.run("dia_profiles")).active, null);
  assert.deepEqual(f.calls.active, []);
});

const cases = [
  ["unchanged", active(), active(), false],
  ["changed", active(), active("Charlie"), true],
  ["before rejects", readError(), active(), null],
  ["after rejects", active(), readError(), null],
  ["both reject", readError(), readError(), null],
  ["before missing", null, active(), null],
  ["after missing", active(), null, null],
  ["before profile missing", active(null), active(), null],
  ["after profile missing", active(), active(null), null],
  ["before profile empty", active(""), active(), null],
  ["after profile empty", active(), active(""), null],
  ["tab missing with known profiles", active("Alpha", null), active("Charlie", null), true]
];
for (const [name, before, after, mayChange] of cases) {
  for (const destination of [{ target: "main" }, { windowId: "main" }]) {
    test(`dia_tab_create ${name}, ${Object.keys(destination)[0]}`, async () => {
      const f = fixture({ before, after, agentFirst: true });
      const result = await f.run("dia_tab_create", { profileName: "Alpha", url: "https://example.test/", ...destination });
      assert.equal(result.tabId, "created");
      assert.equal(result.targetId, "new-target");
      assert.equal(result.windowId, "main");
      assert.equal(result.agentWindow, false);
      assert.deepEqual(result.activeBefore, before instanceof Error ? null : before);
      assert.deepEqual(result.activeAfter, after instanceof Error ? null : after);
      assert.equal(result.mayChangeActiveProfile, mayChange);
      assert.deepEqual(f.calls.active, ["main", "main"]);
      assert.deepEqual(f.calls.created, [{ profileName: "Alpha", windowId: "main" }]);
      assert.deepEqual(f.calls.navigated, [{ targetId: "new-target", url: "https://example.test/" }]);
    });
  }
}

for (const phase of ["before", "after"]) test(`dia_tab_create keeps cancellation during the ${phase} active read`, async t => {
  let entered;
  const started = new Promise(resolve => entered = resolve);
  const f = fixture({ toolTimeoutMs: 1000, [phase]: new Promise(() => {}),
    onActiveRead: count => { if (count === (phase === "before" ? 1 : 2)) entered(); } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = f.runRaw("dia_tab_create", { profileName: "Alpha", target: "main", url: "https://example.test/" });
  await started;
  t.mock.timers.tick(1001);
  const result = await running;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /timed out/);
  assert.equal(f.calls.created.length, phase === "before" ? 0 : 1);
  assert.deepEqual(f.calls.closed, phase === "before" ? [] : ["created"]);
});

test("jxaActiveProfile source guards missing or throwing active references", async () => {
  let source;
  await getDiaActiveProfile("main", async script => { source = script; });
  assert.match(source, /try \{ return w\.activeProfile\(\); \} catch \(_\) \{ return null; \}/);
  assert.match(source, /try \{ return w\.activeTab\(\); \} catch \(_\) \{ return null; \}/);
  assert.match(source, /profile: p \? String\(p\.name\(\)\) : null/);
  assert.match(source, /tabId: t \? String\(t\.id\(\)\) : null/);
  for (const missing of [() => null, () => { throw readError(); }]) {
    const window = { id: () => "main", activeProfile: missing, activeTab: missing };
    const run = () => JSON.parse(runInNewContext(source, { Application: () => ({ windows: () => [window] }) }));
    assert.deepEqual(run(), active(null, null));
    window.activeProfile = () => ({ name: () => "Alpha" });
    assert.deepEqual(run(), active("Alpha", null));
    window.activeTab = () => ({ id: () => "tab" });
    assert.deepEqual(run(), active());
  }
  assert.throws(() => runInNewContext(source, { Application: () => ({ windows: () => [] }) }), /Unknown Dia window: main/);
});
