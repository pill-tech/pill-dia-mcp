#!/usr/bin/env node
// Talks MCP over stdio to a server command: initialize, tools/list, and optionally one tools/call.
// Usage: node scripts/smoke-stdio.mjs [--expect-tools N] [--expect-version VER] [--call TOOL [--args JSON]] -- <command> [args...]
import { spawn } from 'node:child_process';

const usage = 'usage: smoke-stdio.mjs [--expect-tools N] [--expect-version VER] [--call TOOL [--args JSON]] -- <command> [args...]\n';
const argv = process.argv.slice(2);
const split = argv.indexOf('--');
if (split < 0 || split === argv.length - 1) {
  process.stderr.write(usage);
  process.exit(2);
}
const options = argv.slice(0, split), command = argv.slice(split + 1);
const option = name => { const i = options.indexOf(name); return i >= 0 ? options[i + 1] : undefined; };
const expectTools = option('--expect-tools') ? Number(option('--expect-tools')) : null;
const inlineVersion = options.find(value => value.startsWith('--expect-version='));
const expectVersion = inlineVersion === undefined ? option('--expect-version') : inlineVersion.slice('--expect-version='.length);
// An empty version must not silently skip the check.
if ((inlineVersion !== undefined || options.includes('--expect-version')) && (!expectVersion || expectVersion.startsWith('--'))) {
  process.stderr.write(usage);
  process.exit(2);
}
const callTool = option('--call');
const callArgs = option('--args') ? JSON.parse(option('--args')) : {};

const child = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'inherit'] });
const pending = new Map();
let buffer = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', chunk => {
  buffer += chunk;
  for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
    const line = buffer.slice(0, i).trim(); buffer = buffer.slice(i + 1);
    if (!line) continue;
    let message;
    try { message = JSON.parse(line); } catch { fail(`non-JSON output: ${line.slice(0, 200)}`); }
    if (message.id !== undefined && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); }
  }
});
child.on('exit', code => { if (pending.size) fail(`server exited (${code}) with ${pending.size} request(s) unanswered`); });

let nextId = 1;
function request(method, params) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise(resolve => pending.set(id, resolve));
}
function fail(reason) {
  process.stderr.write(`smoke-stdio: FAIL ${reason}\n`);
  child.kill('SIGKILL');
  process.exit(1);
}
const timer = setTimeout(() => fail('timed out after 60s'), 60_000);

const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke-stdio', version: '0.0.0' } });
if (init.error) fail(`initialize: ${JSON.stringify(init.error)}`);
if (expectVersion !== undefined && init.result.serverInfo?.version !== expectVersion) fail(`expected server version ${expectVersion}, got ${init.result.serverInfo?.version}`);
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
const list = await request('tools/list', {});
if (list.error) fail(`tools/list: ${JSON.stringify(list.error)}`);
const tools = list.result.tools;
if (expectTools !== null && tools.length !== expectTools) fail(`expected ${expectTools} tools, got ${tools.length}`);
const missing = tools.filter(tool => !tool.annotations || typeof tool.annotations.readOnlyHint !== 'boolean').map(tool => tool.name);
if (missing.length) fail(`tools without annotations: ${missing.join(', ')}`);
const summary = {
  server: init.result.serverInfo,
  protocolVersion: init.result.protocolVersion,
  toolCount: tools.length,
  tools: tools.map(({ name, annotations: { readOnlyHint, destructiveHint, idempotentHint, openWorldHint } }) =>
    ({ name, readOnlyHint, destructiveHint, idempotentHint, openWorldHint }))
};
if (callTool) {
  const call = await request('tools/call', { name: callTool, arguments: callArgs });
  if (call.error) fail(`tools/call ${callTool}: ${JSON.stringify(call.error)}`);
  const text = (call.result.content || []).filter(part => part.type === 'text').map(part => part.text).join('\n');
  let shape = null;
  try { const parsed = JSON.parse(text); shape = Array.isArray(parsed) ? { array: parsed.length } : { keys: Object.keys(parsed).sort() }; } catch {}
  // Counts and keys only: the result describes the user's browser.
  summary.call = { name: callTool, isError: Boolean(call.result.isError), contentParts: (call.result.content || []).length, textBytes: Buffer.byteLength(text), shape };
}
clearTimeout(timer);
process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
child.stdin.end();
const exited = await Promise.race([new Promise(resolve => child.once('exit', () => resolve(true))), new Promise(resolve => setTimeout(() => resolve(false), 10_000))]);
if (!exited) child.kill('SIGKILL');
process.exit(0);
