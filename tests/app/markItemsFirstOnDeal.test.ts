import { expect, it } from 'vitest';
import { AddDealItems } from '../../src/app/commands/checklist';
import { CreateQuestion, SetResponse } from '../../src/app/commands/questions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { itemId } from '../../src/domain/checklist';
import { resultValue } from '../../src/domain/result';
import { recoveryApp, recoveryDeal } from './recoveryKit';

it('#2 marking an item resolved by a response works as the first operation on a deal', async () => {
  const first = recoveryApp();
  const dealId = await recoveryDeal(first);
  const text = 'Insurance is in place';
  const id = itemId(dealId, text);
  const items = [{ text, from: [{ layer: 'deal' as const, value: '' }] }];
  resultValue(await first.store.dispatch(AddDealItems, { dealId, items }));
  const created = resultValue(await first.store.dispatch(CreateQuestion, { dealId, text: 'Policy?', linkedItem: id }));
  const questionId = created.created!.id;
  resultValue(await first.store.dispatch(SetResponse, { dealId, questionId, response: 'Attached.' }));
  await first.store.quiesce();

  // a new process on the same saved deal: the deal is not loaded until an operation needs it
  const later = recoveryApp(first.saved);
  await later.store.boot();
  const session = createCatalogSession(later.store);
  try {
    const input = { dealId, itemId: id, status: 'resolved', questionId };
    const marked = resultValue(await session.dispatch({ name: 'MarkItems', input }));
    expect(marked).toBeDefined();
  } finally {
    session.dispose();
    await later.store.quiesce();
  }
});
