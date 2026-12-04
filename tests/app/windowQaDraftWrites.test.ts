// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { CreateQuestion } from '../../src/app/commands/questions';
import { openQuestionFor } from '../../src/app/qaView';
import { windowCatalog } from '../../src/app/windowCatalog';
import { fail, resultValue } from '../../src/domain/result';
import { deal, make } from './conversationsKit';

test('keeps the latest Q&A selection across a refused write, retry and immediate departure', async () => {
  const { store, local } = make();
  try {
    const dealId = await deal(store);
    const other = await deal(store, 'Other');
    for (const [owner, text] of [[dealId, 'First'], [dealId, 'Second'], [other, 'Other question']]) {
      resultValue(await store.dispatch(CreateQuestion, { dealId: owner, text }));
    }
    const [first, second, foreign] = Object.values(store.get().questions);
    const catalog = windowCatalog(store);
    const select = (owner: string, questionId: string | null) =>
      catalog.dispatch({ name: 'PatchPreferences', input: { dealId: owner, questionId } });
    const write = vi.spyOn(local, 'write');
    const initial = select(dealId, first.id);
    expect(openQuestionFor(store.get(), dealId)).toBe(first.id);
    expect((await initial).ok).toBe(true);
    expect((await select(other, foreign.id)).ok).toBe(true);
    write.mockClear();
    expect((await select(dealId, first.id)).ok).toBe(true);
    expect(write).not.toHaveBeenCalled();
    expect(await select(dealId, foreign.id)).toMatchObject({ ok: false });
    write.mockReturnValueOnce(fail({ kind: 'storageFull', message: 'Full' }));
    expect(await select(dealId, second.id)).toMatchObject({ ok: false });
    const intentId = store.get().ui.toasts.at(-1)?.action?.intentId;
    expect(intentId).toBeTruthy();
    expect((await select(dealId, first.id)).ok).toBe(true);
    await catalog.dispatch({ name: 'RunNotice', input: { intentId } });
    expect(openQuestionFor(store.get(), dealId)).toBe(first.id);
    const clear = select(dealId, null);
    expect(openQuestionFor(store.get(), dealId)).toBeNull();
    expect((await clear).ok).toBe(true);
    expect(store.get().prefs.qaOpen).toEqual({ [other]: foreign.id });
  } finally {
    await store.quiesce();
  }
});
