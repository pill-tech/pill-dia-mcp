import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as windows from '../src/windows.js';
import { createWindowSweeper } from '../src/window-sweep.js';
import { createBridge } from '../src/server.js';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { execFileSync } from 'node:child_process';

// Verbatim live 90293ba module, with only its relative imports rebound. Offbox
// does not carry git objects; exercise the actual old reader and sweep together.
const legacySource = readFileSync(new URL('./fixtures/windows-90293ba.js.txt', import.meta.url), 'utf8')
  .replace(/from "(\.\/[^"]+)"/g, (_, path) => `from "${new URL(`../src/${path.slice(2)}`, import.meta.url).href}"`);
const legacyUrl = `data:text/javascript;base64,${Buffer.from(legacySource).toString('base64')}`;
const legacy = await import(legacyUrl);
const factorySource = readFileSync(new URL('./fixtures/agent-window-90293ba.js.txt', import.meta.url), 'utf8')
  .replace(/from "(\.\/[^"]+)"/g, (_, path) => `from "${path === './windows.js' ? legacyUrl : new URL(`../src/${path.slice(2)}`, import.meta.url).href}"`);
const { createAgentWindowFactory: legacyFactory } = await import(`data:text/javascript;base64,${Buffer.from(factorySource).toString('base64')}`);
const now = Date.parse('2026-11-16T12:00:00Z');
const seed = 'about:blank#dia-agent-window-mixed-version';
const bank = 'https://bank.test/challenge';
const page = (id, url) => ({ id, profiles: [{ name: 'Alpha', tabs: [{ id: 'tab', url }] }] });

function fixture(t, id, ageMs, url) {
  const dir = mkdtempSync(join(tmpdir(), 'dia-mixed-version-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inventory = [page(id, url)], targets = async () => [{ targetId: 'target', url }];
  const createdAt = new Date(now - ageMs).toISOString();
  const closed = [], readRegistry = () => windows.readRegistry(dir);
  const register = (windowId, entry) => windows.registerWindow(windowId, { ...entry, dir });
  const unregisterPending = value => windows.unregisterPendingWindow(value, dir);
  const options = { dir, now: () => now, alive: pid => pid === 1, readRegistry, register,
    registerIfAbsent: (windowId, entry) => windows.registerWindowIfAbsent(windowId, { ...entry, dir }),
    retain: (windowId, entry) => windows.retainConflictedWindow(windowId, entry, dir),
    unregister: windowId => windows.unregisterWindow(windowId, dir), unregisterPending,
    readInventory: async () => ({ inventory }), targets,
    close: async windowId => closed.push(['window', windowId]),
    closeTarget: async targetId => closed.push(['target', targetId]),
    sweepAgentWindows: windows.sweepAgentWindows, logger: () => {} };
  register(id, { pid: 99, profileName: 'Alpha', createdAt });
  const ordinary = readFileSync(join(dir, `${id}.json`), 'utf8');
  const pending = keepOpen => windows.registerPendingWindow(seed, { pid: 99, profileName: 'Alpha',
    createdAt, keepOpen, seedTargetId: 'target', dir });
  const oldSweep = async registry => legacy.sweepAgentWindows({ ...options, windows: inventory,
    registry: registry || legacy.readRegistry(dir), refreshRegistry: () => legacy.readRegistry(dir),
    readWindows: async () => inventory,
    register: (windowId, entry) => legacy.registerWindow(windowId, { ...entry, dir }),
    unregister: windowId => legacy.unregisterWindow(windowId, dir) });
  return { dir, inventory, targets, createdAt, closed, readRegistry, register, ordinary, pending, options, oldSweep };
}

// Protection must not depend on directory order or whether an old snapshot
// predates publication. Old readers should see one ordinary protected owner.
for (const id of ['a-window', 'z-window']) for (const staleSnapshot of [false, true]) {
  for (const mode of ['expired conflict', 'young sweep recovery', 'young resolver recovery']) {
    test(`mixed 90293ba sweep preserves ${mode}: id=${id}, staleSnapshot=${staleSnapshot}`, async t => {
      const conflict = mode === 'expired conflict';
      const f = fixture(t, id, conflict ? 3_600_000 : 600_000, conflict ? seed : bank);
      f.pending(conflict);
      const oldSnapshot = legacy.readRegistry(f.dir);
      const unregisterPending = value => {
        const raw = JSON.parse(readFileSync(join(f.dir, `${id}.json`), 'utf8'));
        assert.equal(raw.keepOpen, true, 'old-reader protection must be in the owner file before pending deletion');
        f.options.unregisterPending(value);
      };
      if (mode === 'young resolver recovery') {
        await windows.resolvePendingWindows(f.inventory, f.readRegistry(), { register: f.register,
          refreshRegistry: f.readRegistry, unregisterPending,
          ownerAlive: f.options.alive, targets: f.targets });
      } else await createWindowSweeper({ ...f.options, unregisterPending }).run('startup');
      assert.deepEqual(f.closed, []);
      assert.equal(f.readRegistry().some(entry => entry.pending), false);
      const [owner] = f.readRegistry();
      assert.equal(owner.closing, undefined, 'compatibility fence is not a native close');
      assert.equal(conflict ? owner.keepOpen : owner.recoveredFromPending, true);
      assert.equal(legacy.readRegistry(f.dir).filter(entry => entry.windowId === id).length, 1,
        'legacy recovery signals cannot shadow the real owner');
      assert.deepEqual(JSON.parse(readFileSync(join(f.dir, `${id}.json`), 'utf8')),
        { ...JSON.parse(f.ordinary), keepOpen: true }, 'only protection changes; owner metadata is preserved');
      await f.oldSweep(staleSnapshot ? oldSnapshot : undefined);
      assert.deepEqual(f.closed, [], 'the live old sweeper must preserve the window and its tabs');
      assert.deepEqual(JSON.parse(readFileSync(join(f.dir, `${id}.json`), 'utf8')), { ...JSON.parse(f.ordinary), keepOpen: true });
      await createWindowSweeper(f.options).run('create');
      assert.deepEqual(f.closed, []);
    });
  }
}

for (const kind of ['retained', 'recovery']) for (const live of [false, true]) {
  test(`mixed 90293ba sweep honors ${kind} fence after ${live ? 'live owner transfer' : 'owner replacement'}`, async t => {
    const f = fixture(t, 'a-window', 600_000, bank);
    const original = f.readRegistry()[0];
    if (kind === 'retained') windows.retainConflictedWindow('a-window', original, f.dir);
    else f.register('a-window', { ...original, recoveredFromPending: true, seed, seedTargetId: 'target', preserveOwner: true });
    f.register('a-window', { ...original, pid: live ? 1 : 98, keepOpen: false });
    await f.oldSweep();
    assert.deepEqual(f.closed, []);
    assert.equal(f.readRegistry()[0].pid, live ? 1 : 98);
  });
}

test('new sweeps can still close a proven recovered seed behind a legacy fence', async t => {
  const f = fixture(t, 'a-window', 600_000, seed);
  f.pending(false);
  let remaining = f.inventory;
  await windows.sweepAgentWindows({ ...f.options, windows: f.inventory, registry: f.readRegistry(),
    refreshRegistry: f.readRegistry, now, readWindows: async () => remaining,
    closeTarget: async id => { f.closed.push(['target', id]); remaining = []; } });
  assert.deepEqual(f.closed, [['target', 'target']]);
  assert.deepEqual(f.readRegistry(), []);
  assert.deepEqual(legacy.readRegistry(f.dir), [], 'successful cleanup removes the legacy fence too');
});

test('recovery fence preserves actual closing state for both versions', t => {
  const f = fixture(t, 'a-window', 600_000, seed);
  f.register('a-window', { ...f.readRegistry()[0], recoveredFromPending: true, seed,
    closing: true, preserveOwner: true });
  assert.equal(f.readRegistry()[0].closing, true);
  assert.ok(legacy.readRegistry(f.dir).some(entry => entry.closing));
  f.options.unregister('a-window');
  assert.deepEqual(legacy.readRegistry(f.dir), []);
});

async function protectLiveOwner(f, mode) {
  f.options.alive = pid => pid === process.pid || pid === 1;
  f.register('a-window', { pid: process.pid, createdAt: f.createdAt, profileName: 'Alpha' });
  if (mode === 'expired conflict') {
    f.pending(true);
    await createWindowSweeper(f.options).run('startup');
  } else {
    windows.registerPendingWindow(seed, { pid: process.pid, createdAt: f.createdAt,
      profileName: 'Alpha', seedTargetId: 'target', dir: f.dir });
    await windows.resolvePendingWindows(f.inventory, f.readRegistry(), { register: f.register,
      targets: f.targets, refreshRegistry: f.readRegistry, unregisterPending: f.options.unregisterPending });
  }
}

for (const mode of ['expired conflict', 'young recovery']) {
  test(`legacy factory still creates or adopts after live ${mode}`, async t => {
    const f = fixture(t, 'a-window', mode === 'expired conflict' ? 3_600_000 : 600_000, bank);
    await protectLiveOwner(f, mode);
    let newSeed;
    const factory = legacyFactory({ readInventory: async () => ({ inventory: [...f.inventory] }),
      readRegistry: () => legacy.readRegistry(f.dir), sweepAgentWindows: legacy.sweepAgentWindows,
      closeDiaWindow: f.options.close, closeTarget: f.options.closeTarget,
      getBrowserTargets: async () => [...await f.targets(), ...(newSeed ? [{ targetId: 'new-target', url: newSeed }] : [])],
      registerWindow: (id, entry) => legacy.registerWindow(id, { ...entry, dir: f.dir }),
      registerPendingWindow: (value, entry) => legacy.registerPendingWindow(value, { ...entry, dir: f.dir }),
      unregisterPendingWindow: f.options.unregisterPending,
      resolvePendingWindows: legacy.resolvePendingWindows,
      createWindowTarget: async url => {
        newSeed = url;
        const window = page('new-window', url); window.profiles[0].tabs[0].id = 'new-tab';
        f.inventory.push(window);
        return { targetId: 'new-target' };
      } });
    const result = await factory({ profileName: 'Alpha' });
    assert.equal(result.windowId, 'new-window');
    assert.deepEqual(f.closed, []);
    assert.equal(legacy.readRegistry(f.dir).some(entry => entry.pending), false);
    assert.equal(f.readRegistry().some(entry => entry.closing), false);
  });

  test(`legacy window close accepts force after live ${mode}`, async t => {
    const f = fixture(t, 'a-window', mode === 'expired conflict' ? 3_600_000 : 600_000, bank);
    await protectLiveOwner(f, mode);
    const [owner] = legacy.classifyWindows(f.inventory, legacy.readRegistry(f.dir));
    assert.equal(owner.owner, 'this_session');
    assert.equal(owner.closing, undefined);
    const handlers = new Map();
    // This handler is unchanged from 90293ba; bind it to that version's entire
    // registry implementation, including classification and closing guards.
    const bridge = createBridge({ server: { tool: (name, _description, _schema, fn) => handlers.set(name, fn) },
      readInventory: f.options.readInventory, sweepOptions: { dir: f.dir },
      windows: { ...legacy, readRegistry: () => legacy.readRegistry(f.dir),
        registerWindow: (id, entry) => legacy.registerWindow(id, { ...entry, dir: f.dir }),
        unregisterWindow: id => legacy.unregisterWindow(id, f.dir), unregisterPendingWindow: f.options.unregisterPending },
      dia: { closeDiaWindow: f.options.close }, cdp: { getBrowserTargets: f.targets } });
    const result = await handlers.get('dia_window_close')({ windowId: 'a-window', force: true });
    assert.equal(result.isError, undefined);
    assert.equal(JSON.parse(result.content[0].text).closed, true);
    assert.deepEqual(f.closed, [['window', 'a-window']]);
    assert.equal(legacy.readRegistry(f.dir).some(entry => entry.windowId === 'a-window' || entry.pending), false);
    assert.equal(legacy.classifyWindows([page('user', bank)], legacy.readRegistry(f.dir))[0].owner, 'user');
    await bridge.stopSweeps();
  });

  for (const alive of [false, true]) test(`coexisting legacy resolver does not invent closing during ${mode}, live=${alive}`, async t => {
    const f = fixture(t, 'a-window', 600_000, bank);
    const pid = alive ? process.pid : 99;
    f.register('a-window', { pid, createdAt: f.createdAt, profileName: 'Alpha' });
    windows.registerPendingWindow(seed, { pid, createdAt: f.createdAt,
      profileName: 'Alpha', seedTargetId: 'target', keepOpen: mode === 'expired conflict', dir: f.dir });
    const owner = f.readRegistry().find(entry => !entry.pending);
    if (mode === 'expired conflict') windows.retainConflictedWindow('a-window', owner, f.dir);
    else f.register('a-window', { ...owner, recoveredFromPending: true, seed, seedTargetId: 'target', preserveOwner: true });
    assert.equal(f.readRegistry().some(entry => entry.pending), true);
    await legacy.resolvePendingWindows(f.inventory, legacy.readRegistry(f.dir), {
      targets: f.targets, refreshRegistry: () => legacy.readRegistry(f.dir),
      ownerAlive: pid => pid === process.pid,
      register: (id, entry) => legacy.registerWindow(id, { ...entry, dir: f.dir }),
      unregisterPending: f.options.unregisterPending });
    assert.equal(f.readRegistry().some(entry => entry.closing), false);
    assert.equal(JSON.parse(readFileSync(join(f.dir, 'a-window.json'), 'utf8')).closing, undefined);
  });
}

for (const mode of ['retained transfer', 'recovery transfer', 'recovery keep-open']) {
  test(`protection preserves concurrent rename: ${mode}`, async t => {
    const f = fixture(t, 'a-window', 600_000, bank), original = f.readRegistry()[0];
    const write = fs.writeSync;
    let replaced = false;
    t.mock.method(fs, 'writeSync', (...args) => {
      if (!replaced) {
        replaced = true;
        legacy.registerWindow('a-window', { ...original, pid: mode.endsWith('transfer') ? 1 : 99,
          label: 'winning claim', keepOpen: mode === 'recovery keep-open', dir: f.dir });
      }
      return write(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    if (mode.startsWith('retained')) windows.retainConflictedWindow('a-window', original, f.dir);
    else f.register('a-window', { ...original, recoveredFromPending: true, seed, seedTargetId: 'target', preserveOwner: true });
    assert.equal(replaced, true);
    const [owner] = f.readRegistry();
    assert.equal(owner.pid, mode.endsWith('transfer') ? 1 : 99);
    assert.equal(owner.label, 'winning claim');
    assert.equal(owner.keepOpen, mode !== 'recovery transfer');
    if (mode === 'recovery transfer') assert.equal(owner.recoveredFromPending, undefined);
    await f.oldSweep();
    assert.deepEqual(f.closed, []);
  });
}

test('a later real keep-open write is not hidden by recovery compatibility', t => {
  const f = fixture(t, 'a-window', 600_000, bank), original = f.readRegistry()[0];
  f.register('a-window', { ...original, recoveredFromPending: true, seed, seedTargetId: 'target', preserveOwner: true });
  assert.equal(f.readRegistry()[0].keepOpen, false);
  legacy.registerWindow('a-window', { ...original, label: 'handed to owner', keepOpen: true, dir: f.dir });
  assert.equal(f.readRegistry()[0].keepOpen, true);
  assert.equal(f.readRegistry()[0].label, 'handed to owner');
});

for (const pretty of [false, true]) test(`legacy keep-open patch preserves UTF-8 owner metadata, pretty=${pretty}`, t => {
  const f = fixture(t, 'a-window', 600_000, bank);
  const original = { ...f.readRegistry()[0], label: 'مرحبا 漢字 "keepOpen":false' };
  fs.writeFileSync(join(f.dir, 'a-window.json'), JSON.stringify(original, null, pretty ? 2 : undefined));
  windows.retainConflictedWindow('a-window', original, f.dir);
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'a-window.json'), 'utf8')), { ...original, keepOpen: true });
});

for (const profileTabStarted of [false, true]) test(`existing legacy creator preserves a recovery published by another process, profileTabStarted=${profileTabStarted}`, async t => {
  const f = fixture(t, 'user', 600_000, bank);
  f.register('user', { pid: process.pid, profileName: 'Alpha', createdAt: f.createdAt, keepOpen: true });
  let newSeed, navigated = false, resolved = false;
  const targets = () => [{ targetId: 'target', url: bank }, ...(newSeed ? [{ targetId: 'new-target', url: navigated ? bank : newSeed }] : [])];
  const factory = legacyFactory({ readInventory: async () => ({ inventory: structuredClone(f.inventory) }),
    readRegistry: () => legacy.readRegistry(f.dir), sweepAgentWindows: legacy.sweepAgentWindows,
    closeDiaWindow: f.options.close, closeTarget: f.options.closeTarget, getBrowserTargets: async () => targets(),
    resolvePendingWindows: legacy.resolvePendingWindows,
    registerWindow: (id, entry) => {
      const published = legacy.registerWindow(id, { ...entry, dir: f.dir });
      if (id === 'created-window' && !resolved) {
        // The old factory is stopped after owner publication, before pending
        // deletion. Run the complete new resolver in a separate real process.
        const script = `import * as windows from ${JSON.stringify(new URL('../src/windows.js', import.meta.url).href)};
          const dir = ${JSON.stringify(f.dir)}, read = () => windows.readRegistry(dir);
          await windows.resolvePendingWindows(${JSON.stringify(f.inventory)}, read(), {
            targets: async () => ${JSON.stringify(targets())}, refreshRegistry: read,
            register: (id, entry) => windows.registerWindow(id, {...entry, dir}),
            unregisterPending: seed => windows.unregisterPendingWindow(seed, dir)
          });
          const entries = read();
          if (!entries.some(entry => entry.windowId === 'created-window' && entry.recoveredFromPending) ||
            entries.some(entry => entry.pending)) throw new Error('resolution did not complete');`;
        execFileSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 10_000 });
        resolved = true;
      }
      return published;
    },
    registerPendingWindow: (value, entry) => legacy.registerPendingWindow(value, { ...entry, dir: f.dir }),
    unregisterPendingWindow: f.options.unregisterPending,
    createWindowTarget: async url => {
      newSeed = url;
      const window = page('created-window', url); window.profiles[0].tabs[0].id = 'created-tab';
      f.inventory.push(window);
      return { targetId: 'new-target' };
    } });
  const result = await factory({ profileName: 'Alpha' });
  assert.equal(resolved, true);
  navigated = true;
  f.inventory.find(window => window.id === 'created-window').profiles[0].tabs[0].url = bank;
  result.creation.resource.profileTabStarted = profileTabStarted;
  await assert.rejects(result.creation.close(), /Recovered agent window preserved/);
  assert.deepEqual(f.closed, [], 'old failure cleanup cannot close the recovered page');
  assert.equal(legacy.readRegistry(f.dir).some(entry => entry.pending), false);
  assert.equal(legacy.classifyWindows(f.inventory, legacy.readRegistry(f.dir)).find(window => window.id === 'created-window').owner, 'this_session');
});
