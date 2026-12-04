// @vitest-environment node
import { expect, test } from 'vitest';
import { CreateQuestion } from '../../src/app/commands/questions';
import { openQuestionFor } from '../../src/app/qaView';
import { windowCatalog } from '../../src/app/windowCatalog';
import { resultValue } from '../../src/domain/result';
import { deal, make } from './conversationsKit';

test('the later rapid Q&A selection is visible before acknowledgment and on reopen', async () => {
  const { store, local, kv } = make();
  const reopened = make({ local, kv });
  try {
    const dealId = await deal(store);
    for (const text of ['First question', 'Second question']) {
      resultValue(await store.dispatch(CreateQuestion, { dealId, text }));
    }
    const [first, second] = Object.values(store.get().questions);
    const catalog = windowCatalog(store);
    const select = (questionId: string) => catalog.dispatch({
      name: 'PatchPreferences', input: { dealId, questionId },
    });
    const firstAck = select(first.id);
    expect(openQuestionFor(store.get(), dealId)).toBe(first.id);
    const secondAck = select(second.id);
    expect(openQuestionFor(store.get(), dealId)).toBe(second.id);
    expect((await secondAck).ok).toBe(true);
    expect((await firstAck).ok).toBe(true);
    await reopened.store.boot();
    await reopened.store.loadDeal(dealId);
    expect(openQuestionFor(reopened.store.get(), dealId)).toBe(second.id);
  } finally {
    await Promise.all([store.quiesce(), reopened.store.quiesce()]);
  }
});
