// @vitest-environment node
/** Cutting a duplicate check's comparison after the service refuses it as too long (#452). */
import { describe, it, expect } from 'vitest';
import { splitCompare, type Compare } from '../../src/backend/sameSplit';

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, k) => from + k);
const shown = (part: Compare) => part.mine.length + part.rest.length;

/** every pair a comparison covers: an item brought in with a later one of them, or with any item of the rest */
const pairsOf = ({ mine, rest }: Compare): Set<string> => {
  const pairs = new Set<string>();
  for (const [at, a] of mine.entries()) {
    for (const b of [...mine.slice(at + 1), ...rest]) pairs.add(`${a}:${b}`);
  }
  return pairs;
};

/** the comparisons a part comes to when it is cut until each shows at most `fits` items */
function leaves(part: Compare, fits: number): Compare[] {
  if (shown(part) <= fits) return [part];
  return splitCompare(part).flatMap((child) => leaves(child, fits));
}

describe('splitCompare (#452)', () => {
  it('covers every pair of the part, and each comparison shows no more than it fits', () => {
    const part = { mine: range(0, 60), rest: range(60, 140) };
    const cut = leaves(part, 12);
    expect(cut.every((leaf) => shown(leaf) <= 12)).toBe(true);
    const covered = new Set(cut.flatMap((leaf) => [...pairsOf(leaf)]));
    for (const pair of pairsOf(part)) expect(covered.has(pair)).toBe(true);
  });

  it('cuts the longer side, and a child of a part with others to compare against shows fewer items', () => {
    for (const part of [{ mine: range(0, 40), rest: range(40, 50) }, { mine: range(0, 5), rest: range(5, 90) }]) {
      for (const child of splitCompare(part)) expect(shown(child)).toBeLessThan(shown(part));
    }
  });

  it('has nothing to cut for one item and one other, and asks nothing of a lone item with none to compare', () => {
    expect(splitCompare({ mine: [3], rest: [9] })).toEqual([]);
    expect(splitCompare({ mine: [3, 4], rest: [] }).every((c) => c.mine.length > 1 || c.rest.length > 0)).toBe(true);
  });
});
