import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { captureBaseDir } from '../src/capture-dir.js';

const module = new URL('../src/capture-dir.js', import.meta.url).href;

test('captures go to a private folder under DIA_CAPTURE_DIR, 0700 with 0600 files, pruned and removed on exit', t => {
  const temp = mkdtempSync(join(tmpdir(), 'dia-capture-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { statSync, existsSync, utimesSync, readdirSync } from 'node:fs';
    import { dirname } from 'node:path';
    const { writeCapture, pruneCaptures, CAPTURE_MAX_FILES } = await import(${JSON.stringify(module)});
    const first = await writeCapture(Buffer.from('png'), 'png');
    const dir = dirname(first);
    const old = Date.now() / 1000 - 7200;
    utimesSync(first, old, old);
    const second = await writeCapture(Buffer.from('png'), 'png');
    const fileMode = statSync(second).mode & 0o777, firstGone = !existsSync(first);
    const paths = [];
    for (let i = 0; i < CAPTURE_MAX_FILES + 5; i++) paths.push(await writeCapture(Buffer.from('x'), 'jpeg'));
    console.log(JSON.stringify({ dir, dirMode: statSync(dir).mode & 0o777, fileMode,
      firstGone, count: readdirSync(dir).length, max: CAPTURE_MAX_FILES }));
  `], { env: { ...process.env, DIA_CAPTURE_DIR: temp }, encoding: 'utf8' }));
  assert.ok(out.dir.startsWith(join(temp, 'pill-dia-')), out.dir);
  assert.equal(out.dirMode, 0o700);
  assert.equal(out.fileMode, 0o600);
  assert.equal(out.firstGone, true, 'an hour-old capture is pruned');
  assert.ok(out.count <= out.max, `${out.count} captures kept`);
  assert.equal(execFileSync('ls', [temp], { encoding: 'utf8' }).trim(), '', 'the folder is removed when the process exits');
});

test('a capture folder removed while the server idles is recreated private on the next capture', t => {
  const temp = mkdtempSync(join(tmpdir(), 'dia-capture-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { statSync, existsSync, rmSync, readFileSync } from 'node:fs';
    import { dirname } from 'node:path';
    const { writeCapture } = await import(${JSON.stringify(module)});
    const first = await writeCapture(Buffer.from('one'), 'png');
    const dir = dirname(first);
    rmSync(dir, { recursive: true, force: true }); // a sibling server pruned it after an idle hour
    const second = await writeCapture(Buffer.from('two'), 'png');
    console.log(JSON.stringify({ sameDir: dirname(second) === dir, dirMode: statSync(dir).mode & 0o777, fileMode: statSync(second).mode & 0o777,
      content: readFileSync(second, 'utf8'), firstGone: !existsSync(first) }));
  `], { env: { ...process.env, DIA_CAPTURE_DIR: temp }, encoding: 'utf8' }));
  assert.deepEqual(out, { sameDir: true, dirMode: 0o700, fileMode: 0o600, content: 'two', firstGone: true });
  assert.equal(execFileSync('ls', [temp], { encoding: 'utf8' }).trim(), '', 'the recreated folder is still removed on exit');
});

test('a symlink planted while the capture folder is recreated is refused, never followed or chmodded', t => {
  const temp = mkdtempSync(join(tmpdir(), 'dia-capture-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { dirname, join } from 'node:path';
    const { writeCapture } = await import(${JSON.stringify(module)});
    const first = await writeCapture(Buffer.from('one'), 'png');
    const dir = dirname(first);
    fs.rmSync(dir, { recursive: true, force: true });
    const elsewhere = join(dirname(dir), 'elsewhere');
    fs.mkdirSync(elsewhere); fs.chmodSync(elsewhere, 0o755);
    // Someone wins the race between the failed write and the folder's recreation.
    const mkdir = fs.mkdirSync;
    fs.mkdirSync = (path, options) => { if (path === dir) { fs.symlinkSync(elsewhere, dir); return; } return mkdir(path, options); };
    syncBuiltinESMExports();
    let error = null;
    try { await writeCapture(Buffer.from('two'), 'png'); } catch (e) { error = e.message; }
    console.log(JSON.stringify({ error, linkKept: fs.lstatSync(dir).isSymbolicLink(), targetMode: fs.statSync(elsewhere).mode & 0o777,
      targetFiles: fs.readdirSync(elsewhere).length }));
    fs.rmSync(dir); fs.rmSync(elsewhere, { recursive: true });
  `], { env: { ...process.env, DIA_CAPTURE_DIR: temp }, encoding: 'utf8' }));
  assert.match(out.error, /not a directory owned by this user/);
  assert.equal(out.targetMode, 0o755, 'the symlink target is not chmodded');
  assert.equal(out.targetFiles, 0, 'nothing is written through the symlink');
  assert.equal(out.linkKept, true);
});

const PILL_TMPDIR = join(homedir(), '.pill/node/integrations/profiles/dia/personal/tmp');
const mode = path => statSync(path).mode & 0o777;

function sandbox(t) {
  const temp = mkdtempSync(join(tmpdir(), 'dia-capture-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  return temp;
}

// Runs `body` in its own process, with writeCapture and node:fs in scope. HOME is
// always inside `temp`, so a macOS default never reaches the real ~/Library/Caches.
function run(temp, body, { env = {}, platform } = {}) {
  const childEnv = { ...process.env, HOME: temp, ...env };
  if (!('DIA_CAPTURE_DIR' in env)) delete childEnv.DIA_CAPTURE_DIR;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { dirname, join } from 'node:path';
    ${platform ? `Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });` : ''}
    const { writeCapture } = await import(${JSON.stringify(module)});
    const mode = path => fs.statSync(path).mode & 0o777;
    const attempt = async () => { try { await writeCapture(Buffer.from('x'), 'png'); return null; } catch (e) { return e.message; } };
    ${body}
  `], { env: childEnv, encoding: 'utf8' }));
}

test('captureBaseDir prefers DIA_CAPTURE_DIR, then the macOS cache folder over TMPDIR, then the temp folder', () => {
  const macDefault = join(homedir(), 'Library', 'Caches', 'pill-dia-mcp', 'captures');
  for (const platform of ['darwin', 'linux']) {
    const base = value => captureBaseDir({ DIA_CAPTURE_DIR: value, TMPDIR: PILL_TMPDIR }, platform);
    assert.equal(base('/srv/captures'), '/srv/captures');
    assert.equal(base('  /srv/captures/  '), '/srv/captures');
    assert.equal(base('~'), homedir());
    assert.equal(base('~/shots'), join(homedir(), 'shots'));
    assert.equal(base('~other/shots'), resolve('~other/shots'), 'only the current home is expanded');
    assert.equal(base('shots'), resolve('shots'));
  }
  for (const value of [undefined, '', '   ']) {
    assert.equal(captureBaseDir({ DIA_CAPTURE_DIR: value, TMPDIR: PILL_TMPDIR }, 'darwin'), macDefault);
    assert.equal(captureBaseDir({ DIA_CAPTURE_DIR: value }, 'linux'), tmpdir());
  }
});

test('DIA_CAPTURE_DIR is created private with its captures, survives exit, and TMPDIR stays untouched', t => {
  const temp = sandbox(t), decoy = join(temp, 'decoy'), base = join(temp, 'nested', 'captures');
  mkdirSync(decoy);
  const out = run(temp, `
    const file = await writeCapture(Buffer.from('x'), 'png'), dir = dirname(file);
    console.log(JSON.stringify({ dir, modes: [mode(dirname(dir)), mode(dir), mode(file)] }));
  `, { env: { DIA_CAPTURE_DIR: base, TMPDIR: decoy } });
  assert.ok(out.dir.startsWith(join(base, 'pill-dia-')), out.dir);
  assert.deepEqual(out.modes, [0o700, 0o700, 0o600]);
  assert.deepEqual(readdirSync(decoy), []);
  assert.deepEqual(readdirSync(base), [], 'the base stays for sibling servers, this server\'s folder goes');
});

test('an existing DIA_CAPTURE_DIR is made private, but the home and cache folders keep their modes', t => {
  const temp = sandbox(t), caches = join(temp, 'Library', 'Caches'), own = join(temp, 'own');
  mkdirSync(caches, { recursive: true }); mkdirSync(own);
  for (const dir of [temp, caches, own]) chmodSync(dir, 0o755);
  for (const [value, base, expected] of [['~/own', own, 0o700], ['~', temp, 0o755], ['~/Library/Caches', caches, 0o755]]) {
    const out = run(temp, `const dir = dirname(await writeCapture(Buffer.from('x'), 'png'));
      console.log(JSON.stringify({ base: dirname(dir), dirMode: mode(dir) }));`, { env: { DIA_CAPTURE_DIR: value } });
    assert.deepEqual(out, { base, dirMode: 0o700 }, value);
    assert.equal(mode(base), expected, value);
  }
});

test('on macOS captures go under ~/Library/Caches even when TMPDIR is inside ~/.pill', t => {
  const temp = sandbox(t), caches = join(temp, 'Library', 'Caches'), pillTmp = join(temp, '.pill/node/integrations/profiles/dia/personal/tmp');
  mkdirSync(caches, { recursive: true }); chmodSync(caches, 0o755);
  mkdirSync(pillTmp, { recursive: true });
  const out = run(temp, `
    const file = await writeCapture(Buffer.from('x'), 'png'), dir = dirname(file), base = dirname(dir);
    console.log(JSON.stringify({ base, modes: [mode(dirname(base)), mode(base), mode(dir), mode(file)] }));
  `, { env: { TMPDIR: pillTmp }, platform: 'darwin' });
  assert.equal(out.base, join(caches, 'pill-dia-mcp', 'captures'));
  assert.deepEqual(out.modes, [0o700, 0o700, 0o700, 0o600]);
  assert.equal(mode(caches), 0o755, 'the shared cache folder is not chmodded');
  assert.deepEqual(readdirSync(pillTmp), []);
});

test('elsewhere captures fall back to TMPDIR, whose own mode is left alone', t => {
  const temp = sandbox(t), shared = join(temp, 'shared');
  mkdirSync(shared); chmodSync(shared, 0o755);
  const out = run(temp, `const dir = dirname(await writeCapture(Buffer.from('x'), 'png'));
    console.log(JSON.stringify({ base: dirname(dir), dirMode: mode(dir) }));`, { env: { TMPDIR: shared }, platform: 'linux' });
  assert.deepEqual(out, { base: shared, dirMode: 0o700 });
  assert.equal(mode(shared), 0o755);
  assert.deepEqual(readdirSync(shared), []);
});

test('a symlink at DIA_CAPTURE_DIR is refused, dangling or not, never followed or chmodded', t => {
  const temp = sandbox(t), target = join(temp, 'target'), link = join(temp, 'link'), dangling = join(temp, 'dangling');
  mkdirSync(target); chmodSync(target, 0o755);
  symlinkSync(target, link); symlinkSync(join(temp, 'missing'), dangling);
  for (const path of [link, dangling]) {
    const out = run(temp, `console.log(JSON.stringify({ error: await attempt() }));`, { env: { DIA_CAPTURE_DIR: path } });
    assert.match(out.error ?? '', /not a directory owned by this user/, path);
    assert.ok(lstatSync(path).isSymbolicLink(), path);
  }
  assert.equal(mode(target), 0o755);
  assert.deepEqual(readdirSync(target), []);
  assert.equal(existsSync(join(temp, 'missing')), false);
});

test('a base folder cleared with the capture folder while the server idles is recreated private', t => {
  for (const [env, platform, cleared] of [[{ DIA_CAPTURE_DIR: '~/captures' }, undefined, 'captures'], [{}, 'darwin', 'Library/Caches/pill-dia-mcp']]) {
    const temp = sandbox(t);
    const out = run(temp, `
      const dir = dirname(await writeCapture(Buffer.from('one'), 'png')), base = dirname(dir);
      fs.rmSync(${JSON.stringify(join(temp, cleared))}, { recursive: true });
      const second = await writeCapture(Buffer.from('two'), 'png');
      console.log(JSON.stringify({ sameDir: dirname(second) === dir, content: fs.readFileSync(second, 'utf8'),
        modes: [mode(${JSON.stringify(join(temp, cleared))}), mode(base), mode(dir), mode(second)] }));
    `, { env, platform });
    assert.deepEqual(out, { sameDir: true, content: 'two', modes: [0o700, 0o700, 0o700, 0o600] }, cleared);
  }
});

test('a symlink planted at a cleared base folder is refused, never followed or chmodded', t => {
  for (const [env, platform, planted] of [[{ DIA_CAPTURE_DIR: '~/captures' }, undefined, 'captures'],
    [{}, 'darwin', 'Library/Caches/pill-dia-mcp'], [{}, 'darwin', 'Library/Caches/pill-dia-mcp/captures']]) {
    const temp = sandbox(t), target = join(temp, 'target'), link = join(temp, planted);
    mkdirSync(target); chmodSync(target, 0o755);
    const out = run(temp, `
      await writeCapture(Buffer.from('one'), 'png');
      fs.rmSync(${JSON.stringify(link)}, { recursive: true });
      fs.symlinkSync(${JSON.stringify(target)}, ${JSON.stringify(link)});
      console.log(JSON.stringify({ error: await attempt() }));
    `, { env, platform });
    assert.match(out.error ?? '', /not a directory owned by this user/, planted);
    assert.ok(lstatSync(link).isSymbolicLink(), planted);
    assert.equal(mode(target), 0o755, planted);
    assert.deepEqual(readdirSync(target), [], planted);
  }
});

test('pruning folders of killed servers removes an old one but never follows a planted symlink', t => {
  const temp = sandbox(t), base = join(temp, 'base'), target = join(temp, 'target');
  const stale = join(base, 'pill-dia-stale'), fresh = join(base, 'pill-dia-fresh'), link = join(base, 'pill-dia-link');
  for (const dir of [base, target, stale, fresh]) mkdirSync(dir);
  writeFileSync(join(target, 'keep.txt'), 'keep');
  symlinkSync(target, link);
  const old = Date.now() / 1000 - 7200;
  for (const dir of [target, stale]) utimesSync(dir, old, old);
  run(temp, `console.log(JSON.stringify({ error: await attempt() }));`, { env: { DIA_CAPTURE_DIR: base } });
  assert.deepEqual(readdirSync(base).sort(), ['pill-dia-fresh', 'pill-dia-link']);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.deepEqual(readdirSync(target), ['keep.txt']);
});
