import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { processTimeout } from '../deadlines';
import { deadlineCredits } from '../setup/deadlineRunner';

vi.setConfig({ testTimeout: processTimeout, hookTimeout: processTimeout });

async function runShard(folder: string, gate: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('VITEST')));
  env.PUNCHLIST_GATE_DIR = gate;
  const logPath = path.join(gate, 'child.log');
  const log = openSync(logPath, 'w');
  const child = spawn(process.execPath, [
    'node_modules/vitest/vitest.mjs', 'run', folder, '--project=parallel', '--shard=1/1',
    '--testTimeout=4999', '--maxWorkers=1', '--no-isolate',
  ], { env, timeout: processTimeout, stdio: ['ignore', log, log] });
  closeSync(log);
  const [status, signal] = await once(child, 'close');
  const output = readFileSync(logPath, 'utf8');
  expect(signal, output).toBeNull();
  return { status, output };
}

function writeCases(folder: string) {
  writeFileSync(path.join(folder, 'bad.test.ts'), "import '../../fixtures/deadline-gate/shapes';");
  writeFileSync(path.join(folder, 'late.test.ts'), `
    import { describe, test, vi } from 'vitest';
    describe('late', () => {
      vi.setConfig({ testTimeout: 60_000 });
      test('not file scope', () => {});
    });
  `);
  writeFileSync(path.join(folder, 'reset.test.ts'), `
    import { test, vi } from 'vitest';
    vi.setConfig({ testTimeout: 60_000 });
    test('temporary reset', () => {});
    vi.resetConfig();
    vi.setConfig({ testTimeout: 9_000 });
    test('invalid file override', () => {});
  `);
  writeFileSync(path.join(folder, 'good.test.ts'), `
    import { beforeAll, test, vi } from 'vitest';
    vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
    beforeAll(() => {});
    test('good sibling', async () => { console.log('GOOD SIBLING RAN'); });
  `);
  writeFileSync(path.join(folder, 'default.test.ts'), `
    import { describe, expect, test, vi } from 'vitest';
    describe('mixed file', () => {
      test('CLI baseline', ({ task }) => { expect(task.timeout).toBe(4_999); });
      test('keeps its explicit process deadline', ({ task }) => { expect(task.timeout).toBe(60_000); }, 60_000);
    });
    vi.setConfig({ testTimeout: 60_000 });
    export const keepDefaultDeadlines = true;
  `);
}

test('the real shard rejects collected deadlines without running the file or rejecting its sibling', async () => {
  const folder = mkdtempSync(path.resolve('tests/scripts/deadline-probe-'));
  mkdirSync('out/gate', { recursive: true });
  const gate = mkdtempSync(path.resolve('out/gate/deadline-probe-'));
  try {
    writeCases(folder);
    const { status, output } = await runShard(folder, gate);
    expect(output).toContain('GOOD SIBLING RAN');
    expect(output).not.toContain('REJECTED BODY RAN');
    expect(output).not.toContain('REJECTED HOOK RAN');
    expect(status).toBe(1);
    expect(output).toContain('not file scope: test timeout 60000 ms');
    expect(output).toContain('temporary reset: test timeout 60000 ms');
    expect(output).toContain('invalid file override: test timeout 9000 ms');
    expect(output).toContain('short override: test timeout 1000 ms');
    expect(output).toContain('disabled override: test timeout 0 ms');
    expect(output).toContain('beforeAll #1: hook timeout 31000 ms');
    expect(output).toContain('beforeEach #1: hook timeout 33000 ms');
    expect(output).not.toContain('restored: test timeout');
    expect(output).not.toContain('expected 60000 to be 4999');
    const names = [
      'alias', 'destructured', 'imported options', 'object alias', 'computed key', 'array each 1', 'array each 2',
      'tagged each 1', 'tagged each 2', 'as const', 'helper', 'nested inherited', 'extended',
      'concurrent', 'skipped', 'fails padded',
    ];
    let previous = -1;
    for (const name of names) {
      const found = output.indexOf(`> ${name}: test timeout`);
      expect(found, name).toBeGreaterThan(previous);
      previous = found;
    }
  } finally {
    rmSync(folder, { force: true, recursive: true });
    rmSync(gate, { force: true, recursive: true });
  }
});

test('held credits are exact and reset for each file collection', () => {
  const name = 'tests/app/decisions.test.ts';
  const credit = deadlineCredits(name);
  expect(credit('beforeAll', 60_000)).toBe(false);
  expect(credit('test', 60_001)).toBe(false);
  expect(deadlineCredits('tests/backend/decisions.test.ts')('test', 60_000)).toBe(false);
  expect(credit('test', 60_000)).toBe(true);
  expect(credit('test', 60_000)).toBe(false);
  expect(deadlineCredits(name)('test', 60_000)).toBe(true);
});
