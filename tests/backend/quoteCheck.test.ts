// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { confirmQuotes } from '../../src/backend/quoteCheck';
import { control } from '../../src/control';
import { Source } from '../../src/domain/model';

const page = (doc: number, n: number) => `Document ${doc}, page ${n}: the lender may accrue interest at SOFR + ${n}%.`;
const source = (doc: number, n: number, extra: Partial<Source> = {}): Source =>
  ({ doc: `Doc ${doc}.doc`, docId: `doc_${doc}`, loc: `p. ${n}`, quote: `interest at SOFR + ${n}%`, ...extra });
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
  it('flags missing and blank quotes, leaving blackline readings and unreadable pages unchecked', async () => {
    const { pageText } = reads();
    const none = await confirmQuotes([
      source(1, 2, { quote: undefined }),
      source(1, 2, { quote: '  ' }),
      source(1, 2, { reading: true }),
      source(0, 2, { docId: 'doc_unreadable' }),
    ], 'd1', pageText);
    expect(none.map((s) => s.quoteUnconfirmed)).toEqual([true, true, undefined, undefined]);
    // a page that gives no text is marked unchecked, not left looking as if nothing was asked of it
    expect(none.map((s) => s.quoteUnchecked)).toEqual([undefined, undefined, undefined, true]);
  });
  it('flags a blackline reading with no quote without reading its text', async () => {
    const { asked, pageText } = reads();
    const present = source(1, 2, { doc: 'Blackline.docx', reading: true });
    const blank = { ...present, quote: '  ' };
    const missing = { ...present, quote: undefined };
    expect(await confirmQuotes([present, blank, missing], 'd1', pageText)).toEqual([
      present,
      { ...blank, quoteUnconfirmed: true },
      { ...missing, quoteUnconfirmed: true },
    ]);
    expect(asked).toEqual([]);
  });
  it.each(['PDF', 'ppt', 'pptx', 'pptm', 'pps', 'ppsx'])(
    'checks only quote presence for .%s without reading its text',
    async (extension) => {
      const { asked, pageText } = reads();
      const present = source(1, 2, { doc: `Agreement.${extension}` });
      const mismatch = { ...present, quote: 'not there' };
      const missing = { ...present, quote: undefined };
      const blank = { ...present, quote: '  ' };
      expect(await confirmQuotes([present, mismatch, missing, blank], 'd1', pageText)).toEqual([
        present,
        mismatch,
        { ...missing, quoteUnconfirmed: true },
        { ...blank, quoteUnconfirmed: true },
      ]);
      expect(asked).toEqual([]);
    },
  );
  it.each(['doc', 'rtf'])('reads one .%s once for 2,000 quotes across different pages', async (extension) => {
    const sources = Array.from({ length: 2000 }, (_, index) =>
      source(1, index + 1, {
        doc: `Agreement.${extension}`,
        quote: `Facility ${index + 1} accrues interest at SOFR + ${(index % 9) + 1}%.`,
      }));
    const documentText = sources.map((source) => source.quote).join('\n');
    const pageText = vi.fn(async () => documentText);
    const checked = await confirmQuotes(sources, 'd1', pageText);
    expect(checked).toEqual(sources.map((source) => ({ ...source, quoteConfirmed: true })));
    expect(pageText).toHaveBeenCalledTimes(1);
    expect(pageText).toHaveBeenCalledWith('d1', 'doc_1', 'p. 1');
  });
  it('reads a document of another deal from that deal', async () => {
    const { asked, pageText } = reads();
    await confirmQuotes([source(1, 2, { dealId: 'd2' })], 'd1', pageText);
    expect(asked).toEqual(['d2|doc_1|p. 2']);
  });
  it('preserves an unmatched cell quote and its flag when the source is parsed for storage', async () => {
    const source = { doc: 'Debt.xlsx', docId: 'doc_1', loc: 'Debt!B3', quote: '4.50%' };
    const [checked] = await confirmQuotes([source], 'd1', async () => '4.5%');
    expect(Source.parse(checked)).toEqual({ ...source, quoteUnconfirmed: true });
  });
  it('flags an absent quote even without a page reader', async () => {
    const missing = source(1, 2, { doc: 'Agreement.pdf', quote: undefined });
    expect(await confirmQuotes([missing], 'd1')).toEqual([{ ...missing, quoteUnconfirmed: true }]);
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
  it('marks citations on pages that cannot be read unchecked, with each error told, at scale', async () => {
    const asked: string[] = [];
    const pageText = async (_deal: string, docId: string, loc: string) => {
      asked.push(`${docId}|${loc}`);
      if (Number(/\d+/.exec(loc)![0]) % 2 === 0) throw new Error(`busy ${docId} ${loc}`);
      return page(Number(docId.slice(4)), Number(/\d+/.exec(loc)![0]));
    };
    const cited = Array.from({ length: 500 }, (_, i) => source(1 + (i % 10), 1 + (i % 50)));
    const told: string[] = [];
    const out = await confirmQuotes(cited, 'd1', pageText, (_source, error) => told.push(String(error)));
    expect(out.filter((x) => x.quoteUnchecked)).toHaveLength(250);
    expect(out.filter((x) => x.quoteUnchecked).every((x) => !x.quoteConfirmed && !x.quoteUnconfirmed)).toBe(true);
    expect(told).toHaveLength(5 * (control.limits.aiRetries + 1));
    expect(told[0]).toContain('busy');
    // a Word document is read once for all its citations; the 5 failing ones are asked again up to the retry limit
    expect(asked).toHaveLength(5 * (control.limits.aiRetries + 1) + 5);
  });
});
