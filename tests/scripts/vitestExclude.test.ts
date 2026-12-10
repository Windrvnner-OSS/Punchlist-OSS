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
const files = ['tests/app/kept.test.ts', 'tests/host/cliProofOne.test.ts', 'tests/host/hostFiles.test.ts'];

function ranFiles(root: string, exclude: string) {
  return projectResults(root, repo, 'out/gate/ci-exclude', [], { PUNCHLIST_EXCLUDE_TESTS: exclude });
}

// The command-line --exclude never reaches the projects a gate run uses, so a Windows part that relied on it
// silently ran the proofs again. The environment variable goes through the root config, which every project inherits.
it('leaves out the files PUNCHLIST_EXCLUDE_TESTS names, in a gate run with projects', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'vitest-exclude-'));
  try {
    writeVitestProjectFixture(root, repo, files);
    expect(await ranFiles(root, '')).toEqual([...files].sort());
    const globs = ['tests/host/cliProof*', 'tests/host/hostFiles.test.ts'];
    const kept = ['tests/app/kept.test.ts'];
    expect(await ranFiles(root, globs.join(','))).toEqual(kept);
    // The Windows workflow gives one glob per line.
    expect(await ranFiles(root, globs.join('\n'))).toEqual(kept);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, processTimeout); // three child Vitest runs, each with its own start-up

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
