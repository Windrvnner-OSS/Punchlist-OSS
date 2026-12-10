// @vitest-environment node
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { guardFiles, missingPassingTests, windowsAcl } from '../../scripts/host-confirmation-tests.mjs';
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
const matrixRows = (text: string) => [...text.matchAll(/- \{ (part: [^}]*) \}/g)].map((match) => match[1]);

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

  it('are the proofs in two shards, the host tests and the confirmation files, each once', () => {
    expect(matrixRows(part)).toEqual([
      'part: proofs-1, kind: proofs, shard: 1/2',
      'part: proofs-2, kind: proofs, shard: 2/2',
      'part: host, kind: host',
      'part: guard, kind: guard',
    ]);
  });

  it('run every proof file in the shards and nowhere else', () => {
    const proofs = vitestSteps(part).find((step) => step.includes('--shard ${{ matrix.shard }}'));
    expect(proofs).toContain("matrix.kind == 'proofs'");
    expect(proofs).toContain('tests/host/cliProof');
    expect(proofs).toContain('tests/host/cliStandIn');
  });

  it('keep the proofs and the confirmation files out of the host run, as the config reads the list', () => {
    const host = steps(part).find((step) => step.includes("matrix.kind == 'host'")) ?? '';
    const block = /PUNCHLIST_EXCLUDE_TESTS: \|-\n((?: {12,}\S.*\n)+)/.exec(part)?.[1] ?? '';
    const excluded = excludedByEnv({ PUNCHLIST_EXCLUDE_TESTS: block });
    expect(excluded).toEqual(['tests/host/cliProof*', 'tests/host/cliStandIn*', ...(guardFiles as string[])]);
    expect(host).toContain('vitest run tests/host tests/app/actionConfirmation.test.ts tests/cli/dealLedger.test.ts');
    expect(host).toContain('tests/backend/convertWait.test.ts');
  });

  it('requires both real ACL outcomes in the Windows host report', () => {
    expect(part).toContain("PUNCHLIST_SOCKET_ALT_USER: '1'");
    const guard = steps(part).find((step) => step.includes('check-host-confirmation-tests.mjs --windows-acl'));
    expect(guard).toContain("matrix.kind == 'host'");
  });

  it('does not count a failed, skipped or absent Windows ACL proof', () => {
    const report = windowsAcl.map(([file, fullName]) => ({ file, fullName, status: 'passed' }));
    expect(missingPassingTests(windowsAcl, report)).toEqual([]);
    for (const status of ['skipped', 'failed']) {
      expect(missingPassingTests(windowsAcl, [report[0], { ...report[1], status }])).toEqual([windowsAcl[1]]);
    }
    expect(missingPassingTests(windowsAcl, report.slice(1))).toEqual([windowsAcl[0]]);
  });

  it('run the confirmation files together, then the check that reads their report', () => {
    const guard = steps(part).filter(
      (step) => step.includes("matrix.kind == 'guard'") && !step.includes('ciInstallOffice'),
    );
    expect(guard).toHaveLength(2);
    for (const file of guardFiles as string[]) expect(guard[0]).toContain(file);
    expect(guard[1]).toContain('check-host-confirmation-tests.mjs');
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
