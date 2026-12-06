import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
// @ts-expect-error The gate is a standalone JavaScript script.
import { runGate } from '../../scripts/check-all.mjs';

function fixture(fail = '') {
  const base = mkdtempSync(path.join(tmpdir(), 'punchlist-gate-'));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const calls: string[] = [];
  const status = runGate({
    base,
    office: () => ({ soffice: 'fixture', version: 'fixture' }),
    run(cmd: string, args: string[], options: { env?: NodeJS.ProcessEnv }) {
      if (cmd === 'git') return { stdout: 'revision\n', status: 0 };
      expect(options.env?.PUNCHLIST_OFFICE).toBe('required');
      const name = `${cmd} ${args[0]}${cmd === 'npm' ? ` ${args[1]}` : ''}`;
      calls.push(name);
      return { status: fail === name ? 7 : 0 };
    },
  });
  const [id] = readdirSync(base);
  const report = JSON.parse(readFileSync(path.join(base, id, 'gate.json'), 'utf8'));
  return { status, calls, report };
}

it('builds the host fixtures before tests, checks their reports and then builds the program', () => {
  const { status, calls, report } = fixture();
  expect(status).toBe(0);
  expect(calls).toEqual([
    'node scripts/socket-test-build.mjs', 'node scripts/host-build.mjs', 'npm run check',
    'node scripts/check-skipped-tests.mjs', 'node scripts/check-host-confirmation-tests.mjs', 'npm run cli:build',
  ]);
  expect(report.steps[4].cmd).toBe('node scripts/check-host-confirmation-tests.mjs');
});

it('propagates an unsuccessful host proof check and does not run the subsequent build', () => {
  const { status, calls, report } = fixture('node scripts/check-host-confirmation-tests.mjs');
  expect(status).toBe(7);
  expect(calls).not.toContain('npm run cli:build');
  expect(report.steps.at(-1)).toMatchObject({ status: 7 });
});

it('records a failed program build as the gate failure', () => {
  const { status, report } = fixture('npm run cli:build');
  expect(status).toBe(7);
  expect(report.steps.at(-1)).toMatchObject({ cmd: 'npm run cli:build', status: 7 });
});
