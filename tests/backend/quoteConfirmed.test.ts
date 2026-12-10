// @vitest-environment node
// Quote flags survive storage and PDF citations retain their quoted text.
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
async function run(
  first: string,
  second: string,
  pageText: NonNullable<AiDocs['pageText']>,
  document = DOC,
) {
  const quotes = new Map([[list().broad[0].text, first], [list().broad[1].text, second]]);
  const answer = (c: Call) => ({
    items: itemsIn(c).map((it) => ({
      id: it.tag, ...OK(c), where: [{ doc: document.docId, page: 1, quote: quotes.get(it.text) }],
    })),
  });
  const s = setup(answer,
    { d1: [document] }, { checklist: list, pageText });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  return val(await s.ai.checklist('d1'));
}

describe('a checklist item settled on a quote', () => {
  it('keeps PDF quotes, flags a missing quote, and leaves both items satisfied', async () => {
    const rows = await run('The margin is SOFR + 2.5%.', '', async () => PAGE);
    expect(rows.map((r) => r.result)).toEqual(['satisfied', 'satisfied']);
    expect(rows[0].sources?.[0]).toMatchObject({ quote: 'The margin is SOFR + 2.5%.' });
    expect(rows[0].sources?.[0].quoteConfirmed).toBeUndefined();
    expect(rows[0].sources?.[0].quoteUnconfirmed).toBeUndefined();
    expect(rows[1].sources?.[0].quoteConfirmed).toBeUndefined();
    expect(rows[1].sources?.[0].quoteUnconfirmed).toBe(true);
  });
  it('stores exact matches and misses for a readable Word document', async () => {
    const exact = 'The margin is SOFR + 2.5%.';
    const different = 'The margin is SOFR + 3%.';
    const rows = await run(exact, different, async () => PAGE, doc(1, 'Agreement.docx'));
    expect(rows[0].sources?.[0]).toMatchObject({ quote: exact, quoteConfirmed: true });
    expect(rows[1].sources?.[0]).toMatchObject({ quote: different, quoteUnconfirmed: true });
  });
  it('leaves the flag off, and the item satisfied, while the page cannot be read', async () => {
    const rows = await run('The margin is SOFR + 2.5%.', 'x', async () => null, doc(1, 'Agreement.docx'));
    expect(rows[0]).toMatchObject({ result: 'satisfied' });
    expect(rows[0].sources?.[0].quoteConfirmed).toBeUndefined();
  });
});

describe('an answer citing a quote', () => {
  it('keeps present PDF quotes unchecked', async () => {
    const turn = (c: Call): unknown => {
      if (/^This is turn 1 of at most /m.test(c.prompt)) return { tool: 'search', what: 'documents', query: 'margin' };
      if (!/^This is turn \d+ of at most /m.test(c.prompt)) return { text: 'ok', sources: [] };
      const id = new RegExp(`^(${LISTED_ID}): (?:.*/)?Credit Agreement\\.pdf`, 'm').exec(c.prompt)?.[1] ?? 'doc_?';
      return {
        text: 'The margin is SOFR + 2.5%. [^1] The term sheet agrees. [^2]',
        sources: [{ doc: id, page: 1, quote: 'The margin is SOFR + 2.5%.' }, { doc: id, page: 1, quote: 'not there' }],
      };
    };
    const described = { ...DOC, summary: 'A credit agreement.', keywords: ['margin'] };
    const s = setup(turn, { d1: [described] }, { pageText: async () => PAGE });
    await deal(s.repo);
    const asked = await s.ai.answer({ dealId: 'd1', message: 'What is the margin?', history: [], model: 'thorough' });
    const r = val(asked);
    expect(r.sources.map((x) => x.quoteConfirmed)).toEqual([undefined, undefined]);
    expect(r.sources.map((x) => x.quoteUnconfirmed)).toEqual([undefined, undefined]);
    expect(r.sources.map((x) => x.quote)).toEqual(['The margin is SOFR + 2.5%.', 'not there']);
  });
});

it.each(['ppt', 'pptx'])('keeps present PowerPoint quotes unchecked in .%s', async (extension) => {
  const rows = await run('The margin is SOFR + 2.5%.', 'not there', async () => PAGE, doc(1, `Deck.${extension}`));
  expect(rows[0].sources?.[0].quoteConfirmed).toBeUndefined();
  expect(rows[0].sources?.[0].quoteUnconfirmed).toBeUndefined();
  expect(rows[1].sources?.[0]).toMatchObject({ quote: 'not there', loc: 'p. 1' });
  expect(rows[1].sources?.[0].quoteConfirmed).toBeUndefined();
  expect(rows[1].sources?.[0].quoteUnconfirmed).toBeUndefined();
});
