// People never see a finding named by an id in what the AI writes.
import { describe, it, expect, vi } from 'vitest';
import { unid } from '../../src/backend/ai';

const ID = 'f_01HZZZZZZZZZZZZZZZZZZZZZZZ';

describe('a finding id the model writes outside a link is taken out', () => {
  it('a link keeps its id; an id in brackets goes; a bare id becomes words', () => {
    const ids = new Set([ID]);
    expect(unid(`The {lock-up ratio differs|${ID}}.`, ids)).toBe(`The {lock-up ratio differs|${ID}}.`);
    expect(unid(`The lock-up ratio differs (${ID}).`, ids)).toBe('The lock-up ratio differs.');
    expect(unid(`As finding ${ID} says, the ratio differs.`, ids)).toBe('As this finding says, the ratio differs.');
    expect(unid('Nothing to take out here.', ids)).toBe('Nothing to take out here.');
  });

  // A memo at deal scale passes every write-up and title through unid with every finding's id (#2064).
  const manyIds = Array.from({ length: 2000 }, (_, n) => `f_01HZZZZZZZZZZZZZZZZZZZ${String(n).padStart(4, '0')}`);

  it('takes out only the ids it is given, among thousands, in any letter case', () => {
    const ids = new Set(manyIds);
    const [first, second] = manyIds;
    const other = 'f_01HZZZZZZZZZZZZZZZZZZZ9999';
    expect(unid(`Risk (finding ${first}) and ${second.toLowerCase()} and ${other}.`, ids))
      .toBe(`Risk and this finding and ${other}.`);
  });

  it('takes a bracketed id out whichever spelling is named first', () => {
    const ids = new Set([ID]);
    expect(unid(`As ${ID.toLowerCase()} explains, the ratio differs (${ID}).`, ids))
      .toBe('As this finding explains, the ratio differs.');
  });

  it('builds no pattern for an id its text does not name', () => {
    const ids = new Set(manyIds);
    const patterns = vi.spyOn(globalThis, 'RegExp');
    try {
      unid('A write-up that names no finding at all.', ids);
      expect(patterns).not.toHaveBeenCalled();
    } finally {
      patterns.mockRestore();
    }
  });
});
