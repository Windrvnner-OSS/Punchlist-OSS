import { expect, it } from 'vitest';
import { AddDealItems } from '../../src/app/commands/checklist';
import { emptyDeal, make } from './dealKit';

it('groups the thousands in the notice after adding a large checklist', async () => {
  const made = make();
  const { store } = made;
  const dealId = await emptyDeal(made);
  await store.loadDeal(dealId, { gaps: false });
  const items = Array.from({ length: 1_000 }, (_, index) => ({
    text: `Check the permit for site ${index + 1}`,
    from: [{ layer: 'deal' as const, value: '' }],
  }));

  expect(await store.dispatch(AddDealItems, { dealId, items })).toMatchObject({ ok: true });
  expect(store.get().ui.toasts).toContainEqual(expect.objectContaining({ text: '1,000 items added' }));
});
