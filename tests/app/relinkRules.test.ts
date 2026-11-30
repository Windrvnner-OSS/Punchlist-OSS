// @vitest-environment node
// How many deals a relink row names (#1403).
import { describe, expect, it } from 'vitest';
import { dealsNamed } from '../../src/app/relink';

const deals = (count: number) => Array.from({ length: count }, (_, i) => `Deal ${i}`);

describe('deals named on a relink row', () => {
  it.each([0, 1, 2, 3, 4, 5, 6, 10])('%i deals', (count) => {
    const list = deals(count);
    const expected = count > 4 ? `Deal 0, Deal 1, Deal 2 and ${count - 3} more` : list.join(', ');
    expect(dealsNamed(list)).toBe(expected);
  });
  it('names three of hundreds', () => expect(dealsNamed(deals(400))).toBe('Deal 0, Deal 1, Deal 2 and 397 more'));
});
