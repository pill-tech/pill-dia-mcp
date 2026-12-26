import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkWorkflow, parseWorkflow } from '../scripts/check-workflows.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = name => readFileSync(path.join(root, '.github/workflows', name), 'utf8');
const ci = read('ci.yml');
const release = read('release.yml');
const SHA = 'a'.repeat(40);

/** `text` with one replacement, which must be there to replace. */
function edit(text, from, to) {
  assert.ok(text.includes(from), `fixture has ${from}`);
  return text.replace(from, () => to);
}

function scratch(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'check-workflows-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("this repository's workflows keep every rule", () => {
  assert.deepEqual(checkWorkflow(ci, 'ci.yml'), []);
  assert.deepEqual(checkWorkflow(release, 'release.yml'), []);
});

const DIGEST = `sha256:${'b'.repeat(64)}`;
const INSTALL = 'npm ci --ignore-scripts --no-audit --no-fund';
const CONCURRENCY = 'concurrency:\n  group: ${{ github.workflow }}-${{ github.ref }}\n  cancel-in-progress: true\n';
/** ci.yml with more keys in its first job. */
const inJob = more => edit(ci, '    timeout-minutes: 15\n', `    timeout-minutes: 15\n${more}`);

const breaks = [
  ['a tag instead of a SHA', /not pinned to a commit SHA/, edit(ci, /actions\/checkout@\w+/.exec(ci)[0], 'actions/checkout@v7')],
  ['a short SHA', /not pinned to a commit SHA/, edit(ci, /actions\/checkout@\w+/.exec(ci)[0], 'actions/checkout@3d3c42e')],
  ['a local action', /not pinned to a commit SHA/, edit(ci, /actions\/upload-artifact@\w+/.exec(ci)[0], './.github/actions/up')],
  ['a Docker action', /not pinned to a commit SHA/, edit(ci, /actions\/upload-artifact@\w+/.exec(ci)[0], 'docker://alpine:3')],
  ['checkout with no inputs', /persist-credentials/, edit(ci, '        with:\n          persist-credentials: false\n', '')],
  ['checkout keeping credentials', /persist-credentials/, edit(ci, 'persist-credentials: false', 'persist-credentials: true')],
  ['checkout in other letter case', /persist-credentials/, edit(edit(ci, 'actions/checkout', 'Actions/Checkout'), 'persist-credentials: false', 'fetch-depth: 1')],
  ['persist-credentials only in a comment', /persist-credentials/, edit(ci, 'persist-credentials: false', 'fetch-depth: 1 # persist-credentials: false')],
  ['a job with no timeout', /job smoke: no literal `timeout-minutes`/, edit(ci, '    runs-on: ${{ matrix.os }}\n    timeout-minutes: 15\n', '    runs-on: ${{ matrix.os }}\n')],
  ['a computed timeout', /timeout-minutes/, edit(ci, 'timeout-minutes: 15', 'timeout-minutes: ${{ matrix.node }}')],
  ['a timeout over an hour', /from 1 to 60/, edit(ci, 'timeout-minutes: 15', 'timeout-minutes: 61')],
  ['no top-level permissions', /top-level `permissions`/, edit(ci, 'permissions:\n  contents: read\n', '')],
  ['write-all', /top-level `permissions`/, edit(ci, 'permissions:\n  contents: read\n', 'permissions: write-all\n')],
  ['a second top-level permission', /top-level `permissions`/, edit(ci, '  contents: read\n', '  contents: read\n  id-token: write\n')],
  ['a job widening permissions in CI', /`permissions` wider/, edit(ci, '    timeout-minutes: 15\n', '    timeout-minutes: 15\n    permissions:\n      contents: write\n')],
  ['pull_request_target', /trigger `pull_request_target`/, edit(ci, '  pull_request:\n', '  pull_request_target:\n')],
  ['pull_request_target in a list', /trigger `pull_request_target`/, edit(ci, 'on:\n  push:\n    branches: [main]\n  pull_request:\n  workflow_dispatch:\n', 'on: [push, "pull_request_target"]\n')],
  ['workflow_run', /trigger `workflow_run`/, edit(ci, '  workflow_dispatch:\n', '  workflow_run:\n    workflows: [Release]\n')],
  ['an expression in a one-line run', /inside `run`/, edit(ci, 'run: npm test', 'run: echo ${{ github.head_ref }}')],
  ['an expression in a block run', /inside `run`/, edit(ci, 'run: npm test', 'run: |\n          echo ok\n\n          echo "${{ github.head_ref }}"')],
  ['an expression in a step shell', /inside `shell`/, edit(ci, 'run: npm test', 'run: npm test\n        shell: ${{ github.head_ref }}')],
  ['an expression in a default shell', /inside `shell`/, edit(ci, '    timeout-minutes: 15\n', '    timeout-minutes: 15\n    defaults:\n      run:\n        shell: ${{ github.head_ref }}\n')],
  ['a floating runner', /`ubuntu-latest` is not/, edit(ci, 'runs-on: ubuntu-24.04', 'runs-on: ubuntu-latest')],
  ['a floating runner in the matrix', /`macos-latest` is not/, edit(ci, 'macos-15', 'macos-latest')],
  ['a floating runner in a matrix include', /`macos-latest` is not/, edit(ci, '        node: [20, 22]\n', '        node: [20, 22]\n        include:\n          - os: macos-latest\n            node: 24\n')],
  ['a floating runner in an Include', /matrix: key `Include` is not lower case/, edit(ci, '        node: [20, 22]\n', '        node: [20, 22]\n        Include:\n          - os: ubuntu-latest\n            node: 24\n')],
  ['a floating runner under OS in an include', /include: key `OS` is not lower case/, edit(ci, '        node: [20, 22]\n', '        node: [20, 22]\n        include:\n          - OS: ubuntu-latest\n            node: 24\n')],
  ['a floating runner under OS in the matrix', /matrix: key `OS` is not lower case/, edit(ci, '        node: [20, 22]\n', '        node: [20, 22]\n        OS: [ubuntu-latest]\n')],
  ['a Matrix', /strategy: key `Matrix` is not lower case/, edit(ci, '      matrix:\n', '      Matrix:\n')],
  ['a trigger in other letter case', /on: key `Push` is not lower case/, edit(ci, '  push:\n', '  Push:\n')],
  ['a permission in other letter case', /permissions: key `Contents` is not lower case/, edit(ci, '    timeout-minutes: 15\n', '    timeout-minutes: 15\n    permissions:\n      Contents: read\n')],
  ['a runner from another expression', /is not a pinned/, edit(ci, 'runs-on: ${{ matrix.os }}', 'runs-on: ${{ vars.RUNNER }}')],
  // GitHub reads each of these as the action without the extra path parts.
  ...['actions/checkout/.', 'actions/checkout/./', 'actions/checkout/', 'actions/checkout//', 'actions/checkout//.', 'actions//checkout',
    'actions/checkout/sub/..', 'actions/./checkout', '../checkout'].map(name =>
    [`checkout written as ${name}`, /not pinned to a commit SHA/, edit(edit(ci, 'actions/checkout@', `${name}@`), 'persist-credentials: false', 'fetch-depth: 1')]),
  ...['actions/setup-node/.', 'actions/setup-node/sub/..'].map(name =>
    [`setup-node written as ${name}`, /not pinned to a commit SHA/, edit(edit(ci, 'actions/setup-node@', `${name}@`), '          package-manager-cache: false\n', '')]),
  ['a folder inside a reviewed action', /`actions\/checkout\/sub` is not a reviewed action/, edit(ci, 'actions/checkout@', 'actions/checkout/sub@')],
  // Unreviewed actions, most of which cache unless told not to.
  ...['actions/cache/restore', 'actions/setup-go', 'actions/github-script', 'astral-sh/setup-uv', 'docker/setup-buildx-action',
    'docker/setup-qemu-action', 'oven-sh/setup-bun'].map(name =>
    [`the unreviewed ${name}`, /is not a reviewed action/, edit(ci, 'run: npm test', `uses: ${name}@${SHA}`)]),
  ["sccache's GitHub cache for a workflow", /`SCCACHE_GHA_\*` keeps/, edit(ci, 'jobs:\n', 'env:\n  SCCACHE_GHA_ENABLED: "true"\n\njobs:\n')],
  ["sccache's GitHub cache for a job", /`SCCACHE_GHA_\*` keeps/, edit(ci, '    timeout-minutes: 15\n', '    timeout-minutes: 15\n    env:\n      SCCACHE_GHA_ENABLED: on\n')],
  ["sccache's GitHub cache for a step", /`SCCACHE_GHA_\*` keeps/, edit(ci, 'run: npm test', 'run: npm test\n        env:\n          SCCACHE_GHA_ENABLED: 1')],
  ["sccache's GitHub cache set by a script", /`SCCACHE_GHA_\*` keeps/, edit(ci, 'run: npm test', 'run: echo SCCACHE_GHA_ENABLED=true >> "$GITHUB_ENV"')],
  ["sccache's GitHub cache by version alone", /`SCCACHE_GHA_\*` keeps/, inJob('    env:\n      SCCACHE_GHA_VERSION: "1"\n')],
  ['a mapping in a list of triggers', /`on` is a list with something other than trigger names/,
    edit(ci, 'on:\n  push:\n    branches: [main]\n  pull_request:\n  workflow_dispatch:\n', 'on:\n  - pull_request\n  - push:\n      branches: [main]\n')],
  // Job images: everything but a digest can move.
  ...['node:latest', 'node:24', 'node', `node@sha256:${'b'.repeat(63)}`, '${{ matrix.image }}', '""'].flatMap(image => [
    [`the container ${image}`, /job test container: image is not pinned/, inJob(`    container: ${image}\n`)],
    [`the container image ${image}`, /job test container: image is not pinned/, inJob(`    container:\n      image: ${image}\n`)],
    [`the service image ${image}`, /job test service db: image is not pinned/, inJob(`    services:\n      db:\n        image: ${image}\n`)]
  ]),
  ['a container with no value', /container: image is not pinned/, inJob('    container:\n')],
  ['a container Image', /container: key `Image` is not lower case/, inJob(`    container:\n      image: node@${DIGEST}\n      Image: node:latest\n`)],
  ['a floating second service', /service cache: image is not pinned/, inJob(`    services:\n      db:\n        image: postgres@${DIGEST}\n      cache:\n        image: redis:8\n`)],
  ['services from an expression', /`services` is not a mapping/, inJob('    services: ${{ fromJSON(vars.SERVICES) }}\n')],
  // Package installs: npm takes the last of repeated flags, and `--flag false` as `--flag=false`.
  ...['npm ci', 'npm ci --no-audit --no-fund', 'npm install --ignore-scripts', 'npm ci --ignore-scripts=false', 'npm ci --ignore-scripts false',
    'npm ci --ignore-scripts --no-ignore-scripts', 'npm --prefix sub ci', 'npm  ci', 'npm rebuild', 'npm exec x',
    'npm run', 'npm run env npm ci', 'npm run env', 'npm run -s env npm ci', 'npm run "env" npm ci',
    'npx x', 'pnpm install', 'pnpx x', 'yarn', 'yarnpkg install', 'cd sub && npm ci', 'echo "$(npm ci)"', 'bash -c "npm ci"', '/usr/bin/npm ci', 'npm test && npm ci',
    '|\n          npm run build\n          npm ci', '|\n          npm \\\n            ci'].map(run =>
    [`installing with ${JSON.stringify(run)}`, /is not `npm ci --ignore-scripts`/, edit(ci, INSTALL, run)]),
  ...['npm exec x {0}', 'npx x {0}'].flatMap(shell => [
    [`the step shell ${shell}`, /step \d+ shell: `.*\{0\}` is not/, edit(ci, 'run: npm test', `run: npm test\n        shell: ${shell}`)],
    [`the job default shell ${shell}`, /job test shell: `.*\{0\}` is not/, inJob(`    defaults:\n      run:\n        shell: ${shell}\n`)],
    [`the workflow default shell ${shell}`, /top level shell: `.*\{0\}` is not/, edit(ci, 'jobs:\n', `defaults:\n  run:\n    shell: ${shell}\n\njobs:\n`)]
  ]),
  // YAML joins a folded block's lines, so these run as the one-line commands refused above.
  ...['--no-ignore-scripts', '--ignore-scripts=false'].map(flag =>
    [`a folded install with ${flag}`, /can't be read: line \d+: unsupported value: >-/, edit(ci, INSTALL, `>-\n          npm ci --ignore-scripts\n          ${flag}`)]),
  ...['>', '>-', '>+', '> # note'].map(mark =>
    [`a folded block ${mark}`, /can't be read: line \d+: unsupported value: >/, edit(ci, 'run: npm test', `run: ${mark}\n          npm test`)]),
  ['no concurrency', /`concurrency` without `group/, edit(ci, CONCURRENCY, '')],
  ['concurrency as a bare group', /`concurrency` is not a mapping/, edit(ci, CONCURRENCY, 'concurrency: ci\n')],
  ['concurrency that cancels nothing', /`concurrency` without `cancel-in-progress: true`/, edit(ci, 'cancel-in-progress: true', 'cancel-in-progress: false')],
  ['one concurrency group for every branch', /`concurrency` without `group/, edit(ci, '-${{ github.ref }}', '')],
  ['an env from an expression', /`env` is not a mapping/, edit(ci, 'run: npm test', 'run: npm test\n        env: ${{ fromJSON(vars.ENV) }}')],
  ['the npm cache', /setup-node with `cache`/, edit(ci, 'package-manager-cache: false', 'package-manager-cache: false\n          cache: npm')],
  ["setup-node's own default cache", /package-manager-cache/, edit(ci, '          package-manager-cache: false\n', '')],
  ['a key in other letter case', /not lower case/, edit(ci, '    timeout-minutes: 15\n', '    timeout-minutes: 15\n    Permissions: write-all\n')],
  // Valid YAML the reader doesn't handle must fail, never pass unread.
  ['a quoted key', /can't be read: line \d+/, edit(ci, '      - run: npm test', '      - "run": npm test')],
  ['a flow map', /can't be read: line \d+/, edit(ci, 'permissions:\n  contents: read\n', 'permissions: {contents: read}\n')],
  ['an anchor', /can't be read: line \d+/, edit(ci, 'run: npm test', 'run: &t npm test')],
  ['an escaped string', /can't be read: line \d+/, edit(ci, 'run: npm test', 'run: "echo $\\x7b{ github.head_ref }}"')],
  ['a value over two lines', /can't be read: line \d+/, edit(ci, 'run: npm test', 'run: npm\n          test')],
  ['a key twice', /can't be read: line \d+: duplicate key/, edit(ci, 'run: npm test', 'run: npm test\n        run: npm test')],
  ['a second document', /can't be read: line \d+/, `${ci}---\n${ci}`],
  ['a hidden line break', /can't be read: line \d+/, edit(ci, 'run: npm test', 'run: npm test #\u0085')],
  // YAML keeps these spaces in the key, so the input that matters stays unset.
  ...['\u00a0', '\u1680', '\u2003', '\u202f', '\u3000'].map(space =>
    [`U+${space.charCodeAt(0).toString(16).padStart(4, '0')} as indentation`, /can't be read: line \d+: .*Unicode space/,
      edit(ci, '          persist-credentials: false', `         ${space}persist-credentials: false`)]),
  ['nothing', /can't be read: empty/, '# only a comment\n']
];
for (const [what, expected, text] of breaks) {
  test(`refuses ${what}`, () => assert.match(checkWorkflow(text, 'ci.yml').join('\n'), expected));
}

test('allows pinned job images, and npm scripts beside the install', () => {
  for (const more of [
    `    container: node@${DIGEST}\n`, `    container:\n      image: ghcr.io/x/node:24@${DIGEST} # 24\n`,
    `    services:\n      db:\n        image: localhost:5000/postgres@${DIGEST}\n        ports: ["5432:5432"]\n`
  ]) assert.deepEqual(checkWorkflow(inJob(more), 'ci.yml'), [], more);
  for (const run of [
    'npm ci --ignore-scripts', 'npm run env-check', 'npm run check:strings', 'npm test\n        shell: bash -e {0}', 'npm run build -- --out x', 'npm test && npm run check', 'cat ~/.npmrc npm-debug.log',
    `|\n          ${INSTALL.replace(' --no-audit', ' \\\n            --no-audit')}\n          npm test`
  ]) assert.deepEqual(checkWorkflow(edit(ci, INSTALL, run), 'ci.yml'), [], run);
});

test('both workflows run this check before installing anything', () => {
  for (const [text, job] of [[ci, 'test'], [release, 'release']]) {
    const runs = parseWorkflow(text).get('jobs').get(job).get('steps').map(step => step.get('run'));
    const check = runs.indexOf('bash scripts/check-workflows.sh');
    assert.ok(check >= 0 && check < runs.indexOf(INSTALL), job);
  }
});

test('release.yml may write contents and nothing else', () => {
  const wider = edit(release, '      contents: write\n', '      contents: write\n      packages: write\n');
  assert.match(checkWorkflow(wider, 'release.yml').join('\n'), /`permissions` wider/);
  for (const name of ['other.yml', 'release.yaml']) assert.match(checkWorkflow(release, name).join('\n'), /`permissions` wider/);
});

test('release.yml may write contents only while tag pushes alone start it', () => {
  const on = 'on:\n  push:\n    tags: ["v*"]\n';
  for (const other of [
    `${on}  pull_request:\n`, `${on}  workflow_dispatch:\n`, `${on}    branches: [main]\n`,
    'on:\n  push:\n', 'on:\n  push:\n    tags: []\n', 'on: push\n', 'on: [push]\n', 'on:\n  pull_request:\n'
  ]) assert.match(checkWorkflow(edit(release, on, other), 'release.yml').join('\n'), /`permissions` wider/, other);
});

test('reads block scalars, comments and lists as YAML does', () => {
  const parsed = parseWorkflow("a: b#c # note\nlist:\n- 'it''s'\n- k: v\n  n: |-\n    one\n\n    two # kept\n  m: [x, \"y\"]\nempty:\n");
  assert.equal(parsed.get('a'), 'b#c');
  assert.equal(parsed.get('empty'), null);
  const [text, entry] = parsed.get('list');
  assert.equal(text, "it's");
  assert.deepEqual([...entry], [['k', 'v'], ['n', 'one\n\ntwo # kept'], ['m', ['x', 'y']]]);
});

test('the command fails on a broken folder, an empty one, and through a symlink', t => {
  const dir = scratch(t);
  const run = (...args) => spawnSync('bash', args, { encoding: 'utf8' });
  const script = path.join(root, 'scripts/check-workflows.sh');
  assert.equal(run(script).status, 0);
  assert.equal(run(script, dir).status, 1, 'no workflows');
  writeFileSync(path.join(dir, 'ci.yaml'), edit(ci, 'ubuntu-24.04', 'ubuntu-latest'));
  assert.equal(run(script, dir).status, 1);
  symlinkSync(root, path.join(dir, 'linked'));
  const linked = run(path.join(dir, 'linked/scripts/check-workflows.sh'), dir);
  assert.equal(linked.status, 1);
  assert.match(linked.stderr, /ubuntu-latest/);
});

test('a release needs its tagged commit on main', t => {
  const steps = parseWorkflow(release).get('jobs').get('release').get('steps');
  assert.equal(steps[0].get('with').get('fetch-depth'), '0');
  const guard = steps[1].get('run');
  assert.match(guard, /merge-base --is-ancestor/, 'before any repository code runs');

  const dir = scratch(t);
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const origin = path.join(dir, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  const commit = message => git(origin, 'commit', '-q', '--allow-empty', '-m', message);
  commit('one');
  git(origin, 'tag', 'v1');
  git(origin, 'tag', '-a', 'v1-annotated', '-m', 'v1');
  commit('two');
  git(origin, 'tag', 'v2');
  git(origin, 'checkout', '-q', '-b', 'side', 'v1');
  commit('unmerged');
  git(origin, 'tag', 'v3');
  git(origin, 'checkout', '-q', '--orphan', 'other');
  commit('unrelated');
  git(origin, 'tag', 'v4');

  // What actions/checkout does on a tag push: every branch and tag, then the tag detached.
  const pushTag = (tag, ...refspecs) => {
    const clone = mkdtempSync(path.join(dir, 'clone-'));
    git(clone, 'init', '-q');
    git(clone, 'fetch', '-q', origin, '+refs/tags/*:refs/tags/*', ...refspecs);
    git(clone, 'checkout', '-q', '--detach', `refs/tags/${tag}`);
    // GitHub's own shell for a `run` with no `shell`.
    return spawnSync('bash', ['-e', '-c', guard], { cwd: clone, encoding: 'utf8', env: { ...process.env, GITHUB_REF_NAME: tag } });
  };
  const branches = '+refs/heads/*:refs/remotes/origin/*';
  for (const tag of ['v1', 'v1-annotated', 'v2']) assert.equal(pushTag(tag, branches).status, 0, `${tag} is on main`);
  for (const tag of ['v3', 'v4']) {
    const refused = pushTag(tag, branches);
    assert.equal(refused.status, 1, `${tag} is not on main`);
    assert.match(refused.stdout, new RegExp(`${tag} is not on main`));
  }
  const unfetched = pushTag('v1');
  assert.equal(unfetched.status, 1, 'no origin/main to check against');
  assert.match(unfetched.stdout, /was not fetched/);
});
