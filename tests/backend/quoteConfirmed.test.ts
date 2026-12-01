// @vitest-environment node
// A cited quote is confirmed when it is on the cited page; the flag is stored with the source it belongs to.
import { describe, it, expect } from 'vitest';
import type { AiDocs } from '../../src/backend/ai';
import { setup, doc, val, deal, itemsIn, OK, type Call } from './reviewKit';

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
