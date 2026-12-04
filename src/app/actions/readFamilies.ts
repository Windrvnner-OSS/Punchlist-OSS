import { z } from 'zod';
import { fail, ok, rejected } from '../../domain/result';
import { defineAction } from '../action';
import { settled } from '../settled';
import { dealField, pageField, paged, readDeal } from './reads';

export const ListFamilies = defineAction({
  name: 'ListFamilies',
  description: "List a deal's draft families, their clues and any links that need review, a page at a time",
  confirms: false,
  input: z.object({ deal: dealField, page: pageField }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const docs = store.services.docs;
    if (!docs.families) return fail(rejected('The backend does not offer this'));
    const listed = await docs.families(deal.value.id);
    if (!listed.ok) return listed;
    const { items: families, ...page } = paged(listed.value.families, input.page);
    const live = families.flatMap(({ drafts }) => drafts.filter(({ gone }) => !gone).map(({ docId }) => docId));
    const queue = docs.queueFamilyDescriptions?.bind(docs);
    if (queue && live.length) void settled(() => queue(deal.value.id, live));
    return ok({ ...page, families, problems: listed.value.problems });
  },
});
