import { describe, expect, it } from 'vitest';
import { resolveOperations } from '../../src/backend/keyInformationSections';

const shown = [
  { handle: 's1', heading: 'A', text: 'x\n' },
  { handle: 's2', heading: 'B', text: 'x\n' },
];

describe('resolveOperations', () => {
  it('refuses a section named by more than one operation, so a freed heading cannot hit the wrong section', () => {
    const result = resolveOperations([
      { action: 'rename', handle: 's1', heading: 'C' },
      { action: 'rename', handle: 's2', heading: 'A' },
      { action: 'remove', handle: 's1' },
    ], shown);
    expect(result.refused).toEqual(['Section s1 was named by more than one operation']);
  });

  it('allows one operation per section', () => {
    const result = resolveOperations([
      { action: 'rename', handle: 's1', heading: 'C' },
      { action: 'remove', handle: 's2' },
    ], shown);
    expect(result.refused).toBeUndefined();
    expect(result.operations).toHaveLength(2);
  });
});
