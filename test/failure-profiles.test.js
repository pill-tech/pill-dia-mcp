import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBridge } from '../src/server.js';
import { instrumentTools, safeLine } from '../src/toollog.js';

const inventory = [{ id: '100', activeProfile: 'Alpha', profiles: [{ name: 'Alpha', tabs: [{ id: '101' }] }] }];
function fixture({ registry = [], failRead = false, failMapping = false } = {}) {
  const handlers = new Map(), lines = [];
  createBridge({ logger: value => lines.push(safeLine(value)), server: { tool: (name, _d, _s, handler) => handlers.set(name, handler) },
    readInventory: async () => { if (failRead) throw Error('osascript PRIVATE_SENTINEL'); return { inventory }; },
    tabs: { tabBindings: new Map() },
    windows: { readRegistry: () => registry, resolvePendingWindows: async () => { if (failMapping) throw Error('PRIVATE_SENTINEL'); return { registry, targets: [] }; } },
    cdp: { getBrowserTargets: async () => [] },
    dia: { closeDiaWindow: async () => { throw Error('PRIVATE_SENTINEL'); }, focusDiaTab: async () => { throw Error('PRIVATE_SENTINEL'); } }
  });
  return { handlers, lines };
}

for (const row of [
  { name: 'window registry survives failed inventory', tool: 'dia_window_close', args: { windowId: '100' }, registry: [{ windowId: '100', profileName: 'lima' }], failRead: true, profile: 'lima', source: 'registry' },
  { name: 'fresh window inventory survives mapping failure', tool: 'dia_window_close', args: { windowId: '100' }, failMapping: true, profile: 'Alpha', source: 'inventory' },
  { name: 'window close native failure', tool: 'dia_window_close', args: { windowId: '100' }, registry: [{ windowId: '100', profileName: 'Alpha', pid: process.pid }], profile: 'Alpha', source: 'native' },
  { name: 'tab inventory survives native failure', tool: 'dia_tab_focus', args: { tabId: '101' }, profile: 'Alpha', source: 'native' },
  { name: 'explicit profile survives failed inventory', tool: 'dia_tab_close', args: { tabId: '101', profileName: 'Kilo' }, failRead: true, profile: 'Kilo', source: 'argument' },
  { name: 'inventory failure is global', tool: 'dia_profiles', args: {}, failRead: true, profile: null, source: 'global' },
  { name: 'unknown window is unresolved', tool: 'dia_window_close', args: { windowId: '999' }, failRead: true, profile: null, source: 'unresolved' }
]) test(row.name, async () => {
  const { handlers, lines } = fixture(row);
  assert.equal((await handlers.get(row.tool)(row.args)).isError, true);
  const calls = lines.filter(line => line.name === 'tool.call'); assert.equal(calls.length, 1);
  assert.equal(calls[0].props.profile, row.profile); assert.equal(calls[0].props.profileSource, row.source);
  assert.doesNotMatch(JSON.stringify(lines), /PRIVATE_SENTINEL/);
});

test('thrown handlers always have explicit identity and preserve safe failure metadata', async () => {
  const handlers = new Map(), lines = [];
  const server = instrumentTools({ tool: (name, _d, _s, handler) => handlers.set(name, handler) }, { write: value => lines.push(safeLine(value)) });
  server.tool('dia_window_close', '', {}, async () => { throw Object.assign(Error('PRIVATE_SENTINEL'), { errorClass: 'no_such_window', errorNumber: -1728, step: 'close', stderr: 'PRIVATE_SENTINEL' }); });
  await assert.rejects(handlers.get('dia_window_close')({ windowId: '100' }));
  assert.equal(lines[0].props.profile, null); assert.equal(lines[0].props.profileSource, 'unresolved');
  assert.equal(lines[0].props.errorNumber, -1728); assert.equal(lines[0].props.step, 'close');
  assert.doesNotMatch(JSON.stringify(lines), /PRIVATE_SENTINEL/);
});
