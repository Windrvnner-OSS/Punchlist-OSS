/** A search of every deal the person has, a page of hits at a time, each hit naming its deal. */
import { z } from 'zod';
import { fail, ok } from '../../domain/result';
import { defineAction } from '../action';
import { myDeals } from '../dealUi';
import { allHits, fold, GROUP_PAGE, loadAllForSearch, type Hit } from '../search';
import type { Store } from '../store';
import { foundHit, unreadFailure } from './searchDeal';

/** Which deal each hit belongs to: found by searching each deal alone, since a hit's key is unique to its deal. */
function dealOfHits(store: Store, query: string): Map<string, string> {
  const owners = new Map<string, string>();
  const state = store.get();
  for (const deal of myDeals(state)) {
    for (const hit of allHits(state, query, deal.id)) owners.set(hit.key, deal.id);
  }
  return owners;
}

export const SearchAllDeals = defineAction({
  name: 'SearchAllDeals',
  description: "Search every deal's findings, checklist, Q&A and cited documents, a page of hits at a time",
  confirms: false,
  input: z.object({
    query: z.string().describe('The words to look for, whatever their case or accents'),
    page: z.number().int().min(1).optional().describe('Which page of hits, counted from 1; the first when left out'),
  }),
  async run(store, input) {
    await loadAllForSearch(store);
    for (const deal of myDeals(store.get())) {
      const unread = unreadFailure(store, deal.id);
      if (unread) return fail(unread);
    }
    const page = input.page ?? 1;
    // an empty query matches nothing here, as in SearchDeal (the window's search lists deals for it)
    const hits: Hit[] = fold(input.query) ? allHits(store.get(), input.query) : [];
    const owners = dealOfHits(store, input.query);
    const first = (page - 1) * GROUP_PAGE;
    const shown = hits.slice(first, first + GROUP_PAGE).map((hit) => {
      const dealId = hit.kind === 'deal' ? hit.key : owners.get(hit.key) ?? '';
      return { dealId, deal: store.get().deals[dealId]?.name ?? '', ...foundHit(hit) };
    });
    return ok({ total: hits.length, page, pageSize: GROUP_PAGE, hits: shown });
  },
});
