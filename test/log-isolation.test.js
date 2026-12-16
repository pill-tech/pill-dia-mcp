import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const logger = new URL('../src/toollog.js', import.meta.url).href;
const preload = fileURLToPath(new URL('./setup-log-dir.js', import.meta.url));
const event = { component: 'mcp', kind: 'perf', name: 'tool.call', ok: true };
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dia-isolation-test-'));
  const temp = join(root, 'tmp');
  mkdirSync(temp);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: root, TMPDIR: temp, TMP: temp, TEMP: temp };
  delete env.DIA_TOOL_LOG_DIR;
  delete env.DIA_STATE_DIR;
  env.XDG_STATE_HOME = join(root, '.local', 'state');
  delete env.NODE_TEST_CONTEXT;
  return { root, temp, env, run(code, overrides = {}, imports = []) {
    return JSON.parse(execFileSync(process.execPath, [...imports, '--input-type=module', '-e', code], {
      env: { ...env, ...overrides }, encoding: 'utf8', stdio: 'pipe', timeout: 10000
    }));
  } };
}

test('outside tests the default directory remains the real home log path without creating it', t => {
  const f = fixture(t);
  const dir = f.run(`const { getLogDir } = await import(${JSON.stringify(logger)}); console.log(JSON.stringify(getLogDir()));`);
  assert.equal(dir, join(f.root, '.local/state/pill-dia-mcp/logs'));
  assert.deepEqual(readdirSync(f.root), ['tmp']);
});

test('test context lazily creates one private directory per process, including an empty override', t => {
  const f = fixture(t);
  const code = String.raw`
    import fs from 'node:fs';
    const { getLogDir, createToolLogger } = await import(${JSON.stringify(logger)});
    const before = fs.readdirSync(process.env.TMPDIR);
    createToolLogger({ now: () => new Date('2026-11-13T00:00:00Z') })(${JSON.stringify(event)});
    const dir = getLogDir();
    console.log(JSON.stringify({ before, dir, again: getLogDir(), mode: fs.statSync(dir).mode & 0o777,
      lines: fs.readFileSync(dir + '/2026-11-13.ndjson', 'utf8').trim().split('\n').map(JSON.parse) }));
  `;
  const first = f.run(code, { NODE_TEST_CONTEXT: 'child-v8' });
  assert.deepEqual(first.before, []);
  assert.equal(first.dir, first.again);
  assert.equal(first.mode, 0o700);
  assert.equal(first.lines.length, 1);
  const second = f.run(code, { NODE_TEST_CONTEXT: 'child-v8', DIA_TOOL_LOG_DIR: '' });
  for (const result of [first, second]) {
    assert.ok(result.dir.startsWith(join(f.temp, 'dia-toollog-test-')));
    assert.ok(!result.dir.startsWith(join(f.root, '.local/state/pill-dia-mcp/logs')));
  }
  assert.notEqual(first.dir, second.dir);
  assert.deepEqual(readdirSync(f.root), ['tmp']);
});

test('an explicit directory wins inside and outside tests, including the npm preload', t => {
  const f = fixture(t), dir = join(f.root, 'explicit');
  const code = `const { getLogDir } = await import(${JSON.stringify(logger)}); console.log(JSON.stringify(getLogDir()));`;
  for (const context of [undefined, 'child-v8']) {
    for (const imports of [[], ['--import', preload]]) {
      assert.equal(f.run(code, { NODE_TEST_CONTEXT: context, DIA_TOOL_LOG_DIR: dir }, imports), dir);
    }
  }
  assert.deepEqual(readdirSync(f.temp), []);
});

test('temp directory failure is silent, cached, and never falls back to real logs', t => {
  const f = fixture(t);
  const result = f.run(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    let attempts = 0;
    fs.mkdtempSync = () => { attempts++; throw new Error('temp unavailable'); };
    syncBuiltinESMExports();
    const { log, getLogDir, createToolLogger } = await import(${JSON.stringify(logger)});
    const before = attempts;
    log(${JSON.stringify(event)});
    log(${JSON.stringify(event)});
    createToolLogger()(${JSON.stringify(event)});
    console.log(JSON.stringify({ before, attempts, dir: getLogDir(), files: fs.readdirSync(process.env.HOME) }));
  `, { NODE_TEST_CONTEXT: 'child-v8' });
  assert.deepEqual(result, { before: 0, attempts: 1, dir: null, files: ['tmp'] });
});

test('npm preload supplies one temp directory inherited by child Node processes', t => {
  const f = fixture(t);
  const result = f.run(`
    import { execFileSync } from 'node:child_process';
    const child = execFileSync(process.execPath, ['--input-type=module', '-e',
      ${JSON.stringify(`const { getLogDir } = await import(${JSON.stringify(logger)}); console.log(JSON.stringify(getLogDir()));`)}
    ], { encoding: 'utf8' });
    console.log(JSON.stringify({ dir: process.env.DIA_TOOL_LOG_DIR, child: JSON.parse(child) }));
  `, {}, ['--import', preload]);
  assert.ok(result.dir.startsWith(join(f.temp, 'dia-suite-log-')));
  assert.equal(result.dir, result.child);
  assert.equal(readdirSync(f.temp).length, 1);
});

test('preload and default logging stay silent when the temp directory is unavailable', t => {
  const f = fixture(t);
  const missing = join(f.root, 'missing');
  const result = f.run(`
    import fs from 'node:fs';
    const { log, getLogDir } = await import(${JSON.stringify(logger)});
    log(${JSON.stringify(event)});
    console.log(JSON.stringify({ dir: getLogDir(), files: fs.readdirSync(process.env.HOME) }));
  `, { NODE_TEST_CONTEXT: 'child-v8', TMPDIR: missing, TMP: missing, TEMP: missing }, ['--import', preload]);
  assert.deepEqual(result, { dir: null, files: ['tmp'] });
  const explicit = join(f.root, 'explicit');
  assert.equal(f.run(`const { getLogDir } = await import(${JSON.stringify(logger)}); console.log(JSON.stringify(getLogDir()));`,
    { NODE_TEST_CONTEXT: 'child-v8', TMPDIR: missing, TMP: missing, TEMP: missing, DIA_TOOL_LOG_DIR: explicit }, ['--import', preload]), explicit);
});

test('launcher shell preserves either test context or explicit log directory for its Node helper', t => {
  const f = fixture(t);
  const script = fileURLToPath(new URL('../bin/dia-ensure-debug', import.meta.url));
  for (const explicit of [false, true]) {
    const dir = join(f.root, 'launcher-logs');
    const env = { ...f.env, DIA_LOG_NODE: process.execPath, NODE_TEST_CONTEXT: 'child-v8',
      ...(explicit ? { DIA_TOOL_LOG_DIR: dir } : {}) };
    // An invalid option exits before any browser operation, but still runs the EXIT logger.
    assert.throws(() => execFileSync('/bin/bash', [script, '--invalid-test-option'], {
      env, stdio: 'pipe', timeout: 10000
    }), error => error.status === 2);
    const dirs = explicit ? [dir] : readdirSync(f.temp).filter(name => name.startsWith('dia-toollog-test-')).map(name => join(f.temp, name));
    assert.equal(dirs.length, 1);
    const lines = f.run(String.raw`
      import fs from 'node:fs';
      const dir = ${JSON.stringify(dirs[0])};
      console.log(JSON.stringify(fs.readdirSync(dir).filter(name => name.endsWith('.ndjson'))
        .flatMap(name => fs.readFileSync(dir + '/' + name, 'utf8').trim().split('\n').map(JSON.parse))));
    `);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].name, 'launcher.run');
    assert.equal(lines[0].props.exitCode, 2);
  }
  assert.ok(!readdirSync(f.root).includes('.local'));
});
