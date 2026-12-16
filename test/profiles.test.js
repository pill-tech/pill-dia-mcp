import { test } from "node:test";
import assert from "node:assert/strict";
import { findDiaProfiles } from "../src/dia.js";
import { resolvePageProfile, resolveProfileContexts } from "../src/cdp.js";

const tab = (id, url) => ({ id, url, title: url });
const profile = (name, index, tabs) => ({ name, index, tabs });

test("a profile open in two windows resolves to one match", () => {
  const inventory = [
    { id: "w1", profiles: [profile("Alpha", 1, [tab("p1", "https://alpha.test/")])] },
    { id: "w2", profiles: [profile("Alpha", 1, [tab("p1", "https://alpha.test/"), tab("p2", "https://alpha.test/two")])] }
  ];
  const matches = findDiaProfiles(inventory, "Alpha");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].windowId, "w1");
  assert.deepEqual(matches[0].windowIds, ["w1", "w2"]);
  assert.deepEqual(matches[0].tabs.map(t => t.id), ["p1", "p2"]);
});

test("two different profiles with the same name stay separate and are listed", () => {
  const inventory = [
    { id: "w1", profiles: [profile("Alpha", 1, [tab("a1", "https://a.test/")])] },
    { id: "w2", profiles: [profile("Alpha", 2, [tab("b1", "https://b.test/")])] }
  ];
  const matches = findDiaProfiles(inventory, "Alpha");
  assert.equal(matches.length, 2);
  assert.deepEqual(matches.map(m => m.windowId), ["w1", "w2"]);
});

test("unknown profile name yields no matches", () => {
  assert.deepEqual(findDiaProfiles([{ id: "w1", profiles: [profile("Charlie", 1, [])] }], "Alpha"), []);
});

test("page profile aggregation of a duplicated profile still resolves", () => {
  const state = [
    { id: "w1", profiles: [profile("Alpha", 1, [tab("p", "https://alpha.test/")])] },
    { id: "w2", profiles: [profile("Alpha", 1, [tab("p", "https://alpha.test/")])] }
  ];
  const targetInfos = [{ type: "page", targetId: "pt", browserContextId: "alpha", url: "https://alpha.test/" }];
  const p = resolvePageProfile(resolveProfileContexts(state, targetInfos), "Alpha");
  assert.equal(p.tabCount, 1);
});
