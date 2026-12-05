/** The deals a person has, and one deal by id or name, handed back as data (#1616). */
import { z } from 'zod';
import { byName } from '../../domain/order';
import { defineAction } from '../action';
import { dealTwinLabels } from '../state';
import { myDeals } from '../dealUi';
import { dealRows } from '../dealView';
import { dealField, pageField, paged, resolveDeal } from './reads';

export const ListDeals = defineAction({
  name: 'ListDeals',
  description: 'List the deals the person has, by name, a page at a time',
  confirms: false,
  input: z.object({ page: pageField }),
  async run(store, input) {
    const rows = myDeals(store.get()).sort((a, b) => byName(a.name, b.name) || a.id.localeCompare(b.id));
    return { ok: true, value: paged(rows, input.page) };
  },
});

export const GetDeal = defineAction({
  name: 'GetDeal',
  description: 'Read one deal by its id or its name',
  confirms: false,
  input: z.object({ deal: dealField }),
  async run(store, input) {
    return resolveDeal(store, input.deal);
  },
});

export const ListAvailableDeals = defineAction({
  name: 'ListAvailableDeals',
  description: 'List every shared deal, those not yet joined first, with whether it is yours and whether it is closed',
  confirms: false,
  input: z.object({
    page: pageField,
    text: z.string().optional().describe('Only deals with a word starting with this in the name or counterparty'),
  }),
  async run(store, input) {
    const state = store.get();
    const labelFor = dealTwinLabels(Object.values(state.deals));
    const rows = dealRows(state, 'add', input.text).map(({ deal, mine }) => (
      { ...deal, member: mine, closed: deal.group === 'closed', label: labelFor(deal) || deal.name }
    ));
    return { ok: true, value: paged(rows, input.page) };
  },
});
