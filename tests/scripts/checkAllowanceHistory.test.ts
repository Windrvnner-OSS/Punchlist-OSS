import { describe, expect, it } from 'vitest';
// @ts-expect-error The comparison is also used as a standalone Node script.
import { growthProblems } from '../../scripts/check-allowance-history.mjs';
import { staticCommands } from './staticSteps';

const match = { file: 'src/app/read.ts', kind: 'vendor', line: 'Service name', count: 2, issue: 3 };
const skipped = {
  file: 'tests/backend/folder.test.ts', kind: 'skipped', line: 'Finds an unreadable folder',
  count: 1, issue: 3, platform: 'linux',
};

describe('allowance history', () => {
  it('runs as part of the static check', () => {
    expect(staticCommands()).toContain('node scripts/check-allowance-history.mjs');
  });

  it('allows an unchanged, lower or removed entry', () => {
    expect(growthProblems([match], [match], [])).toEqual([]);
    expect(growthProblems([{ ...match, count: 1 }], [match], [])).toEqual([]);
    expect(growthProblems([], [match], [])).toEqual([]);
  });

  it('refuses more occurrences, a new line or a changed issue', () => {
    expect(growthProblems([{ ...match, count: 3 }], [match], [])).toEqual([
      expect.stringContaining('count 3 is above main\'s 2'),
    ]);
    expect(growthProblems([{ ...match, line: 'Another service name' }], [match], [])).toEqual([
      expect.stringContaining('above main\'s 0'),
    ]);
    expect(growthProblems([{ ...match, issue: 4 }], [match], [])).toEqual([
      expect.stringContaining('replaces main\'s issue 3'),
    ]);
  });

  it('requires a decision already verified on main', () => {
    const decision = 'A verified decision';
    const covered = { ...match, issue: undefined, decision };
    expect(growthProblems([covered], [covered], [])).toEqual([expect.stringContaining('decision is not on main')]);
    expect(growthProblems([covered], [covered], [decision])).toEqual([]);
  });

  it('accepts a moved skipped assertion only with the exact original title, scope, file name and issue', () => {
    const moved = { ...skipped, file: 'tests/host/folder.test.ts' };
    expect(growthProblems([moved], [skipped], [], () => false)).toEqual([]);
    expect(growthProblems([moved], [skipped], [], () => true)).toEqual([expect.stringContaining('above main\'s 0')]);
    expect(growthProblems([{ ...moved, platform: 'win32' }], [skipped], [], () => false)).toEqual([
      expect.stringContaining('above main\'s 0'),
    ]);
    const another = { ...moved, file: 'tests/cli/folder.test.ts' };
    expect(growthProblems([moved, another], [skipped], [], () => false)).toEqual([
      expect.stringContaining('tests/cli/folder.test.ts'),
    ]);
  });
});
