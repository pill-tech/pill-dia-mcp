import { test } from "node:test";
import assert from "node:assert/strict";
import { resolvePageProfile, resolveProfileContexts, resolveTabTarget } from "../src/cdp.js";

const tab = (id, url, title = url) => ({ id, url, title });
const page = (targetId, browserContextId, url, title = url) => ({ targetId, browserContextId, url, title, type: "page" });
const inventory = (...profiles) => [{ id: "window", profiles }];
const profile = (name, tabs) => ({ name, tabs });
const contexts = result => Object.fromEntries(result.map(p => [p.profile, p.browserContextId]));

test("shared dormant tabs and URL prefixes cannot map two profiles to the same context", () => {
  const state = inventory(
    profile("Alpha", [tab("p1", "https://example.com/alpha"), tab("p2", "https://shared.test/"), tab("p3", "https://shared.test/doc")]),
    profile("Charlie", [tab("e1", "https://shared.test/doc"), tab("e2", "https://work.test/")])
  );
  const targets = [page("p", "alpha", "https://example.com/alpha"), page("e1", "work", "https://shared.test/doc"), page("e2", "work", "https://work.test/")];
  assert.deepEqual(contexts(resolveProfileContexts(state, targets)), { Alpha: "alpha", Charlie: "work" });
});

test("duplicate titles are not profile identity", () => {
  const state = inventory(profile("Alpha", [tab("p", "https://alpha.test/old", "Dashboard")]), profile("Charlie", [tab("e", "https://work.test/", "Dashboard")]));
  assert.deepEqual(contexts(resolveProfileContexts(state, [page("e", "work", "https://work.test/", "Dashboard")])), { Alpha: null, Charlie: "work" });
});

test("identical tabs in two profiles stay unresolved without exclusive evidence", () => {
  const state = inventory(profile("Alpha", [tab("p", "https://shared.test/")]), profile("Charlie", [tab("e", "https://shared.test/")]));
  assert.deepEqual(contexts(resolveProfileContexts(state, [page("e", "work", "https://shared.test/")])), { Alpha: null, Charlie: null });
});

test("one context is never assigned to two different profile names", () => {
  const state = inventory(profile("Alpha", [tab("p", "https://alpha.test/")]), profile("Charlie", [tab("e", "https://work.test/")]));
  const result = resolveProfileContexts(state, [page("p", "same", "https://alpha.test/"), page("e", "same", "https://work.test/")]);
  const mapped = result.map(p => p.browserContextId).filter(Boolean);
  assert.equal(new Set(mapped).size, mapped.length);
});

test("empty and dormant profiles remain unresolved without loading their tabs", () => {
  const state = inventory(profile("Empty", []), profile("Dormant", [tab("d", "https://sleeping.test/")]), profile("Blank", [tab("b", "about:blank", "")]));
  assert.deepEqual(contexts(resolveProfileContexts(state, [page("blank", "other", "about:blank", "")])), { Empty: null, Dormant: null, Blank: null });
});

test("duplicate URLs across live contexts provide no identity evidence", () => {
  const state = inventory(profile("Alpha", [tab("p", "https://shared.test/")]));
  assert.equal(resolveProfileContexts(state, [page("p", "alpha", "https://shared.test/"), page("e", "work", "https://shared.test/")])[0].browserContextId, null);
});

test("a new blank tab binding maps an otherwise dormant profile", () => {
  const state = inventory(profile("Alpha", [tab("new", "about:blank", "")]), profile("Charlie", [tab("e", "https://work.test/")]));
  const targets = [page("new-target", "alpha", "about:blank", ""), page("e", "work", "https://work.test/")];
  const bindings = new Map([["new", { profileName: "Alpha", targetId: "new-target", browserContextId: "alpha" }]]);
  assert.deepEqual(contexts(resolveProfileContexts(state, targets, bindings)), { Alpha: "alpha", Charlie: "work" });
});

test("the same profile in different native windows shares context evidence", () => {
  const state = [{ id: "one", profiles: [profile("Alpha", [tab("p", "https://alpha.test/")])] }, { id: "two", profiles: [profile("Alpha", [tab("b", "about:blank")])] }];
  assert.deepEqual(resolveProfileContexts(state, [page("p", "alpha", "https://alpha.test/")]).map(p => p.browserContextId), ["alpha", "alpha"]);
});

test("tab resolution filters non-page targets and prefers exact fragments", () => {
  const p = { profile: "Alpha", browserContextId: "alpha", tabs: [tab("p", "https://alpha.test/#two")] };
  const targets = [page("one", "alpha", "https://alpha.test/#one"), page("two", "alpha", "https://alpha.test/#two"), { ...page("worker", "alpha", "https://alpha.test/#two"), type: "service_worker" }];
  assert.equal(resolveTabTarget({ profile: p, targetInfos: targets, tabId: "p" }).target.targetId, "two");
});

test("new tab bindings survive navigation and duplicate blank tabs", () => {
  const p = { profile: "Alpha", browserContextId: "alpha", tabs: [tab("new", "about:blank", "")] };
  const bindings = new Map([["new", { profileName: "Alpha", targetId: "new-target", browserContextId: "alpha" }]]);
  for (const url of ["about:blank", "https://alpha.test/redirected"]) {
    const targets = [page("other", "alpha", "about:blank", ""), page("new-target", "alpha", url, "")];
    const resolved = resolveTabTarget({ profile: p, targetInfos: targets, tabId: "new", bindings });
    assert.equal(resolved.target.targetId, "new-target");
    assert.throws(() => resolveTabTarget({ profile: p, targetInfos: targets, tabId: "new", targetId: "other", bindings }), /does not match/);
  }
});

test("same-title pages never replace a missing or ambiguous URL target", () => {
  const p = { profile: "Alpha", browserContextId: "alpha", tabs: [tab("p", "https://alpha.test/missing", "Dashboard")] };
  assert.throws(() => resolveTabTarget({ profile: p, targetInfos: [page("wrong", "alpha", "https://alpha.test/other", "Dashboard")], tabId: "p" }), /does not resolve/);
  p.tabs[0].url = "about:blank";
  assert.throws(() => resolveTabTarget({ profile: p, targetInfos: [page("one", "alpha", "about:blank", "Dashboard"), page("two", "alpha", "about:blank", "Other")], tabId: "p" }), /does not resolve/);
});

test("one loaded target cannot distinguish two identical native tabs", () => {
  const p = { profile: "Alpha", browserContextId: "alpha", tabs: [tab("one", "https://alpha.test/"), tab("two", "https://alpha.test/")] };
  const targetInfos = [page("loaded", "alpha", "https://alpha.test/")];
  assert.throws(() => resolveTabTarget({ profile: p, targetInfos, tabId: "one" }), /provide targetId/);
  assert.equal(resolveTabTarget({ profile: p, targetInfos, tabId: "one", targetId: "loaded" }).target.targetId, "loaded");
});

test("identical native tabs without any page report the missing page, not a targetId to give", () => {
  const p = { profile: "Alpha", browserContextId: "alpha", tabs: [tab("one", "https://alpha.test/"), tab("two", "https://alpha.test/")] };
  const targetInfos = [page("foreign", "work", "https://alpha.test/"), page("other", "alpha", "https://alpha.test/other")];
  const failsAs = (errorClass, history) => assert.throws(() => resolveTabTarget({ profile: p, targetInfos, tabId: "one", history }),
    error => error.errorClass === errorClass && error.step === "tab_lookup" && !/targetId/.test(error.message));
  failsAs("target_not_found");
  failsAs("target_closed", { failureClass: id => id === "one" ? "target_closed" : undefined });
});

test("page tools resolve a second-window tab and deduplicate shared native IDs", () => {
  const state = [
    { id: "one", profiles: [profile("Charlie", [tab("shared", "https://work.test/")])] },
    { id: "two", profiles: [profile("Charlie", [tab("shared", "https://work.test/"), tab("pr", "https://work.test/pr")])] }
  ];
  const targetInfos = [page("shared-target", "work", "https://work.test/"), page("pr-target", "work", "https://work.test/pr"), page("foreign", "alpha", "https://work.test/pr")];
  const p = resolvePageProfile(resolveProfileContexts(state, targetInfos), "Charlie");
  assert.equal(p.tabCount, 2);
  assert.equal(resolveTabTarget({ profile: p, targetInfos, tabId: "pr" }).target.targetId, "pr-target");
  assert.equal(resolveTabTarget({ profile: p, targetInfos, tabId: "shared" }).target.targetId, "shared-target");
  assert.equal(resolveTabTarget({ profile: p, targetInfos, targetId: "pr-target" }).target.targetId, "pr-target");
  assert.throws(() => resolveTabTarget({ profile: p, targetInfos, targetId: "foreign" }), /not in Dia profile/);
  assert.throws(() => resolveTabTarget({ profile: p, targetInfos, tabId: "pr", targetId: "shared-target" }), /does not match/);
});

test("distinct same-URL native tabs across windows still need exact targets", () => {
  const state = [
    { id: "one", profiles: [profile("Charlie", [tab("one", "https://work.test/")])] },
    { id: "two", profiles: [profile("Charlie", [tab("two", "https://work.test/")])] }
  ];
  const targetInfos = [page("loaded", "work", "https://work.test/")];
  const p = resolvePageProfile(resolveProfileContexts(state, targetInfos), "Charlie");
  assert.throws(() => resolveTabTarget({ profile: p, targetInfos, tabId: "two" }), /provide targetId/);
  assert.equal(resolveTabTarget({ profile: p, targetInfos, tabId: "two", targetId: "loaded" }).target.targetId, "loaded");
});

test("profile aggregation fails closed for conflicting or unresolved contexts", () => {
  const row = { profile: "Charlie", browserContextId: "work", mappingStatus: "mapped", tabs: [] };
  assert.throws(() => resolvePageProfile([], "Charlie"), /Unknown Dia profile/);
  assert.throws(() => resolvePageProfile([row, { ...row, browserContextId: "other" }], "Charlie"), /unique CDP browser context/);
  assert.throws(() => resolvePageProfile([row, { ...row, mappingStatus: "unresolved", browserContextId: null }], "Charlie"), /unique CDP browser context/);
});

test("conflicting URL snapshots of a shared native ID fail closed", () => {
  const state = [
    { id: "one", profiles: [profile("Charlie", [tab("shared", "https://work.test/old")])] },
    { id: "two", profiles: [profile("Charlie", [tab("shared", "https://work.test/new")])] }
  ];
  const targetInfos = [page("old", "work", "https://work.test/old"), page("new", "work", "https://work.test/new")];
  assert.throws(() => resolvePageProfile(resolveProfileContexts(state, targetInfos), "Charlie"), /conflicting URLs/);
});
