/** The deals a person has, and one deal by id or name, handed back as data (#1616). */
import { z } from 'zod';
import { defineAction } from '../action';
import { myDeals } from '../dealUi';
import { dealNameKey } from '../state';
import { pageField, paged, resolveDeal } from './reads';

export const ListDeals = defineAction({
  name: 'ListDeals',
  description: 'List the deals the person has, by name, a page at a time',
  confirms: false,
  input: z.object({ page: pageField }),
  async run(store, input) {
    const rows = myDeals(store.get()).sort(
      (a, b) => dealNameKey(a.name).localeCompare(dealNameKey(b.name)) || a.id.localeCompare(b.id),
    );
    return { ok: true, value: paged(rows, input.page, (deal) => deal.name) };
  },
});

export const GetDeal = defineAction({
  name: 'GetDeal',
  description: 'Read one deal by its id or its name',
  confirms: false,
  input: z.object({ deal: z.string().min(1).describe("A deal's id or its name") }),
  async run(store, input) {
    return resolveDeal(store, input.deal);
  },
});
