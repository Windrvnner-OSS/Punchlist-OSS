// @vitest-environment node
// The check:all comparison: a faster run passes only if every test, check and stage that passed before still passes.
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// @ts-expect-error The comparison is also used as a standalone Node script.
import { compareGates, readGate } from '../../scripts/gate-compare.mjs';
// the comparison reads only folders under out/gate/, as check:all writes them
fs.mkdirSync(path.resolve('out/gate'), { recursive: true });
const gateRoot = fs.mkdtempSync(path.resolve('out/gate/test-'));
afterAll(() => fs.rmSync(gateRoot, { recursive: true, force: true }));
const vitestTests = ['keeps the draft', 'saves the log', 'reopens the deal'];

/** A run's result files as check:all writes them, with each part changeable by the case. */
function run(change: (files: Record<string, any>) => void = () => {}, secs = 100) {
  const files: Record<string, any> = {
    'gate.json': { commit: 'abc', cpus: 4, started: '', steps: [{ cmd: 'npm run check', secs, status: 0 }] },
    'vitest.json': { testResults: [{ name: '/checkout/a/tests/app/drafts.test.ts',
      assertionResults: vitestTests.map((fullName) => ({ fullName, status: 'passed', failureMessages: [] })) }] },
  };
  change(files);
  const dir = fs.mkdtempSync(path.join(gateRoot, 'run-'));
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(content));
  return dir;
}
const compare = (before: string, after: string) => compareGates(readGate(before), readGate(after));

describe('the check:all comparison', () => {
  it('passes two runs with the same tests, and shows a faster stage as a negative difference', () => {
    const result = compare(run(), run(undefined, 60));
    expect(result.problems).toEqual([]);
    expect(result.lines.join('\n')).toMatch(/100s\s+60s\s+-40\.0\s+npm run check/);
  });

  it('passes the same tests from two checkouts, one whose own path contains tests/ (#1382)', () => {
    const checkedOutAt = (root: string) => run((files) => {
      files['vitest.json'].testResults[0].name = `${root}/tests/app/drafts.test.ts`;
    });
    expect(compare(checkedOutAt('/home/ci/tests/a/repo'), checkedOutAt('/home/ci/b/repo')).problems).toEqual([]);
  });

  it('fails when a Vitest test that passed before is skipped after, and names it', () => {
    const after = run((files) => { files['vitest.json'].testResults[0].assertionResults[1].status = 'skipped'; });
    const result = compare(run(), after);
    expect(result.problems).toContain('Vitest test skipped: tests/app/drafts.test.ts > saves the log');
  });

  it('fails when a stage that passed before stopped the run after, leaving later results unwritten', () => {
    const after = run((files) => {
      files['gate.json'].steps[0].status = 1;
    });
    const result = compare(run(), after);
    expect(result.problems).toContain('Stage failed: npm run check');
  });

  it('refuses a folder outside out/gate/, even one holding a run', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
    fs.cpSync(run(), outside, { recursive: true });
    expect(readGate(outside).gate).toBeNull();
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('refuses a folder with no recorded run rather than reporting the same coverage', () => {
    const empty = fs.mkdtempSync(path.join(gateRoot, 'run-'));
    expect(readGate(empty).gate).toBeNull();
  });
});

it('reads the gate record and Vitest results as the only report inputs', async () => {
  const report = readGate(run());
  expect(Object.keys(report).sort()).toEqual(['gate', 'vitest']);
});
