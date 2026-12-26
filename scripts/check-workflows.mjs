// The security rules every workflow here must keep, checked on its parsed structure rather
// than by matching lines. Node built-ins only, so it runs before anything is installed.
//
// Node has no YAML parser, so this reads the plain subset the workflows use and refuses
// everything else (anchors, tags, flow maps, quoted keys, folded `>` blocks, ...): a file it
// can't read for certain fails the check instead of passing it.
//
// Rules, for every workflow:
//   - top-level `permissions` is exactly `contents: read`; a job may widen it only in
//     release.yml while that runs on tag pushes alone, and only to `contents: write`
//   - no `pull_request_target` or `workflow_run` trigger
//   - every job has a literal `timeout-minutes` of at most 60 and a versioned GitHub runner,
//     never `*-latest`
//   - every job container and service image is pinned to a `@sha256:` digest
//   - every `uses` is one of the reviewed ACTIONS below, pinned to a 40-character commit SHA
//     and with the inputs listed there (`persist-credentials: false` for actions/checkout)
//   - no `${{ }}` inside `run` or `shell`
//   - a `run` or `shell` installs packages only with `npm ci --ignore-scripts`, so no
//     dependency's own script runs; besides that it may only call `npm run <script>` and `npm test`
//   - every workflow but release.yml has the CONCURRENCY block, so a new push cancels the old run
//   - no GitHub Actions cache: many actions turn one on by default, so an action is refused
//     until its own cache rules are added to ACTIONS; sccache's GitHub backend is refused too
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../src/main-module.js';

const KEY = /^([A-Za-z_][\w-]*):(?: +|$)/;
const EXPRESSION = '${{';

/** Parses the YAML subset above into Maps, arrays and strings (null for an empty value). */
export function parseWorkflow(text) {
  // Only a space and a plain newline may lay a file out. YAML may count others as line breaks,
  // and JavaScript trims Unicode spaces that YAML keeps as part of a key.
  const odd = /[^\S \n]|[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.exec(text);
  if (odd) throw new Error(`line ${text.slice(0, odd.index).split('\n').length}: tab, control character or Unicode space`);
  const lines = text.split('\n');
  let at = 0;

  const fail = message => { throw new Error(`line ${at + 1}: ${message}`); };
  const indentOf = line => line.length - line.trimStart().length;
  const skipBlank = () => { while (at < lines.length && /^ *(#|$)/.test(lines[at])) at++; };
  const isItem = line => /^ *-( |$)/.test(line);

  function scalar(raw) {
    const quote = raw[0];
    if (quote === "'" || quote === '"') {
      const match = (quote === "'" ? /^'((?:[^']|'')*)'(?: +#.*| *)$/ : /^"([^"\\]*)"(?: +#.*| *)$/).exec(raw);
      if (!match) fail('unsupported quoted value');
      return quote === "'" ? match[1].replaceAll("''", "'") : match[1];
    }
    const value = raw.replace(/(^| +)#.*$/, '').trimEnd();
    if (value === '') return null;
    if (/^[&*!|>%@`{}[\],?]|^[-:](?: |$)|: |:$/.test(value)) fail(`unsupported value: ${value}`);
    return value;
  }

  function flowList(raw) {
    const match = /^\[((?:[^[\]{}"'#]|"[^"]*"|'[^']*')*)\](?: +#.*| *)$/.exec(raw);
    if (!match) fail('unsupported inline list');
    if (match[1].trim() === '') return [];
    return match[1].split(',').map(part => scalar(part.trim()) ?? fail('empty item in inline list'));
  }

  function blockScalar(parentIndent) {
    at++;
    const body = [];
    let indent = null;
    for (; at < lines.length; at++) {
      const line = lines[at];
      if (line.trim() === '') { body.push(''); continue; }
      if (indent === null) {
        if (indentOf(line) <= parentIndent) break;
        indent = indentOf(line);
      }
      if (indentOf(line) < indent) break;
      body.push(line.slice(indent));
    }
    return body.join('\n');
  }

  function value(raw, indent) {
    // Not `>`: it joins lines, so a rule reading line by line would see other commands than run.
    if (/^\|[+-]?(?: +#.*| *)$/.test(raw)) return blockScalar(indent);
    const parsed = raw.startsWith('[') ? flowList(raw) : scalar(raw);
    at++;
    if (parsed !== null) return parsed;
    skipBlank();
    if (at >= lines.length) return null;
    const next = indentOf(lines[at]);
    if (next > indent || (next === indent && isItem(lines[at]))) return block(next);
    return null;
  }

  function list(indent) {
    const items = [];
    for (skipBlank(); at < lines.length && indentOf(lines[at]) === indent && isItem(lines[at]); skipBlank()) {
      const [dash] = /^ *- */.exec(lines[at]);
      const rest = lines[at].slice(dash.length);
      if (rest === '' || rest.startsWith('#')) fail('a list item must start on its own line');
      if (KEY.test(rest) || isItem(rest)) {
        lines[at] = ' '.repeat(dash.length) + rest;
        items.push(block(dash.length));
      } else {
        items.push(value(rest, indent));
      }
    }
    return items;
  }

  function map(indent) {
    const entries = new Map();
    for (skipBlank(); at < lines.length && indentOf(lines[at]) === indent; skipBlank()) {
      const rest = lines[at].slice(indent);
      const match = KEY.exec(rest);
      if (!match) fail(`unsupported line: ${rest}`);
      if (entries.has(match[1])) fail(`duplicate key: ${match[1]}`);
      entries.set(match[1], value(rest.slice(match[0].length), indent));
    }
    return entries;
  }

  function block(indent) {
    const parsed = isItem(lines[at]) ? list(indent) : map(indent);
    skipBlank();
    if (at < lines.length && indentOf(lines[at]) > indent) fail('unexpected indentation');
    return parsed;
  }

  skipBlank();
  if (at >= lines.length) throw new Error('empty workflow');
  if (indentOf(lines[at]) !== 0) fail('unexpected indentation');
  const root = map(0);
  if (at < lines.length) fail('unexpected indentation');
  return root;
}

const PINNED_RUNNER = /^(?:ubuntu-\d+\.\d+|macos-\d+|windows-\d+)(?:-(?:arm|intel|large|xlarge))?$/;
// Path parts are never empty, `.` or `..`: GitHub resolves those to the action without them.
const PINNED_ACTION = /^(?!\.{1,2}\/)[\w.-]+(?:\/(?!\.{1,2}[/@])[\w.-]+)+@[0-9a-f]{40}$/;
const BANNED_TRIGGERS = ['pull_request_target', 'workflow_run'];
const PINNED_IMAGE = /^\w[\w.:/-]*@sha256:[0-9a-f]{64}$/;
// Any of these variables turns the cache on: SCCACHE_GHA_VERSION does without SCCACHE_GHA_ENABLED.
const SCCACHE = 'SCCACHE_GHA_';
const PACKAGE_MANAGER = /(?<![\w.@-])(?:npm|npx|pnpm|pnpx|yarn|yarnpkg)(?![\w/-])/;
// Only these flags: npm lets a later one, even shortened, undo `--ignore-scripts`. The script's
// name comes right after `run`, and isn't `env`: npm's own script of that name runs any command.
const ALLOWED_NPM = /^npm (?:run (?!env(?: |$))\w[\w:.-]*(?: .*)?|test(?: .*)?|ci --ignore-scripts(?: --no-audit| --no-fund)*)$/;
const CONCURRENCY = new Map([['group', '${{ github.workflow }}-${{ github.ref }}'], ['cancel-in-progress', 'true']]);

/** The reviewed actions: inputs each must set, and inputs it must not have. */
const ACTIONS = new Map([
  ['actions/checkout', { needs: { 'persist-credentials': 'false' } }],
  ['actions/setup-node', { needs: { 'package-manager-cache': 'false' }, refuses: ['cache'] }],
  ['actions/upload-artifact', {}],
  ['actions/download-artifact', {}]
]);

const isMap = value => value instanceof Map;
const hasExpression = value => typeof value === 'string' && value.includes(EXPRESSION);

/** The keys read here are lower case; GitHub may match `Permissions` or a matrix `OS` anyway. */
function checkKeys(map, where, report) {
  for (const key of map.keys()) if (key !== key.toLowerCase()) report(`${where}: key \`${key}\` is not lower case`);
}

/** The mapping under `key`, its own keys checked; empty when there is none. */
function section(owner, key, where, report) {
  if (!owner.has(key)) return new Map();
  const found = owner.get(key);
  if (!isMap(found)) {
    report(`${where}: \`${key}\` is not a mapping`);
    return new Map();
  }
  checkKeys(found, `${where} ${key}`, report);
  return found;
}

/** What a workflow and a job both may set for their steps. */
function checkShared(owner, where, report) {
  const run = section(section(owner, 'defaults', where, report), 'run', `${where} defaults`, report);
  checkShell(run.get('shell'), where, report);
  checkEnv(owner, where, report);
}

/** Variable names keep their case; an `env` from an expression could hold any of them. */
function checkEnv(owner, where, report) {
  if (owner.has('env') && !isMap(owner.get('env'))) report(`${where}: \`env\` is not a mapping`);
}

/** Whether a key or value anywhere in `node` names `word`, in any letter case. */
function names(node, word) {
  if (typeof node === 'string') return node.toUpperCase().includes(word);
  if (isMap(node)) return [...node].some(([key, value]) => names(key, word) || names(value, word));
  return Array.isArray(node) && node.some(value => names(value, word));
}

function triggers(on, report) {
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) {
    if (on.some(event => typeof event !== 'string')) report('`on` is a list with something other than trigger names; write it as a mapping');
    return on.filter(event => typeof event === 'string');
  }
  return isMap(on) ? [...on.keys()] : [];
}

/** Whether pushing a tag is the only thing that starts the workflow. */
function onlyTagPushes(on) {
  const push = isMap(on) && on.size === 1 ? on.get('push') : null;
  const tags = isMap(push) && push.size === 1 ? push.get('tags') : null;
  return Array.isArray(tags) && tags.length > 0;
}

/** The runner names a job may get: its `runs-on`, or every matrix value it stands for. */
function runners(job, where, report) {
  const matrix = section(section(job, 'strategy', where, report), 'matrix', `${where} strategy`, report);
  const include = matrix.get('include') ?? [];
  const rows = Array.isArray(include) && include.every(isMap) ? include : null;
  rows?.forEach(row => checkKeys(row, `${where} matrix include`, report));

  const runsOn = job.get('runs-on');
  const key = /^\$\{\{ *matrix\.([\w-]+) *\}\}$/.exec(runsOn)?.[1];
  if (!key || !rows) return [runsOn];
  const found = [matrix.get(key) ?? [], ...rows.filter(row => row.has(key)).map(row => row.get(key))].flat();
  return found.length ? found : [runsOn];
}

/** A job's `container` or one of its services: an image name, or a mapping with `image`. */
function checkImage(owner, where, report) {
  if (isMap(owner)) checkKeys(owner, where, report);
  const image = isMap(owner) ? owner.get('image') : owner;
  if (typeof image !== 'string' || !PINNED_IMAGE.test(image)) report(`${where}: image is not pinned to a \`@sha256:\` digest`);
}

/** Holds each command of a script that names a package manager to ALLOWED_NPM. */
function checkInstalls(run, where, report) {
  for (const part of run.replace(/\\\n/g, ' ').split(/[\n;&|()`]/)) {
    const command = part.trim().replace(/ +/g, ' ');
    if (PACKAGE_MANAGER.test(command) && !ALLOWED_NPM.test(command)) {
      report(`${where}: \`${command}\` is not \`npm ci --ignore-scripts\` (with only --no-audit or --no-fund), \`npm run <script>\` or \`npm test\``);
    }
  }
}

/** A `shell` is a command too. */
function checkShell(shell, where, report) {
  if (typeof shell !== 'string') return;
  if (hasExpression(shell)) report(`${where}: \`\${{ }}\` inside \`shell\``);
  checkInstalls(shell, `${where} shell`, report);
}

function checkStep(step, where, report) {
  if (!isMap(step)) return report(`${where}: not a mapping`);
  checkKeys(step, where, report);
  checkEnv(step, where, report);
  const run = step.get('run');
  const uses = step.get('uses');
  if ((typeof run === 'string') === (typeof uses === 'string')) return report(`${where}: needs one of \`run\` or \`uses\``);
  if (typeof run === 'string') {
    if (hasExpression(run)) report(`${where}: \`\${{ }}\` inside \`run\`; pass it through \`env\``);
    checkInstalls(run, where, report);
    checkShell(step.get('shell'), where, report);
    return;
  }
  if (!PINNED_ACTION.test(uses)) report(`${where}: \`uses: ${uses}\` is not pinned to a commit SHA`);
  // GitHub reads action names and inputs in any letter case.
  const action = uses.split('@')[0].toLowerCase();
  const rules = ACTIONS.get(action);
  if (!rules) return report(`${where}: \`${action}\` is not a reviewed action; add it to ACTIONS with its cache rules`);
  const inputs = step.get('with') ?? new Map();
  if (!isMap(inputs)) return report(`${where}: \`with\` is not a mapping`);
  const input = new Map([...inputs].map(([name, value]) => [name.toLowerCase(), value]));
  if (input.size !== inputs.size) report(`${where}: the same input twice in different letter case`);
  for (const [name, value] of Object.entries(rules.needs ?? {})) {
    if (input.get(name) !== value) report(`${where}: ${action} without \`${name}: ${value}\``);
  }
  for (const name of rules.refuses ?? []) if (input.has(name)) report(`${where}: ${action} with \`${name}\``);
}

function checkJob(job, where, mayWrite, report) {
  if (!isMap(job)) return report(`${where}: not a mapping`);
  checkKeys(job, where, report);
  checkShared(job, where, report);
  if (!/^(?:[1-9]|[1-5]\d|60)$/.test(job.get('timeout-minutes') ?? '')) {
    report(`${where}: no literal \`timeout-minutes\` from 1 to 60`);
  }
  for (const runner of runners(job, where, report)) {
    if (typeof runner !== 'string' || !PINNED_RUNNER.test(runner)) {
      report(`${where}: runner \`${runner}\` is not a pinned GitHub image`);
    }
  }
  if (job.has('container')) checkImage(job.get('container'), `${where} container`, report);
  for (const [name, service] of section(job, 'services', where, report)) checkImage(service, `${where} service ${name}`, report);
  const allowed = [...section(job, 'permissions', where, report)].every(([scope, access]) =>
    access === 'none' || (scope === 'contents' && (access === 'read' || (mayWrite && access === 'write'))));
  if (!allowed) report(`${where}: \`permissions\` wider than allowed`);
  const steps = job.get('steps');
  if (!Array.isArray(steps) || !steps.length) return report(`${where}: no \`steps\``);
  steps.forEach((step, index) => checkStep(step, `${where} step ${index + 1}`, report));
}

/** Every broken rule in one workflow, as text; an unreadable workflow is one too. */
export function checkWorkflow(text, file) {
  const problems = [];
  const report = problem => { problems.push(`${file}: ${problem}`); };
  let workflow;
  try {
    workflow = parseWorkflow(text);
  } catch (error) {
    report(`can't be read: ${error.message}`);
    return problems;
  }
  checkKeys(workflow, 'top level', report);
  checkShared(workflow, 'top level', report);
  if (names(workflow, SCCACHE)) report(`\`${SCCACHE}*\` keeps sccache's results in the GitHub Actions cache`);
  const on = workflow.get('on');
  if (isMap(on)) checkKeys(on, 'on', report);
  const events = triggers(on, report);
  if (!events.length) report('no `on` triggers');
  for (const event of events) if (BANNED_TRIGGERS.includes(event.toLowerCase())) report(`trigger \`${event}\``);
  const permissions = section(workflow, 'permissions', 'top level', report);
  if (permissions.size !== 1 || permissions.get('contents') !== 'read') {
    report('top-level `permissions` is not exactly `contents: read`');
  }
  if (file !== 'release.yml') {
    const concurrency = section(workflow, 'concurrency', 'top level', report);
    for (const [key, value] of CONCURRENCY) {
      if (concurrency.get(key) !== value) report(`top-level \`concurrency\` without \`${key}: ${value}\``);
    }
  }
  const jobs = workflow.get('jobs');
  if (!isMap(jobs) || !jobs.size) report('no `jobs`');
  else {
    const mayWrite = file === 'release.yml' && onlyTagPushes(on);
    for (const [name, job] of jobs) checkJob(job, `job ${name}`, mayWrite, report);
  }
  return problems;
}

function main(folder) {
  const files = readdirSync(folder).filter(name => /\.ya?ml$/i.test(name)).sort();
  const problems = files.length
    ? files.flatMap(name => checkWorkflow(readFileSync(path.join(folder, name), 'utf8'), name))
    : [`no workflows in ${folder}`];
  if (problems.length) {
    process.stderr.write(`check-workflows: ${problems.length} problem(s)\n${problems.join('\n')}\n`);
    process.exit(1);
  }
  process.stdout.write(`check-workflows: ${files.length} workflows OK (${files.join(', ')})\n`);
}

if (isMainModule(import.meta.url, 'check-workflows')) main(process.argv[2]);
