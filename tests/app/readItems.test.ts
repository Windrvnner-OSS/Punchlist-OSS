// ListChecklistItems and GetChecklistItem: a deal's checklist, in the app's order, read by id (#1616).
import { describe, expect, it, vi } from 'vitest';
import { GetChecklistItem, ListChecklistItems } from '../../src/app/actions/readItems';
import { CATALOG } from '../fixtures/catalogEntries';
import { AddDealItems } from '../../src/app/commands/checklist';
import { CreateDeal } from '../../src/app/commands/deals';
import { ok } from '../../src/domain/result';
import { emptyDeal, largeDeal, make, refusal } from './dealKit';
import { processTimeout } from '../deadlines';

// Deal-scale work on a CI shard that shares the CPU has passed vitest's 5 s default (docs/development.md).
vi.setConfig({ testTimeout: processTimeout, hookTimeout: processTimeout });

const get = (made: ReturnType<typeof make>, deal: string, item: string) =>
  GetChecklistItem.run(made.store, GetChecklistItem.input.parse({ deal, item }));

/** `count` items that came from no firm list */
const wanted = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => ({
  text: `${prefix} item ${index}`,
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
  it("lists only the deal's 30 items across two pages", async () => {
    const { made, dealId, other } = await twoDeals();
    const items = Object.values(made.store.get().items);
    expect(items.some((item) => item.dealId === other)).toBe(true);
    const read = (page: number) =>
      ListChecklistItems.run(made.store, ListChecklistItems.input.parse({ deal: dealId, page }));
    const first = await read(1);
    const second = await read(2);
    const listed = [first, second].flatMap((result) => (result.ok ? result.value.items : []));
    expect(first.ok && first.value.items).toHaveLength(25);
    expect(listed).toHaveLength(30);
    expect(listed.every((item) => item.dealId === dealId)).toBe(true);
  });

  it('puts items of an earlier firm layer first, whatever order they were added in', async () => {
    const made = make();
    const dealId = await emptyDeal(made);
    await made.store.loadDeal(dealId);
    const layers = [['Plain', 'deal'], ['Sector', 'sector'], ['Broad', 'broad']] as const;
    for (const [text, layer] of layers) {
      const items = [{ text, from: [{ layer, value: '' }] }];
      expect((await made.store.dispatch(AddDealItems, { dealId, items })).ok).toBe(true);
    }
    const result = await ListChecklistItems.run(made.store, ListChecklistItems.input.parse({ deal: dealId }));
    const texts = result.ok ? result.value.items.map((item) => item.text) : [];
    expect(texts).toEqual(['Broad', 'Sector', 'Plain']);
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

describe('GetChecklistItem with a check on record', () => {
  it('returns how the item stands, why, and the sources that settled it', async () => {
    const sources = [{ docId: 'd1', name: 'Policy.pdf', loc: 'p. 2' }];
    const made = make({
      ai: {
        checklist: async (dealId: string) => ok(
          Object.values(made.store.get().items).filter((item) => item.dealId === dealId).map((item) => ({
            id: item.id, text: item.text, result: 'satisfied' as const, docs: [], why: 'The policy covers it', sources,
          })),
        ),
      },
    });
    const dealId = await emptyDeal(made);
    await made.store.loadDeal(dealId);
    await made.store.dispatch(AddDealItems, { dealId, items: wanted(1, 'Own') });
    const item = Object.values(made.store.get().items).find((candidate) => candidate.dealId === dealId)!;
    const result = await get(made, dealId, item.id);
    expect(result.ok && result.value).toMatchObject({
      id: item.id, result: 'satisfied', why: 'The policy covers it', sources,
    });
  });

  it('still returns the item when no check is available', async () => {
    const { made, dealId } = await twoDeals();
    const item = Object.values(made.store.get().items).find((candidate) => candidate.dealId === dealId)!;
    const result = await get(made, dealId, item.id);
    expect(result.ok && result.value.id).toBe(item.id);
  });
});
