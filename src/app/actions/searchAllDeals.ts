/** A search of every deal the person has, a page of hits at a time, each hit naming its deal. */
import { z } from 'zod';
import { ok, failureText } from '../../domain/result';
import { defineAction } from '../action';
import { myDeals } from '../dealUi';
import { allHits, GROUP_PAGE, loadAllForSearch, type Hit, type HitKind } from '../search';
import type { Store } from '../store';
import { paged } from './reads';
import { foundHit, hitCounts, unreadFailure } from './searchDeal';

/** Search lists deals first, then findings, checklist items, questions and documents. */
const KIND_ORDER: HitKind[] = ['deal', 'finding', 'item', 'question', 'document'];

/** Hits grouped by kind in the catalog order, each kind keeping its own best-first order; none when it has no hits. */
const inCatalogOrder = (hits: Hit[]): Hit[] => (
  KIND_ORDER.flatMap((kind) => hits.filter((hit) => hit.kind === kind))
);

/** Each deal whose records could not be read, with why, so the hits of the others still show (#1739). */
function unreadDeals(store: Store) {
  return myDeals(store.get()).flatMap((deal) => {
    const failure = unreadFailure(store, deal.id);
    return failure ? [{ dealId: deal.id, deal: deal.name, kind: failure.kind, message: failureText(failure) }] : [];
  });
}

export const SearchAllDeals = defineAction({
  name: 'SearchAllDeals',
  description: "Search every deal's findings, checklist, Q&A and cited documents, a page of hits at a time "
    + '(with no words, the deals)',
  confirms: false,
  input: z.object({
    query: z.string().describe('Phrase from a word start. Spaces and punctuation count, but case and accents do not.'),
    page: z.number().int().min(1).optional().describe('Which page of hits, counted from 1; the first when left out'),
  }),
  async run(store, input) {
    await loadAllForSearch(store);
    const unread = unreadDeals(store);
    const hits = inCatalogOrder(allHits(store.get(), input.query));
    const { items, page, total } = paged(hits, input.page, GROUP_PAGE);
    const shown = items.map((hit) => ({
      dealId: hit.dealId,
      deal: store.get().deals[hit.dealId]?.name ?? '',
      ...foundHit(hit, store.get()),
    }));
    return ok({ total, counts: hitCounts(hits), page, pageSize: GROUP_PAGE, hits: shown, unread });
  },
});
