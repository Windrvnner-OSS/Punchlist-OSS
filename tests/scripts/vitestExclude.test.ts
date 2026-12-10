// @vitest-environment node
import { processTimeout } from '../deadlines';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const files = ['tests/app/kept.test.ts', 'tests/host/cliProofOne.test.ts', 'tests/host/hostFiles.test.ts'];

function ranFiles(root: string, exclude: string) {
  const gateDir = 'out/gate/ci-exclude';
  execFileSync(process.execPath, [
    path.join(repo, 'node_modules/vitest/vitest.mjs'), 'run', '--config', path.join(repo, 'vitest.config.ts'),
    '--globals', '--maxWorkers', '1',
  ], {
    cwd: root,
    env: {
      ...process.env, PUNCHLIST_GATE_DIR: gateDir, PUNCHLIST_EXCLUDE_TESTS: exclude,
      PUNCHLIST_LIVE: '', PUNCHLIST_AI_CHECK: '', PUNCHLIST_AI_KEY: '',
    },
    timeout: 10_000,
    stdio: 'pipe',
  });
  const report = JSON.parse(fs.readFileSync(path.join(root, gateDir, 'vitest.json'), 'utf8')) as {
    testResults: { name: string }[];
  };
  return report.testResults.map(({ name }) => path.relative(root, name).split(path.sep).join('/')).sort();
}

// The command-line --exclude never reaches the projects a gate run uses, so a Windows part that relied on it
// silently ran the proofs again. The environment variable goes through the root config, which every project inherits.
it('leaves out the files PUNCHLIST_EXCLUDE_TESTS names, in a gate run with projects', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'vitest-exclude-'));
  try {
    for (const name of files) {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '// @vitest-environment node\ntest("fixture", () => {});\n');
    }
    expect(ranFiles(root, '')).toEqual([...files].sort());
    expect(ranFiles(root, 'tests/host/cliProof*,tests/host/hostFiles.test.ts')).toEqual(['tests/app/kept.test.ts']);
    // the Windows workflow gives one glob per line
    expect(ranFiles(root, 'tests/host/cliProof*\ntests/host/hostFiles.test.ts')).toEqual(['tests/app/kept.test.ts']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, processTimeout); // three child Vitest runs, each with its own start-up
