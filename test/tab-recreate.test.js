import test from 'node:test';
import assert from 'node:assert/strict';
import { recreateTab } from '../src/tab-recreate.js';
import { logContext, safeLine } from '../src/toollog.js';
import { assertMayCloseWindow } from '../src/window-close.js';
import { createTabHistory } from '../src/error-metadata.js';
import { modalDialogError } from '../src/page-dialogs.js';

const oldId = 'A'.repeat(32), newId = 'B'.repeat(32);
function fixture({ owner = 'this_session', failNew = false, keepOpen = false, closeFails = false, moved = false } = {}) {
  const methods = [], logs = [], created = [], closed = [];
  const old = { type: 'page', targetId: oldId, url: 'https://example.test/private?q=secret', browserContextId: 'context' };
  const entry = { windowId: '1234', pid: 123, createdAt: 'now', profileName: 'Alpha', keepOpen,
    frozen: { targetIds: [oldId] }, lifecycleTargets: [{ targetId: oldId, tabId: 'abcd' }] };
  const registry = owner === 'user' ? [] : [entry];
  const windows = [{ id: '1234', profiles: [{ name: 'Alpha', tabs: [{ id: 'abcd', url: old.url }] }] }];
  let pages = [old], locations = 0;
  const bindings = new Map([['abcd', { tabId: 'abcd', targetId: oldId, windowId: '1234' }]]);
  const deps = {
    targets: async () => { methods.push('Target.getTargets'); return pages; },
    inventory: async () => ({ inventory: windows }), readRegistry: () => registry,
    classify: native => native.map(window => ({ ...window, owner, ownerPid: entry.pid })), bindings,
    getWindowForTarget: async id => { methods.push('Browser.getWindowForTarget'); assert.equal(id, oldId); return { windowId: moved && ++locations > 2 ? 2 : 1 }; },
    assertNotClosing() {},
    create: async args => { created.push(args); pages = [...pages, { ...old, targetId: newId }]; return { tabId: 'def0', targetId: newId, windowId: '5678', keepOpen: args.keepOpen }; },
    check: async replacement => { methods.push('Runtime.evaluate:new'); assert.equal(replacement.targetId, newId); if (failNew) throw new Error('page never answered'); },
    closeTarget: async id => { closed.push(id); if (closeFails) return { success: false }; pages = pages.filter(page => page.targetId !== id); return { success: true }; },
    closeEmptyWindow: async current => { assert.equal(current, entry); return { closed: true }; }
  };
  return { deps, methods, logs, created, closed, bindings, registry, navigateOld: url => { pages=pages.map(page=>page.targetId===oldId?{...page,url}:page); },
    run: args => logContext.run({ write: line => logs.push(safeLine(line)) }, () => recreateTab({ targetId: oldId, ...args }, deps)) };
}

test('own tab replaced only after the new one answers; ids, close and hosts-only log', async () => {
  const f = fixture();
  const result = await f.run();
  assert.deepEqual(result, { oldTargetId: oldId, oldWindowId: '1234', newTabId: 'def0', newTargetId: newId,
    newWindowId: '5678', host: 'example.test', keepOpen: false, closedOld: true, closedOldWindow: true });
  assert.deepEqual(f.closed, [oldId]); assert.equal(f.bindings.size, 0);
  assert.equal(f.created[0].url, 'https://example.test/private?q=secret');
  assert.equal(f.created[0].oldWindowId, '1234');
  assert.ok(f.methods.indexOf('Runtime.evaluate:new') < f.methods.lastIndexOf('Target.getTargets'));
  const line = f.logs.find(line => line.name === 'tab.recreate');
  assert.equal(line.ids.targetId, newId); assert.equal(line.ok, true);
  assert.equal(line.props.oldTargetId, oldId); assert.equal(line.props.oldWindowId, '1234');
  assert.equal(line.props.oldOwner, 'this_session'); assert.equal(line.props.oldFrozen, true);
  assert.equal(line.props.outcome, 'replaced');
  assert.deepEqual(Object.keys(line.props.phaseMs), ['resolve', 'create', 'check', 'close']);
  assert.doesNotMatch(JSON.stringify(line), /private|secret|https:/);
});
test('orphaned keepOpen tab is recreated with keepOpen', async () => {
  const f = fixture({ owner: 'orphaned_agent', keepOpen: true });
  assert.equal((await f.run()).keepOpen, true);
  assert.equal(f.created[0].keepOpen, true);
  assert.equal(f.logs[0].props.oldOwner, 'orphaned_agent');
});
for (const owner of ['other_agent', 'user', 'unknown']) test(`${owner} refused without any creation or close`, async () => {
  const f = fixture({ owner });
  await assert.rejects(f.run(), owner === 'other_agent' ? /another agent session.*pid 123/ : owner === 'user' ? /user's own/ : /unresolved/);
  assert.deepEqual(f.created, []); assert.deepEqual(f.closed, []);
});
test('failed new tab check preserves old tab, bindings and window', async () => {
  const f = fixture({ failNew: true });
  f.deps.closeEmptyWindow = () => assert.fail('old window must stay');
  await assert.rejects(f.run(), /Replacement tab failed; old tab kept/);
  assert.deepEqual(f.closed, []); assert.equal(f.bindings.size, 1);
  assert.equal(f.logs[0].props.outcome, 'new_failed'); assert.equal(f.logs[0].ok, false);
  assert.equal(f.logs[0].ids.targetId, newId);
});
test('a replacement that shows a dialog as it loads fails as modal_dialog, and says where to answer it', async () => {
  const f = fixture(), dialog = { type: 'confirm', message: 'Restore your draft?', url: 'https://example.test/' };
  f.deps.check = async () => { throw modalDialogError(dialog, 'Runtime.evaluate', { sent: false }); };
  await assert.rejects(f.run(), error => {
    assert.equal(error.tag, 'modal_dialog'); assert.equal(error.errorClass, 'modal_dialog');
    assert.match(error.message, /^modal_dialog: .*says "Restore your draft\?".*Page\.handleJavaScriptDialog/);
    assert.ok(error.message.includes(`target ${newId}, tab def0, window 5678`)); assert.ok(error.message.endsWith(`Old tab kept (${oldId}).`));
    return true;
  });
  assert.deepEqual(f.closed, []); assert.equal(f.bindings.size, 1);
  assert.equal(f.logs[0].props.outcome, 'new_failed'); assert.equal(f.logs[0].error.tag, 'modal_dialog');
  assert.doesNotMatch(JSON.stringify(f.logs), /draft/);
});
test('failed creation preserves old tab', async () => {
  const f = fixture(); f.deps.create = async () => { throw new Error('create failed'); };
  await assert.rejects(f.run(), /old tab kept/); assert.deepEqual(f.closed, []);
});
test('closeOld false returns a usable replacement and keeps the old tab', async () => {
  const f = fixture(); const result = await f.run({ closeOld: false });
  assert.equal(result.closedOld, false); assert.deepEqual(f.closed, []);
  assert.equal(f.logs[0].props.outcome, 'kept_old');
});
test('old resolution uses browser methods only; tabId resolves saved lifecycle identity', async () => {
  const f = fixture();
  f.deps.bindings.clear();
  await f.run({ targetId: undefined, tabId: 'abcd' });
  assert.ok(f.methods.every(method => ['Target.getTargets', 'Browser.getWindowForTarget', 'Runtime.evaluate:new'].includes(method)));
});
// The tab was bound until its target closed, and its window's record does not list it.
function closedTab({ listed = false, other = 'https://example.test/private?q=secret' } = {}) {
  const f = fixture(), pages = f.deps.targets;
  f.bindings.clear(); f.registry[0].lifecycleTargets = [{ targetId: newId, tabId: 'other' }];
  f.deps.history = createTabHistory(); f.deps.history.close('abcd', { profileName: 'Alpha', targetId: oldId });
  f.deps.targets = async () => [...(await pages()).filter(page => listed || page.targetId !== oldId), { type: 'page', targetId: newId, url: other, browserContextId: 'context' }];
  return f;
}
for (const targetId of [undefined, newId]) test(`a closed bound tab is never replaced through another page with its URL${targetId ? ' that the call names' : ''}`, async () => {
  const f = closedTab();
  await assert.rejects(f.run({ tabId: 'abcd', targetId }), error => error.errorClass === 'target_closed' && /tab abcd is gone; nothing was opened or closed/.test(error.message));
  assert.deepEqual(f.created, []); assert.deepEqual(f.closed, []);
  assert.equal(f.logs.find(line => line.name === 'tab.recreate').ok, false);
});
test('a closed target that is listed again is the only page its tab may name', async () => {
  const again = closedTab({ listed: true, other: 'https://other.test/' });
  again.registry[0].lifecycleTargets = [];
  await again.run({ tabId: 'abcd', targetId: undefined, closeOld: false }); assert.equal(again.created.length, 1);
  const named = closedTab({ listed: true });
  await assert.rejects(named.run({ tabId: 'abcd', targetId: newId }), /different tabs/);
  // The old target moved on, and another page has the tab's URL now.
  const moved = closedTab({ listed: true }); moved.navigateOld('https://moved.test/');
  await assert.rejects(moved.run({ tabId: 'abcd', targetId: undefined })); assert.deepEqual([...named.created, ...moved.created], []);
});
test('mismatched tabId/targetId and profile refused', async () => {
  for (const args of [{ targetId: newId, tabId: 'abcd' }, { profile: 'lima' }]) {
    const f = fixture(); await assert.rejects(f.run(args), /different tabs|profile/); assert.deepEqual(f.created, []);
  }
});
test('ownership changed during replacement leaves old target intact and returns rebind ids', async () => {
  const f = fixture(); const create = f.deps.create;
  f.deps.create = async args => { const result = await create(args); f.registry[0] = { ...f.registry[0], pid: 999 }; return result; };
  const result = await f.run(); assert.equal(result.cleanupFailed, true); assert.equal(result.newTargetId, newId); assert.deepEqual(f.closed, []);
});
test('old target moved during replacement is kept', async () => {
  const f = fixture({ moved: true }); const result = await f.run();
  assert.equal(result.cleanupFailed, true); assert.deepEqual(f.closed, []);
});
test('failed close returns new ids with incomplete cleanup', async () => {
  const f = fixture({ closeFails: true }); const result = await f.run();
  assert.equal(result.closedOld, false); assert.equal(result.cleanupFailed, true); assert.equal(result.newTargetId, newId);
  assert.equal(f.logs[0].props.outcome, 'close_failed');
});
test('shared window-close ownership predicate has no force bypass for user/unknown', () => {
  for (const owner of ['this_session', 'orphaned_agent']) assertMayCloseWindow(owner, 'window');
  for (const owner of ['other_agent', 'user', 'unknown', undefined]) assert.throws(() => assertMayCloseWindow(owner, 'window'));
  assertMayCloseWindow('other_agent', 'window', 1, { force: true });
  for (const owner of ['user', 'unknown']) assert.throws(() => assertMayCloseWindow(owner, 'window', 1, { force: true }));
});

test('recreate metadata rejects URLs, labels and arbitrary phase keys', () => {
  const line = safeLine({ component: 'tabs', kind: 'perf', name: 'tab.recreate', ok: true,
    props: { oldTargetId: oldId, oldWindowId: '1234', oldOwner: 'user', oldFrozen: false,
      host: 'https://example.test/path?secret=x', phaseMs: { resolve: 1, private: 2 }, outcome: 'replaced', label: 'private', url: 'secret' } });
  assert.equal(line.props.host, 'example.test'); assert.deepEqual(line.props.phaseMs, { resolve: 1 });
  assert.doesNotMatch(JSON.stringify(line), /secret|path|private/);
});

test('both failure hints name recreate before breakHang and close', async () => {
  const { frozenWakeError } = await import('../src/wake-recovery.js');
  assert.match(frozenWakeError(3600000).message, /dia_tab_recreate.*breakHang:true.*dia_window_close/);
  for (const tag of ['renderer_unresponsive', 'frozen_wake_failed']) {
    const line = safeLine({ component: 'mcp', kind: 'error', name: 'tool.call', error: { tag } });
    assert.match(line.error.message, /dia_tab_recreate.*breakHang:true.*dia_window_close/);
  }
});

test('log-report counts recreate events', async t => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { logReport } = await import('../src/log-report.js');
  const dir = mkdtempSync(join(tmpdir(), 'dia-recreate-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const day = '2026-11-23';
  writeFileSync(join(dir, `${day}.ndjson`), [true, false].map(ok => JSON.stringify(safeLine({ component: 'tabs', kind: 'perf', name: 'tab.recreate', ok, ids: { origin: 'live' }, props: { outcome: ok ? 'replaced' : 'new_failed' } }, new Date(`${day}T00:00:00Z`)))).join('\n')+'\n');
  assert.match(await logReport(['--day',day],dir,new Date(`${day}T02:00:00Z`)), /Tab recreates: 2; failed 1/);
});

for (const siblingAtRead of [0, 1, 'stalled close', 'deferred close']) test(`bridge routing avoids old page calls and preserves sibling at read ${siblingAtRead}`, async () => {
  const stalled = siblingAtRead === 'stalled close', deferred = siblingAtRead === 'deferred close', requested = [];
  const { createBridge } = await import('../src/server.js');
  const { isolatedSweep, isolatedLifecycle } = await import('./sweep-fixture.js');
  const handlers = new Map(), pageCalls = [], created = [], closed = [];
  const registry = ['1234','5678'].map(windowId => ({ windowId, pid: process.pid, profileName: 'Alpha', keepOpen: windowId === '1234', createdAt: 'now',
    lifecycleTargets: windowId === '1234' ? [{ tabId: 'abcd', targetId: oldId }] : [] }));
  const inventory = registry.map(entry => ({ id: entry.windowId, profiles: [{ name: 'Alpha', tabs: entry.windowId === '1234' ? [{ id: 'abcd', url: 'https://example.test/' }] : [] }] }));
  const bindings = new Map([['abcd',{ tabId:'abcd', targetId: oldId, windowId:'1234', profileName:'Alpha' }]]);
  let pages = [{ type:'page', targetId:oldId, url:'https://example.test/' }], oldClosed=false, postCloseReads=0, reads=0;
  const nativeClosed=[];
  createBridge({ server: { tool: (name,_d,_s,fn) => handlers.set(name,fn) }, logger: () => {}, ...(stalled ? { toolTimeoutMs: 1000 } : {}),
    sweepOptions: isolatedSweep(), lifecycleOptions: isolatedLifecycle(), readInventory: async () => {
      reads++;
      if(oldClosed && ++postCloseReads===siblingAtRead) inventory[0].profiles[0].tabs.push({id:'new-sibling',url:'https://sibling.test/form'});
      return { inventory: structuredClone(inventory) };
    },
    windows: { readRegistry: () => registry, unregisterWindow: id => { const i=registry.findIndex(row=>row.windowId===id); if(i>=0) registry.splice(i,1); }, registerWindow: (id,patch) => { Object.assign(registry.find(row=>row.windowId===id),patch); },
      requestWindowClose: entry => { requested.push(entry.windowId); return { closeRequested: 'now' }; } },
    tabs: { tabBindings: bindings, createMappedTab: async (profile,url,options) => {
      created.push({profile,url,windowId:options.windowId}); pages.push({type:'page',targetId:newId,url});
      inventory[1].profiles[0].tabs.push({id:'def0',url});
      bindings.set('def0',{targetId:newId,tabId:'def0',windowId:'5678',profileName:'Alpha'});
      return {targetId:newId,tabId:'def0'};
    } },
    dia: { frontmostApp: async () => null, closeDiaWindow: async id => { nativeClosed.push(id); if(deferred) return {windowId:id,closed:true,confirmedAbsent:false}; const i=inventory.findIndex(row=>row.id===id); if(i>=0) inventory.splice(i,1); } },
    cdp: { getBrowserTargets: async () => pages, getWindowForTarget: async () => ({windowId:1}),
      closeTargetViaBrowser: async id => {if(stalled) return new Promise(()=>{}); closed.push(id);oldClosed=true;pages=pages.filter(page=>page.targetId!==id);return {success:true};},
      callTarget: async (target,method,params) => { assert.equal(target.targetId,newId); pageCalls.push(method);
        return {result:{value:params?.expression==='1'?1:true}}; }
    }
  });
  const response = await handlers.get('dia_tab_recreate')({tabId:'abcd',closeOld:true});
  assert.equal(response.isError,undefined,response.content[0].text);
  const result=JSON.parse(response.content[0].text);
  assert.equal(result.newWindowId,'5678'); assert.equal(result.keepOpen,true);
  assert.equal(registry.find(row=>row.windowId==='5678').keepOpen,true);
  if(stalled) {
    // The tool's own deadline would have answered with an error and no ids.
    assert.deepEqual([result.newTargetId,result.newTabId,result.cleanupFailed,result.closedOld],[newId,'def0',true,false]);
    assert.ok(bindings.has('def0')&&bindings.has('abcd')); return;
  }
  assert.equal(created[0].windowId,'5678');assert.deepEqual(closed,[oldId]);
  assert.deepEqual(pageCalls,['Runtime.evaluate','Runtime.evaluate']);
  assert.equal(result.closedOldWindow,siblingAtRead===0);
  assert.deepEqual(nativeClosed,siblingAtRead===0||deferred?['1234']:[]);
  // Dia still lists the closed window: its record stays for the sweep, and the caller is told.
  assert.deepEqual(requested,deferred?['1234']:[]); assert.equal(registry.some(row=>row.windowId==='1234'),siblingAtRead!==0);
  assert.equal(result.oldWindowCloseDeferred,deferred||undefined); assert.equal(result.cleanupFailed,undefined);
  if(deferred) assert.match(result.hint,/still lists it/); else assert.equal(result.hint,undefined);
  assert.equal(postCloseReads,1,'the read after the close decides alone');
  assert.equal(reads,3,'resolve, ownership before the close, emptiness after it');
});

test('empty old window ignores shared native tabs but retains every unique sibling', async () => {
  const { emptyAfterTargetClose } = await import('../src/window-close.js');
  const old={targetId:oldId,url:'https://example.test/'};
  const entry={lifecycleTargets:[{targetId:oldId,tabId:'old'}]};
  const window=tabs=>({id:'own',profiles:[{name:'Alpha',tabs}]});
  const shared={id:'shared',url:'https://user.test/'};
  for(const [tabs,otherTabs,expected] of [
    [[],[],true],
    [[{id:'placeholder',url:'',loading:false}],[],true],
    [[{id:'loading',url:'',loading:true}],[],false],
    [[{id:'blank-sibling',url:'about:blank'}],[],false],
    [[{id:'old',url:old.url}],[],true],
    [[shared],[shared],true],
    [[shared],[],false],
    [[{id:'old',url:'https://changed.test/'}],[],false],
    [[{id:'new-sibling',url:old.url}],[],false]
  ]) {
    const own=window(tabs),other={...window(otherTabs),id:'user'};
    assert.equal(emptyAfterTargetClose(own,[own,other],entry,old),expected,JSON.stringify(tabs));
  }
});

for (const when of ['target_list', 'window_lookup']) for (const change of ['owner', 'closing', 'url', 'outside']) test(`final ${when} observes ${change} and preserves old target`, async () => {
  const f=fixture(); const method=when==='target_list'?'targets':'getWindowForTarget'; const original=f.deps[method];
  f.deps[method]=async (...args)=>{
    const value=await original(...args);
    if(f.created.length) {
      if(change==='owner') f.registry[0]={...f.registry[0],pid:999};
      if(change==='closing') f.registry[0]={...f.registry[0],closing:true};
      if(change==='outside') f.bindings.get('abcd').pendingNavigation={change:{kind:'outside'}};
      if(change==='url' && when==='target_list') return value.map(page=>page.targetId===oldId?{...page,url:'https://new-work.test/checkout'}:page);
      if(change==='url' && when==='window_lookup') f.navigateOld('https://new-work.test/checkout');
    }
    return value;
  };
  f.deps.assertNotClosing=()=>{if(f.registry[0].closing)throw new Error('closing');};
  const result=await f.run();
  assert.equal(result.closedOld,false);assert.equal(result.cleanupFailed,true);assert.deepEqual(f.closed,[]);
});

const inCall = async (fixture, call, args) => {
  const { inventoryCall } = await import('../src/inventory-context.js');
  return inventoryCall.run(call, () => fixture.run(args));
};
test('the replacement is committed right after it answers and before the old tab is touched', async () => {
  const f = fixture(), order = [];
  f.deps.check = async () => { order.push('check'); }; f.deps.commit = () => { order.push('commit'); };
  const close = f.deps.closeTarget; f.deps.closeTarget = async id => { order.push('close'); return close(id); };
  await f.run(); assert.deepEqual(order, ['check', 'commit', 'close']);
  const failed = fixture({ failNew: true }); failed.deps.commit = () => assert.fail('an unverified replacement is not kept');
  await assert.rejects(failed.run(), /old tab kept/);
});

for (const stall of ['inventory', 'closeTarget', 'closeEmptyWindow']) test(`cleanup that stalls in ${stall} returns the verified replacement before the tool deadline`, async () => {
  const { trackCreation } = await import('../src/creation.js');
  const f = fixture(), controller = new AbortController(), destroyed = [];
  const call = { signal: controller.signal, creations: [], creationLog() {}, toolTimeoutMs: 400, deadlineAt: Date.now() + 400 };
  const create = f.deps.create;
  f.deps.create = async args => { const tracked = trackCreation(() => create(args), { kind: 'tab', identify: tab => ({ tabId: tab.tabId }), cleanup: async identity => { destroyed.push(identity.tabId); } }); return tracked.result; };
  const original = f.deps[stall]; let calls = 0;
  f.deps[stall] = (...args) => stall === 'inventory' && ++calls === 1 ? original(...args) : new Promise(() => {});
  const result = await inCall(f, call);
  assert.ok(Date.now() < call.deadlineAt, 'the tool deadline has not passed');
  assert.equal(result.cleanupFailed, true); assert.equal(result.newTargetId, newId); assert.equal(result.newTabId, 'def0'); assert.equal(result.newWindowId, '5678');
  assert.match(result.cleanupError, /ran out of time/); assert.equal(result.closedOld, stall === 'closeEmptyWindow');
  controller.abort(new Error('tool deadline')); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(destroyed, [], 'a later deadline never destroys it');
});

for (const [name, answer, deferred] of [
  ['still listed, with a close request', { closed: false, closeRequested: true, deferred: true, reason: 'window_still_listed' }, true],
  ['still listed, with no record of the request', { closed: false, reason: 'window_still_listed' }, false],
  ['not empty', { closed: false }, false]
]) test(`an old window ${name} ${deferred ? 'is said to close in a later sweep' : 'carries no such note'}`, async () => {
  const f = fixture(); f.deps.closeEmptyWindow = async () => answer; const result = await f.run();
  assert.deepEqual([result.closedOld, result.closedOldWindow, result.cleanupFailed], [true, false, undefined]);
  assert.equal(result.oldWindowCloseDeferred, deferred ? true : undefined);
  if (deferred) assert.match(result.hint, /still lists it; a later sweep will confirm or close it/); else assert.equal(result.hint, undefined);
  assert.equal(f.logs.find(line => line.name === 'tab.recreate').props.closedOldWindow, false);
});

test('no time left for the cleanup keeps the old tab and still returns the replacement', async () => {
  for (const options of [{ deadlineAt: Date.now() - 1, toolTimeoutMs: 90_000 }, { deadlineAt: Date.now() + 4000, toolTimeoutMs: 90_000 }]) {
    const f = fixture(), result = await inCall(f, options);
    assert.deepEqual([result.cleanupFailed, result.closedOld, result.newTargetId], [true, false, newId]); assert.deepEqual(f.closed, []);
  }
  const f = fixture(); f.deps.closeTimeoutMs = 10; f.deps.closeTarget = () => new Promise(() => {});
  assert.equal((await f.run()).cleanupFailed, true);
});

for (const [name, url, windowId, expected] of [['a live sibling', 'https://sibling.test/', 1, false], ['a blank sibling page', 'about:blank', 1, false],
  ['a sibling in another window', 'https://sibling.test/', 2, true], ['a page without a URL', '', 1, true]]) test(`${name} ${expected ? 'leaves the emptiness check to the native read' : 'keeps the old window without a native read'}`, async () => {
  const f = fixture(); let asked = 0, reads = 0;
  const targets = f.deps.targets, inventory = f.deps.inventory, sibling = { type: 'page', targetId: 'C'.repeat(32), url };
  f.deps.targets = async () => [...await targets(), sibling]; f.deps.inventory = async () => { reads++; return inventory(); };
  f.deps.getWindowForTarget = async id => ({ windowId: id === oldId ? 1 : windowId });
  f.deps.bindings.set('sibling-tab', { targetId: sibling.targetId, windowId: '1234' });
  f.deps.closeEmptyWindow = async () => { asked++; return { closed: true }; };
  const result = await f.run();
  assert.equal(result.closedOld, true); assert.equal(result.closedOldWindow, expected); assert.equal(asked, expected ? 1 : 0); assert.equal(reads, 2);
  assert.equal(f.logs.find(line => line.name === 'tab.recreate').props.outcome, 'replaced');
});
