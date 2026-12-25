// The security rules every workflow here must keep, checked on its parsed structure rather
// than by matching lines. Node built-ins only, so it runs before anything is installed.
//
// Node has no YAML parser, so this reads the plain subset the workflows use and refuses
// everything else (anchors, tags, flow maps, quoted keys, multi-line scalars, ...): a file it
// can't read for certain fails the check instead of passing it.
//
// Rules, for every workflow:
//   - top-level `permissions` is exactly `contents: read`; a job may widen it only in
//     release.yml, and only to `contents: write`
//   - no `pull_request_target` or `workflow_run` trigger
//   - every job has a literal `timeout-minutes` and a versioned GitHub runner, never `*-latest`
//   - every `uses` is owner/repo pinned to a 40-character commit SHA
//   - every actions/checkout sets `persist-credentials: false`
//   - no `${{ }}` inside `run`
//   - no GitHub Actions cache, including the one setup-node may turn on by itself
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../src/main-module.js';

const KEY = /^([A-Za-z_][\w-]*):(?: +|$)/;
const EXPRESSION = '${{';

/** Parses the YAML subset above into Maps, arrays and strings (null for an empty value). */
export function parseWorkflow(text) {
  // Anything but a plain newline that YAML may count as a line break would hide lines from us.
  const odd = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\ufeff]/.exec(text);
  if (odd) throw new Error(`line ${text.slice(0, odd.index).split('\n').length}: tab or control character`);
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
    if (/^[|>][+-]?(?: +#.*| *)$/.test(raw)) return blockScalar(indent);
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
const PINNED_ACTION = /^[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?@[0-9a-f]{40}$/;
const BANNED_TRIGGERS = ['pull_request_target', 'workflow_run'];
const isMap = value => value instanceof Map;

/** GitHub's own keys are lower case; `Permissions` would otherwise slip past the rules below. */
function checkKeys(map, where, report) {
  for (const key of map.keys()) if (key !== key.toLowerCase()) report(`${where}: key \`${key}\` is not lower case`);
}

function triggers(on) {
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) return on;
  return isMap(on) ? [...on.keys()] : [];
}

/** The runner names a job may get: its `runs-on`, or every matrix value it stands for. */
function runners(job) {
  const runsOn = job.get('runs-on');
  const key = /^\$\{\{ *matrix\.([\w-]+) *\}\}$/.exec(runsOn)?.[1];
  if (!key) return [runsOn];
  const strategy = job.get('strategy');
  const matrix = isMap(strategy) ? strategy.get('matrix') : null;
  if (!isMap(matrix)) return [runsOn];
  const include = matrix.get('include') ?? [];
  if (!Array.isArray(include) || !include.every(isMap)) return [runsOn];
  const names = [matrix.get(key) ?? [], ...include.filter(row => row.has(key)).map(row => row.get(key))].flat();
  return names.length ? names : [runsOn];
}

function checkStep(step, where, report) {
  if (!isMap(step)) return report(`${where}: not a mapping`);
  checkKeys(step, where, report);
  const run = step.get('run');
  const uses = step.get('uses');
  if ((typeof run === 'string') === (typeof uses === 'string')) return report(`${where}: needs one of \`run\` or \`uses\``);
  if (typeof run === 'string') {
    if (run.includes(EXPRESSION)) report(`${where}: \`\${{ }}\` inside \`run\`; pass it through \`env\``);
    return;
  }
  const inputs = step.get('with') ?? new Map();
  if (!isMap(inputs)) return report(`${where}: \`with\` is not a mapping`);
  if (!PINNED_ACTION.test(uses)) report(`${where}: \`uses: ${uses}\` is not pinned to a commit SHA`);
  // GitHub reads action names and inputs in any letter case.
  const action = uses.split('@')[0].toLowerCase();
  const input = new Map([...inputs].map(([name, value]) => [name.toLowerCase(), value]));
  if (input.size !== inputs.size) report(`${where}: the same input twice in different letter case`);
  if (action === 'actions/checkout' && input.get('persist-credentials') !== 'false') {
    report(`${where}: actions/checkout without \`persist-credentials: false\``);
  }
  if (action === 'actions/setup-node' && input.get('package-manager-cache') !== 'false') {
    report(`${where}: actions/setup-node without \`package-manager-cache: false\``);
  }
  if (action.includes('cache')) report(`${where}: cache action \`${uses}\``);
  for (const [name, value] of input) {
    if (name.includes('cache') && value !== 'false') report(`${where}: cache input \`${name}\``);
  }
}

function checkJob(job, where, isRelease, report) {
  if (!isMap(job)) return report(`${where}: not a mapping`);
  checkKeys(job, where, report);
  if (!/^[1-9]\d{0,2}$/.test(job.get('timeout-minutes') ?? '')) report(`${where}: no literal \`timeout-minutes\``);
  for (const runner of runners(job)) {
    if (!PINNED_RUNNER.test(runner ?? '')) report(`${where}: runner \`${runner}\` is not a pinned GitHub image`);
  }
  if (job.has('permissions')) {
    const permissions = job.get('permissions');
    const allowed = isMap(permissions) && [...permissions].every(([scope, access]) =>
      access === 'none' || (scope === 'contents' && (access === 'read' || (isRelease && access === 'write'))));
    if (!allowed) report(`${where}: \`permissions\` wider than allowed`);
  }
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
  const events = triggers(workflow.get('on'));
  if (!events.length) report('no `on` triggers');
  for (const event of events) if (BANNED_TRIGGERS.includes(event.toLowerCase())) report(`trigger \`${event}\``);
  const permissions = workflow.get('permissions');
  if (!isMap(permissions) || permissions.size !== 1 || permissions.get('contents') !== 'read') {
    report('top-level `permissions` is not exactly `contents: read`');
  }
  const jobs = workflow.get('jobs');
  if (!isMap(jobs) || !jobs.size) report('no `jobs`');
  else for (const [name, job] of jobs) checkJob(job, `job ${name}`, /^release\.ya?ml$/.test(file), report);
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
