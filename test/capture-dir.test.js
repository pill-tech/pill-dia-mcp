import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { captureBaseDir, CAPTURE_MARKER } from '../src/capture-dir.js';

const module = new URL('../src/capture-dir.js', import.meta.url).href;

test('captures go to a private folder under DIA_CAPTURE_DIR, 0700 with 0600 files, pruned and removed on exit', t => {
  const temp = mkdtempSync(join(tmpdir(), 'dia-capture-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { statSync, existsSync, utimesSync, readdirSync } from 'node:fs';
    import { dirname } from 'node:path';
    const { writeCapture, CAPTURE_MARKER, CAPTURE_MAX_FILES } = await import(${JSON.stringify(module)});
    const first = await writeCapture(Buffer.from('png'), 'png');
    const dir = dirname(first);
    const old = Date.now() / 1000 - 7200;
    utimesSync(first, old, old);
    const second = await writeCapture(Buffer.from('png'), 'png');
    const fileMode = statSync(second).mode & 0o777, firstGone = !existsSync(first);
    const paths = [];
    for (let i = 0; i < CAPTURE_MAX_FILES + 5; i++) paths.push(await writeCapture(Buffer.from('x'), 'jpeg'));
    console.log(JSON.stringify({ dir, dirMode: statSync(dir).mode & 0o777, fileMode,
      firstGone, count: readdirSync(dir).filter(name => name !== CAPTURE_MARKER).length, max: CAPTURE_MAX_FILES }));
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
const CAPTURE = '0b0e7a52-3c1d-4f6a-9b8e-5d2c7f1a6e43.png';
const mode = path => statSync(path).mode & 0o777;
const mark = (...dirs) => { for (const dir of dirs) writeFileSync(join(dir, CAPTURE_MARKER), ''); };
const age = (...paths) => { const old = Date.now() / 1000 - 7200; for (const path of paths) utimesSync(path, old, old); };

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
    import { basename, dirname, join } from 'node:path';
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
  const stale = join(base, 'pill-dia-Stale1'), fresh = join(base, 'pill-dia-Fresh1'), link = join(base, 'pill-dia-Link01');
  for (const dir of [base, target, stale, fresh]) mkdirSync(dir);
  for (const dir of [target, stale, fresh]) writeFileSync(join(dir, CAPTURE), 'png');
  mark(target, stale, fresh);
  symlinkSync(target, link);
  age(target, stale);
  run(temp, `console.log(JSON.stringify({ error: await attempt() }));`, { env: { DIA_CAPTURE_DIR: base } });
  assert.deepEqual(readdirSync(base).sort(), ['pill-dia-Fresh1', 'pill-dia-Link01']);
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.deepEqual(readdirSync(target).sort(), [CAPTURE_MARKER, CAPTURE]);
  assert.deepEqual(readdirSync(fresh).sort(), [CAPTURE_MARKER, CAPTURE]);
});

test('pruning leaves a folder that only looks like a capture folder, unless it holds a real marker', t => {
  const temp = sandbox(t), base = join(temp, 'shots'), elsewhere = join(temp, 'elsewhere');
  const folders = Object.fromEntries(['backup', 'Linked', 'Folder', 'Marked'].map(name => [name, join(base, `pill-dia-${name}`)]));
  for (const dir of Object.values(folders)) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, CAPTURE), 'png'); }
  writeFileSync(elsewhere, '');
  symlinkSync(elsewhere, join(folders.Linked, CAPTURE_MARKER));
  mkdirSync(join(folders.Folder, CAPTURE_MARKER));
  mark(folders.Marked);
  age(...Object.values(folders));
  assert.equal(run(temp, `console.log(JSON.stringify(await attempt()));`, { env: { DIA_CAPTURE_DIR: '~/shots' } }), null);
  assert.deepEqual(readdirSync(base).sort(), ['pill-dia-Folder', 'pill-dia-Linked', 'pill-dia-backup']);
  for (const name of ['backup', 'Linked', 'Folder']) assert.ok(existsSync(join(folders[name], CAPTURE)), name);
  assert.ok(existsSync(elsewhere));
});

test('an old folder without a marker, as 0.1.12 left them, is pruned from the default folder only', t => {
  for (const [platform, where, pruned] of [['darwin', 'Library/Caches/pill-dia-mcp/captures', true], ['linux', 'tmp', true], ['darwin', 'shots', false], ['linux', 'shots', false]]) {
    const temp = sandbox(t), base = join(temp, where), TMPDIR = join(temp, 'tmp'), label = `${platform} ${where}`;
    mkdirSync(TMPDIR);
    const [orphan, recent, mixed, named] = ['pill-dia-Orphan', 'pill-dia-Recent', 'pill-dia-Mixed1', 'pill-dia-backup-2026'].map(name => join(base, name));
    for (const dir of [orphan, recent, mixed, named]) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, CAPTURE), 'png'); }
    writeFileSync(join(mixed, 'notes.txt'), 'x');
    age(orphan, mixed, named);
    const env = { TMPDIR, ...(pruned ? {} : { DIA_CAPTURE_DIR: '~/shots' }) };
    assert.equal(run(temp, `console.log(JSON.stringify(await attempt()));`, { env, platform }), null, label);
    assert.equal(existsSync(orphan), !pruned, label);
    assert.deepEqual(readdirSync(recent), [CAPTURE], label);
    assert.deepEqual(readdirSync(mixed), pruned ? ['notes.txt'] : [CAPTURE, 'notes.txt'], label);
    assert.deepEqual(readdirSync(named), [CAPTURE], label);
  }
});

test('another user\'s marker does not count', { skip: process.getuid() !== 0 && 'needs root to give a file away' }, t => {
  const temp = sandbox(t), base = join(temp, 'shots'), dir = join(base, 'pill-dia-Theirs');
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, CAPTURE), 'png'); mark(dir);
  chownSync(join(dir, CAPTURE_MARKER), 12345, 12345);
  age(dir);
  assert.equal(run(temp, `console.log(JSON.stringify(await attempt()));`, { env: { DIA_CAPTURE_DIR: '~/shots' } }), null);
  assert.deepEqual(readdirSync(dir).sort(), [CAPTURE_MARKER, CAPTURE]);
});

test('every capture folder is marked, keeps its marker, and is pruned after its server is killed', t => {
  const temp = sandbox(t), base = join(temp, 'captures'), env = { DIA_CAPTURE_DIR: base };
  const out = run(temp, `
    const { CAPTURE_MARKER } = await import(${JSON.stringify(module)});
    const dir = dirname(await writeCapture(Buffer.from('x'), 'png')), marker = join(dir, CAPTURE_MARKER), seen = [];
    const look = () => { const st = fs.lstatSync(marker); seen.push([st.isFile(), st.mode & 0o777, st.size]); };
    look();
    fs.utimesSync(marker, 1, 1); await attempt(); look(); // older than any capture may get
    fs.rmSync(marker); await attempt(); look(); // a temp cleaner took it
    fs.rmSync(dir, { recursive: true }); await attempt(); look(); // a sibling pruned the idle folder
    console.log(JSON.stringify({ dir, seen }));
    process.reallyExit(0); // as if killed: no exit handler
  `, { env });
  assert.deepEqual(out.seen, Array(4).fill([true, 0o600, 0]));
  assert.deepEqual(readdirSync(base).map(name => join(base, name)), [out.dir], 'no exit handler ran');
  age(out.dir);
  assert.equal(run(temp, `console.log(JSON.stringify(await attempt()));`, { env }), null);
  assert.deepEqual(readdirSync(base), []);
});

test('pruning never deletes a neighbouring folder or anything that is not a capture', t => {
  const temp = sandbox(t), base = join(temp, 'src'), checkout = join(base, 'pill-dia-mcp'), mixed = join(base, 'pill-dia-AbCd12');
  const named = join(base, 'pill-dia-backup-2026'), nested = join(base, 'pill-dia-Nested'), outside = join(temp, 'outside.png');
  for (const dir of [checkout, mixed, named, join(nested, 'inner')]) mkdirSync(dir, { recursive: true });
  for (const path of [join(checkout, 'package.json'), join(checkout, CAPTURE), join(named, CAPTURE), join(mixed, CAPTURE), join(mixed, 'notes.txt'), join(nested, 'inner', CAPTURE), outside]) writeFileSync(path, 'x');
  const linked = '1b0e7a52-3c1d-4f6a-9b8e-5d2c7f1a6e43.png';
  symlinkSync(outside, join(mixed, linked));
  mark(checkout, mixed, named, nested); // even with a marker
  age(checkout, mixed, named, nested);
  assert.equal(run(temp, `console.log(JSON.stringify(await attempt()));`, { env: { DIA_CAPTURE_DIR: '~/src' } }), null);
  assert.deepEqual(readdirSync(base).sort(), ['pill-dia-AbCd12', 'pill-dia-Nested', 'pill-dia-backup-2026', 'pill-dia-mcp']);
  assert.deepEqual(readdirSync(checkout).sort(), [CAPTURE_MARKER, CAPTURE, 'package.json']);
  assert.deepEqual(readdirSync(named).sort(), [CAPTURE_MARKER, CAPTURE]);
  assert.deepEqual(readdirSync(mixed).sort(), [CAPTURE_MARKER, linked, 'notes.txt'], 'only the old capture goes');
  assert.deepEqual(readdirSync(join(nested, 'inner')), [CAPTURE]);
  assert.ok(existsSync(outside));
});

test('the home folder keeps its mode however its path is spelled', t => {
  const temp = sandbox(t), home = join(temp, 'home'), alias = join(temp, 'alias'), caches = join(home, 'Library', 'Caches');
  mkdirSync(caches, { recursive: true }); symlinkSync(home, alias);
  chmodSync(home, 0o755); chmodSync(caches, 0o755);
  for (const [HOME, DIA_CAPTURE_DIR, dir] of [[`${home}/`, '~', home], [alias, home, home], [alias, caches, caches], [`${home}/`, '~/Library/Caches/', caches]]) {
    assert.equal(run(temp, `console.log(JSON.stringify(await attempt()));`, { env: { HOME, DIA_CAPTURE_DIR } }), null, DIA_CAPTURE_DIR);
    assert.equal(mode(dir), 0o755, `${HOME} ${DIA_CAPTURE_DIR}`);
  }
});

test('a sticky or world-writable DIA_CAPTURE_DIR is refused and keeps its mode', t => {
  const temp = sandbox(t), shared = join(temp, 'shared');
  mkdirSync(shared);
  for (const bits of [0o1777, 0o1700, 0o777, 0o702]) {
    chmodSync(shared, bits);
    assert.match(run(temp, `console.log(JSON.stringify(await attempt()));`, { env: { DIA_CAPTURE_DIR: shared } }) ?? '', /shared folder/, bits.toString(8));
    assert.equal(statSync(shared).mode & 0o7777, bits);
    assert.deepEqual(readdirSync(shared), []);
  }
});

test('a symlink that replaces a folder in use is refused before anything is pruned or written', t => {
  for (const which of ['current', 'base']) {
    const temp = sandbox(t), target = join(temp, 'target');
    mkdirSync(target);
    const out = run(temp, `
      const dir = dirname(await writeCapture(Buffer.from('one'), 'png')), swapped = ${which === 'base' ? 'dirname(dir)' : 'dir'};
      // For the base, the target holds a real folder of the same name.
      const victim = ${which === 'base'} ? join(${JSON.stringify(target)}, basename(dir)) : ${JSON.stringify(target)};
      fs.mkdirSync(victim, { recursive: true }); fs.chmodSync(victim, 0o755);
      fs.writeFileSync(join(victim, 'old.png'), 'old'); fs.utimesSync(join(victim, 'old.png'), 1, 1);
      fs.renameSync(swapped, swapped + '-moved'); fs.symlinkSync(${JSON.stringify(target)}, swapped);
      const error = await attempt();
      console.log(JSON.stringify({ error, files: fs.readdirSync(victim), mode: mode(victim), linkKept: fs.lstatSync(swapped).isSymbolicLink() }));
    `, { env: { DIA_CAPTURE_DIR: '~/captures' } });
    assert.match(out.error ?? '', /not a directory owned by this user/, which);
    assert.deepEqual([out.files, out.mode, out.linkKept], [['old.png'], 0o755, true], which);
  }
});

test('on macOS captures an older version left under TMPDIR are pruned, and nothing else there', t => {
  const temp = sandbox(t), old = join(temp, 'old-tmp'), legacy = join(old, 'pill-dia-Ab12Cd'), other = join(old, 'pill-dia-mcp'), mixed = join(old, 'pill-dia-Mixed1');
  const seed = () => {
    for (const dir of [legacy, other, mixed]) mkdirSync(dir, { recursive: true });
    for (const path of [join(legacy, CAPTURE), join(other, 'package.json'), join(mixed, 'notes.txt'), join(old, 'pill-dia-Plain1')]) writeFileSync(path, 'x');
    age(legacy, other, mixed, join(old, 'pill-dia-Plain1'));
  };
  const others = ['pill-dia-Mixed1', 'pill-dia-Plain1', 'pill-dia-mcp'];
  for (const [env, platform, left] of [[{}, 'darwin', others], [{ DIA_CAPTURE_DIR: '~/captures' }, 'darwin', others],
    [{ DIA_CAPTURE_DIR: '~/captures' }, 'linux', ['pill-dia-Ab12Cd', ...others]]]) {
    seed();
    assert.equal(run(temp, `console.log(JSON.stringify(await attempt()));`, { env: { TMPDIR: old, ...env }, platform }), null);
    assert.deepEqual(readdirSync(old).sort(), left, `${platform} ${JSON.stringify(env)}`);
    assert.deepEqual([readdirSync(other), readdirSync(mixed)], [['package.json'], ['notes.txt']]);
  }
});

test('the suite preload keeps captures out of the real cache folder and removes its own', t => {
  const temp = sandbox(t), preload = new URL('./setup-log-dir.js', import.meta.url).href;
  const show = env => execFileSync(process.execPath, ['--import', preload, '-p', 'process.env.DIA_CAPTURE_DIR'],
    { env: { ...process.env, TMPDIR: temp, ...env }, encoding: 'utf8' }).trim();
  const made = show({ DIA_CAPTURE_DIR: '' });
  assert.ok(made.startsWith(join(temp, 'dia-suite-captures-')), made);
  assert.equal(existsSync(made), false, 'removed on exit');
  assert.equal(show({ DIA_CAPTURE_DIR: temp }), temp);
  assert.ok(existsSync(temp), 'an inherited folder is left alone');
});
