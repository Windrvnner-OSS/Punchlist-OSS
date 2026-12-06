// @vitest-environment node
// Searching one deal is an action: it returns the deal's hits, a page at a time, as data (#1629).
import { describe, expect, it } from 'vitest';
import { CATALOG } from '../fixtures/catalogEntries';
import { DEAL_LOAD_FAILED } from '../../src/app/dealLoadFailed';
import { SearchDeal } from '../../src/app/actions/searchDeal';
import { ReadCitedPage } from '../../src/app/actions/readCitedPage';
import { AddDealItems } from '../../src/app/commands/checklist';
import { CreateFinding } from '../../src/app/commands/findings';
import { SetDealMember } from '../../src/app/commands/members';
import { allHits, GROUP_PAGE } from '../../src/app/search';
import { mockDocId } from '../adapters/mocks';
import { emptyDeal, FINDINGS, largeDeal, make, refusal } from './dealKit';
import { scaleQuestionText } from '../fixtures/qaScale';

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

// Every test builds two deals of 150 findings and 2,000 questions: 1.7 to 2.5 s of CPU on a quiet machine, and 5.2 s on
// a loaded CI runner against vitest's 5 s default (#131). Only this file waits longer.
const BUILD_TWO_DEALS_DEADLINE_MS = 20_000;

describe('the search deal action', { timeout: BUILD_TWO_DEALS_DEADLINE_MS }, () => {
  it('is a catalog action that requires no confirmation', () => {
    const found = CATALOG.find((entry) => entry.name === 'SearchDeal');
    expect(found).toBe(SearchDeal);
    expect(found).toMatchObject({ kind: 'action', confirms: false });
  });

  it('returns 150 matching findings in three disjoint pages of 50 in the Store hit order', async () => {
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

  it('finds a question by its wording and does not mark a hit with a place it lacks', async () => {
    const made = await twoDeals();
    const result = await search(made, { query: scaleQuestionText(1998) });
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

  it('says whether a document hit is loaded in the store, as the search mark did', async () => {
    const made = await twoDeals();
    const doc = 'Escrow side letter.pdf';
    const docId = mockDocId(made.first, doc);
    const sources = [{ doc, docId, loc: 'p. 7' }];
    const input = { dealId: made.first, title: 'Covenant', workstream: 'Legal', sources };
    await made.store.dispatch(CreateFinding, input, { quiet: true });
    const documentHit = async () => {
      const result = await search(made, { query: 'escrow side' });
      return result.ok ? result.value.hits.find((found) => found.kind === 'document') : undefined;
    };
    expect((await documentHit())?.cached).toBe(false);
    made.store.get().cached[docId] = true as never;
    expect((await documentHit())?.cached).toBe(true);
    const finding = await search(made, { query: 'finding' });
    expect(finding.ok && finding.value.hits[0].cached).toBeUndefined();
  });

  it('gives a document hit its place as cited, with the spaces in a sheet name kept', async () => {
    const made = await twoDeals();
    const doc = 'Debt model.xlsx';
    const loc = 'Debt  Model!A1';
    const sources = [{ doc, docId: mockDocId(made.first, doc), loc }];
    const input = { dealId: made.first, title: 'Leverage', workstream: 'Finance', sources };
    await made.store.dispatch(CreateFinding, input, { quiet: true });
    const result = await search(made, { query: 'debt model' });
    const hit = result.ok ? result.value.hits.find((found) => found.kind === 'document') : undefined;
    expect(hit?.at).toBe(loc);
  });

  it('loads the deal itself when the store has not loaded it', async () => {
    const made = await twoDeals();
    const fresh = make({ repo: made.repo }).store;
    await fresh.boot();
    const result = await SearchDeal.run(fresh, { dealId: made.first, query: 'finding' });
    expect(result.ok && result.value.total).toBe(FINDINGS);
  });

  it('fails, not an empty page, when the deal\'s records cannot be read', async () => {
    const made = await twoDeals();
    const unreadable = Object.create(made.repo);
    const away = { ok: false, error: { kind: 'unreachable', message: 'the folder is away' } };
    unreadable.list = async (kind: string, dealId?: string) => (
      kind === 'question' && dealId === made.first ? away : made.repo.list(kind as any, dealId)
    );
    const fresh = make({ repo: unreadable }).store;
    await fresh.boot();
    const result = await SearchDeal.run(fresh, { dealId: made.first, query: 'finding' });
    expect(refusal(result)).toEqual({ kind: 'unreachable', message: DEAL_LOAD_FAILED });
  });

  it('fails with the service\'s own text when the checklist cannot be read', async () => {
    const made = await twoDeals();
    const message = 'the checklist service is down';
    const checklist = async () => ({ ok: false as const, error: { kind: 'failed' as const, message } });
    const fresh = make({ repo: made.repo, ai: { checklist } }).store;
    await fresh.boot();
    const result = await SearchDeal.run(fresh, { dealId: made.first, query: 'finding' });
    expect(refusal(result)).toEqual({ kind: 'failed', message });
  });

  it('searches a deal with items of its own although the checklist service is down', async () => {
    const made = await twoDeals();
    const checklist = async () => ({ ok: false as const, error: { kind: 'failed' as const, message: 'down' } });
    const fresh = make({ repo: made.repo, ai: { checklist } }).store;
    await fresh.boot();
    // the checklist view's failed read stays cached for the deal
    expect(refusal(await SearchDeal.run(fresh, { dealId: made.first, query: 'escrow' }))?.message).toBe('down');
    const items = [{ text: 'Escrow agreement', from: [{ layer: 'deal' as const, value: '' }] }];
    expect((await fresh.dispatch(AddDealItems, { dealId: made.first, items })).ok).toBe(true);
    const result = await SearchDeal.run(fresh, { dealId: made.first, query: 'escrow agreement' });
    expect(result.ok && result.value.hits.some((hit) => hit.kind === 'item')).toBe(true);
  });

  // the first search fails on the load's read and on the one retry; the second search's retry finds the service back
  it('reads the checklist again after a failed read, so a recovered service is searched', async () => {
    const made = await twoDeals();
    const real = make({ repo: made.repo }).store.services.ai.checklist;
    if (!real) throw new Error('the mock model service has no checklist');
    let calls = 0;
    const checklist = async (dealId: string) => {
      calls++;
      return calls <= 2 ? { ok: false as const, error: { kind: 'failed' as const, message: 'blip' } } : real(dealId);
    };
    const fresh = make({ repo: made.repo, ai: { checklist } }).store;
    await fresh.boot();
    const first = await SearchDeal.run(fresh, { dealId: made.first, query: 'finding' });
    expect(refusal(first)).toEqual({ kind: 'failed', message: 'blip' });
    const second = await SearchDeal.run(fresh, { dealId: made.first, query: 'finding' });
    expect(second.ok && second.value.total).toBe(FINDINGS);
    expect(calls).toBe(3);
  });

  it('refuses a deal the store lacks, and a deal that is not the person’s own', async () => {
    const made = await twoDeals();
    const unknown = await search(made, { query: 'finding' }, 'd_nothing');
    expect(refusal(unknown)).toMatchObject({ kind: 'notFound', message: 'Deal not found' });
    await made.store.dispatch(SetDealMember, { dealId: made.second, on: false }, { quiet: true });
    const notMine = await search(made, { query: 'finding' }, made.second);
    expect(refusal(notMine)).toMatchObject({ kind: 'notFound', message: 'This deal is not in your deals' });
  });
});

it('does not index an absence marker as a finding word', async () => {
  const made = make();
  const dealId = await emptyDeal(made);
  const added = await made.store.dispatch(CreateFinding, {
    dealId, workstream: 'Legal', title: 'Undated permit', body: ['Date unknown. [absent]'],
  });
  expect(added.ok).toBe(true);
  const words = await SearchDeal.run(made.store, { dealId, query: 'date unknown' });
  expect(words.ok && words.value.hits.map((hit) => hit.title)).toContain('Undated permit');
  const marker = await SearchDeal.run(made.store, { dealId, query: 'absent' });
  expect(marker.ok && marker.value.hits.map((hit) => hit.title)).not.toContain('Undated permit');
});
