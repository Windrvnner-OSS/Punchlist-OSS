/** Paging of a ranked list: by record count and by the characters a page may hold (#1102, #1091). */
import { describe, it, expect } from 'vitest';
import { pageOfList } from '../../src/domain/page';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';

describe('pageOfList', () => {
  it('pages a deal-scale count-only list without rendering its rows', () => {
    const rows = portfolioQuestions();
    const render = () => { throw new Error('Count-only pages do not render rows'); };
    expect(pageOfList(rows, 96, 25, Infinity, render)).toEqual({
      items: rows.slice(2375), page: 96, pages: 96, total: 2376,
    });
    expect(pageOfList(rows, 97, 25, Infinity, render)).toEqual({ items: [], page: 97, pages: 96, total: 2376 });
  });

  const forty = Array.from({ length: 40 }, (_v, i) => i);
  const short = (x: number) => `row ${x}`;
  it('gives 25, then the last 15, then none', () => {
    const first = pageOfList(forty, 1, 25, 24_000, short);
    expect(first).toEqual({ items: forty.slice(0, 25), page: 1, pages: 2, total: 40 });
    expect(pageOfList(forty, 2, 25, 24_000, short)).toEqual({ items: forty.slice(25), page: 2, pages: 2, total: 40 });
    expect(pageOfList(forty, 3, 25, 24_000, short)).toEqual({ items: [], page: 3, pages: 2, total: 40 });
  });
  it('pages sixty by 25 with no text bound', () => {
    const sixty = Array.from({ length: 60 }, (_v, i) => i + 1);
    const got = pageOfList(sixty, 2, 25, Infinity, String);
    expect(got).toEqual({ items: sixty.slice(25, 50), page: 2, pages: 3, total: 60 });
    expect(pageOfList(sixty, 4, 25, Infinity, String)).toEqual({ items: [], page: 4, pages: 3, total: 60 });
  });
  it('counts no pages when nothing matched', () => {
    expect(pageOfList([], 1, 25, 24_000, short)).toEqual({ items: [], page: 1, pages: 0, total: 0 });
  });
  it('lists only the rows that fit in the text bound, and the rest on the next pages, each row whole', () => {
    const long = (x: number) => `row ${x} ${'response '.repeat(1_000)}`;                   // about 9,000 characters
    const first = pageOfList(forty, 1, 25, 24_000, long);
    expect(first.items).toEqual([0, 1]);
    expect(first.pages).toBe(20);
    expect(pageOfList(forty, 20, 25, 24_000, long).items).toEqual([38, 39]);
  });
  it('gives a row longer than the bound a page of its own, whole', () => {
    const rows = [0, 1, 2];
    const line = (x: number) => (x === 1 ? 'x'.repeat(30_000) : `row ${x}`);
    expect([1, 2, 3].map((n) => pageOfList(rows, n, 25, 24_000, line).items)).toEqual([[0], [1], [2]]);
  });
});
