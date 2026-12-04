import { expect, it, vi } from 'vitest';
import { RankDocuments } from '../../src/app/actions/rankDocuments';
import { control } from '../../src/control';
import { fail, ok } from '../../src/domain/result';
import { emptyDeal, failDealLoads, make, refusal, twoDealsOfOneName } from './dealKit';

const row = { docId: 'credit', name: 'Credit.pdf', folder: 'Attachments', rank: 1 };

it('looks up a deal by id or exact name and sends the original query', async () => {
  const made = make();
  const dealId = await emptyDeal(made);
  const name = made.store.get().deals[dealId].name;
  const rank = vi.fn().mockResolvedValue(ok([row]));
  made.store.services.ai.rankDocuments = rank;
  const expected = ok({ items: [row], page: 1, pages: 1, total: 1 });
  expect(await RankDocuments.run(made.store, { deal: dealId, query: ' PPA  ' })).toEqual(expected);
  expect(await RankDocuments.run(made.store, { deal: name, query: ' PPA  ' })).toEqual(expected);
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
  const ambiguous = refusal(await read(name));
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

  const failed = fail({ kind: 'unreachable', message: 'Index unavailable' });
  made.store.services.ai.rankDocuments = async () => failed;
  expect(await read()).toEqual(failed);
  made.store.services.ai.rankDocuments = async () => {
    throw new Error('Ranking interrupted');
  };
  expect(refusal(await read())).toMatchObject({
    kind: 'failed',
    message: expect.stringContaining('Ranking interrupted'),
  });

  made.store.services.ai.rankDocuments = async () => ok([]);
  expect(await read('?!')).toEqual(ok({ items: [], page: 1, pages: 0, total: 0 }));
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
    ok(dealId === deal && words === query ? rows : []);
  const size = control.limits.searchPage;
  const pages = Math.ceil(total / size);
  const read = (page?: number) => RankDocuments.run(made.store, { deal, query, page });
  expect(await read()).toEqual(ok({ items: rows.slice(0, size), page: 1, pages, total }));
  const collected: typeof rows = [];
  for (let page = 1; page <= pages; page++) {
    const result = await read(page);
    expect(result).toEqual(ok({ items: rows.slice((page - 1) * size, page * size), page, pages, total }));
    if (result.ok) collected.push(...result.value.items);
  }
  expect(collected).toEqual(rows);
  expect(await read(pages + 1)).toEqual(ok({ items: [], page: pages + 1, pages, total }));
});
