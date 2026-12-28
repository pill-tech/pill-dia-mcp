import { isolatedSweep, isolatedLifecycle } from "./sweep-fixture.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createBridge } from "../src/server.js";
import { createInventoryReader } from "../src/inventory.js";
import { runOsascript } from "../src/dia.js";

function deferred() {
  let resolve;
  const promise = new Promise(done => resolve = done);
  return { promise, resolve };
}

function fixture(stage, { existing = false, closeTabGate, nativeTransport = false } = {}) {
  const reached = deferred(), release = deferred();
  const events = [], waiters = [];
  const calls = { windows: 0, tabs: 0, navigations: 0, seedCloses: [], windowCloses: [], tabCloses: [], registered: [], nativeSignals: [] };
  let windowSeed, tabSeed;
  const pause = async name => { if (stage === name) { reached.resolve(); await release.promise; } };
  const handlers = new Map();
  const readInventory = createInventoryReader({ file: null, log: () => {}, read: async () => [
    ...(windowSeed ? [{ id: "agent-window", name: "agent", profiles: [{ name: "Alpha", index: 1, tabs: [{ id: "seed", url: windowSeed }] }] }] : []),
    { id: "user-window", name: "main", profiles: [{ name: "Alpha", index: 1, tabs: [] }] }
  ] });
  createBridge({ sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(), readInventory, toolTimeoutMs: 20,
    creationLog: event => { events.push(event); for (const waiter of waiters) if (waiter.matches(event)) waiter.resolve(event); },
    server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    windows: { registerPendingWindow: () => ({}), unregisterPendingWindow: () => {}, readRegistry: () => existing === "agent" ? [{ windowId: "user-window", pid: process.pid }] : [], sweepAgentWindows: async () => [],
      registerWindow: id => calls.registered.push(id), unregisterWindow: () => {} },
    dia: { frontmostApp: async () => null, getDiaActiveProfile: async () => ({ profile: "Alpha" }),
      createDiaTab: async (profileName, seed) => {
        calls.tabs++; tabSeed = seed;
        if (stage === "window cleanup") throw new Error("native create failed");
        const result = { tabId: "created-tab", profileName, url: seed };
        if (!nativeTransport) { await pause("native create"); return result; }
        const execute = (_file, _args, options) => {
          calls.nativeSignals.push(options.signal);
          return new Promise((resolve, reject) => {
            options.signal.addEventListener("abort", () => reject(Object.assign(new Error("child killed"), { name: "AbortError" })), { once: true });
            pause("native create").then(() => resolve({ stdout: JSON.stringify(result), stderr: "" }));
          });
        };
        return JSON.parse((await runOsascript([], 1024, 1000, "native tab create", execute)).stdout);
      },
      closeDiaWindow: async id => { calls.windowCloses.push(id); await pause("window cleanup"); },
      closeDiaTab: async id => { calls.tabCloses.push(id); if (closeTabGate) await closeTabGate.promise; }
    },
    tabs: { tabBindings: new Map() },
    cdp: {
      createWindowTarget: async seed => { calls.windows++; windowSeed = seed; await pause("CDP create"); return { targetId: "seed-target" }; },
      getBrowserTargets: async () => tabSeed ? [{ type: "page", targetId: "created-target", browserContextId: "alpha", url: tabSeed }] : [],
      navigateTarget: async () => { calls.navigations++; await pause("navigation"); return {}; },
      callTarget: async () => { await pause("history baseline"); return { currentIndex: 0, entries: [{ id: 1, url: tabSeed }] }; },
      closeTarget: async id => { calls.seedCloses.push(id); await pause("seed cleanup"); windowSeed = undefined; return { success: true }; }
    }
  });
  return { calls, events, reached: reached.promise, release: release.resolve,
    event: matches => {
      const found = events.find(matches); if (found) return Promise.resolve(found);
      return new Promise(resolve => waiters.push({ matches, resolve }));
    },
    run: async tool => {
      const args = { profileName: "Alpha", url: "about:blank", target: existing ? "main" : "agent", ...(existing === "agent" ? { windowId: "user-window" } : {}) };
      const result = await handlers.get(tool)(args);
      assert.equal(result.isError, true);
      return result.content[0].text;
    }
  };
}

for (const existing of ["main", "agent", false]) test(`native transport preserves a late created-tab reply in ${existing || "new"} window`, async t => {
  const f = fixture("native create", { existing, nativeTransport: true });
  t.after(() => f.release());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = f.run("dia_tab_create"); await f.reached; t.mock.timers.tick(20);
  assert.match(await running, /timed out after 20ms.*tab creation result pending/);
  assert.equal(f.calls.nativeSignals[0].aborted, false, "an already-sent create keeps its own bounded response wait");
  f.release();
  const identity = await f.event(e => e.event === "late_creation_identity" && e.kind === "tab");
  assert.equal(identity.tabId, "created-tab");
  await f.event(e => e.event === "creation_cleanup_closed" && e.kind === "tab");
  assert.deepEqual(f.calls.tabCloses, ["created-tab"]);
  assert.equal(f.calls.navigations, 0);
  if (existing) assert.deepEqual(f.calls.windowCloses, []);
});

for (const tool of ["dia_window_create", "dia_tab_create"]) {
  for (const stage of ["CDP create", "native create", "navigation", "history baseline", "seed cleanup", "window cleanup"]) {
    test(`${tool}: one overall deadline bounds a ${stage} stall and preserves exact identities`, async t => {
      const f = fixture(stage); t.after(() => f.release());
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const running = f.run(tool); await f.reached;
      t.mock.timers.tick(100);
      // The stage is still held: the MCP result must arrive independently of it.
      const message = await running;
      assert.match(message, /timed out after 20ms/);
      assert.equal(f.calls.windows, 1);
      assert.equal(f.calls.tabs, stage === "CDP create" ? 0 : 1);
      if (stage === "CDP create") assert.match(message, /agent window creation result pending.*identity not yet known/);
      else assert.match(message, /windowId=agent-window/);
      if (stage === "native create") assert.match(message, /tab creation result pending/);
      if (["navigation", "history baseline", "seed cleanup"].includes(stage)) {
        assert.match(message, /tabId=created-tab/); assert.match(message, /targetId=created-target/);
      }
      if (stage === "window cleanup") assert.match(message, /agent window cleanup pending/);
      f.release();
      if (stage === "CDP create" || stage === "native create") {
        const kind = stage === "CDP create" ? "agent window" : "tab";
        const identity = await f.event(e => e.event === "late_creation_identity" && e.kind === kind);
        assert.equal(identity[kind === "tab" ? "tabId" : "seedTargetId"], kind === "tab" ? "created-tab" : "seed-target");
        await f.event(e => e.event === "creation_cleanup_closed" && e.kind === kind);
        if (kind === "tab") assert.deepEqual(f.calls.tabCloses, ["created-tab"]);
        else { assert.deepEqual(f.calls.seedCloses, ["seed-target"]); assert.equal(f.calls.registered.length, 0); }
        assert.equal(f.calls.navigations, 0, "a late create must never continue to navigation");
      } else if (stage === "window cleanup") {
        await f.event(e => e.event === "creation_cleanup_closed" && e.kind === "agent window");
        assert.deepEqual(f.calls.windowCloses, ["agent-window"], "cleanup is not sent twice");
      }
      assert.equal(f.calls.windows, 1); assert.equal(f.calls.tabs, stage === "CDP create" ? 0 : 1);
    });
  }
}

for (const existing of ["main", "agent"]) for (const stage of ["native create", "navigation", "history baseline"]) {
  test(`tab_create in an existing ${existing} window: ${stage} timeout never closes that window`, async t => {
    const f = fixture(stage, { existing }); t.after(() => f.release());
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const running = f.run("dia_tab_create"); await f.reached; t.mock.timers.tick(100);
    assert.match(await running, /timed out after 20ms.*windowId=user-window/);
    f.release(); await f.event(e => e.event === "creation_cleanup_closed" && e.kind === "tab");
    assert.deepEqual(f.calls.tabCloses, ["created-tab"]); assert.deepEqual(f.calls.windowCloses, []);
    assert.equal(f.calls.windows, 0); assert.equal(f.calls.tabs, 1);
  });
}

for (const tool of ["dia_window_create", "dia_tab_create"]) test(`${tool}: hanging exact-tab cleanup cannot extend the reply deadline`, async t => {
  const closeTabGate = deferred(); const f = fixture("navigation", { closeTabGate });
  t.after(() => { closeTabGate.resolve(); f.release(); });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = f.run(tool); await f.reached; t.mock.timers.tick(100);
  const message = await running;
  assert.match(message, /tab cleanup pending.*tabId=created-tab.*targetId=created-target/);
  assert.deepEqual(f.calls.tabCloses, ["created-tab"]);
  closeTabGate.resolve(); await f.event(e => e.event === "creation_cleanup_closed" && e.kind === "tab");
  assert.deepEqual(f.calls.tabCloses, ["created-tab"]);
});

test('a disposed creation cannot run cleanup after a later deadline', async () => {
  const { trackCreation } = await import('../src/creation.js');
  let cleanup = 0;
  const creation = trackCreation(async () => ({ targetId: 'gone-seed' }), {
    kind: 'agent window', identify: result => result, cleanup: async () => { cleanup++; }
  });
  await creation.result;
  creation.resource.disposed = true;
  await creation.close();
  assert.equal(cleanup, 0);
});
