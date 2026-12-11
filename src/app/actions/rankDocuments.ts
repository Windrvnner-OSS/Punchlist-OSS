/** The search ranking of one deal's documents, before chat batching, a page at a time, as data. */
import { z } from 'zod';
import { fail, ok, rejected } from '../../domain/result';
import { defineAction } from '../action';
import { settled } from '../settled';
import { dealField, pageField, paged, readDeal } from './reads';

export const RankDocuments = defineAction({
  name: 'RankDocuments',
  description: 'Page one deal’s document ranking before chat batching. Meaning search reports requested-model ' +
    'indexing progress and unranked documents for the serving model, or when no model is serving. ' +
    'When meaning search is off or the model is missing, documents are ranked by keyword.',
  confirms: false,
  input: z.object({ deal: dealField, query: z.string().describe('The search query'), page: pageField }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const rank = store.services.ai.rankDocuments?.bind(store.services.ai);
    if (!rank) return fail(rejected('The backend does not offer this'));
    const ranked = await settled(() => rank(deal.value.id, input.query));
    if (!ranked.ok) return ranked;
    return ok({ ...paged(ranked.value.items, input.page), meaningIndex: ranked.value.meaningIndex });
  },
});
