import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBridge } from "../src/server.js";
import { createMappedTab } from "../src/tabs.js";
import { recordNavigationIntent, navIntents } from "../src/navguard.js";
import { safeLine } from "../src/toollog.js";
import * as windows from "../src/windows.js";

test("shutdown preserves an outside navigation after a transient creation baseline failure", async t => {
  const dir = mkdtempSync(join(tmpdir(), "dia-shutdown-navigation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const handlers = new Map(), bindings = new Map(), histories = new Map(), reads = [], closed = [], logs = [];
  const targets = [], inventory = [];
  const registerWindow = (id, entry) => windows.registerWindow(id, { ...entry, dir });
  const readRegistry = () => windows.readRegistry(dir);
  const tabIds = ["AC1A1514-729D-4FA1-B02B-9D8623F66BB0", "18883C30-38F4-4FAE-959A-DB6C7E04C667"];
  const windowIds = ["9894BD47-1973-49C3-9538-C48062FED3E1", "12E6E4E8-0A40-44F9-9279-D38821E6BFBD"];
  let creating = 0, failed = false;
  const bridge = createBridge({
    logger: line => logs.push(safeLine(line)),
    server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    readInventory: async () => ({ inventory }),
    tabs: { tabBindings: bindings, createMappedTab: (profile, url, options) => createMappedTab(profile, url, { ...options, wait: async () => {} }) },
    windows: { readRegistry, registerWindow, unregisterWindow: id => windows.unregisterWindow(id, dir) },
    dia: { frontmostApp: async () => null,
      createDiaTab: async (_profile, seed) => {
        const index = creating++;
        const tabId = tabIds[index], windowId = windowIds[index], targetId = `target-${index}`;
        targets.push({ type: "page", targetId, browserContextId: "alpha", url: seed });
        histories.set(targetId, { currentIndex: 1, entries: [
          { id: index * 10 + 660, url: seed, userTypedURL: seed, transitionType: "typed" },
          { id: index * 10 + 662, url: "https://example.com/", userTypedURL: "https://example.com/", transitionType: "typed" }
        ] });
        // Real inventory after the window seed is closed: native UUIDs, shared
        // pinned tabs, and profile rows that can be empty or shared across windows.
        Object.assign(inventory.find(window => window.id === windowId), { activeProfile: "Alpha", activeTabId: tabId, profiles: [
          { name: "Alpha", index: 1, tabs: [{ id: "shared-pinned", url: "about:blank" }, { id: tabId, url: "https://example.com/" }] },
          { name: "Charlie", index: 2, tabs: [{ id: "shared-other-profile", url: "about:blank" }] },
          { name: "lima", index: 3, tabs: [] }
        ] });
        return { tabId };
      }, closeDiaWindow: async id => closed.push(id) },
    cdp: { closeDownloadSubscriptions: () => {}, getBrowserTargets: async () => targets,
      navigateTarget: async (target, url) => { recordNavigationIntent(target.targetId, url); return {}; },
      callTarget: async (target, method) => {
        assert.equal(method, "Page.getNavigationHistory"); reads.push(target.targetId);
        if (!failed && target.targetId === "target-0") {
          failed = true;
          throw new Error("CDP Page.getNavigationHistory: Not attached to an active page");
        }
        return histories.get(target.targetId);
      }
    }
  });
  t.after(() => { for (const target of targets) navIntents.delete(target.targetId); });
  for (const windowId of windowIds) {
    inventory.push({ id: windowId, profiles: [{ name: "Alpha", index: 1, tabs: [] }] });
    registerWindow(windowId, { label: "shutdown read-back", profileName: "Alpha" });
    const result = await handlers.get("dia_tab_create")({ profileName: "Alpha", windowId, url: "https://example.com/", target: "agent" });
    assert.notEqual(result.isError, true, result.content[0].text);
  }
  const original = readRegistry().find(entry => entry.windowId === windowIds[0]);
  const history = histories.get("target-0");
  history.entries.push({ id: 672, url: "https://example.com/?outside", userTypedURL: "https://example.com/?outside", transitionType: "typed" });
  history.currentIndex = 2;
  await bridge.closeOwnWindows();
  assert.deepEqual(closed, [windowIds[1]], "only the clean window closes");
  assert.deepEqual(readRegistry(), [{ ...original, keepOpen: true }]);
  assert.equal(bindings.get(tabIds[0]).pendingNavigation.change.entryId, 672);
  const kept = logs.filter(line => line?.name === "window.kept_after_outside_navigation");
  assert.equal(kept.length, 1);
  assert.deepEqual(kept[0].props, { tabCount: 1, toHosts: ["example.com"] });
  assert.equal(reads.filter(id => id === "target-0").length, 3, "failed baseline, successful retry, shutdown read");
});
