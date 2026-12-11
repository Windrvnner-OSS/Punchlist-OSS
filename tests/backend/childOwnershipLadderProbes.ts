import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { processTimeout } from '../deadlines';
import { runChild } from '../processChild';

async function runLadderProbe(fixtures: string, guard: string, stage: string) {
  const repo = process.cwd();
  mkdirSync('out', { recursive: true });
  const root = mkdtempSync(path.resolve('out/ownership ladder '));
  try {
    symlinkSync(path.join(repo, 'node_modules'), path.join(root, 'node_modules'), 'junction');
    mkdirSync(path.join(root, 'tests/scripts'), { recursive: true });
    const writeFixture = (source: string, target: string) => {
      const tests = path.join(repo, 'tests').split(path.sep).join('/');
      const text = readFileSync(path.join(fixtures, source + '.probe'), 'utf8');
      writeFileSync(path.join(root, target), text.replaceAll('__TESTS__', () => tests));
    };
    writeFixture('ladder.config.mjs', 'vitest.config.mjs');
    writeFixture('ladder.ts', 'tests/scripts/deadlineRunner.test.ts');
    writeFixture('attachment.ts', 'tests/scripts/attachment.ts');
    writeFixture('host-fork.ts', 'tests/scripts/host-fork.ts');
    writeFixture('before.cjs', 'before.cjs');
    for (const file of ['fork-child.cjs', 'worker-control.cjs', 'payload.cjs']) writeFixture(file, file);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('VITEST')));
    const result = await runChild({
      name: 'guarded Vitest ladder ' + stage,
      file: process.execPath,
      args: [path.join(repo, 'node_modules/vitest/vitest.mjs'), 'run'],
      options: { cwd: root, env: { ...env, PUNCHLIST_PROBE_GUARD: guard, PUNCHLIST_STAGE3_CASE: stage } },
    });
    const output = result.stdout + result.stderr;
    expect(result.signal, output).toBeNull();
    return { code: result.code, output };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function registerLadderProbes(fixtures: string, guard: string) {
  test.each([
    'clean', 'reload', 'cutoff', 'attach failure', 'sync throw', 'async error', 'forward empty', 'forward inherited',
    'host empty', 'host inherited', 'sync leaf', 'sync timeout',
  ])('P18a/P19 guarded ladder %s', async (stage) => {
    const result = await runLadderProbe(fixtures, guard, stage);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toMatch(/1 passed/);
  }, processTimeout);

  test.each([
    'collection', 'beforeAll', 'beforeEach', 'body', 'afterEach', 'afterAll',
    'aroundAll setup', 'aroundAll teardown', 'aroundEach setup', 'aroundEach teardown', 'worker',
    'accessor', 'attach', 'next turn', 'raw tree', 'sync second launch', 'sync permit cleared on throw',
  ])('P15/P18 reports a swallowed denial at %s', async (stage) => {
    const result = await runLadderProbe(fixtures, guard, stage);
    expect(result.output).toContain('CONTINUED ' + stage);
    expect(result.output).toContain('ERR_TEST_CHILD_OWNERSHIP');
    const operation = stage.startsWith('sync ') ? 'spawnSync'
      : stage === 'raw tree' && process.platform === 'linux' ? 'pidKill' : 'spawn';
    expect(result.output).toContain('denied ' + operation);
    expect(result.output).toMatch(/1 failed/);
    expect(result.code, result.output).toBe(1);
  }, processTimeout);
}
