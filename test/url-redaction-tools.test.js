import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBridge } from "../src/server.js";
import * as windows from "../src/windows.js";

// What every tool says about a private address, and that Dia itself still gets the address whole.
const SECRET = "S3CR3Tvalue";
const URL_IN = `https://preview.test/app?_token=${SECRET}#k=hpk_public&t=pd_${SECRET}`;
const URL_OUT = "https://preview.test/app?_token=[redacted]#k=hpk_public&t=[redacted]";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "dia-url-redaction-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const handlers = new Map(), tabBindings = new Map();
  const f = { navigated: [], navigateError: null, closeError: null, evaluated: undefined, cdpResult: undefined, history: undefined, created: 0, tabBindings,
    inventory: [{ id: "user", name: "user", activeProfile: "Charlie", activeTabId: "user-tab", profiles: [{ name: "Charlie", index: 1, tabs: [{ id: "user-tab", url: "https://example.test/", title: "Mine" }] }] }],
    targets: [{ type: "page", targetId: "user-target", browserContextId: "context", url: "https://example.test/", title: "Mine" }] };
  const tabsOf = () => f.inventory.flatMap(window => window.profiles.flatMap(profile => profile.tabs));
  const drop = tabId => { for (const window of f.inventory) for (const profile of window.profiles) profile.tabs = profile.tabs.filter(tab => tab.id !== tabId); };
  const tabId = targetId => targetId.replace("target", "tab");
  const navigate = async (target, url) => {
    f.navigated.push(url);
    if (f.navigateError) throw new Error(f.navigateError);
    f.targets.find(page => page.targetId === target.targetId).url = url;
    const tab = tabsOf().find(tab => tab.id === tabId(target.targetId));
    if (tab) Object.assign(tab, { url, title: url });
    return {};
  };
  const bridge = createBridge({
    logger: () => {}, sweepOptions: { dir },
    server: { tool: (name, _description, _schema, handler) => handlers.set(name, handler) },
    readInventory: async () => ({ inventory: structuredClone(f.inventory) }),
    tabs: { tabBindings },
    windows: { readRegistry: () => windows.readRegistry(dir), registerWindow: (id, options) => windows.registerWindow(id, { ...options, dir }),
      registerPendingWindow: (seed, options) => windows.registerPendingWindow(seed, { ...options, dir }),
      unregisterWindow: id => windows.unregisterWindow(id, dir), unregisterPendingWindow: seed => windows.unregisterPendingWindow(seed, dir) },
    dia: { frontmostApp: async () => null, getDiaActiveProfile: async () => ({ active: null }),
      createDiaTab: async (profileName, seed, windowId) => {
        const id = `new-tab-${++f.created}`;
        f.inventory.find(window => window.id === windowId).profiles[0].tabs.push({ id, url: seed, title: "" });
        f.targets.push({ type: "page", targetId: `new-target-${f.created}`, browserContextId: "context", url: seed, title: "" });
        return { tabId: id, profileName };
      },
      closeDiaWindow: async id => { f.inventory = f.inventory.filter(window => window.id !== id); }, closeDiaTab: async id => drop(id),
      executeDiaJavascript: async tabId => ({ tabId, result: f.executed }) },
    cdp: { closeDownloadSubscriptions: () => {}, getVersion: async () => ({}), getBrowserContexts: async () => ["context"],
      getBrowserTargets: async () => structuredClone(f.targets), getWindowForTarget: async () => ({ windowId: 1 }),
      createWindowTarget: async seed => {
        const n = f.inventory.length;
        f.inventory.unshift({ id: `agent-${n}`, name: "agent", activeProfile: "Charlie", activeTabId: `seed-tab-${n}`, profiles: [{ name: "Charlie", index: 1, tabs: [{ id: `seed-tab-${n}`, url: seed, title: "" }] }] });
        f.targets.push({ type: "page", targetId: `seed-target-${n}`, browserContextId: "context", url: seed, title: "" });
        return { targetId: `seed-target-${n}` };
      },
      closeTarget: async id => { f.targets = f.targets.filter(page => page.targetId !== id); drop(tabId(id)); return { success: true }; },
      closeTargetViaBrowser: async () => { throw new Error(f.closeError || "close refused"); },
      navigateTarget: navigate,
      evaluateTarget: async () => ({ result: { value: f.evaluated } }),
      callTarget: async (target, method, params) => {
        if (method === "Page.navigate") return navigate(target, params.url);
        if (method === "Page.getNavigationHistory" && f.history) return structuredClone(f.history);
        if (method === "Page.getNavigationHistory") return { currentIndex: 0, entries: [{ id: 1, url: f.targets.find(page => page.targetId === target.targetId)?.url, transitionType: "typed" }] };
        if (method === "Runtime.evaluate") return { result: { value: params.expression === "1" ? 1 : true } };
        return f.cdpResult;
      } }
  });
  t.after(() => bridge.stopSweeps());
  f.run = async (tool, args = {}) => {
    const result = await handlers.get(tool)(args), text = result.content[0].text;
    assert.ok(!text.includes("S3CR3T"), `${tool} leaked: ${text}`);
    return result.isError ? { error: text } : JSON.parse(text);
  };
  f.open = async () => {
    const created = await f.run("dia_window_create", { profileName: "Charlie", url: URL_IN, keepOpen: false });
    assert.equal(created.error, undefined);
    return created;
  };
  return f;
}

test("creating and navigating tabs opens the real address and reports it cut", async t => {
  const f = fixture(t), created = await f.open();
  assert.equal(created.url, URL_OUT);
  const tab = await f.run("dia_tab_create", { profileName: "Charlie", url: URL_IN, target: "agent" });
  assert.equal(tab.url, URL_OUT);
  const target = { profileName: "Charlie", targetId: created.targetId };
  assert.equal((await f.run("dia_navigate", { ...target, url: URL_IN })).url, URL_OUT);
  await f.run("dia_cdp", { ...target, method: "Page.navigate", params: { url: URL_IN } });
  assert.deepEqual(f.navigated, [URL_IN, URL_IN, URL_IN, URL_IN]);
});

test("page reads report a private address cut", async t => {
  const f = fixture(t), { targetId } = await f.open(), target = { profileName: "Charlie", targetId };
  f.evaluated = { url: URL_IN, title: URL_IN, readyState: "complete", text: `Open ${URL_IN} now` };
  const state = await f.run("dia_page_state", target);
  assert.equal(state.result.url, URL_OUT); assert.equal(state.target.url, URL_OUT); assert.equal(state.result.text, `Open ${URL_OUT} now`);
  f.evaluated = { href: URL_IN, json: JSON.stringify({ url: URL_IN }), byUrl: { [URL_IN]: 1 }, login: "https://user:S3CR3T@h.test/" };
  assert.deepEqual((await f.run("dia_evaluate", { ...target, expression: "x" })).result.result.value,
    { href: URL_OUT, json: JSON.stringify({ url: URL_OUT }), byUrl: { [URL_OUT]: 1 }, login: "https://[redacted]@h.test/" });
  f.cdpResult = { outerHTML: `<a href="https://h.test/?a=1&amp;access_token=${SECRET}&amp;b=2">x</a>` };
  assert.equal((await f.run("dia_cdp", { ...target, method: "DOM.getOuterHTML", params: {} })).result.outerHTML, '<a href="https://h.test/?a=1&amp;access_token=[redacted]&amp;b=2">x</a>');
});

test("a script's list, joined with bare commas, loses only its secrets", async t => {
  const f = fixture(t), { tabId } = await f.open();
  f.executed = String([`https://a.test/dl?sig=${SECRET}`, "https://b.test/page", `https://c.test/?password=${SECRET}`, "https://d.test/other", "Total 42"]);
  assert.equal((await f.run("dia_tab_execute", { tabId, javascript: "x" })).result,
    "https://a.test/dl?sig=[redacted],https://b.test/page,https://c.test/?password=[redacted],https://d.test/other,Total 42");
});

test("listings report a private address cut, compact and full", async t => {
  const f = fixture(t), { windowId, tabId } = await f.open();
  f.inventory.find(window => window.id === windowId).activeTabId = tabId;
  const compact = await f.run("dia_windows");
  assert.match(compact.windows.find(row => row.id === windowId).activeTab, /^https:\/\/preview\.test\/app\?_token=/);
  assert.equal((await f.run("dia_windows", { detail: "full" })).error, undefined);
  assert.equal((await f.run("dia_profiles")).error, undefined);
  const full = await f.run("dia_profiles", { detail: "full" });
  assert.equal(full.profiles.find(row => row.windowId === windowId).tabs.find(tab => tab.id === tabId).url, URL_OUT);
});

test("recreating a tab reopens the real address, and its cleanup error is cut", async t => {
  const f = fixture(t), { targetId } = await f.open();
  f.closeError = `cannot close ${URL_IN}`;
  const result = await f.run("dia_tab_recreate", { targetId, closeOld: true });
  assert.equal(result.error, undefined);
  assert.equal(result.cleanupError, `cannot close ${URL_OUT}`);
  assert.deepEqual(f.navigated, [URL_IN, URL_IN]);
});

test("failed navigations report the address cut", async t => {
  const f = fixture(t), { targetId } = await f.open();
  f.navigateError = `Cannot navigate to ${URL_IN}`;
  for (const [tool, args] of [["dia_window_create", {}], ["dia_tab_create", { target: "agent" }], ["dia_navigate", { targetId }], ["dia_cdp", { targetId, method: "Page.navigate", params: { url: URL_IN } }]]) {
    const { error } = await f.run(tool, { profileName: "Charlie", url: URL_IN, ...args });
    assert.ok(error?.includes(`Cannot navigate to ${URL_OUT}`), `${tool}: ${error}`);
  }
  assert.ok(f.navigated.length === 5 && f.navigated.every(url => url === URL_IN));
});

test("a raw navigation history reports an OAuth callback's code and state cut", async t => {
  const f = fixture(t), { targetId } = await f.open(), target = { profileName: "Charlie", targetId };
  const ordinary = [
    { id: 1, url: "https://github.com/pill-tech/pill/issues?state=open", userTypedURL: "https://github.com/pill-tech/pill/issues?state=open", title: "Issues", transitionType: "typed" },
    { id: 2, url: "https://shop.example/checkout", userTypedURL: "https://shop.example/promo?code=SAVE10", title: "Checkout", transitionType: "typed" }];
  f.history = { currentIndex: 4, entries: [...ordinary,
    { id: 3, url: "http://127.0.0.1:51180/callback", userTypedURL: `http://127.0.0.1:51180//callback?code=${SECRET}&state=${SECRET}`, title: "Signed in", transitionType: "typed" },
    { id: 4, url: `http://127.0.0.1:51180/callback?code=${SECRET}`, userTypedURL: `http://127.0.0.1:51180/callback?code=${SECRET}`, title: `127.0.0.1:51180/callback?code=${SECRET}`, transitionType: "link" },
    { id: 5, url: "https://app.test/cb", userTypedURL: `https://user:${SECRET}@app.test/cb?code=4111111111111111&scope=email#access_token=${SECRET}`, title: "App", transitionType: "link" },
    { id: 6, url: "http://app.test:8080/done", userTypedURL: "", title: `app.test:8080/done?code=${SECRET}`, transitionType: "link" },
    { id: 7, url: "https://app.test/home", userTypedURL: "", title: `app.test/signin-oidc?code=${SECRET}&scope=openid email`, transitionType: "link" },
    { id: 8, url: `http://[::ffff:7f00:1]:51180/done?code=${SECRET}`, userTypedURL: "", title: "Done", transitionType: "link" }] };
  const reply = await f.run("dia_cdp", { ...target, method: "Page.getNavigationHistory", params: {} });
  assert.equal(reply.method, "Page.getNavigationHistory");
  assert.deepEqual(reply.result, { currentIndex: 4, entries: [...ordinary,
    { ...f.history.entries[2], userTypedURL: "http://127.0.0.1:51180//callback?code=[redacted]&state=[redacted]" },
    { ...f.history.entries[3], url: "http://127.0.0.1:51180/callback?code=[redacted]", userTypedURL: "http://127.0.0.1:51180/callback?code=[redacted]", title: "127.0.0.1:51180/callback?code=[redacted]" },
    { ...f.history.entries[4], userTypedURL: "https://[redacted]@app.test/cb?code=[redacted]&scope=email#access_token=[redacted]" },
    { ...f.history.entries[5], title: "app.test:8080/done?code=[redacted]" },
    { ...f.history.entries[6], title: "app.test/signin-oidc?code=[redacted]&scope=openid email" },
    { ...f.history.entries[7], url: "http://[::ffff:7f00:1]:51180/done?code=[redacted]" }] });
});

test("only a raw navigation history cuts a callback: a failed page's address and other commands keep it", async t => {
  const f = fixture(t), { targetId } = await f.open(), target = { profileName: "Charlie", targetId };
  const url = "http://127.0.0.1:51180/callback?code=from-history";
  f.history = { currentIndex: 0, entries: [{ id: 1, url, userTypedURL: url, title: "127.0.0.1", transitionType: "typed" }] };
  f.evaluated = { url: "chrome-error://chromewebdata/", title: "127.0.0.1", readyState: "complete", text: "refused" };
  const state = await f.run("dia_page_state", target);
  assert.equal(state.result.url, url); assert.equal(state.result.isErrorPage, true);
  f.cdpResult = { entries: [{ url }] };
  Object.assign(f.targets.find(page => page.targetId === targetId), { url, title: url });
  const other = await f.run("dia_cdp", { ...target, method: "DOM.getDocument", params: {} });
  assert.deepEqual(other.result, f.cdpResult); assert.equal(other.target.url, url); assert.equal(other.target.title, url);
  assert.equal((await f.run("dia_cdp", { ...target, method: "Page.getNavigationHistory", params: {} })).result.entries[0].url, "http://127.0.0.1:51180/callback?code=[redacted]");
});

test("a raw navigation history's own fields don't repeat a callback it cuts, and a page's live address stays whole", async t => {
  const f = fixture(t), { targetId } = await f.open(), target = { profileName: "Charlie", targetId };
  const binding = [...f.tabBindings.values()].find(candidate => candidate.targetId === targetId);
  const left = "https://app.test/cb?code=from-left&x=1", live = "http://127.0.0.1:51180/callback?code=from-live";
  const leftCut = "https://app.test/cb?code=[redacted]&x=1", liveCut = "http://127.0.0.1:51180/callback?code=[redacted]";
  const entries = [{ id: 10, url: live, userTypedURL: live, title: live, transitionType: "typed" }, { id: 11, url: left, userTypedURL: left, title: "App", transitionType: "typed" }];
  Object.assign(f.targets.find(page => page.targetId === targetId), { url: live, title: live.slice(7) });
  f.evaluated = { url: live, title: "App", readyState: "complete", text: "" };
  const page = { ...target, method: "Page.getNavigationHistory", params: {} };

  // Back to an older entry.
  f.history = { currentIndex: 0, entries };
  const returned = () => { binding.nav = { entryId: 11, index: 1, entryIds: [10, 11] }; delete binding.pendingNavigation; };
  returned();
  const back = await f.run("dia_cdp", page);
  assert.deepEqual(back.navigationChange, { kind: "history", from: leftCut, to: liveCut, entryId: 10, transitionType: "typed" });
  assert.equal(back.target.url, liveCut); assert.equal(back.target.title, liveCut.slice(7)); assert.equal(back.target.targetId, targetId);
  assert.ok(!JSON.stringify(back).includes("from-"));
  returned();
  const state = await f.run("dia_page_state", target);
  assert.equal(state.result.url, live); assert.equal(state.target.url, live);
  assert.equal(state.navigationChange.to, live); assert.equal(state.navigationChange.from, leftCut);

  // Someone else opened a page.
  f.history = { currentIndex: 1, entries: [{ ...entries[1], id: 10 }, { ...entries[0], id: 11 }] };
  binding.nav = { entryId: 10, index: 0, entryIds: [10] }; delete binding.pendingNavigation;
  const outside = await f.run("dia_cdp", page);
  assert.deepEqual(outside.navigatedOutsideSession, { from: leftCut, to: liveCut, entryId: 11, transitionType: "typed" });
  assert.ok(!JSON.stringify(outside).includes("from-"));
  const blocked = await f.run("dia_evaluate", { ...target, expression: "1" });
  assert.equal(blocked.actionPerformed, false);
  assert.equal(blocked.navigatedOutsideSession.from, leftCut); assert.equal(blocked.navigatedOutsideSession.to, live);
  // What the binding keeps is not the cut copy.
  assert.equal(binding.pendingNavigation.change.from, left);
});

test("a raw navigation history's own fields are judged by its current entry", async t => {
  const f = fixture(t), { targetId } = await f.open(), page = { profileName: "Charlie", targetId, method: "Page.getNavigationHistory", params: {} };
  const binding = [...f.tabBindings.values()].find(candidate => candidate.targetId === targetId);
  const typed = "https://app.test/done?code=from-typed", typedCut = "https://app.test/done?code=[redacted]", url = "https://app.test/done";
  const entry = { id: 10, url, userTypedURL: typed, title: "Signed in", transitionType: "typed" };
  const before = { id: 9, url: "https://b.test/", userTypedURL: "", title: "Before", transitionType: "link" }, after = { ...before, id: 11, url: "https://app.test/home", title: "Home" };
  const history = { currentIndex: 1, entries: [before, entry, after] };
  const read = async (target, guardUrl = url) => {
    Object.assign(f.targets.find(candidate => candidate.targetId === targetId), target);
    // The guard reads the history first, then the command does.
    let reads = 0;
    f.history = { ...history, get entries() { return reads++ ? history.entries : [before, { ...entry, url: guardUrl }, after]; } };
    binding.nav = { entryId: 11, index: 2, entryIds: [9, 10, 11] }; delete binding.pendingNavigation;
    const reply = await f.run("dia_cdp", page);
    assert.equal(reply.result.entries[1].userTypedURL, typedCut); assert.equal(reply.target.targetId, targetId);
    assert.ok(!JSON.stringify(reply).includes("from-"), JSON.stringify(reply));
    return reply;
  };
  // A title that is no address, which only the entry's typed address shows to hold a sign-in's code.
  assert.equal((await read({ url, title: "Signed in ?code=from-title" })).target.title, "Signed in ?code=[redacted]");
  // Read just before the page took the code out of its address.
  const early = await read({ url: typed, title: "app.test/done?code=from-title" }, typed);
  assert.equal(early.target.url, typedCut); assert.equal(early.target.title, "app.test/done?code=[redacted]");
  assert.equal(early.navigationChange.to, typedCut);
  // The page then left as well, before the command read the history.
  history.currentIndex = 2;
  const moved = await read({ url: typed, title: "Signed in ?code=from-title" }, typed);
  assert.equal(moved.target.url, typedCut); assert.equal(moved.target.title, "Signed in ?code=[redacted]");
});

test("a raw navigation history's fields keep an ordinary address", async t => {
  const f = fixture(t), { targetId } = await f.open(), url = "https://github.com/pill-tech/pill/issues?state=open";
  const binding = [...f.tabBindings.values()].find(candidate => candidate.targetId === targetId);
  Object.assign(f.targets.find(page => page.targetId === targetId), { url, title: "Issues ?state=open" });
  f.history = { currentIndex: 0, entries: [{ id: 10, url, title: "Issues", transitionType: "typed" }, { id: 11, url: "https://shop.example/cart?code=SAVE10", title: "Cart", transitionType: "link" }] };
  binding.nav = { entryId: 11, index: 1, entryIds: [10, 11] }; delete binding.pendingNavigation;
  const reply = await f.run("dia_cdp", { profileName: "Charlie", targetId, method: "Page.getNavigationHistory", params: {} });
  assert.deepEqual(reply.navigationChange, { kind: "history", from: "https://shop.example/cart?code=SAVE10", to: url, entryId: 10, transitionType: "typed" });
  assert.equal(reply.target.url, url); assert.equal(reply.target.title, "Issues ?state=open");
  assert.deepEqual(reply.result, f.history);
});

test("an address copied back from a reply is refused before anything is looked up or opened", async t => {
  const f = fixture(t), { targetId, tabId } = await f.open(), opened = f.navigated.length, windows = f.inventory.length;
  const real = f.targets.find(page => page.targetId === targetId).url;
  for (const url of [URL_OUT, "https://[redacted]@h.test/", "https://h.test/?next=https%3A%2F%2Fi.test%2F%3Ftoken%3D[redacted]"]) {
    for (const [tool, args] of [["dia_window_create", { keepOpen: false }], ["dia_tab_create", { target: "agent" }], ["dia_tab_create", { target: "main" }], ["dia_navigate", { targetId }],
      ["dia_navigate", { tabId }], ["dia_cdp", { targetId, method: "Page.navigate", params: { url } }]]) {
      const { error } = await f.run(tool, { profileName: "Charlie", url, ...args });
      assert.match(error ?? "", new RegExp(`^${tool} refuses this address: it holds \\[redacted\\].*Use the original address`), `${tool} ${url}`);
      assert.ok(!error.includes("h.test") && !error.includes("preview.test"), "the address is not quoted");
    }
  }
  assert.equal(f.navigated.length, opened); assert.equal(f.inventory.length, windows);
  assert.equal(f.targets.find(page => page.targetId === targetId).url, real, "the tab stays where it was");
  // The way out for an address that does hold the text, and the text alone elsewhere.
  for (const url of ["https://h.test/search?q=%5Bredacted%5D", "https://h.test/redacted", "https://h.test/?q=[REDACTED]"]) {
    assert.equal((await f.run("dia_navigate", { profileName: "Charlie", targetId, url })).error, undefined, url);
    assert.equal(f.navigated.at(-1), url);
  }
});

test("a tab whose own address holds the text can still be recreated", async t => {
  const f = fixture(t), { targetId, tabId } = await f.open(), own = "https://h.test/search?q=[redacted]";
  f.targets.find(page => page.targetId === targetId).url = own;
  for (const window of f.inventory) for (const profile of window.profiles) for (const tab of profile.tabs) if (tab.id === tabId) tab.url = own;
  assert.equal((await f.run("dia_tab_recreate", { targetId, closeOld: true })).error, undefined);
  assert.equal(f.navigated.at(-1), own);
});

test("an address whose number a reply showed as a card is refused, and the real one is opened", async t => {
  const f = fixture(t), { targetId } = await f.open(), opened = f.navigated.length, real = "https://h.test/orders/1700000000004";
  f.evaluated = real;
  const shown = (await f.run("dia_evaluate", { profileName: "Charlie", targetId, expression: "location.href" })).result.result.value;
  assert.equal(shown, "https://h.test/orders/•••• 0004");
  for (const [tool, args] of [["dia_window_create", { keepOpen: false }], ["dia_tab_create", { target: "agent" }], ["dia_navigate", { targetId }], ["dia_cdp", { targetId, method: "Page.navigate", params: { url: shown } }]]) {
    const { error } = await f.run(tool, { profileName: "Charlie", url: shown, ...args });
    assert.match(error ?? "", new RegExp(`^${tool} refuses this address: it holds ••••, which replaced a number.*%E2%80%A2`), tool);
    assert.ok(!error.includes("h.test"), "the address is not quoted");
  }
  assert.equal(f.navigated.length, opened);
  for (const url of [real, "https://h.test/?q=%E2%80%A2%E2%80%A2%E2%80%A2%E2%80%A2"]) {
    assert.equal((await f.run("dia_navigate", { profileName: "Charlie", targetId, url })).error, undefined, url);
    assert.equal(f.navigated.at(-1), url);
  }
});

test("a script's flat list of several fields hides a password that is not the last of them", async t => {
  const f = fixture(t), { targetId } = await f.open();
  f.evaluated = ["name", "password", "value", "S3CR3T", "name", "email", "value", "bob"];
  assert.deepEqual((await f.run("dia_evaluate", { profileName: "Charlie", targetId, expression: "fields" })).result.result.value,
    ["name", "password", "value", "[redacted]", "name", "email", "value", "[redacted]"]);
});

test("a page's text is redacted before it is cut to 20,000 characters", async t => {
  const f = fixture(t), { targetId } = await f.open(), page = { url: "https://h.test/", title: "Page", readyState: "complete" };
  const read = async () => (await f.run("dia_page_state", { profileName: "Charlie", targetId })).result;
  // f.run fails on any reply that holds S3CR3T. The page sends up to 30,000 characters, and either end may fall in a secret.
  for (const end of [20_000, 30_000]) for (const into of [9, 12, 16, 20, 25]) {
    const text = `${"-".repeat(end - into - 1)} https://user:S3CR3Tpass@h.test/ ${"+".repeat(15_000)}`.slice(0, 30_000);
    f.evaluated = { ...page, text };
    const shown = (await read()).text;
    assert.ok(shown.length >= 19_900 && shown.length <= 20_010, `${end} ${into}: ${shown.length}`);
    assert.ok(!shown.includes("user:"), `${end} ${into}`);
  }
  // Links whose tokens are most of the page: what is left once they are cut is far shorter, and is still shown.
  const link = `{"url":"https://h.test/a?X-Amz-Security-Token=${"S3CR3T".repeat(150)}&x=1"},\n`, cut = `{"url":"https://h.test/a?X-Amz-Security-Token=[redacted]&x=1"},\n`;
  f.evaluated = { ...page, text: link.repeat(40).slice(0, 30_000) };
  const links = (await read()).text, whole = Math.floor(20_000 / link.length);
  assert.ok(links.startsWith(cut.repeat(whole)) && cut.repeat(whole + 1).startsWith(links), links);
  f.evaluated = { ...page, text: "short https://user:S3CR3Tpass@h.test/" }; assert.equal((await read()).text, "short https://[redacted]@h.test/");
  f.evaluated = { ...page, text: "" }; assert.deepEqual(await read(), { ...page, text: "" });
});
