import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../bin/dia-ensure-debug', import.meta.url));
const cases = [
  { failure: 'timeout', code: 28, http: '000', seconds: '2.001', message: /timed out after 2\.0s \(Dia busy\?\)/ },
  { failure: 'refused', code: 7, http: '000', seconds: '0.002', message: /was refused after 0\.0s \(CDP down\)/ },
  { failure: 'bad_response', code: 0, http: '200', seconds: '0.012', message: /bad response \(HTTP 200\) after 0\.0s/ },
  { failure: 'bad_response', code: 0, http: '503', seconds: '0.012', body: '{"webSocketDebuggerUrl":"ws://wrong-status"}', message: /bad response \(HTTP 503\)/ },
  { failure: 'other', code: 56, http: '000', seconds: '0.010', message: /failed \(curl 56\)/ },
];

function fixture(t, initial, next) {
  const root = mkdtempSync(join(tmpdir(), 'dia-probe-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), logs = join(root, 'logs');
  mkdirSync(bin);
  mkdirSync(join(root, 'Library', 'Logs'), { recursive: true });
  const commands = {
    curl: `#!/bin/bash
while [ $# -gt 0 ]; do
  case "$1" in
    -o) output="$2"; shift 2 ;;
    -w|-m) shift 2 ;;
    http:*) [ "$1" = 'http://127.0.0.1:49199/json/version' ] || exit 99; shift ;;
    *) shift ;;
  esac
done
count=0
[ ! -f "$HOME/probes" ] || read -r count < "$HOME/probes"
echo "$((count + 1))" > "$HOME/probes"
if [ "$count" = 0 ]; then
  printf '%s' "$INITIAL_BODY" > "$output"
  printf '%s %s' "$INITIAL_HTTP" "$INITIAL_SECONDS"
  exit "$INITIAL_CODE"
fi
printf '%s' "$NEXT_BODY" > "$output"
printf '%s %s' "$NEXT_HTTP" "$NEXT_SECONDS"
exit "$NEXT_CODE"
`,
    pgrep: '#!/bin/bash\necho 2147483647\n',
    ps: '#!/bin/bash\ncase "$2" in etime=) echo 10:00 ;; command=) echo "Dia --remote-debugging-port=49199" ;; *) exit 99 ;; esac\n',
    ioreg: '#!/bin/bash\necho "HIDIdleTime = 0"\n',
    lsappinfo: '#!/bin/bash\necho company.thebrowser.dia\n',
    sleep: '#!/bin/bash\necho "$1" >> "$HOME/sleeps"\n',
    perl: `#!/bin/bash
case "$1" in -MTime::HiRes=*) ;; *) echo perl >> "$HOME/unsafe"; exit 99 ;; esac
if [ -f "$HOME/clock" ]; then printf 101260; else touch "$HOME/clock"; printf 100000; fi
`,
    open: '#!/bin/bash\necho open >> "$HOME/unsafe"; exit 99\n',
    osascript: '#!/bin/bash\necho osascript >> "$HOME/unsafe"; exit 99\n',
  };
  for (const [name, source] of Object.entries(commands)) writeFileSync(join(bin, name), source, { mode: 0o755 });
  const env = { ...process.env, HOME: root, TMPDIR: root, BASH_ENV: '', PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
    DIA_CDP_PORT: '49199', DIA_LOG_NODE: process.execPath, DIA_TOOL_LOG_DIR: logs };
  for (const [prefix, value] of [['INITIAL', initial], ['NEXT', next]]) {
    for (const [field, fallback] of [['CODE', 0], ['HTTP', '200'], ['SECONDS', '0.001'], ['BODY', '{}']]) {
      env[`${prefix}_${field}`] = String(value[field.toLowerCase()] ?? fallback);
    }
  }
  return {
    run: mode => spawnSync('/bin/bash', [script, '--mode', mode], { env, encoding: 'utf8', timeout: 10000 }),
    text: () => readFileSync(join(root, 'Library', 'Logs', 'pill-dia-mcp-debug.log'), 'utf8'),
    probes: () => Number(readFileSync(join(root, 'probes'), 'utf8')),
    sleeps: () => readFileSync(join(root, 'sleeps'), 'utf8').trim().split('\n'),
    files: () => readdirSync(root),
    runProps: () => readdirSync(logs).flatMap(name => readFileSync(join(logs, name), 'utf8').trim().split('\n').map(JSON.parse))
      .filter(line => line.name === 'launcher.run').map(line => line.props),
  };
}

const healthy = { body: '{"webSocketDebuggerUrl":"ws://test"}' };
for (const [i, initial] of cases.entries()) {
  test(`launcher logs ${initial.failure} (${initial.http}/${initial.code}) then recovery`, t => {
    const f = fixture(t, initial, healthy);
    const mode = ['guard', 'login', 'heal'][i % 3];
    const result = f.run(mode);
    assert.equal(result.status, 0, result.stderr);
    const lines = f.text().trim().split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], initial.message);
    assert.match(lines[0], /waiting/);
    assert.match(lines[1], /CDP answered after 1\.3s$/);
    assert.deepEqual(f.runProps(), [{ mode, exitCode: 0, probeCause: initial.failure,
      probeMs: Math.round(Number(initial.seconds) * 1000), waitOutcome: 'answered', waitMs: 1260 }]);
    assert.equal(f.probes(), 2);
    assert.ok(!f.files().includes('unsafe'));
    assert.ok(!f.files().some(name => name.startsWith('dia-cdp-probe.') || name === 'dia-ensure-debug.lock'));
  });

  test(`launcher logs persistent ${initial.failure} (${initial.http}/${initial.code}) before idle skip`, t => {
    const f = fixture(t, initial, initial);
    const result = f.run('guard');
    assert.equal(result.status, 3, result.stderr);
    const lines = f.text().trim().split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], initial.message);
    assert.match(lines[1], new RegExp(`CDP still unreachable after 1\\.3s \\(${initial.failure}\\)$`));
    assert.deepEqual(f.runProps(), [{ mode: 'guard', exitCode: 3, probeCause: initial.failure,
      probeMs: Math.round(Number(initial.seconds) * 1000), waitOutcome: 'unreachable', waitMs: 1260, waitCause: initial.failure }]);
    assert.equal(f.probes(), 41, 'retain all 40 wait probes');
    assert.deepEqual(f.sleeps(), Array(40).fill('0.5'));
    assert.ok(!f.files().includes('unsafe'), 'busy-user policy still prevents relaunch');
    assert.ok(!f.files().some(name => name.startsWith('dia-cdp-probe.') || name === 'dia-ensure-debug.lock'));
  });
}

test('wait outcome names the final failure when timeout becomes refused', t => {
  const f = fixture(t, cases[0], cases[1]);
  const result = f.run('guard');
  assert.equal(result.status, 3, result.stderr);
  const lines = f.text().trim().split('\n');
  assert.match(lines[0], cases[0].message);
  assert.match(lines[1], /CDP still unreachable after 1\.3s \(refused\)$/);
  const [props] = f.runProps();
  assert.equal(props.probeCause, 'timeout');
  assert.equal(props.waitCause, 'refused');
});

test('structured launcher log keeps only known probe values', () => {
  const root = mkdtempSync(join(tmpdir(), 'dia-probe-sanitize-'));
  try {
    const cli = fileURLToPath(new URL('../src/log-launcher.js', import.meta.url));
    const env = { ...process.env, DIA_TOOL_LOG_DIR: root };
    execFileSync(process.execPath, [cli, 'guard', '3', '21000', '0', 'busy', '-5', 'maybe', 'NaN', 'ws://secret'], { env });
    execFileSync(process.execPath, [cli, 'guard', '0', '0', '0'], { env });
    const props = readdirSync(root).flatMap(name => readFileSync(join(root, name), 'utf8').trim().split('\n').map(JSON.parse)).map(line => line.props);
    assert.deepEqual(props, [{ mode: 'guard', exitCode: 3 }, { mode: 'guard', exitCode: 0 }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('healthy probe stays silent and cleans its private response file', t => {
  const f = fixture(t, healthy, healthy);
  const result = f.run('guard');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.equal(f.probes(), 1);
  assert.deepEqual(f.runProps(), [{ mode: 'guard', exitCode: 0 }]);
  assert.ok(!f.files().some(name => name.startsWith('dia-cdp-probe.') || name === 'dia-ensure-debug.lock'));
});

test('launcher parses in bash and zsh', t => {
  execFileSync('/bin/bash', ['-n', script]);
  const zsh = spawnSync('zsh', ['-f', '-n', script], { encoding: 'utf8' });
  if (zsh.error?.code === 'ENOENT') t.diagnostic('zsh unavailable; bash syntax check passed');
  else assert.equal(zsh.status, 0, zsh.stderr);
});
