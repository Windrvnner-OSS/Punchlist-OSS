// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { shownParts, shownSubParts } from '../../src/app/overviewParts';
import { lastWholeRowIndex } from '../../src/app/pastRows';

describe('the parts of an overview bar that are shown', () => {
  const segs = Array.from({ length: 3000 }, (_, i) => ({ id: i, n: i % 3 === 0 ? 0 : i }));
  it('keeps the parts with a count, in order, and drops the zero ones', () => {
    const shown = shownParts(segs);
    expect(shown).toHaveLength(2000);
    expect(shown.every((part) => part.n > 0)).toBe(true);
    expect(shown.map((part) => part.id)).toEqual(segs.filter((part) => part.id % 3 !== 0).map((part) => part.id));
  });
  it('is empty when every part is zero or there are none', () => {
    expect(shownParts(segs.map((part) => ({ ...part, n: 0 })))).toEqual([]);
    expect(shownParts([])).toEqual([]);
  });
});

describe('the sub-counts of a part that are shown', () => {
  type Sub = [string, number, () => void];
  const go = () => {};
  const subs: Sub[] = Array.from({ length: 3000 }, (_, i): Sub => [`w${i}`, i % 4 === 0 ? 0 : i, go]);
  it('keeps the sub-counts above zero, in order', () => {
    const shown = shownSubParts(subs);
    expect(shown).toHaveLength(2250);
    expect(shown.map(([word]) => word)).toEqual(subs.filter(([, n]) => n > 0).map(([word]) => word));
  });
  it('is empty for a part with no sub-counts, or only zero ones', () => {
    expect(shownSubParts(undefined)).toEqual([]);
    expect(shownSubParts([])).toEqual([]);
    expect(shownSubParts([['none', 0, go]])).toEqual([]);
  });
});

describe('the past conversation the list ends on', () => {
  it('is the last whole row when some rows are cut off and some are whole', () => {
    const whole = Array.from({ length: 2000 }, (_, i) => i < 1234);
    expect(lastWholeRowIndex(whole)).toBe(1233);
  });
  it('is the last whole row even when whole rows are not contiguous', () => {
    expect(lastWholeRowIndex([true, false, true, false])).toBe(2);
  });
  it('is nothing when every row is whole, so nothing is trimmed', () => {
    expect(lastWholeRowIndex(Array.from({ length: 2000 }, () => true))).toBeNull();
  });
  it('is nothing when no row is whole', () => {
    expect(lastWholeRowIndex(Array.from({ length: 2000 }, () => false))).toBeNull();
  });
  it('is nothing for an empty list', () => {
    expect(lastWholeRowIndex([])).toBeNull();
  });
});
