// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { checklistFilterSplit } from '../../src/app/checklistView';
import { toggledFirm } from '../../src/app/transfer';

type Pair = Parameters<typeof checklistFilterSplit>[0][number];
const all: Pair[] = [
  ['all', 'All 9'], ['finding', 'Finding 2'], ['gap', 'Gap 1'], ['gone', 'Finding deleted 1'],
  ['person', 'Resolved by a person 1'], ['satisfied', 'Satisfied 3'], ['off', 'Turned off 1'],
];
const keys = (pairs: Pair[]) => pairs.map(([key]) => key);

describe('the checklist header filter split', () => {
  it('folds nothing while the header has room', () => {
    const split = checklistFilterSplit(all, false, 'person');
    expect(keys(split.shown)).toEqual(keys(all));
    expect(split.folded).toEqual([]);
    expect(split.activeFolded).toBe(false);
  });
  it('folds the seldom used filters, in order, when the header runs short', () => {
    const split = checklistFilterSplit(all, true, 'all');
    expect(keys(split.folded)).toEqual(['gone', 'person', 'off']);
    expect(keys(split.shown)).toEqual(['all', 'finding', 'gap', 'satisfied']);
    expect(split.activeFolded).toBe(false);
  });
  it('marks the menu button on when the active filter is folded', () => {
    expect(checklistFilterSplit(all, true, 'off').activeFolded).toBe(true);
    expect(checklistFilterSplit(all, true, 'gap').activeFolded).toBe(false);
  });
  it('folds only the seldom used filters that are present', () => {
    const split = checklistFilterSplit(all.slice(0, 3), true, 'all');
    expect(split.folded).toEqual([]);
    expect(split.shown).toEqual(all.slice(0, 3));
  });
});

describe('the Q&A export asked-by toggle', () => {
  const firms = Array.from({ length: 150 }, (_, i) => `Firm ${i + 1}`);
  it('adds a firm at the end when turned on', () => {
    expect(toggledFirm(firms.slice(0, 120), 'Firm 150', true)).toEqual([...firms.slice(0, 120), 'Firm 150']);
  });
  it('adds a firm already listed again, as the screen did', () => {
    expect(toggledFirm(['A', 'B'], 'A', true)).toEqual(['A', 'B', 'A']);
  });
  it('removes every copy of a firm when turned off, keeping the order of the rest', () => {
    expect(toggledFirm(['A', 'B', 'A', 'C'], 'A', false)).toEqual(['B', 'C']);
    expect(toggledFirm(firms, 'Firm 77', false)).toHaveLength(149);
  });
  it('turns the not-recorded firm (empty name) on and off', () => {
    expect(toggledFirm(['A'], '', true)).toEqual(['A', '']);
    expect(toggledFirm(['A', ''], '', false)).toEqual(['A']);
  });
});
