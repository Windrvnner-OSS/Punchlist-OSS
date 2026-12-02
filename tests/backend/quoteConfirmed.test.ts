// @vitest-environment node
// A cited quote is confirmed when it is on the cited page; the flag is stored with the source it belongs to.
import { describe, it, expect } from 'vitest';
import type { AiDocs } from '../../src/backend/ai';
import { setup, doc, val, deal, itemsIn, OK, LISTED_ID, type Call } from './reviewKit';

const DOC = doc(1, 'Credit Agreement.pdf', { words: ['credit', 'agreement'] });
const list = () => ({
  broad: [{ id: 'c1', text: 'The facility has a margin' }, { id: 'c2', text: 'The facility has a maturity' }],
  product: [],
  sector: [],
});
const PAGE = 'As the item requires. The margin is SOFR + 2.5%.';

/** a first pass whose first item quotes `first` and second item quotes `second`, both on page 1 */
async function run(first: string, second: string, pageText: NonNullable<AiDocs['pageText']>) {
  const quotes = [first, second];
  const answer = (c: Call) => ({
    items: itemsIn(c).map((it, i) => {
      return { id: it.tag, ...OK(c), where: [{ doc: DOC.docId, page: 1, quote: quotes[i] }] };
    }),
  });
  const s = setup(answer,
    { d1: [DOC] }, { checklist: list, pageText });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  return val(await s.ai.checklist('d1'));
}

describe('a checklist item settled on a quote', () => {
  it('stores the flag when the quote is on the page, and only then, leaving both satisfied', async () => {
    const rows = await run('The margin is SOFR + 2.5%.', 'The margin is SOFR + 3%.', async () => PAGE);
    expect(rows.map((r) => r.result)).toEqual(['satisfied', 'satisfied']);
    expect(rows[0].sources?.[0]).toMatchObject({ quote: 'The margin is SOFR + 2.5%.', quoteConfirmed: true });
    expect(rows[1].sources?.[0].quoteConfirmed).toBeUndefined();
    expect(rows[1].sources?.[0].quote).toBe('The margin is SOFR + 3%.');
  });
  it('leaves the flag off, and the item satisfied, while the page cannot be read', async () => {
    const rows = await run('The margin is SOFR + 2.5%.', 'x', async () => null);
    expect(rows[0]).toMatchObject({ result: 'satisfied' });
    expect(rows[0].sources?.[0].quoteConfirmed).toBeUndefined();
  });
});

describe('an answer citing a quote', () => {
  it('flags the source whose quote is on the cited page, and no other', async () => {
    const turn = (c: Call): unknown => {
      if (/^This is turn 1 of at most /m.test(c.prompt)) return { tool: 'search', what: 'documents', query: 'margin' };
      if (!/^This is turn \d+ of at most /m.test(c.prompt)) return { text: 'ok', sources: [] };
      const id = new RegExp(`^(${LISTED_ID}): (?:.*/)?Credit Agreement\\.pdf`, 'm').exec(c.prompt)?.[1] ?? 'doc_?';
      return {
        text: 'The margin is SOFR + 2.5%. [1] The term sheet agrees. [2]',
        sources: [{ doc: id, page: 1, quote: 'The margin is SOFR + 2.5%.' }, { doc: id, page: 1, quote: 'not there' }],
      };
    };
    const described = { ...DOC, summary: 'A credit agreement.', keywords: ['margin'] };
    const s = setup(turn, { d1: [described] }, { pageText: async () => PAGE });
    await deal(s.repo);
    const asked = await s.ai.answer({ dealId: 'd1', message: 'What is the margin?', history: [], model: 'thorough' });
    const r = val(asked);
    expect(r.sources.map((x) => x.quoteConfirmed)).toEqual([true, undefined]);
    expect(r.sources.map((x) => x.quote)).toEqual(['The margin is SOFR + 2.5%.', 'not there']);
  });
});
