import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("debug launcher passes both flags and leaves a healthy Dia running", async () => {
  const root = await mkdtemp(join(tmpdir(), "dia-launch-test-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  await mkdir(join(root, "Library", "Logs"), { recursive: true });
  const scripts = {
    curl: `#!/bin/bash
while [ $# -gt 0 ]; do
  if [ "$1" = -o ]; then output="$2"; shift 2; else shift; fi
done
if [ -f "$HOME/ready" ]; then
  echo '{"webSocketDebuggerUrl":"ws://test"}' > "$output"
  printf '200 0.001'
else
  printf '000 0.001'; exit 7
fi
`,
    pgrep: "#!/bin/bash\nexit 1\n",
    open: '#!/bin/bash\nprintf "%s\\n" "$@" >> "$HOME/launch-args"\ntouch "$HOME/ready"\n'
  };
  for (const [name, source] of Object.entries(scripts)) await writeFile(join(bin, name), source, { mode: 0o755 });
  try {
    const env = { ...process.env, HOME: root, TMPDIR: root, BASH_ENV: "", DIA_CDP_PORT: "9222", DIA_LOG_NODE: process.execPath, DIA_TOOL_LOG_DIR: join(root, "tool-logs"), PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin` };
    const script = fileURLToPath(new URL("../bin/dia-ensure-debug", import.meta.url));
    const run = () => promisify(execFile)("/bin/bash", [script, "--mode", "login"], { env, timeout: 5000 });
    await run();
    const args = await readFile(join(root, "launch-args"), "utf8");
    assert.match(args, /--remote-debugging-port=9222/);
    assert.match(args, /--enable-applescript-javascript/);
    assert.match(args, /--disable-backgrounding-occluded-windows/);
    assert.match(args, /--disable-renderer-backgrounding/);
    assert.match(args, /--disable-background-timer-throttling/);
    const healthy = await run();
    assert.equal(healthy.stdout, "");
    assert.equal(healthy.stderr, "");
    assert.equal(await readFile(join(root, "launch-args"), "utf8"), args, "healthy CDP must not trigger a relaunch just to apply flags");
    const day = new Date().toISOString().slice(0,10);
    const lines = (await readFile(join(root,"tool-logs",`${day}.ndjson`),"utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(lines.filter(line => line.name === "launcher.run").length,2);
    assert.equal(lines.filter(line => line.name === "launcher.relaunch").length,1);
    assert.ok(lines.every(line => line.tool === "dia" && line.ok));
  } finally { await rm(root, { recursive: true, force: true }); }
});

const launcherScript = fileURLToPath(new URL("../bin/dia-ensure-debug", import.meta.url));
const systemPath = "/usr/bin:/bin:/usr/sbin:/sbin";
const systemRuntime = systemPath.split(":").some(dir => existsSync(join(dir, "bun")) || existsSync(join(dir, "node")));

// Runs a healthy guard pass and reports which runtime stub ran log-launcher.js. Each stub
// records its label, then hands off to this Node so the NDJSON line is real.
function logRuntime(t, { homeBun = "exec", pathRuntimes = [], override = false }) {
  const root = mkdtempSync(join(tmpdir(), "dia-log-runtime-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home with space"), bin = join(root, "bin"), logs = join(root, "logs");
  mkdirSync(join(home, "Library", "Logs"), { recursive: true });
  mkdirSync(bin);
  const stub = label => `#!/bin/bash\necho ${label} >> "$RUNTIME_RECORD"\nexec "$REAL_NODE" "$@"\n`;
  writeFileSync(join(bin, "curl"), `#!/bin/bash
while [ $# -gt 0 ]; do if [ "$1" = -o ]; then output="$2"; shift 2; else shift; fi; done
echo '{"webSocketDebuggerUrl":"ws://test"}' > "$output"; printf '200 0.001'
`, { mode: 0o755 });
  for (const name of pathRuntimes) writeFileSync(join(bin, name), stub(`path-${name}`), { mode: 0o755 });
  if (homeBun) {
    mkdirSync(join(home, ".bun", "bin"), { recursive: true });
    writeFileSync(join(home, ".bun", "bin", "bun"), stub("home-bun"), { mode: homeBun === "exec" ? 0o755 : 0o644 });
  }
  const env = { ...process.env, HOME: home, TMPDIR: root, BASH_ENV: "", DIA_CDP_PORT: "49198", DIA_TOOL_LOG_DIR: logs,
    PATH: `${bin}:${systemPath}`, REAL_NODE: process.execPath, RUNTIME_RECORD: join(root, "runtime") };
  delete env.DIA_LOG_NODE;
  if (override) {
    writeFileSync(join(root, "override"), stub("override"), { mode: 0o755 });
    env.DIA_LOG_NODE = join(root, "override");
  }
  const result = spawnSync("/bin/bash", [launcherScript, "--mode", "guard"], { env, encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  const ran = existsSync(env.RUNTIME_RECORD) ? readFileSync(env.RUNTIME_RECORD, "utf8").trim().split("\n") : [];
  const lines = existsSync(logs) ? readdirSync(logs).flatMap(file => readFileSync(join(logs, file), "utf8").trim().split("\n")).map(line => JSON.parse(line)) : [];
  return { ran, lines };
}

const runtimeCases = [
  { name: "prefers $HOME/.bun/bin/bun over bun and node on PATH", opts: { pathRuntimes: ["bun", "node"] }, ran: "home-bun" },
  { name: "DIA_LOG_NODE wins over $HOME/.bun/bin/bun", opts: { override: true, pathRuntimes: ["bun", "node"] }, ran: "override" },
  { name: "falls back to bun on PATH without $HOME/.bun/bin/bun", opts: { homeBun: null, pathRuntimes: ["bun", "node"] }, ran: "path-bun" },
  { name: "skips a non-executable $HOME/.bun/bin/bun", opts: { homeBun: "plain", pathRuntimes: ["bun", "node"] }, ran: "path-bun" },
  { name: "falls back to node on PATH when no bun exists", opts: { homeBun: null, pathRuntimes: ["node"] }, ran: "path-node", needsBareSystem: true },
];
for (const { name, opts, ran, needsBareSystem } of runtimeCases) {
  test(`launcher log runtime ${name}`, { skip: needsBareSystem && systemRuntime && "system PATH has bun or node" }, t => {
    const result = logRuntime(t, opts);
    assert.deepEqual(result.ran, [ran]);
    assert.deepEqual(result.lines.map(line => [line.name, line.ok, line.props.mode, line.props.exitCode]), [["launcher.run", true, "guard", 0]]);
  });
}

test("launcher skips the structured log when no runtime is found", { skip: systemRuntime && "system PATH has bun or node" }, t => {
  const result = logRuntime(t, { homeBun: null });
  assert.deepEqual(result, { ran: [], lines: [] });
});

// tcc_fda.py (Mac #233) flags every interpreter path on a non-comment line, fallbacks included.
test("launcher names no Homebrew, Cellar or nvm runtime outside comments", () => {
  const code = readFileSync(launcherScript, "utf8").split("\n").filter(line => !line.trimStart().startsWith("#"));
  assert.deepEqual(code.filter(line => /\/opt\/homebrew|\/usr\/local\/(?:bin|Cellar)|\/Cellar\/|\.nvm\//.test(line)), []);
});
