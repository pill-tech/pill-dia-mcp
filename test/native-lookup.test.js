import { mock, test } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";

// Guard before importing dia.js so a missing injection cannot reach real Dia.
const forbidNative = () => assert.fail("native subprocess forbidden in lookup tests");
const guardedExecFile = mock.fn(forbidNative);
guardedExecFile[promisify.custom] = forbidNative;
childProcess.execFile = guardedExecFile;
syncBuiltinESMExports();
const { closeDiaTab, focusDiaTab, executeDiaJavascript } = await import("../src/dia.js");

const javascript = "'script with quotes';\n42";
const diaFront = { name: "Dia", bundleId: "company.thebrowser.dia", pid: 7 };
const operations = [
  { name: "close", invoke: (id, run) => closeDiaTab(id, { run }), operation: id => `close Dia tab ${id}` },
  { name: "focus", invoke: (id, run) => focusDiaTab(id, { run, frontmost: async () => diaFront }), operation: id => `focus tab ${id}` },
  { name: "execute", invoke: (id, run) => executeDiaJavascript(id, javascript, { run }), operation: id => `execute JavaScript in Dia tab ${id}` }
];

async function capture(operation, id) {
  let source;
  await operation.invoke(id, async (value, label) => {
    source = value;
    assert.equal(label, operation.operation(id));
    return { profileName: "lima", response: {} };
  });
  return source;
}

function fixture({ windowCount = 25, profileCount = 4, tabCount = 4, bulk = ids => ids, afterBulk = () => {} } = {}) {
  const calls = { bulk: 0, windows: 0, profiles: 0, tabs: 0, id: 0, index: 0 };
  const actions = [], metadata = [];
  function collection(items, kind) {
    return new Proxy(() => { calls[kind]++; return items; }, {
      get(target, key) {
        if (typeof key === "string" && /^\d+$/.test(key)) { calls.index++; return items[Number(key)]; }
        return Reflect.get(target, key);
      }
    });
  }
  let nextId = 0;
  const windows = Array.from({ length: windowCount }, (_, wi) => {
    const profiles = Array.from({ length: profileCount }, (_, pi) => {
      const tabs = Array.from({ length: tabCount }, () => {
        const tab = { nativeId: ++nextId };
        return Object.assign(tab, {
          id: () => { calls.id++; return tab.nativeId; },
          title: () => `title ${tab.nativeId}`,
          url: () => "about:blank",
          close: () => actions.push({ name: "close", tab }),
          focus: () => actions.push({ name: "focus", tab }),
          execute: options => { actions.push({ name: "execute", tab, options }); return 42; }
        });
      });
      return { name: () => `profile ${wi}/${pi}`, tabList: tabs, tabs: collection(tabs, "tabs") };
    });
    return { profileList: profiles, profiles: collection(profiles, "profiles") };
  });
  const W = collection(windows, "windows");
  W.profiles = { tabs: { id: () => {
    calls.bulk++;
    const ids = bulk(windows.map(w => w.profileList.map(p => p.tabList.map(t => t.nativeId))));
    afterBulk(windows);
    return ids;
  } } };
  const lastProfile = windows.at(-1)?.profileList.at(-1);
  const target = lastProfile?.tabList.at(-1);
  const run = async source => JSON.parse(runInNewContext(source, {
    Application: bundleId => { assert.equal(bundleId, "company.thebrowser.dia"); return { windows: W }; },
    console: { log: value => metadata.push(value) }
  }));
  return { calls, actions, metadata, windows, target, run };
}

for (const operation of operations) {
  test(`${operation.name}: generated source bulk-reads ids before the fallback walk`, async () => {
    const source = await capture(operation, "400");
    assert.match(source, /Dia\.windows\.profiles\.tabs\.id\(\)/);
    const bulkPath = source.slice(0, source.indexOf("if (!found) {"));
    assert.doesNotMatch(bulkPath, /Dia\.windows\(\)|w\.profiles\(\)|p\.tabs\(\)/);
  });

  test(`${operation.name}: last of 400 tabs takes one bulk call and constant element calls`, async () => {
    const f = fixture();
    const result = await operation.invoke("400", f.run);
    assert.deepEqual(f.calls, { bulk: 1, windows: 0, profiles: 0, tabs: 0, id: 1, index: 3 });
    assert.equal(f.actions.length, 1);
    assert.equal(f.actions[0].tab, f.target);
    assert.equal(f.actions[0].name, operation.name);
    if (operation.name === "close") assert.deepEqual(result, {
      tabId: "400", profileName: "profile 24/3", title: "title 400", url: "about:blank", closed: true, route: "native_tab_close"
    });
    // The sandbox has no window id, index, active tab or ObjC: the guarded
    // foregrounding steps fall back and the injected frontmost app decides
    // whether Dia is in front. Without a window id, or a read showing Dia was
    // already frontmost, the window itself is unconfirmed, so focus fails closed.
    if (operation.name === "focus") assert.deepEqual(result, { tabId: "400", profile: "profile 24/3", windowId: null, focused: false,
      appFrontmost: true, windowFrontmost: false, tabActive: true, frontmostApp: { name: "Dia", bundleId: "company.thebrowser.dia" },
      warning: "Dia is in front, but this window's id could not be read, so it could not be confirmed as Dia's front window. Do not send desktop keystrokes or clicks; they would not reach Dia." });
    if (operation.name === "execute") {
      assert.deepEqual(result, { tabId: "400", result: "42" });
      assert.deepEqual(JSON.parse(JSON.stringify(f.actions[0].options)), { javascript });
      assert.deepEqual(f.metadata.filter(line => line.startsWith("DIA_PROFILE_METADATA:")), ['DIA_PROFILE_METADATA:"profile 24/3"']);
    }
  });

  test(`${operation.name}: missing id keeps the error and never walks or acts`, async () => {
    const f = fixture();
    await assert.rejects(operation.invoke("missing", f.run), { message: "Unknown Dia tab: missing" });
    assert.deepEqual(f.calls, { bulk: 1, windows: 0, profiles: 0, tabs: 0, id: 0, index: 0 });
    assert.deepEqual(f.actions, []);
  });

  test(`${operation.name}: a moved tab is verified then found by one early-exiting walk`, async () => {
    const f = fixture({ afterBulk: windows => {
      const first = windows[0].profileList[0].tabList, last = windows.at(-1).profileList.at(-1).tabList;
      [first[0], last[3]] = [last[3], first[0]];
    } });
    await operation.invoke("400", f.run);
    assert.deepEqual(f.calls, { bulk: 1, windows: 1, profiles: 1, tabs: 1, id: 2, index: 3 });
    assert.equal(f.actions.length, 1);
    assert.equal(f.actions[0].tab, f.target);
  });

  test(`${operation.name}: a removed indexed tab falls back without acting on a neighbor`, async () => {
    const f = fixture({ afterBulk: windows => windows.at(-1).profileList.at(-1).tabList.pop() });
    await assert.rejects(operation.invoke("400", f.run), { message: "Unknown Dia tab: 400" });
    assert.equal(f.calls.bulk, 1);
    assert.equal(f.calls.windows, 1);
    assert.deepEqual(f.actions, []);
  });

  test(`${operation.name}: duplicate ids select the first window/profile/tab`, async () => {
    const f = fixture();
    const first = f.windows[0].profileList[0].tabList[0];
    first.nativeId = 400;
    await operation.invoke("400", f.run);
    assert.equal(f.actions[0].tab, first);
    assert.equal(f.calls.id, 1);
    assert.equal(f.calls.windows, 0);
  });

  test(`${operation.name}: string ids are quoted and compared exactly`, async () => {
    const f = fixture();
    const id = 'tab "quoted" \\ path\n';
    f.target.nativeId = id;
    await operation.invoke(id, f.run);
    assert.equal(f.actions[0].tab, f.target);
    assert.equal(f.calls.id, 1);
  });

  for (const [shape, bulk] of [
    ["flat ids", ids => ids.flat(2)],
    ["omitted window dimension", ids => ids.flat()],
    ["scalar id", () => 400],
    ["extra nesting", ids => [ids]],
    ["unsupported bulk specifier", () => { throw new Error("bulk unavailable"); }]
  ]) test(`${operation.name}: ${shape} uses one fallback walk`, async () => {
    const f = fixture({ bulk });
    await operation.invoke("400", f.run);
    assert.equal(f.actions.length, 1);
    assert.equal(f.actions[0].tab, f.target);
    assert.equal(f.calls.bulk, 1);
    assert.equal(f.calls.windows, 1);
  });

  for (const [label, dimensions] of [
    ["no windows", { windowCount: 0 }],
    ["no profiles", { profileCount: 0 }],
    ["no tabs", { tabCount: 0 }]
  ]) test(`${operation.name}: ${label} keeps the unknown-tab error without walking`, async () => {
    const f = fixture(dimensions);
    await assert.rejects(operation.invoke("missing", f.run), { message: "Unknown Dia tab: missing" });
    assert.equal(f.calls.bulk, 1);
    assert.equal(f.calls.windows, 0);
    assert.deepEqual(f.actions, []);
  });
}

test("close keeps the empty URL fallback", async () => {
  const f = fixture();
  f.target.url = () => { throw new Error("unreadable URL"); };
  assert.equal((await closeDiaTab("400", { run: f.run })).url, "");
});

test("execute keeps its scripting error and profile metadata", async () => {
  const f = fixture();
  f.target.execute = () => { throw new Error("JavaScript disabled"); };
  await assert.rejects(executeDiaJavascript("400", javascript, { run: f.run }), {
    message: "Unable to execute JavaScript in Dia tab 400 through Dia scripting: JavaScript disabled"
  });
  assert.deepEqual(f.metadata.filter(line => line.startsWith("DIA_PROFILE_METADATA:")), ['DIA_PROFILE_METADATA:"profile 24/3"']);
});

test("focus with an injected runner and no frontmost reader never reads macOS and never claims focus", async () => {
  const f = fixture();
  const result = await focusDiaTab("400", { run: f.run });
  assert.equal(guardedExecFile.mock.callCount(), 0);
  assert.equal(result.focused, false);
  assert.equal(result.frontmostApp, null);
  assert.match(result.warning, /Could not confirm that Dia is the frontmost app/);
  assert.deepEqual(f.actions.map(action => action.name), ["focus"]);
});
