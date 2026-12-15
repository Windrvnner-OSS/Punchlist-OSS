// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { guardFiles } from '../../scripts/host-confirmation-tests.mjs';
import { excludedByEnv } from '../../scripts/vitest-files.mjs';

const workflow = fs.readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');

/** The text of one top-level job, up to the next job or comment at the same indent. */
function job(name: string) {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  expect(start, `job ${name}`).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const end = rest.slice(1).search(/\n {2}(#|[a-z][\w-]*:)/);
  return end === -1 ? rest : rest.slice(0, end + 1);
}

/** The steps of a job: each starts at a `- ` item and keeps its own lines, so one step is never read as two. */
function steps(text: string) {
  return text.split(/\n {6}- /).slice(1).map((step) => step.replace(/\n {8,}/g, ' ').trim());
}

const vitestSteps = (text: string) => steps(text).filter((step) => step.includes('vitest run'));
function matrixParts(text: string) {
  return [...text.matchAll(/^ {10}- part: (\S+)\n((?: {12,}\S.*\n)+)/gm)].map(([, name, fields]) => {
    const list = (key: string) => fields.match(new RegExp(`^ {12}${key}: >-\\n((?: {14,}\\S.*\\n)+)`, 'm'))?.[1] ?? '';
    return { name, files: list('files').trim().split(/\s+/), excludes: excludedByEnv({
      PUNCHLIST_EXCLUDE_TESTS: list('exclude'),
    }) };
  });
}

const sharedScale = [
  'tests/backend/sharedFolderAdapterScale.test.ts', 'tests/backend/sharedFolderAdapterSuccessiveScale.test.ts',
];
const windowsExtras = [
  'tests/app/actionConfirmation.test.ts', 'tests/cli/dealLedger.test.ts',
  'tests/backend/sharedFolderAdapter.test.ts', 'tests/backend/sharedFolderRecovery.test.ts',
  'tests/backend/sharedFolderRecoveryScale.test.ts',
  'tests/backend/sharedFolderAdapterPlacementFailure.test.ts',
  'tests/backend/journalDisk.test.ts', 'tests/backend/journalProcess.test.ts',
  'tests/backend/journalScale.test.ts', 'tests/backend/localChanges.test.ts', ...sharedScale,
  'tests/backend/qaLogInUse.test.ts', 'tests/backend/qaLogWindowsLock.test.ts',
];

function routing(part: ReturnType<typeof matrixParts>[number], files: string[]) {
  return files.filter((file) => part.files.some((filter) => file === filter || file.startsWith(`${filter}/`))
    && !part.excludes.some((pattern) => path.posix.matchesGlob(file, pattern)));
}

describe('the Linux cli job', () => {
  it('runs only the confirmation files, because the unit shards run every other test', () => {
    const commands = vitestSteps(job('cli'));
    expect(commands).toHaveLength(1);
    for (const file of guardFiles as string[]) expect(commands[0]).toContain(file);
    expect(commands[0]).not.toContain('tests/cli');
    expect(steps(job('cli')).some((step) => step.includes('check-host-confirmation-tests.mjs'))).toBe(true);
  });
});

describe('the scale job', () => {
  it('runs the check agent scale test alone, and the unit shards leave it out', () => {
    const commands = vitestSteps(job('scale'));
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain('tests/backend/check-agent-scale.test.ts');
    expect(job('unit')).toContain('PUNCHLIST_EXCLUDE_TESTS: tests/backend/check-agent-scale.test.ts');
  });
});

describe('the Windows parts', () => {
  const part = job('cli-windows-part');

  const parts = matrixParts(part);
  const hostFiles = fs.globSync('tests/host/**/*.test.ts').map((file) => file.split(path.sep).join('/'));
  const files = [...hostFiles, ...windowsExtras];

  it('run every host, proof and storage file exactly once', () => {
    expect(parts.length).toBeGreaterThan(0);
    const names = parts.map(({ name }) => name);
    expect(new Set(names).size).toBe(names.length);
    const scheduled = parts.flatMap((entry) => routing(entry, files)).sort();
    expect(scheduled).toEqual([...files].sort());
    for (const entry of parts) {
      expect(routing(entry, files).length, entry.name).toBeGreaterThan(0);
      for (const filter of entry.files) {
        expect(files.some((file) => file === filter || file.startsWith(`${filter}/`)), filter).toBe(true);
      }
    }
    expect(vitestSteps(part)).toEqual(['env: PUNCHLIST_EXCLUDE_TESTS: ${{ matrix.exclude }} ' +
      'run: npx vitest run ${{ matrix.files }}']);
  });

  it('keep each draft proof, the kept-edit proof and the disk scale files on a runner of its own', () => {
    for (const file of [
      'tests/host/cliProofDraftInterrupted.test.ts', 'tests/host/cliProofDraftHostDeath.test.ts',
      'tests/host/cliProofKept.test.ts', 'tests/backend/journalScale.test.ts', ...sharedScale,
    ]) {
      const entry = parts.find((candidate) => routing(candidate, files).includes(file));
      expect(entry && routing(entry, files)).toEqual([file]);
    }
  });

  it('run the confirmation files together, then check their report', () => {
    const guard = parts.find(({ name }) => name === 'guard');
    expect(guard && routing(guard, files).sort()).toEqual([...(guardFiles as string[])].sort());
    const commands = steps(part);
    const reportCheck = commands.findIndex((step) => step.includes('check-host-confirmation-tests.mjs'));
    expect(reportCheck).toBeGreaterThan(commands.findIndex((step) => step.includes('vitest run')));
    expect(commands[reportCheck]).toContain("matrix.part == 'guard'");
    expect(commands.some((step) => step.includes('check-skipped-tests.mjs --scope platform'))).toBe(true);
  });
});

describe('the required roll-ups', () => {
  it('fail unless every Windows part succeeded', () => {
    const rollUp = job('cli-windows');
    expect(rollUp).toContain('if: always()');
    expect(rollUp).toContain('needs: [cli-windows-part]');
    expect(rollUp).toContain('test "${{ needs.cli-windows-part.result }}" = success');
    expect(rollUp).not.toContain('continue-on-error');
  });

  it('fail unless static, unit, scale and cli succeeded', () => {
    const rollUp = job('check');
    expect(rollUp).toContain('needs: [static, unit, scale, cli]');
    for (const name of ['static', 'unit', 'scale', 'cli']) {
      expect(rollUp).toContain(`needs.${name}.result }}" = success`);
    }
    expect(rollUp).not.toContain('continue-on-error');
  });
});
