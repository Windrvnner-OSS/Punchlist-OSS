// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { SetResponse } from '../../src/app/commands/questions';
import { editResponseMerge, responseMergeView } from '../../src/app/drafting';
import { initializeKeptText } from '../../src/app/keptText';
import { windowCatalog } from '../../src/app/windowCatalog';
import type { State } from '../../src/app/state';
import { ok, resultValue } from '../../src/domain/result';
import { seedCatalogPortfolio, withCatalogHost } from '../desktop/dispatchCatalogFixture';
import { processTimeout } from '../desktop/hostLifecycleHarness';
import { gate } from '../fixtures/gate';
import { keepResponseLog } from './windowMergeFixture';

function records(state: State, ...omit: string[]) {
  const questions = Object.fromEntries(Object.entries(state.questions).filter(([id]) => !omit.includes(id)));
  return JSON.stringify([questions, state.findings, state.conflicts]);
}

test('portfolio Close Settled and response merge preserve unrelated records byte for byte', async () => {
  let dealId = '';
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    initializeKeptText(store.services.local);
    await store.loadDeal(dealId, { gaps: false });
    expect(Object.keys(store.get().questions)).toHaveLength(2376);
    expect(Object.keys(store.get().conflicts)).toHaveLength(101);
    const [selected, mergeTarget, other] = Object.values(store.get().questions)
      .filter((q) => !store.get().conflicts[q.id] && q.status === 'open');
    resultValue(await backend.repo.transaction({ writes: [{
      kind: 'question', id: selected.id, expectedRev: selected.rev,
      data: { ...selected, linkedItem: { id: selected.id } },
    }] }));
    await store.retryDeal(dealId);
    store.services.ai.checklist = async () => ok([{
      id: selected.id, text: selected.text, result: 'satisfied', docs: [],
      sources: [{ docId: 'exhibit', doc: 'Exhibit.pdf', loc: 'p. 1' }],
    }]);
    const catalog = windowCatalog(store);
    const beforeClose = records(store.get(), selected.id);
    const close = resultValue(await catalog.dispatch({
      name: 'CloseSettledQuestions', input: { dealId, questionIds: [selected.id] }, base: 'bulk',
    }));
    expect(close.kind).toBe('command');
    expect(store.get().questions[selected.id].status).toBe('closed');
    expect(records(store.get(), selected.id)).toBe(beforeClose);

    const questionId = mergeTarget.id;
    resultValue(await store.dispatch(SetResponse, { dealId, questionId, response: 'App text' }));
    const shown = await keepResponseLog(store, dealId, questionId);
    editResponseMerge(other.id, 'Other unsaved merge');
    const beforeMerge = records(store.get());
    const model = vi.fn(async () => ok({ text: 'Both versions' }));
    store.services.ai.merge = model;
    const merge = (again: boolean) => catalog.dispatch({
      name: 'SelectResponseMerge', input: { ...shown, again },
    });
    resultValue(await merge(false));
    await vi.waitFor(() => expect(responseMergeView(questionId).draft?.text).toBe('Both versions'));
    resultValue(await merge(false));
    expect(model).toHaveBeenCalledTimes(1);
    const reply = gate<ReturnType<typeof ok<{ text: string }>>>();
    model.mockImplementationOnce(() => reply.promise);
    resultValue(await merge(true));
    editResponseMerge(questionId, 'Newer typed text');
    reply.resolve(ok({ text: 'Late regeneration' }));
    await vi.waitFor(() => expect(responseMergeView(questionId).busy).toBe(false));
    expect(responseMergeView(questionId).draft?.text).toBe('Newer typed text');
    expect(responseMergeView(other.id).draft?.text).toBe('Other unsaved merge');
    expect(records(store.get())).toBe(beforeMerge);
  }, async (options) => { ({ dealId } = await seedCatalogPortfolio(options)); });
}, processTimeout);
