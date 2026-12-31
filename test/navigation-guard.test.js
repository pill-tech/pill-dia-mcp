import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyNavigation, checkTargetNavigation, acknowledge, recordNavigationIntent, navIntents, BROWSER_INITIATED, clearOwnerNavigationIntents } from "../src/navguard.js";
import { logContext, safeLine } from "../src/toollog.js";
import { ownerContext } from "../src/session-owner.js";

const entry = (id, transitionType = "link", url = `https://example.com/${id}`, userTypedURL = "") => ({ id, transitionType, url, userTypedURL, title: "Page" });
const history = (entries, currentIndex = entries.length - 1) => ({ entries, currentIndex });
const initial = entry(1);
const state = () => classifyNavigation(history([initial])).state;
const intent = url => ({ url, at: 0 });

const httpOwner = { pid: process.pid, daemonStartedAt: "2026-11-17T12:00:00Z", sessionId: "navigation-a" };
for (const [name, observer, kind] of [
  ["same HTTP owner", { ...httpOwner }, "page"],
  ["closing HTTP owner", { ...httpOwner, closing: true }, "page"],
  ["peer HTTP session", { ...httpOwner, sessionId: "navigation-b" }, "outside"],
  ["other daemon generation", { ...httpOwner, daemonStartedAt: "2026-11-17T13:00:00Z" }, "outside"],
  ["other daemon pid", { ...httpOwner, pid: process.pid + 1 }, "outside"],
  ["stdio observer", { pid: process.pid }, "outside"]
]) test(`navigation intents distinguish ${name}`, async t => {
  t.after(() => clearOwnerNavigationIntents(httpOwner));
  const target = { targetId: "intent-owner" }, next = entry(2, "typed");
  const read = async () => history([initial, next]);
  ownerContext.run(httpOwner, () => recordNavigationIntent(target.targetId, next.url));
  const result = await ownerContext.run(observer, () => checkTargetNavigation(target, { nav: state() }, read));
  assert.equal(result.change.kind, kind);
  if (kind === "outside") {
    assert.equal((await ownerContext.run(httpOwner, () => checkTargetNavigation(target, { nav: state() }, read))).change.kind, "page");
  }
});

test("HTTP observation and baseline do not consume stdio intents", async t => {
  t.after(() => navIntents.clear());
  const target = { targetId: "stdio-intent" }, next = entry(2, "typed");
  recordNavigationIntent(target.targetId, next.url);
  const read = async () => history([initial, next]);
  await ownerContext.run(httpOwner, () => checkTargetNavigation(target, {}, read));
  assert.equal((await ownerContext.run(httpOwner, () => checkTargetNavigation(target, { nav: state() }, read))).change.kind, "outside");
  assert.equal((await checkTargetNavigation(target, { nav: state() }, read)).change.kind, "page");
  assert.equal(navIntents.get(target.targetId).length, 0);
});

test("HTTP baseline and target cap leave a peer's navigation intent intact", async t => {
  const peer = { ...httpOwner, sessionId: "navigation-b" }, target = { targetId: "peer-intent" }, next = entry(2, "typed");
  t.after(() => { clearOwnerNavigationIntents(httpOwner); clearOwnerNavigationIntents(peer); });
  const read = async () => history([initial, next]);
  ownerContext.run(peer, () => recordNavigationIntent(target.targetId, next.url));
  await ownerContext.run(httpOwner, () => checkTargetNavigation(target, {}, read));
  ownerContext.run(httpOwner, () => {
    for (let i = 0; i < 201; i++) recordNavigationIntent(`flood-${i}`, next.url);
  });
  assert.equal((await ownerContext.run(peer, () => checkTargetNavigation(target, { nav: state() }, read))).change.kind, "page");
});

test("first observation baselines existing history, including forward entries", () => {
  const result = classifyNavigation(history([initial, entry(2, "typed")], 0));
  assert.equal(result.coverage, "baseline");
  assert.equal(result.change, null);
  assert.equal(classifyNavigation(history([initial, entry(2, "typed")]), result.state).change.kind, "history");
});

const startUrl = "https://example.com/start";
const endUrl = "https://example.com/end";
const typedStart = () => entry(1, "typed", startUrl);
const baselineCases = [
  ["direct", [typedStart()]],
  ["HTTP 302", [entry(1, "typed", endUrl, startUrl)]],
  ["script assign", [typedStart(), entry(2, "link", endUrl)]],
  ["meta refresh", [typedStart(), entry(2, "link", endUrl)]],
  ["script replace without the root entry", [entry(2, "link", endUrl)]],
  ["form POST", [typedStart(), entry(2, "form_submit", endUrl)]],
  ["3DS chain", [typedStart(), entry(2, "link", "https://acs.example.com/challenge"),
    entry(3, "form_submit", "https://bank.example.com/verify"), entry(4, "form_submit", endUrl)]],
  ["auto subframe", [typedStart(), entry(2, "auto_subframe", endUrl)]],
  ["manual subframe", [typedStart(), entry(2, "manual_subframe", endUrl)]],
  ["reload", [typedStart(), entry(2, "reload", endUrl)]],
  ["auto toplevel", [typedStart(), entry(2, "auto_toplevel", endUrl)]],
  ["history traversal with a forward root", [entry(1, "link", endUrl), entry(2, "typed", startUrl)], 0]
];

for (const [name, entries, index] of baselineCases) test(`first baseline retires completed intents after ${name}`, () => {
  const intents = [intent(startUrl)];
  const baseline = classifyNavigation(history(entries, index ?? entries.length - 1), undefined, intents);
  assert.equal(baseline.coverage, "baseline");
  assert.equal(baseline.change, null);
  assert.equal(intents.length, 0);
  const nextId = Math.max(...entries.map(entry => entry.id)) + 1;
  const later = classifyNavigation(history([...entries, entry(nextId, "typed", startUrl)]), baseline.state, intents);
  assert.equal(later.change.kind, "outside");
});

test("a new navigation intent recorded after the first baseline is still honored", () => {
  const intents = [intent(startUrl), intent("https://example.com/replaced-request")];
  const entries = [typedStart(), entry(2, "link", endUrl)];
  const baseline = classifyNavigation(history(entries), undefined, intents);
  assert.equal(intents.length, 0);
  intents.push(intent(startUrl));
  const own = classifyNavigation(history([...entries, entry(3, "typed", startUrl)]), baseline.state, intents);
  assert.equal(own.change.kind, "page");
  assert.equal(intents.length, 0);
});

for (const [name, url, userTypedURL] of [
  ["own navigate", "https://example.com/start", "https://example.com/start"],
  ["302 redirect", "https://example.com/end", "https://example.com/start"],
  ["normalized URL", "https://example.com/", "https://example.com/#section"],
  ["URL fallback", "https://example.com/start", ""]
]) test(`${name} consumes exactly the matching intent`, () => {
  const intents = [intent(name === "normalized URL" ? "https://example.com" : "https://example.com/start")];
  const result = classifyNavigation(history([initial, entry(2, "typed", url, userTypedURL)]), state(), intents);
  assert.equal(result.change.kind, "page");
  assert.equal(result.state.entryId, 2);
  assert.equal(intents.length, 0);
});

for (const type of ["link", "form_submit", "auto_subframe", "manual_subframe", "reload", "auto_toplevel"]) {
  test(`page ${type} advances the baseline without blocking`, () => {
    const result = classifyNavigation(history([initial, entry(2, type)]), state());
    assert.equal(result.change.kind, "page"); assert.equal(result.state.entryId, 2);
  });
}

test("cross-origin 3DS-like script/meta/form hops inherit our navigation", () => {
  const entries = [initial, entry(2, "typed", "https://example.com/start"), entry(3, "link", "https://acs.example.com/challenge"),
    entry(4, "form_submit", "https://bank.example.com/verify"), entry(5, "form_submit", "https://example.com/done")];
  assert.equal(classifyNavigation(history(entries), state(), [intent(entries[1].url)]).change.kind, "page");
});

for (const type of BROWSER_INITIATED) test(`unrequested ${type} entry is outside this session`, () => {
  const result = classifyNavigation(history([initial, entry(2, type, "https://other.example.com/")]), state());
  assert.deepEqual(result.change, { kind: "outside", from: initial.url, to: "https://other.example.com/", entryId: 2, transitionType: type });
});

test("own intent cannot excuse an unrelated typed entry in the same gap", () => {
  const ours = entry(2, "typed"), outside = entry(3, "typed");
  const intents = [intent(ours.url)];
  assert.equal(classifyNavigation(history([initial, ours, outside]), state(), intents).change.kind, "outside");
  assert.equal(intents.length, 0);
});

test("one intent cannot excuse two typed entries to the same URL", () => {
  const ours = entry(2, "typed");
  assert.equal(classifyNavigation(history([initial, ours, { ...ours, id: 3 }]), state(), [intent(ours.url)]).change.kind, "outside");
});

test("back and forward are history changes, and missing baseline URL is optional", () => {
  const entries = [initial, entry(2, "typed")];
  const back = classifyNavigation(history(entries, 0), classifyNavigation(history(entries)).state);
  assert.equal(back.change.kind, "history");
  assert.equal(classifyNavigation(history(entries), back.state).change.kind, "history");
  const outside = classifyNavigation(history([entry(3, "generated")]), state());
  assert.equal(outside.change.kind, "outside"); assert.equal(outside.change.from, undefined);
});

test("pending outside changes survive reads, advance to the current entry, require a fresh acknowledgement, and rearm", async () => {
  const binding = { tabId: "a", targetId: "b", nav: state() }, target = { targetId: "b" };
  let entries = [initial, entry(2, "typed"), entry(3, "typed")];
  const intents = [intent(entries[1].url)]; navIntents.set("b", intents);
  const read = async () => history(entries);
  const logs = [];
  await logContext.run({ write: line => logs.push(safeLine(line)) }, async () => {
    for (let i = 0; i < 2; i++) assert.equal((await checkTargetNavigation(target, binding, read)).change.entryId, 3);
    assert.equal(binding.nav.entryId, 1); assert.equal(intents.length, 0);
    assert.throws(() => acknowledge(binding, 2), /doesn't match the current entry 3; read the page again/);
    entries.push(entry(4, "link")); await checkTargetNavigation(target, binding, read);
    assert.throws(() => acknowledge(binding, 3), /current entry 4/);
    acknowledge(binding, 4); assert.equal(binding.nav.entryId, 4); assert.equal(binding.pendingNavigation, undefined);
    assert.equal((await checkTargetNavigation(target, binding, read)).change, null);
    entries.push(entry(5, "typed")); assert.equal((await checkTargetNavigation(target, binding, read)).change.kind, "outside");
  });
  assert.equal(logs.filter(line => line.name === "tab.navigation_acknowledged").length, 1);
  assert.equal(logs.filter(line => line.name === "tab.navigated_outside_session").length, 3);
  assert.ok(logs.every(line => !JSON.stringify(line).includes("https://")));
  navIntents.clear();
});

test("history read failure or empty history gives unknown coverage, no block and no stale acknowledgement", async () => {
  const binding = { nav: state() }, target = { targetId: "b" };
  await checkTargetNavigation(target, binding, async () => history([initial, entry(2, "typed")]));
  for (const read of [async () => { throw new Error("offline"); }, async () => history([])]) {
    assert.deepEqual(await checkTargetNavigation(target, binding, read), { coverage: "unknown" });
    assert.equal(binding.nav.entryId, 1);
    assert.throws(() => acknowledge(binding, 2), /current entry unknown/);
  }
});

test("acknowledging the current entry with nothing pending changes and logs nothing", async () => {
  const binding = { tabId: "a", targetId: "b", nav: state() }, target = { targetId: "b" };
  const entries = [initial, entry(2)], logs = [];
  await logContext.run({ write: line => logs.push(safeLine(line)) }, async () => {
    await checkTargetNavigation(target, binding, async () => history(entries));
    assert.equal((await checkTargetNavigation(target, binding, async () => history(entries, 0))).change.kind, "history");
    const nav = structuredClone(binding.nav);
    assert.equal(acknowledge(binding, 1), false);
    assert.deepEqual(binding.nav, nav); assert.equal(binding.pendingNavigation, undefined);
    assert.throws(() => acknowledge(binding, 2), /acknowledgeNavigation 2 doesn't match the current entry 1; read the page again/);
    assert.deepEqual(binding.nav, nav);
  });
  assert.equal(logs.filter(line => line.name === "tab.navigation_acknowledged").length, 0);
});

test("acknowledging a pending entry returns true, and repeating it returns false", async () => {
  const binding = { nav: state() }, target = { targetId: "b" };
  await checkTargetNavigation(target, binding, async () => history([initial, entry(2, "typed")]));
  assert.equal(acknowledge(binding, 2), true);
  assert.equal(acknowledge(binding, 2), false);
  assert.equal(binding.nav.entryId, 2);
});

for (const [name, binding] of [
  ["no baseline", {}],
  ["no baseline but known coverage", { navigationCoverage: "known" }],
  ["unknown coverage", { nav: state(), navigationCoverage: "unknown" }]
]) test(`acknowledgement with nothing pending fails closed on ${name}`, () => {
  for (const id of [1, undefined]) assert.throws(() => acknowledge(binding, id), /doesn't match the current entry unknown; read the page again/);
});

test("a pending entry keeps its current URL when the page replaces state without a new id", async () => {
  const binding = { nav: state() }, target = { targetId: "b" };
  const entries = [initial, entry(2, "typed")];
  const read = async () => history(entries);
  await checkTargetNavigation(target, binding, read);
  entries[1] = { ...entries[1], url: "https://example.com/replaced" };
  const result = await checkTargetNavigation(target, binding, read);
  assert.equal(result.change.to, entries[1].url);
  assert.equal(result.change.entryId, 2);
  assert.equal(binding.nav.entryId, 1);
});

test("intent storage normalizes URLs and drops the oldest intent and target", () => {
  navIntents.clear();
  for (let i = 0; i < 9; i++) recordNavigationIntent("first", `https://example.com/${i}#fragment`);
  assert.equal(navIntents.get("first").length, 8);
  assert.equal(navIntents.get("first")[0].url, "https://example.com/1");
  for (let i = 0; i < 200; i++) recordNavigationIntent(`target-${i}`, "https://example.com/");
  assert.equal(navIntents.size, 200); assert.equal(navIntents.has("first"), false);
  navIntents.clear();
});

test("callTarget records intent before send for native tab creation, navigate and raw CDP, but not history traversal", async t => {
  const { callTarget, closeDownloadSubscriptions, socketTransport } = await import("../src/cdp.js");
  const { createMappedTab } = await import("../src/tabs.js");
  let seed, nextId = 1, entries = [entry(1, "auto_toplevel", "about:blank")];
  const target = { targetId: "created", type: "page", browserContextId: "alpha", webSocketDebuggerUrl: "ws://mock.test/" };
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event("open"))); }
    send(text) {
      const { id, method, params } = JSON.parse(text);
      let result = {};
      if (method === "Page.navigate") {
        assert.equal(navIntents.get(target.targetId).at(-1).url, params.url);
        entries.push(entry(++nextId, "typed", params.url));
      }
      if (method === "Page.getNavigationHistory") result = history(entries);
      queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, result }) })));
    }
    close() { this.readyState = 3; this.dispatchEvent(new Event("close")); }
    terminate() { this.close(); }
  }
  navIntents.clear();
  t.mock.method(socketTransport, "create", () => new Socket());
  t.after(() => { closeDownloadSubscriptions(); navIntents.clear(); });
  const bindings = new Map();
  await createMappedTab("Alpha", "https://example.com/start", {
    bindings, create: async (_, url) => { seed = url; return { tabId: "native" }; },
    targets: async () => [{ ...target, url: seed }]
  });
  const binding = bindings.get("native");
  assert.equal(binding.nav.entryId, 2);
  assert.equal(navIntents.get(target.targetId).length, 0);
  await callTarget(target, "Page.navigate", { url: "https://example.com/next" });
  assert.equal((await checkTargetNavigation(target, binding)).change.kind, "page");
  await callTarget(target, "Page.navigateToHistoryEntry", { entryId: 1 });
  assert.equal(navIntents.get(target.targetId).length, 0);
});
