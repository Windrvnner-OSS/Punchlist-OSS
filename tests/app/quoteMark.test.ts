// @vitest-environment node
import { expect, it } from 'vitest';
import { findQuoteInItems, itemStrings } from '../../src/app/quoteMark';

const PAGE = ['The Facility Agreement ', 'requires a cash sweep ', 'of 50% of Excess Cash Flow.'];

it('returns the item and offset range of a quote that occurs once', () => {
  expect(findQuoteInItems(PAGE, 'cash sweep')).toEqual({ fromItem: 1, fromAt: 11, toItem: 1, toAt: 21 });
});

it('spans items when the quote runs across them', () => {
  expect(findQuoteInItems(PAGE, 'Agreement requires')).toEqual({ fromItem: 0, fromAt: 13, toItem: 1, toAt: 8 });
});

it('marks nothing when the quote occurs twice', () => {
  expect(findQuoteInItems(['pay in full. ', 'pay in full.'], 'pay in full')).toBeNull();
});

it('counts overlapping occurrences as more than one', () => {
  expect(findQuoteInItems(['aaa'], 'aa')).toBeNull();
});

it('marks nothing when the quote is absent or differs in spacing', () => {
  expect(findQuoteInItems(PAGE, 'cash  sweep')).toBeNull();
  expect(findQuoteInItems(PAGE, 'Cash Sweep')).toBeNull();
});

it('marks nothing for an empty or blank quote', () => {
  expect(findQuoteInItems(PAGE, '')).toBeNull();
  expect(findQuoteInItems(PAGE, '   ')).toBeNull();
});

it('finds a quote at the end of a deal-length page', () => {
  const items = Array.from({ length: 800 }, (_, i) => `line ${i} of the page. `);
  items.push('The unique closing words.');
  const found = findQuoteInItems(items, 'unique closing words');
  expect(found).toEqual({ fromItem: 800, fromAt: 4, toItem: 800, toAt: 24 });
});

it('does not match a quote across a line break that the quote lacks, and matches one that has it', () => {
  const lines = ['Cash sweep\n', 'Cash sweep'];
  expect(findQuoteInItems(lines, 'sweepCash')).toBeNull();
  expect(findQuoteInItems(lines, 'sweep\nCash')).toEqual({ fromItem: 0, fromAt: 5, toItem: 1, toAt: 4 });
});

it('takes the strings of a page’s text items, leaving out marked-content markers', () => {
  const items = [{ str: 'Cash ' }, { type: 'beginMarkedContent' }, { str: '' }, { str: 'sweep' }];
  expect(itemStrings(items)).toEqual(['Cash ', '', 'sweep']);
});

it('ends a line’s last item with a line break, as the stored text of the page does', () => {
  const items = [{ str: 'Cash sweep', hasEOL: true }, { str: 'Cash sweep', hasEOL: false }];
  expect(itemStrings(items)).toEqual(['Cash sweep\n', 'Cash sweep']);
});
