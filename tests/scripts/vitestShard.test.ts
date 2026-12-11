// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { projectResults, writeVitestProjectFixture } from './vitestProjectFixture';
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
  return projectResults(root, repo, `out/gate/ci-unit-${index}`, ['--shard', `${index}/${indices.length}`]);
}

it('discovers every file exactly once across three time-balanced CI shards', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'vitest-shard-'));
  try {
    writeVitestProjectFixture(root, repo, files);

    const shards = [];
    for (const index of indices) shards.push(await runShard(root, index));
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

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
