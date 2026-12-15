import { describe, expect, it } from 'vitest';
import { resolveOperations } from '../../src/backend/keyInformationSections';

const shown = [
  { handle: 's1', heading: 'A', text: 'x\n' },
  { handle: 's2', heading: 'B', text: 'x\n' },
];

describe('resolveOperations', () => {
  it('maps each handle to its heading, the shown text and the handle, and allows several operations on one', () => {
    const result = resolveOperations([
      { action: 'rename', handle: 's1', heading: 'C' },
      { action: 'remove', handle: 's1' },
    ], shown);
    expect(result.refused).toBeUndefined();
    expect(result.operations).toEqual([
      { action: 'rename', handle: 's1', heading: 'A', shown: 'x\n', newHeading: 'C' },
      { action: 'remove', handle: 's1', heading: 'A', shown: 'x\n' },
    ]);
  });
});
