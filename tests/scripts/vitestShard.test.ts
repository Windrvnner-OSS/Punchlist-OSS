// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { projectResults, writeVitestProjectFixture } from './vitestProjectFixture';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const untimed = 'tests/scripts/shardFixtureUntimed.test.ts';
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
// Recorded times, keyed as the balancer keys them (project name, then path); the untimed file has none.
const recorded: Record<string, number> = {
  'deletedTwiceScale:tests/app/deletedTwiceScale.test.ts': 900,
  'parallel:tests/app/draftCrossed.test.ts': 400,
  'parallel:tests/app/undoLastImport.test.ts': 300,
  'cut-off:tests/backend/cut-off.test.ts': 800,
  'parallel:tests/backend/logEditControlChars.test.ts': 100,
  'data-room-away-midway:tests/e2e/data-room-away-midway.test.ts': 700,
};

function runShard(root: string, index: number) {
  return projectResults(root, repo, `out/gate/ci-unit-${index}`, ['--shard', `${index}/${indices.length}`]);
}

it('discovers every file exactly once across three time-balanced CI shards', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'vitest-shard-'));
  try {
    writeVitestProjectFixture(root, repo, files);
    fs.writeFileSync(path.join(root, '.vitest-timings.json'), JSON.stringify(recorded));

    const shards = [];
    for (const index of indices) shards.push(await runShard(root, index));
    expect(shards.flat().sort()).toEqual([...files].sort());
    const weight = (name: string) => Object.entries(recorded).find(([key]) => key.endsWith(`:${name}`))?.[1] ?? 400;
    const totals = shards.map((names) => names.reduce((total, name) => total + weight(name), 0));
    expect(Math.max(...totals) - Math.min(...totals)).toBeLessThanOrEqual(Math.max(...Object.values(recorded)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
