// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { RecordQaLogExport } from '../../src/app/commands/qaLogs';
import { SetResponse } from '../../src/app/commands/questions';
import { editResponseMerge, responseMergeView } from '../../src/app/drafting';
import { qaLogVersion } from '../../src/app/qaLogVersion';
import { initializeKeptText } from '../../src/app/keptText';
import { windowCatalog } from '../../src/app/windowCatalog';
import type { State } from '../../src/app/state';
import type { Store } from '../../src/app/store';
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
    store.ui({ dialog: { kind: 'closeSettled', dealId } });
    const review = resultValue(await catalog.dispatch({ name: 'ReviewCloseSettled', input: { dealId } }));
    if (review.kind !== 'closeSettledReview') throw new Error('Expected a Close Settled review');
    const close = resultValue(await catalog.dispatch({
      name: 'SubmitCloseSettled', input: { receipt: review.receipt, questionIds: [selected.id] },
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
    expect(resultValue(await merge(false))).toEqual({
      kind: 'responseMerge', outcome: 'reuse', text: 'Both versions', busy: false,
    });
    expect(model).toHaveBeenCalledTimes(1);
    const reply = gate<ReturnType<typeof ok<{ text: string }>>>();
    model.mockImplementationOnce(() => reply.promise);
    expect(resultValue(await merge(true))).toEqual({ kind: 'responseMerge', outcome: 'started' });
    expect(model).toHaveBeenCalledTimes(2);
    editResponseMerge(questionId, 'Newer typed text');
    reply.resolve(ok({ text: 'Late regeneration' }));
    await vi.waitFor(() => expect(responseMergeView(questionId).busy).toBe(false));
    expect(responseMergeView(questionId).draft?.text).toBe('Newer typed text');
    expect(responseMergeView(other.id).draft?.text).toBe('Other unsaved merge');
    expect(records(store.get())).toBe(beforeMerge);

    await expectReuseWithFieldConflict(store, shown);
    expect(model).toHaveBeenCalledTimes(2);
  }, async (options) => { ({ dealId } = await seedCatalogPortfolio(options)); });
}, processTimeout);

async function expectReuseWithFieldConflict(store: Store, shown: Awaited<ReturnType<typeof keepResponseLog>>) {
  const { dealId, questionId } = shown;
  const last = store.get().deals[dealId].qaLogs[0].last!;
  const at = '2026-11-21T11:00:00.000Z';
  resultValue(await store.dispatch(RecordQaLogExport, {
    dealId, name: 'QA', last: { ...last, at, kept: { [questionId]: { priority: 'High' } } },
  }));
  const seen = qaLogVersion(store.get().deals[dealId].qaLogs[0].last) ?? null;
  expect(resultValue(await windowCatalog(store).dispatch({
    name: 'SelectResponseMerge', input: { ...shown, seen, again: false },
  }))).toEqual({ kind: 'responseMerge', outcome: 'reuse', text: 'Newer typed text', busy: false });
}
