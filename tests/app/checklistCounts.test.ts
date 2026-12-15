import { expect, it } from 'vitest';
import { AddDealItems } from '../../src/app/commands/checklist';
import { emptyDeal, make } from './dealKit';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';

it('groups the thousands in the notice after adding a large checklist', async () => {
  const made = make();
  const { store } = made;
  const dealId = await emptyDeal(made);
  await store.loadDeal(dealId, { gaps: false });
  const items = portfolioQuestions().slice(0, 2_000).map((text) => ({
    text,
    from: [{ layer: 'deal' as const, value: '' }],
  }));

  expect(await store.dispatch(AddDealItems, { dealId, items })).toMatchObject({ ok: true });
  expect(store.get().ui.toasts).toContainEqual(expect.objectContaining({ text: '2,000 items added' }));
});
