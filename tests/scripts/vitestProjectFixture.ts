import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { childClosed, childDeadline, childGroup } from '../processChild';

export function writeVitestProjectFixture(root: string, repo: string, files: readonly string[]) {
  fs.mkdirSync(path.join(root, 'tests/setup'), { recursive: true });
  const runnerFiles = [
    'tests/setup/deadlineRunner.ts', 'tests/setup/deadlineAllowances.json',
    'tests/setup/processDeadlineFiles.json', 'tests/setup/processDeadlines.ts', 'tests/deadlines.ts',
    'tests/setup/deadlineHooks.ts', 'tests/setup/processLaunchContext.ts',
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
  const child = spawn(process.execPath, [
    path.join(repo, 'node_modules/vitest/vitest.mjs'), 'run', '--config', path.join(repo, 'vitest.config.ts'),
    '--globals', '--maxWorkers', '1', ...args,
  ], {
    ...childGroup, cwd: root, stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env, ...env, PUNCHLIST_GATE_DIR: gateDir, PUNCHLIST_LIVE: '', PUNCHLIST_AI_CHECK: '',
      PUNCHLIST_AI_KEY: '',
    },
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const [code, signal] = await childDeadline(child, childClosed(child), 'the fixture Vitest process to exit', 10_000);
  if (code !== 0) throw new Error(`Fixture Vitest process exited with ${code ?? signal}: ${stderr}`);
  const report = JSON.parse(fs.readFileSync(path.join(root, gateDir, 'vitest.json'), 'utf8')) as {
    testResults: { name: string }[];
  };
  return report.testResults.map(({ name }) => path.relative(root, name).split(path.sep).join('/')).sort();
}
