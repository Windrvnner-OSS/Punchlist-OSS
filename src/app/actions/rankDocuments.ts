/** The keyword ranking of one deal's documents, before chat batching, a page at a time, as data. */
import { z } from 'zod';
import { fail, ok, rejected } from '../../domain/result';
import { defineAction } from '../action';
import { settled } from '../settled';
import { dealField, pageField, paged, readDeal } from './reads';

export const RankDocuments = defineAction({
  name: 'RankDocuments',
  description: 'Page one deal’s keyword ranking before chat batching. Until the deal is indexed, search uses ' +
    'document names, paths, summaries, and keywords, so an empty page can miss document text matches.',
  confirms: false,
  input: z.object({ deal: dealField, query: z.string().describe('The search query'), page: pageField }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const rank = store.services.ai.rankDocuments?.bind(store.services.ai);
    if (!rank) return fail(rejected('The backend does not offer this'));
    const ranked = await settled(() => rank(deal.value.id, input.query));
    return ranked.ok ? ok(paged(ranked.value, input.page)) : ranked;
  },
});
