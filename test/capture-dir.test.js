import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const module = new URL('../src/capture-dir.js', import.meta.url).href;

test('captures go to a private folder under TMPDIR, 0700 with 0600 files, pruned and removed on exit', t => {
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
  `], { env: { ...process.env, TMPDIR: temp }, encoding: 'utf8' }));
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
  `], { env: { ...process.env, TMPDIR: temp }, encoding: 'utf8' }));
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
  `], { env: { ...process.env, TMPDIR: temp }, encoding: 'utf8' }));
  assert.match(out.error, /not a directory owned by this user/);
  assert.equal(out.targetMode, 0o755, 'the symlink target is not chmodded');
  assert.equal(out.targetFiles, 0, 'nothing is written through the symlink');
  assert.equal(out.linkKept, true);
});
