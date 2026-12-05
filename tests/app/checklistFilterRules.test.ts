// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { checklistFilterSplit } from '../../src/app/checklistView';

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
