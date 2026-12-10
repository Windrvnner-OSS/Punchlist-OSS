// @vitest-environment node
import { processTimeout } from '../deadlines';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { shardOf } from '../../scripts/test-shard.mjs';
import unitTimes from '../unit-times.json' with { type: 'json' };

const repo = fileURLToPath(new URL('../..', import.meta.url));
const untimed = 'tests/scripts/shardFixtureUntimed.test.ts';
const measured: Partial<Record<string, number>> = unitTimes.files;
const indices = [1, 2, 3];

// These paths exercise both the parallel and serial CI projects while keeping the tests themselves trivial.
const files = [
  'tests/app/deletedTwiceScale.test.ts',
  'tests/app/draftCrossed.test.ts',
  'tests/app/undoLastImport.test.ts',
  'tests/backend/cut-off.test.ts',
  'tests/backend/logEditControlChars.test.ts',
  'tests/e2e/data-room-away-midway.test.ts',
  untimed,
];

function runShard(root: string, index: number) {
  const gateDir = `out/gate/ci-unit-${index}`;
  execFileSync(process.execPath, [
    path.join(repo, 'node_modules/vitest/vitest.mjs'), 'run', '--config', path.join(repo, 'vitest.config.ts'),
    '--shard', `${index}/${indices.length}`, '--globals', '--maxWorkers', '1',
  ], {
    cwd: root,
    env: {
      ...process.env, PUNCHLIST_GATE_DIR: gateDir, PUNCHLIST_LIVE: '', PUNCHLIST_AI_CHECK: '', PUNCHLIST_AI_KEY: '',
    },
    timeout: 10_000,
    stdio: 'pipe',
  });
  const report = JSON.parse(fs.readFileSync(path.join(root, gateDir, 'vitest.json'), 'utf8')) as {
    testResults: { name: string }[];
  };
  return report.testResults.map(({ name }) => path.relative(root, name).split(path.sep).join('/')).sort();
}

it('discovers every file exactly once across three time-balanced CI shards', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'vitest-shard-'));
  try {
    for (const name of files) {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '// @vitest-environment node\ntest("fixture", () => {});\n');
    }

    const shards = indices.map((index) => runShard(root, index));
    expect(measured[untimed]).toBeUndefined();
    expect(shards.flat().sort()).toEqual([...files].sort());
    const times = Object.fromEntries(files.map((name) => [name, measured[name] ?? unitTimes.medianMs]));
    const totals = shards.map((names) => names.reduce((total, name) => total + times[name], 0));
    expect(Math.max(...totals) - Math.min(...totals)).toBeLessThanOrEqual(Math.max(...Object.values(times)));
    // The grouping algorithm is tested separately. Verify Vitest uses that split with its discovered files and times.
    const expected = indices.map((index) => shardOf(files, index, indices.length, times).sort());
    expect(shards).toEqual(expected);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, processTimeout);
