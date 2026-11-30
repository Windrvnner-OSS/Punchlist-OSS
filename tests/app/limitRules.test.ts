// @vitest-environment node
// What a count decides is offered: the search box on a list menu, the group labels in Deleted, the model picker and
// the sheet picker (#1401, #1397, #1409, #1410).
import { describe, expect, it } from 'vitest';
import { canChooseModel, offersSearch, SEARCH_FROM } from '../../src/app/dealUi';
import { showsGroupLabels } from '../../src/app/deletedView';
import { offersSheetPicker } from '../../src/app/listRead';

const names = (count: number) => Array.from({ length: count }, (_, i) => ({ name: `Sector ${i}`, n: i }));

describe('search box on a list menu', () => {
  it('starts from nine lists', () => expect(SEARCH_FROM).toBe(9));
  it.each([[0, false], [1, false], [8, false], [9, true], [10, true], [240, true]])(
    '%i lists -> %s', (count, offered) => expect(offersSearch(names(count))).toBe(offered));
});

describe('group labels in Deleted', () => {
  it.each([
    [0, 0, false], [1, 0, false], [2, 0, true], [0, 1, true], [1, 1, true], [2, 3, true], [1, 12, true],
  ])('%i groups, %i lists -> %s', (groups, lists, shown) => {
    expect(showsGroupLabels(groups, lists)).toBe(shown);
  });
});

describe('model picker', () => {
  it.each([[0, false], [1, false], [2, true], [5, true]])('%i models -> %s', (count, offered) => {
    const models = Array.from({ length: count }, (_, i) => ({ id: `m${i}`, name: `Model ${i}` }));
    expect(canChooseModel({ models } as never)).toBe(offered);
  });
});

describe('sheet picker', () => {
  it.each([[0, false], [1, false], [2, true], [14, true]])('%i sheets -> %s', (count, offered) => {
    const sheets = Array.from({ length: count }, (_, i) => `Sheet ${i}`);
    expect(offersSheetPicker({ sheets })).toBe(offered);
  });
  it('is not offered with no table', () => expect(offersSheetPicker(undefined)).toBe(false));
});
