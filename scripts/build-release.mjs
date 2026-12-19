#!/usr/bin/env node
// Builds the release archive: dist/{server,log-rollup,log-launcher}.mjs bundled with esbuild,
// packed with the two bin scripts, LICENSE (plus bundled third-party notices) and a minimal
// package.json into pill-dia-mcp-v<version>.tar.gz. The archive holds plain files and
// directories only (installers reject symlinks), and runs with no node_modules.
// Usage: node scripts/build-release.mjs [--out release]
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bareRequires } from './bare-requires.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const outIndex = process.argv.indexOf('--out');
const out = resolve(root, outIndex >= 0 ? process.argv[outIndex + 1] : 'release');
const name = 'pill-dia-mcp';
const archive = `${name}-v${pkg.version}.tar.gz`;
// Fixed timestamp (the commit's) so identical sources give an identical archive.
const epoch = Number(process.env.SOURCE_DATE_EPOCH) || (() => {
  try { return Number(execFileSync('git', ['log', '-1', '--format=%ct'], { cwd: root, encoding: 'utf8' }).trim()) || 0; } catch { return 0; }
})() || Date.UTC(2026, 11, 1) / 1000;

// src/cdp.js loads ws lazily and synchronously through its own createRequire, which
// esbuild cannot follow, so the bundle would ask for an absent node_modules/ws. Drop
// that local require here: the free require("ws") then becomes esbuild's own lazy
// require_ws(), bundled. Fails loudly if the source line ever changes.
const LAZY_REQUIRE = 'const require = createRequire(import.meta.url);';
const bundleLazyWs = {
  name: 'bundle-lazy-ws',
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]cdp\.js$/ }, args => {
      const source = readFileSync(args.path, 'utf8');
      if (!source.includes(LAZY_REQUIRE) || !source.includes('require("ws")')) throw new Error('src/cdp.js no longer loads ws through createRequire: update bundleLazyWs');
      return { contents: source.replace(LAZY_REQUIRE, ''), loader: 'js' };
    });
  }
};

rmSync(join(root, 'dist'), { recursive: true, force: true });
const result = await build({
  absWorkingDir: root,
  entryPoints: { server: 'src/server.js', 'log-rollup': 'src/log-rollup.js', 'log-launcher': 'src/log-launcher.js' },
  outdir: 'dist',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  splitting: false,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  // ws loads these optional native add-ons inside try/catch; leave them out.
  external: ['bufferutil', 'utf-8-validate'],
  // CommonJS dependencies call require() for Node built-ins.
  banner: { js: "import { createRequire as __pillDiaCreateRequire } from 'node:module';\nconst require = __pillDiaCreateRequire(import.meta.url);" },
  legalComments: 'none',
  plugins: [bundleLazyWs],
  metafile: true,
  logLevel: 'warning'
});

// Only Node built-ins (and ws's optional add-ons) may stay as runtime requires.
for (const file of ['server.mjs', 'log-rollup.mjs', 'log-launcher.mjs']) {
  const text = readFileSync(join(root, 'dist', file), 'utf8');
  const missing = bareRequires(text);
  if (missing.length) throw new Error(`dist/${file} still requires packages from node_modules: ${missing.join(', ')}`);
}

// Third-party notices for every package that ended up in the bundle.
const packages = new Set();
for (const input of Object.keys(result.metafile.inputs)) {
  const match = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
  if (match) packages.add(match[1]);
}
const notices = [...packages].sort().map(dep => {
  const dir = join(root, 'node_modules', dep);
  const depPkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const licenseFile = readdirSync(dir).find(file => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(file));
  const text = licenseFile ? readFileSync(join(dir, licenseFile), 'utf8').trim() : `License: ${depPkg.license}`;
  return `${dep}@${depPkg.version} (${depPkg.license})\n\n${text}`;
});

const stage = join(out, 'stage');
const base = join(stage, name);
rmSync(out, { recursive: true, force: true });
mkdirSync(join(base, 'bin'), { recursive: true });
mkdirSync(join(base, 'dist'), { recursive: true });
for (const file of ['pill-dia-mcp', 'dia-ensure-debug']) {
  cpSync(join(root, 'bin', file), join(base, 'bin', file), { dereference: true });
  chmodSync(join(base, 'bin', file), 0o755);
}
for (const file of ['server.mjs', 'log-rollup.mjs', 'log-launcher.mjs']) {
  cpSync(join(root, 'dist', file), join(base, 'dist', file), { dereference: true });
  chmodSync(join(base, 'dist', file), 0o644);
}
const license = readFileSync(join(root, 'LICENSE'), 'utf8').trim();
writeFileSync(join(base, 'LICENSE'), `${license}\n\n---\n\nThis release bundles the following third-party packages:\n\n${notices.join('\n\n---\n\n')}\n`);
writeFileSync(join(base, 'package.json'), JSON.stringify({ name, version: pkg.version, type: 'module', license: pkg.license }, null, 2) + '\n');

// Plain files and directories only.
const entries = [];
(function walk(dir) {
  for (const entry of readdirSync(dir).sort()) {
    const path = join(dir, entry), stat = lstatSync(path);
    if (!stat.isFile() && !stat.isDirectory()) throw new Error(`not a plain file or directory: ${relative(stage, path)}`);
    entries.push(relative(stage, path).split(sep).join('/') + (stat.isDirectory() ? '/' : ''));
    if (stat.isDirectory()) walk(path);
    else if (!(stat.mode & 0o200)) chmodSync(path, stat.mode | 0o200);
  }
})(stage);
for (const path of [base, ...entries.map(entry => join(stage, entry))]) utimesSync(path, epoch, epoch);
chmodSync(base, 0o755); chmodSync(join(base, 'bin'), 0o755); chmodSync(join(base, 'dist'), 0o755);

const tarFile = join(out, archive);
const tarArgs = ['--sort=name', '--owner=0', '--group=0', '--numeric-owner', `--mtime=@${epoch}`, '--format=ustar', '-C', stage, '-cf', '-', name];
const tarball = execFileSync('tar', tarArgs, { maxBuffer: 64 * 1024 * 1024 });
writeFileSync(tarFile, execFileSync('gzip', ['-9n'], { input: tarball, maxBuffer: 64 * 1024 * 1024 }));

const listing = execFileSync('tar', ['-tvzf', tarFile], { encoding: 'utf8' });
const links = listing.split('\n').filter(line => /^[lh]/.test(line));
if (links.length) throw new Error(`archive holds links:\n${links.join('\n')}`);
const sha256 = createHash('sha256').update(readFileSync(tarFile)).digest('hex');
writeFileSync(join(out, 'SHA256SUMS.txt'), `${sha256}  ${archive}\n`);
const size = statSync(tarFile).size;
if (size > 1024 * 1024) throw new Error(`archive is ${size} bytes, over 1 MB`);
rmSync(stage, { recursive: true, force: true });
process.stdout.write(`${listing}${archive} ${size} bytes\nsha256 ${sha256}\nbundled: ${[...packages].sort().join(', ')}\n`);
if (!existsSync(tarFile)) process.exit(1);
