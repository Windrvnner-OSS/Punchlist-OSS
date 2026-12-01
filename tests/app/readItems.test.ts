// ListChecklistItems and GetChecklistItem: a deal's checklist, in the app's order, read by id (#1616).
import { describe, expect, it } from 'vitest';
import { GetChecklistItem, ListChecklistItems } from '../../src/app/actions/readItems';
import { CATALOG } from '../../src/app/catalog';
import { AddDealItems } from '../../src/app/commands/checklist';
import { CreateDeal } from '../../src/app/commands/deals';
import { firmOf, orderItems } from '../../src/domain/checklist';
import { largeDeal, make, refusal } from './dealKit';

const get = (made: ReturnType<typeof make>, deal: string, item: string) =>
  GetChecklistItem.run(made.store, GetChecklistItem.input.parse({ deal, item }));

/** `count` items under two sections, written in an order other than the checklist's */
const wanted = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => ({
  text: `${prefix} item ${index}`,
  section: index % 2 === 0 ? 'Zeta' : 'Alpha',
  from: [{ layer: 'deal' as const, value: '' }],
}));

/** a large deal with 30 items and a second deal with 3 */
async function twoDeals() {
  const made = make();
  const dealId = await largeDeal(made);
  const before = new Set(Object.keys(made.store.get().deals));
  await made.store.dispatch(CreateDeal, { name: 'Other', folders: [] });
  const other = Object.values(made.store.get().deals).find((deal) => !before.has(deal.id))!.id;
  await made.store.loadDeal(other);
  expect((await made.store.dispatch(AddDealItems, { dealId, items: wanted(30, 'Own') })).ok).toBe(true);
  expect((await made.store.dispatch(AddDealItems, { dealId: other, items: wanted(3, 'Foreign') })).ok).toBe(true);
  return { made, dealId, other };
}

describe('the checklist item read actions', () => {
  it('are in the catalog and refuse empty inputs in their schemas', () => {
    const names = CATALOG.map((entry) => entry.name);
    expect(names).toContain('ListChecklistItems');
    expect(names).toContain('GetChecklistItem');
    expect(GetChecklistItem.input.safeParse({ deal: 'd', item: '' }).success).toBe(false);
    expect(ListChecklistItems.input.safeParse({ deal: 'd', page: 0 }).success).toBe(false);
  });
});

describe('ListChecklistItems', () => {
  it("lists only the deal's items, in the order the checklist shows", async () => {
    const { made, dealId, other } = await twoDeals();
    const state = made.store.get();
    const items = Object.values(state.items);
    const own = items.filter((item) => item.dealId === dealId);
    expect(own.length).toBeGreaterThan(0);
    expect(items.some((item) => item.dealId === other)).toBe(true);
    const expected = orderItems(own, firmOf(state.firmList)).map((item) => item.id);
    const read = (page: number) =>
      ListChecklistItems.run(made.store, ListChecklistItems.input.parse({ deal: dealId, page }));
    const first = await read(1);
    const second = await read(2);
    const ids = [first, second].flatMap((result) => (result.ok ? result.value.items.map((item) => item.id) : []));
    expect(expected).toHaveLength(30);
    expect(ids).toEqual(expected);
  });
});

describe('GetChecklistItem', () => {
  it('reads an item by its id', async () => {
    const { made, dealId } = await twoDeals();
    const target = Object.values(made.store.get().items).find((item) => item.dealId === dealId)!;
    const result = await get(made, dealId, target.id);
    expect(result.ok && result.value.id).toBe(target.id);
  });

  it('does not find an item of another deal or an unknown id', async () => {
    const { made, dealId, other } = await twoDeals();
    const foreign = Object.values(made.store.get().items).find((item) => item.dealId === other)!;
    expect(refusal(await get(made, dealId, foreign.id))?.kind).toBe('notFound');
    expect(refusal(await get(made, dealId, 'i_missing'))?.kind).toBe('notFound');
  });
});
