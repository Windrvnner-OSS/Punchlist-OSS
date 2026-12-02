// @vitest-environment node
import { expect, it } from 'vitest';
import {
  cachedPages, findInDocument, heldDocument, findInItems, firstFrom, markable, matchesOnPage, stepMatch,
} from '../../src/app/docFind';

const ITEMS = ['The Cash Sweep applies ', 'to cash flow. ', 'Another CASH sweep.'];

it('finds every occurrence, ignoring case, with offsets in the original text', () => {
  expect(findInItems(ITEMS, 'cash')).toEqual([
    { fromItem: 0, fromAt: 4, toItem: 0, toAt: 8 },
    { fromItem: 1, fromAt: 3, toItem: 1, toAt: 7 },
    { fromItem: 2, fromAt: 8, toItem: 2, toAt: 12 },
  ]);
});

it('finds a match that runs across items', () => {
  expect(findInItems(['Cash sw', 'eep applies'], 'sweep')).toEqual([{ fromItem: 0, fromAt: 5, toItem: 1, toAt: 3 }]);
});

it('does not count overlapping occurrences twice', () => {
  expect(findInItems(['aaaa'], 'aa')).toHaveLength(2);
});

it('returns nothing for a blank query or no match', () => {
  expect(findInItems(ITEMS, '')).toEqual([]);
  expect(findInItems(ITEMS, '  ')).toEqual([]);
  expect(findInItems(ITEMS, 'covenant')).toEqual([]);
});

it('keeps offsets true when a letter changes length in lower case', () => {
  expect(findInItems(['İİ cash'], 'cash')).toEqual([{ fromItem: 0, fromAt: 3, toItem: 0, toAt: 7 }]);
});

it('treats characters of the query that mean something in a pattern as plain text', () => {
  expect(findInItems(['a.b (c) a+b'], '(c)')).toHaveLength(1);
  expect(findInItems(['axb a.b'], 'a.b')).toHaveLength(1);
});

it('finds matches at the first and last character of a page of many items', () => {
  const items = Array.from({ length: 20000 }, (_, i) => (i === 0 ? 'x' : i === 19999 ? 'x' : 'ab '));
  const found = findInItems(items, 'x');
  expect(found).toEqual([
    { fromItem: 0, fromAt: 0, toItem: 0, toAt: 1 },
    { fromItem: 19999, fromAt: 0, toItem: 19999, toAt: 1 },
  ]);
});

it('finds 5,000 matches on one page quickly', () => {
  const items = Array.from({ length: 5000 }, () => 'cash ');
  const start = Date.now();
  expect(findInItems(items, 'cash')).toHaveLength(5000);
  expect(Date.now() - start).toBeLessThan(500);
});

const pages = (n: number) => Array.from({ length: n }, (_, i) => [`Page ${i + 1} `, i % 8 === 0 ? 'sweep ' : 'other ']);

it('scans every page of a 320-page document, in page order', async () => {
  const read = async (page: number) => pages(320)[page - 1];
  const found = await findInDocument(read, 320, 'sweep', () => false);
  expect(found?.length).toBe(40);
  expect(found?.[0].page).toBe(1);
  expect(found?.[39].page).toBe(313);
});

it('stops when the search is stale and returns null', async () => {
  let reads = 0;
  const read = async () => { reads += 1; return ['sweep']; };
  const found = await findInDocument(read, 320, 'sweep', () => reads >= 5);
  expect(found).toBeNull();
  expect(reads).toBeLessThan(10);
});

it('retries a page that fails to read, and throws when it keeps failing', async () => {
  let tries = 0;
  const flaky = async () => { tries += 1; if (tries < 3) throw new Error('busy'); return ['sweep']; };
  expect(await findInDocument(flaky, 1, 'sweep', () => false)).toHaveLength(1);
  const broken = async () => { throw new Error('gone'); };
  await expect(findInDocument(broken, 1, 'sweep', () => false)).rejects.toThrow('gone');
});

it('does not read a page again once the search is stale', async () => {
  let stale = false;
  let reads = 0;
  const read = async () => { reads += 1; stale = true; throw new Error('document closed'); };
  expect(await findInDocument(read, 3, 'sweep', () => stale)).toBeNull();
  expect(reads).toBe(1);
});

it('steps through matches and wraps around', () => {
  expect(stepMatch(3, 0, 1)).toBe(1);
  expect(stepMatch(3, 2, 1)).toBe(0);
  expect(stepMatch(3, 0, -1)).toBe(2);
  expect(stepMatch(3, null, 1)).toBe(0);
  expect(stepMatch(3, null, -1)).toBe(2);
  expect(stepMatch(0, null, 1)).toBeNull();
});

it('gives the matches on the page shown and which of them is the current one', () => {
  const all = [
    { page: 1, fromItem: 0, fromAt: 0, toItem: 0, toAt: 1 },
    { page: 2, fromItem: 0, fromAt: 2, toItem: 0, toAt: 3 },
    { page: 2, fromItem: 1, fromAt: 0, toItem: 1, toAt: 1 },
  ];
  expect(matchesOnPage(all, 2, 2)).toEqual({ ranges: all.slice(1), now: 1 });
  expect(matchesOnPage(all, 2, 0)).toEqual({ ranges: all.slice(1), now: null });
  expect(matchesOnPage(all, null, 0)).toEqual({ ranges: [], now: null });
});

it('starts at the first match on or after the page shown, else the first', () => {
  const at = { fromItem: 0, fromAt: 0, toItem: 0, toAt: 1 };
  const all = [2, 5, 9].map((page) => ({ page, ...at }));
  expect(firstFrom(all, 5)).toBe(1);
  expect(firstFrom(all, 6)).toBe(2);
  expect(firstFrom(all, 10)).toBe(0);
  expect(firstFrom([], 1)).toBeNull();
});

it('keeps a page read once, and reads it again after a failure', async () => {
  let reads = 0;
  const cached = cachedPages(async () => { reads += 1; if (reads === 1) throw new Error('busy'); return ['text']; });
  await expect(cached(1)).rejects.toThrow('busy');
  await cached(1);
  await cached(1);
  expect(reads).toBe(2);
});

it('splits a page’s matches into the current one and the others, leaving out any with no text on screen', () => {
  const at = (item: number) => ({ fromItem: item, fromAt: 0, toItem: item, toAt: 1 });
  const found = { ranges: [at(0), at(1), at(2)], now: 1 };
  expect(markable(found, () => true)).toEqual({ others: [at(0), at(2)], current: at(1) });
  expect(markable(found, (item) => item !== 2)).toEqual({ others: [at(0)], current: at(1) });
  expect(markable(found, (item) => item !== 1)).toEqual({ others: [at(0), at(2)], current: null });
  expect(markable({ ranges: [at(0)], now: null }, () => true)).toEqual({ others: [at(0)], current: null });
});

it('keeps the document being searched while another citation of it loads, and drops it for another document', () => {
  const held = { docId: 'a', url: 'a.pdf', pageCount: 9 };
  expect(heldDocument(held, 'a', 'a.pdf', 9)).toEqual(held);
  expect(heldDocument(held, 'a', null, null)).toEqual(held);
  expect(heldDocument(held, 'a', 'a.pdf', null)).toEqual(held);
  expect(heldDocument(held, 'b', null, null)).toBeNull();
  expect(heldDocument(held, 'b', 'b.pdf', null)).toBeNull();
  expect(heldDocument(held, 'b', 'b.pdf', 4)).toEqual({ docId: 'b', url: 'b.pdf', pageCount: 4 });
  expect(heldDocument(null, 'a', null, null)).toBeNull();
});
