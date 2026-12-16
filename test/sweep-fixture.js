import { after } from 'node:test';
import { mkdtempSync, rmSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

// Creation tests exercise their own tiny/fake deadlines. Kernel contention and
// helper processes are covered separately, without consuming those budgets.
export function isolatedSweep() {
  const dir = mkdtempSync(join(tmpdir(), 'dia-sweep-fixture-'));
  dirs.push(dir);
  return { dir, acquire: async () => ({ assertLeader() {}, release: async () => {} }) };
}

export function isolatedLifecycle() {
  return { acquire: async () => openSync('/dev/null', 'r') };
}
