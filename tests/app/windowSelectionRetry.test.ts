// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { CreateQuestion } from '../../src/app/commands/questions';
import { openQuestionFor } from '../../src/app/qaView';
import { windowCatalog } from '../../src/app/windowCatalog';
import { fail, resultValue } from '../../src/domain/result';
import { deal, make } from './conversationsKit';

test('retrying a refused Q&A selection cannot displace a third question selected afterward', async () => {
  const { store, local } = make();
  try {
    const dealId = await deal(store);
    for (const text of ['First question', 'Refused question', 'Later question']) {
      resultValue(await store.dispatch(CreateQuestion, { dealId, text }));
    }
    const [first, refused, later] = Object.values(store.get().questions);
    const catalog = windowCatalog(store);
    const select = (questionId: string) => catalog.dispatch({
      name: 'PatchPreferences', input: { dealId, questionId },
    });
    resultValue(await select(first.id));
    vi.spyOn(local, 'write').mockReturnValueOnce(fail({ kind: 'storageFull', message: 'Disk full' }));
    expect(await select(refused.id)).toMatchObject({ ok: false });
    expect(openQuestionFor(store.get(), dealId)).toBe(first.id);
    const intentId = store.get().ui.toasts.at(-1)?.action?.intentId;
    expect(intentId).toBeTruthy();

    resultValue(await select(later.id));
    await catalog.dispatch({ name: 'RunNotice', input: { intentId } });
    expect(openQuestionFor(store.get(), dealId)).toBe(later.id);
  } finally {
    await store.quiesce();
  }
});
