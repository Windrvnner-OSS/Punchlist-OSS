// @vitest-environment node
/**
 * The chat's search of the records the app holds, ranked by the document search's own BM25 keyword scoring and cut into
 * pages of one size (#1102), at deal scale.
 */
import { describe, it, expect } from 'vitest';
import { rankRecords } from '../../src/backend/recordSearch';
import { tokens, fold } from '../../src/backend/words';

/** a query's words as a search compares them */
const q = (t: string) => new Set(tokens(t).map(fold));
type Row = { n: number; text: string };
/** 2,500 questions: 40 on the lock-up ratio, 400 on another ratio, one on 2027, the rest on permits */
const log: Row[] = Array.from({ length: 2_500 }, (_v, i) => {
  if (i < 40) return { n: i + 1, text: `Confirm the lock-up ratio for period ${i}` };
  if (i < 440) return { n: i + 1, text: `Provide the coverage ratio workings ${i}` };
  if (i === 440) return { n: i + 1, text: 'Confirm the commercial operation date of 2027' };
  return { n: i + 1, text: `Provide permit ${i}` };
});
const text = (r: Row) => r.text;

describe('rankRecords', () => {
  it('ranks 2,500 questions by BM25: rarer words first, nothing that shares no word', () => {
    const got = rankRecords(log, q('lock-up ratio'), text);
    expect(got.slice(0, 40).every((r) => r.text.includes('lock-up'))).toBe(true);
    expect(got).toHaveLength(440);
    expect(got.some((r) => r.text.startsWith('Provide permit'))).toBe(false);
  });
  it('keeps the order given among equal scores', () => {
    const got = rankRecords(log, q('lock-up'), text);
    expect(got.map((r) => r.n)).toEqual(Array.from({ length: 40 }, (_v, i) => i + 1));
  });
  it('finds a record by a number it holds', () => {
    // Q441 says 2027, and so does permit 2027 (Q2028)
    expect(rankRecords(log, q('2027'), text).map((r) => r.n).sort((a, b) => a - b)).toEqual([441, 2028]);
  });
  it('finds nothing for a query with no word to look for', () => {
    expect(rankRecords(log, new Set(), text)).toEqual([]);
  });
  it('ranks 2,500 questions in well under a second', () => {
    const t0 = performance.now();
    rankRecords(log, q('lock-up ratio permit'), text);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
