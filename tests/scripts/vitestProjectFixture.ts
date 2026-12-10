import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export function writeVitestProjectFixture(root: string, repo: string, files: readonly string[]) {
  fs.mkdirSync(path.join(root, 'tests/setup'), { recursive: true });
  const runnerFiles = [
    'tests/setup/deadlineRunner.ts', 'tests/setup/deadlineAllowances.json',
    'tests/setup/processDeadlineFiles.json', 'tests/setup/processDeadlines.ts', 'tests/deadlines.ts',
  ];
  for (const name of runnerFiles) {
    fs.copyFileSync(path.join(repo, name), path.join(root, name));
  }
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(root, 'node_modules'), 'junction');
  for (const name of files) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '// @vitest-environment node\ntest("fixture", () => {});\n');
  }
}

export async function projectResults(
  root: string, repo: string, gateDir: string, args: string[] = [], env: NodeJS.ProcessEnv = {},
) {
  await run(process.execPath, [
    path.join(repo, 'node_modules/vitest/vitest.mjs'), 'run', '--config', path.join(repo, 'vitest.config.ts'),
    '--globals', '--maxWorkers', '1', ...args,
  ], {
    cwd: root,
    env: {
      ...process.env, ...env, PUNCHLIST_GATE_DIR: gateDir, PUNCHLIST_LIVE: '', PUNCHLIST_AI_CHECK: '',
      PUNCHLIST_AI_KEY: '',
    },
    timeout: 10_000,
  });
  const report = JSON.parse(fs.readFileSync(path.join(root, gateDir, 'vitest.json'), 'utf8')) as {
    testResults: { name: string }[];
  };
  return report.testResults.map(({ name }) => path.relative(root, name).split(path.sep).join('/')).sort();
}
