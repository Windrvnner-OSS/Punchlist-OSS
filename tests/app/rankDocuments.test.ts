import { expect, it, vi } from 'vitest';
import { mockAi } from '../adapters/mocks';
import { RankDocuments } from '../../src/app/actions/rankDocuments';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { control } from '../../src/control';
import { fail, ok } from '../../src/domain/result';
import { emptyDeal, failDealLoads, make, refusal, twoDealsOfOneName } from './dealKit';

const meaningIndex = { serving: 'small' as const, indexed: 101, total: 1101, unembedded: 1001 };
const row = { docId: 'credit', name: 'Credit.pdf', folder: 'Attachments', rank: 1 };

it('takes an ID directly or a name through the catalog and sends the original query', async () => {
  const made = make();
  const dealId = await emptyDeal(made);
  const name = made.store.get().deals[dealId].name;
  const rank = vi.fn().mockResolvedValue(ok({ items: [row], meaningIndex: null }));
  made.store.services.ai.rankDocuments = rank;
  const expected = { items: [row], page: 1, pages: 1, total: 1, meaningIndex: null };
  expect(await RankDocuments.run(made.store, { deal: dealId, query: ' PPA  ' })).toEqual(ok(expected));
  const catalog = createCatalogSession(made.store);
  const hosted = await catalog.dispatch({ name: 'RankDocuments', input: { deal: name, query: ' PPA  ' } });
  expect(hosted).toEqual(ok({ kind: 'action', data: expected }));
  expect(rank.mock.calls).toEqual([[dealId, ' PPA  '], [dealId, ' PPA  ']]);
});

it('requires a query and accepts only positive integer pages', () => {
  expect(RankDocuments.input.safeParse({ deal: 'Proseware' }).success).toBe(false);
  for (const page of [0, 1.5]) {
    expect(RankDocuments.input.safeParse({ deal: 'Proseware', query: 'q', page }).success).toBe(false);
  }
  expect(RankDocuments.input.safeParse({ deal: 'Proseware', query: '' }).success).toBe(true);
});

it('refuses an ambiguous or missing deal and a failed load before ranking', async () => {
  const made = make();
  const { dealIds, name } = await twoDealsOfOneName(made);
  const rank = vi.fn();
  made.store.services.ai.rankDocuments = rank;
  const read = (deal: string) => RankDocuments.run(made.store, { deal, query: 'q' });
  const catalog = createCatalogSession(made.store);
  const ambiguous = refusal(await catalog.dispatch({ name: 'RankDocuments', input: { deal: name, query: 'q' } }));
  expect(ambiguous?.kind).toBe('rejected');
  for (const dealId of dealIds) expect(ambiguous?.message).toContain(dealId);
  expect(refusal(await read('unknown'))?.kind).toBe('notFound');
  failDealLoads(made);
  expect(refusal(await read(dealIds[0]))?.kind).toBe('unreachable');
  expect(rank).not.toHaveBeenCalled();
});

it('preserves unsupported and failed reads', async () => {
  const made = make();
  const deal = await emptyDeal(made);
  const read = (query = 'credit') => RankDocuments.run(made.store, { deal, query });
  made.store.services.ai.rankDocuments = undefined;
  expect(refusal(await read())).toEqual({ kind: 'rejected', message: 'The backend does not offer this' });

  const failed = fail({ kind: 'failed', message: 'Index unavailable', meaningIndex });
  made.store.services.ai.rankDocuments = async () => failed;
  const catalog = createCatalogSession(made.store);
  expect(await catalog.dispatch({ name: 'RankDocuments', input: { deal, query: 'credit' } })).toEqual(failed);
  made.store.services.ai.rankDocuments = async () => {
    throw new Error('Ranking interrupted');
  };
  expect(refusal(await read())).toMatchObject({
    kind: 'failed',
    message: expect.stringContaining('Ranking interrupted'),
  });

  made.store.services.ai.rankDocuments = async () => ok({ items: [], meaningIndex: null });
  expect(await read('?!')).toEqual(ok({ items: [], page: 1, pages: 0, total: 0, meaningIndex: null }));
});

it('pages all 1,101 ranked documents with global positions', async () => {
  const made = make();
  const deal = await emptyDeal(made);
  const total = 1101;
  const rows = Array.from({ length: total }, (_, index) => ({
    ...row,
    docId: String(total - index),
    rank: index + 1,
  }));
  const query = 'credit';
  made.store.services.ai.rankDocuments = async (dealId, words) =>
    ok({ items: dealId === deal && words === query ? rows : [], meaningIndex });
  const size = control.limits.searchPage;
  const pages = Math.ceil(total / size);
  const catalog = createCatalogSession(made.store);
  expect(catalog.describe().find(({ name }) => name === 'RankDocuments')?.description).toContain('meaning');
  const read = (page?: number) => catalog.dispatch({ name: 'RankDocuments', input: { deal, query, page } });
  const data = (items: typeof rows, page: number) =>
    ok({ kind: 'action', data: { items, page, pages, total, meaningIndex } });
  expect(await read()).toEqual(data(rows.slice(0, size), 1));
  for (let page = 1; page <= pages; page++) {
    const result = await read(page);
    expect(result).toEqual(data(rows.slice((page - 1) * size, page * size), page));
  }
  expect(await read(pages + 1)).toEqual(data([], pages + 1));
});

it('dispatches the stand-in through the catalog', async () => {
  const made = make();
  const deal = await emptyDeal(made);
  const catalog = createCatalogSession(made.store);
  await made.store.services.docs.attach(deal, { name: 'Closing.pdf', bytes: new Uint8Array([2]) });
  await made.store.services.docs.attach(deal, { name: 'Credit.pdf', bytes: new Uint8Array([1]) });
  const result = await catalog.dispatch({ name: 'RankDocuments', input: { deal, query: 'credit' } });
  expect(result).toMatchObject({
    ok: true, value: { data: {
      items: [{ name: 'Credit.pdf', rank: 1 }],
      meaningIndex: null,
    } },
  });
});


it('keeps a blank query empty in the stand-in', async () => {
  const made = make();
  const deal = await emptyDeal(made);
  await made.store.services.docs.attach(deal, { name: 'Credit.pdf', bytes: new Uint8Array([1]) });
  const result = await RankDocuments.run(made.store, { deal, query: '  ' });
  expect(result).toEqual(ok({
    items: [], page: 1, pages: 0, total: 0,
    meaningIndex: null,
  }));
});

it('ranks mock documents by distinct lexical words, not substrings or filler', async () => {
  const files = [
    ['Lease_Lease_Lease.pdf', 'Legal'],
    ['Sublease.pdf', 'Diligence'],
    ['The.pdf', 'Closing'],
    ['Consents for leases.pdf', 'Approvals'],
  ];
  vi.stubGlobal('__places', Object.fromEntries(files.map(([name, folder]) => [name, [{ name, folder }]])));
  try {
    const result = await mockAi({ latency: [0, 0] }).rankDocuments!('deal-1', 'the lease lease consent');
    expect(result.ok && result.value.meaningIndex).toBe(null);
    expect(result.ok && result.value.items.map(({ name, rank }) => [name, rank])).toEqual([
      ['Consents for leases.pdf', 1], ['Lease_Lease_Lease.pdf', 2],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
