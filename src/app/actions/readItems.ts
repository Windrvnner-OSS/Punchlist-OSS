/** A deal's checklist items, and one item by its id, handed back as data (#1616). */
import { z } from 'zod';
import { firmOf, orderItems } from '../../domain/checklist';
import { fail, notFound } from '../../domain/result';
import { defineAction } from '../action';
import { offeredItems } from '../commands/checklist';
import type { State } from '../state';
import { dealField, pageField, paged, readDeal } from './reads';

/** a deal's items in the order its checklist shows them */
const dealItems = (state: State, dealId: string) =>
  orderItems(Object.values(state.items).filter((item) => item.dealId === dealId), firmOf(state.firmList));

export const ListChecklistItems = defineAction({
  name: 'ListChecklistItems',
  description: "List a deal's checklist items in checklist order, a page at a time",
  confirms: false,
  input: z.object({ deal: dealField, page: pageField }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    return { ok: true, value: paged(dealItems(store.get(), deal.value.id), input.page) };
  },
});

export const GetChecklistItem = defineAction({
  name: 'GetChecklistItem',
  description: "Read one of a deal's checklist items by its id",
  confirms: false,
  input: z.object({ deal: dealField, item: z.string().min(1).describe("A checklist item's id") }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const found = dealItems(store.get(), deal.value.id).find((item) => item.id === input.item);
    return found ? { ok: true, value: found } : fail(notFound('Checklist item not found', input.item));
  },
});

export const ListOfferedItems = defineAction({
  name: 'ListOfferedItems',
  description: "List the firm's checklist items a deal does not have yet, a page at a time, ready to add",
  confirms: false,
  input: z.object({ deal: dealField, page: pageField }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    return { ok: true, value: paged(offeredItems(store.get(), deal.value.id), input.page) };
  },
});
