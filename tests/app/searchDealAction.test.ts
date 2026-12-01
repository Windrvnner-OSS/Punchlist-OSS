// @vitest-environment node
// Searching one deal is an action: it returns the deal's hits, a page at a time, as data (#1629).
import { describe, expect, it } from 'vitest';
import { CATALOG } from '../../src/app/catalog';
import { SearchDeal } from '../../src/app/actions/searchDeal';
import { ReadCitedPage } from '../../src/app/actions/readCitedPage';
import { CreateFinding } from '../../src/app/commands/findings';
import { allHits, GROUP_PAGE } from '../../src/app/search';
import { Store } from '../../src/app/store';
import { MemoryLocal } from '../../src/adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocId, mockDocuments, mockSession } from '../../src/adapters/mocks';
import { FINDINGS, largeDeal, make, refusal } from './dealKit';

/** Two large deals that repeat each other's words: the second must never answer a search of the first. */
async function twoDeals() {
  const made = make();
  const first = await largeDeal(made, 'Proseware');
  const second = await largeDeal(made, 'Fabrikam');
  return { ...made, first, second };
}

type Made = Awaited<ReturnType<typeof twoDeals>>;
const search = (made: Made, input: { query: string; page?: number }, dealId = made.first) =>
  SearchDeal.run(made.store, { dealId, ...input });

describe('the search deal action', () => {
  it('is in the catalog as an action that the window does not ask about', () => {
    const found = CATALOG.find((entry) => entry.name === 'SearchDeal');
    expect(found).toBe(SearchDeal);
    expect(found).toMatchObject({ kind: 'action', confirms: false });
  });

  it('pages a word in 150 findings: 3 pages of 50, disjoint and in the window order', async () => {
    const made = await twoDeals();
    const everything = allHits(made.store.get(), 'finding', made.first).map((hit) => hit.key);
    expect(everything.length).toBe(FINDINGS);
    const keys: string[] = [];
    for (const page of [1, 2, 3]) {
      const result = await search(made, { query: 'finding', page });
      expect(result.ok && result.value).toMatchObject({ total: FINDINGS, page, pageSize: GROUP_PAGE });
      const hits = result.ok ? result.value.hits : [];
      expect(hits).toHaveLength(GROUP_PAGE);
      keys.push(...hits.map((hit) => hit.key));
    }
    expect(keys).toEqual(everything);
    expect(new Set(keys).size).toBe(FINDINGS);
  });

  it('never returns the hits of another deal', async () => {
    const made = await twoDeals();
    const result = await search(made, { query: 'finding' });
    const otherKeys = new Set(allHits(made.store.get(), 'finding', made.second).map((hit) => hit.key));
    const hits = result.ok ? result.value.hits : [];
    expect(otherKeys.size).toBe(FINDINGS);
    expect(hits.some((hit) => otherKeys.has(hit.key))).toBe(false);
    expect(hits.some((hit) => hit.where.includes('Fabrikam'))).toBe(false);
  });

  it('finds a word whatever its case and accents', async () => {
    const made = await twoDeals();
    const result = await search(made, { query: 'FÌNDÏNG 7' });
    expect(result.ok && result.value.hits.map((hit) => hit.title)).toContain('Finding 7');
  });

  it('finds a question by its number text and does not mark a hit with a place it lacks', async () => {
    const made = await twoDeals();
    const result = await search(made, { query: 'clause 1999 of' });
    const hit = result.ok ? result.value.hits[0] : undefined;
    expect(hit).toMatchObject({ kind: 'question', at: 'Q1999' });
    expect(hit).not.toHaveProperty('doc');
    const deal = await search(made, { query: 'Proseware' });
    const dealHit = deal.ok ? deal.value.hits.find((found) => found.kind === 'deal') : undefined;
    expect(dealHit).toBeDefined();
    expect(dealHit).not.toHaveProperty('at');
  });

  it('returns no hits for an empty, blank or accents-only query', async () => {
    const made = await twoDeals();
    for (const query of ['', '   ', '́']) {
      const result = await search(made, { query });
      expect(result.ok && result.value).toMatchObject({ total: 0, page: 1, hits: [] });
    }
  });

  it('returns an empty page past the last, with the right total', async () => {
    const made = await twoDeals();
    const result = await search(made, { query: 'finding', page: 99 });
    expect(result.ok && result.value).toMatchObject({ total: FINDINGS, page: 99, hits: [] });
  });

  it('gives a document hit the document and place that ReadCitedPage reads', async () => {
    const made = await twoDeals();
    const doc = 'Escrow side letter.pdf';
    const sources = [{ doc, docId: mockDocId(made.first, doc), loc: 'p. 7' }];
    const input = { dealId: made.first, title: 'Covenant', workstream: 'Legal', sources };
    await made.store.dispatch(CreateFinding, input, { quiet: true });
    const result = await search(made, { query: 'escrow side' });
    const hit = result.ok ? result.value.hits.find((found) => found.kind === 'document') : undefined;
    expect(hit).toMatchObject({ at: 'p. 7', doc: { doc, docId: sources[0].docId } });
    const page = await ReadCitedPage.run(made.store, {
      dealId: made.first, doc: hit!.doc!.doc, docId: hit!.doc!.docId, loc: hit!.at!,
    });
    expect(page.ok && page.value).toMatchObject({ kind: 'pdf', page: 7 });
  });

  it('loads the deal itself when the store has not loaded it', async () => {
    const made = await twoDeals();
    const opts = { latency: [0, 0] as [number, number] };
    const fresh = new Store({
      repo: made.repo,
      ai: mockAi(opts, made.repo) as any,
      docs: mockDocuments(opts),
      fs: { pickFolders: null, pathFor: null, save: async () => ({ ok: true as const, value: 'saved' as const }) },
      sheets: csvCodec,
      session: mockSession(opts),
      local: new MemoryLocal(),
      clock: { now: () => new Date().toISOString() },
      ids: { next: (prefix: string) => `${prefix}_01HXXXXXXXXXXXXXXXXW${Math.random().toString(36).slice(2, 8)}` },
    });
    await fresh.boot();
    const result = await SearchDeal.run(fresh, { dealId: made.first, query: 'finding' });
    expect(result.ok && result.value.total).toBe(FINDINGS);
  });

  it('refuses a deal the store lacks, and a deal that is not the person’s own', async () => {
    const made = await twoDeals();
    const unknown = await search(made, { query: 'finding' }, 'd_nothing');
    expect(refusal(unknown)).toMatchObject({ kind: 'notFound', message: 'Deal not found' });
    const member = Object.values(made.store.get().members).find((entry) => entry.dealId === made.second)!;
    made.store.get().members[member.id] = { ...member, on: false };
    const notMine = await search(made, { query: 'finding' }, made.second);
    expect(refusal(notMine)).toMatchObject({ kind: 'notFound', message: 'This deal is not in your deals' });
  });
});
