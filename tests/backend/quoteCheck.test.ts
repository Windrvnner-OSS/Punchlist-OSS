// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { confirmQuotes } from '../../src/backend/quoteCheck';
import type { Source } from '../../src/domain/model';

const page = (doc: number, n: number) => `Document ${doc}, page ${n}: the lender may accrue interest at SOFR + ${n}%.`;
const source = (doc: number, n: number, extra: Partial<Source> = {}): Source =>
  ({ doc: `Doc ${doc}.pdf`, docId: `doc_${doc}`, loc: `p. ${n}`, quote: `interest at SOFR + ${n}%`, ...extra });
const reads = () => {
  const asked: string[] = [];
  const pageText = async (dealId: string, docId: string, loc: string) => {
    asked.push(`${dealId}|${docId}|${loc}`);
    const n = Number(/\d+/.exec(loc)![0]);
    return docId === 'doc_unreadable' ? null : page(Number(docId.slice(4)) || 0, n);
  };
  return { asked, pageText };
};

describe('confirmQuotes', () => {
  it('flags a quote found on its cited page and leaves everything else as it was', async () => {
    const { pageText } = reads();
    const [found] = await confirmQuotes([source(1, 2)], 'd1', pageText);
    expect(found).toEqual({ ...source(1, 2), quoteConfirmed: true });
  });
  it('leaves a quote that is not on the cited page unflagged, whatever page it is on elsewhere', async () => {
    const { pageText } = reads();
    const [wrong] = await confirmQuotes([source(1, 2, { loc: 'p. 3' })], 'd1', pageText);
    expect(wrong.quoteConfirmed).toBeUndefined();
  });
  it('leaves a source with no quote, a blank quote, a blackline reading or an unreadable page unflagged', async () => {
    const { pageText } = reads();
    const none = await confirmQuotes([
      source(1, 2, { quote: undefined }),
      source(1, 2, { quote: '  ' }),
      source(1, 2, { reading: true }),
      source(0, 2, { docId: 'doc_unreadable' }),
    ], 'd1', pageText);
    expect(none.map((s) => s.quoteConfirmed)).toEqual([undefined, undefined, undefined, undefined]);
  });
  it('reads a document of another deal from that deal', async () => {
    const { asked, pageText } = reads();
    await confirmQuotes([source(1, 2, { dealId: 'd2' })], 'd1', pageText);
    expect(asked).toEqual(['d2|doc_1|p. 2']);
  });
  it('flags nothing when the page reader is missing', async () => {
    expect((await confirmQuotes([source(1, 2)], 'd1', undefined))[0].quoteConfirmed).toBeUndefined();
  });
  it('flags exactly the real quotes among 2,000 citations over 200 documents, reading each page once', async () => {
    const { asked, pageText } = reads();
    const invented = { quote: 'invented words' };
    const sources = Array.from({ length: 2000 }, (_, i) => {
      return source(1 + (i % 200), 1 + (i % 10), i % 10 === 0 ? invented : {});
    });
    const checked = await confirmQuotes(sources, 'd1', pageText);
    expect(checked.map((s) => s.quoteConfirmed === true)).toEqual(sources.map((_, i) => i % 10 !== 0));
    expect(asked.length).toBe(new Set(asked).size);
  });
});
