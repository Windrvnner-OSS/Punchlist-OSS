import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { AddDealItems } from '../../src/app/commands/checklist';
import { CreateQuestion, SetResponse } from '../../src/app/commands/questions';
import * as appState from '../../src/app/state';
import { itemId } from '../../src/domain/checklist';
import { actionData } from './hostedChecklistFixture';
import { recoveryApp, recoveryDeal } from './recoveryKit';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { preview } from './recordCatalogFixture';
import { gate } from '../fixtures/gate';
import { ok, resultValue } from '../../src/domain/result';
import type { ChecklistRow } from '../../src/ports';
import { seedCatalogPortfolio, withCatalogHost } from '../host/dispatchCatalogFixture';
import { waitForStep } from '../deadlines';

vi.setConfig(processDeadlines('testTimeout'));

test('a hosted receipt closes only selected settled questions and keeps Undo', async () => {
  let dealId = '';
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    await store.loadDeal(dealId, { gaps: false });
    expect(Object.keys(store.get().questions)).toHaveLength(2376);
    const conflicts = store.get().conflicts;
    expect(Object.keys(conflicts)).toHaveLength(101);
    const selected = Object.values(store.get().questions)
      .filter((q) => !conflicts[q.id] && q.status === 'open').slice(0, 2);
    const rows: ChecklistRow[] = selected.map((q) => ({
      id: q.id, text: q.text, result: 'satisfied', docs: [],
      sources: [{ docId: 'exhibit', doc: 'Exhibit.pdf', loc: 'p. 1' }],
    }));
    resultValue(await backend.repo.transaction({ writes: selected.map((q) => ({
      kind: 'question', id: q.id, expectedRev: q.rev, data: { ...q, linkedItem: { id: q.id } },
    })) }));
    await store.retryDeal(dealId);
    // retryDeal's own background reload of the deal's gaps, and the checklist it triggers, finish first
    await vi.waitFor(() => expect(store.get().gaps[dealId]).toBeDefined());
    await store.refreshChecklist(dealId);
    store.services.ai.checklist = async () => ok(rows);
    // The preview and approved write each refresh; another refresh can follow the write.
    const refreshedBeforeWrite: boolean[] = [];
    let closing: string[] = [];
    const original = store.refreshChecklist.bind(store);
    const refresh = vi.spyOn(store, 'refreshChecklist');
    refresh.mockImplementation((...args) => {
      refreshedBeforeWrite.push(closing.every((id) => store.get().questions[id].status !== 'closed'));
      return original(...args);
    });
    const catalog = createCatalogSession(store);
    const resolve = vi.spyOn(appState, 'settledQuestions');
    try {
      const data = actionData<{ items: { questionId: string }[] }>(await catalog.dispatch({
        name: 'PreviewCloseSettledQuestions', input: { dealId },
      }));
      expect(data.items.map(({ questionId }) => questionId)).toEqual(selected.map(({ id }) => id));
      expect(resolve).toHaveBeenCalledTimes(1);
    } finally {
      resolve.mockRestore();
    }
    const all = selected.map(({ id }) => id);
    for (const questionIds of [[all[0]], all]) {
      refresh.mockClear();
      refreshedBeforeWrite.length = 0;
      closing = [...questionIds];
      const before = store.get().questions;
      const request = { name: 'CloseSettledQuestions', input: { dealId, questionIds } };
      const resolveReceipt = vi.spyOn(appState, 'settledQuestions');
      let reviewed: Awaited<ReturnType<typeof preview>>;
      try {
        reviewed = await preview(catalog, request);
        expect(resolveReceipt).toHaveBeenCalledTimes(2);
      } finally {
        resolveReceipt.mockRestore();
      }
      expect(reviewed.affected.map(({ id }) => id)).toEqual(questionIds);
      expect(store.get().questions).toEqual(before);
      const result = resultValue(await catalog.confirm(reviewed.receipt, { kind: 'approve' }));
      if (result.kind !== 'command') throw new Error('Expected a close write');
      expect(refreshedBeforeWrite.filter(Boolean)).toHaveLength(2);
      const state = store.get();
      expect(Object.keys(before).filter((id) => before[id].status !== state.questions[id].status))
        .toEqual(questionIds);
      expect(state.conflicts).toEqual(conflicts);
      expect(await catalog.dispatch({ name: 'Undo', input: { opId: result.opId } })).toMatchObject({ ok: true });
      expect(questionIds.every((id) => store.get().questions[id].status === 'open')).toBe(true);
    }
    catalog.dispose();
    await refuseDeferredCloses(store, dealId, all, rows);
  }, async (options) => { ({ dealId } = await seedCatalogPortfolio(options)); });

});

async function refuseDeferredCloses(
  store: import('../../src/app/store').Store, dealId: string, questionIds: string[], rows: ChecklistRow[],
) {
  const request = { name: 'CloseSettledQuestions', input: { dealId, questionIds } };
  for (const retire of [false, true]) {
    const catalog = createCatalogSession(store);
    const entered = gate<void>();
    const release = gate<void>();
    store.services.ai.checklist = async () => {
      entered.resolve();
      await release.promise;
      return ok(retire ? rows : [rows[0], { ...rows[1], result: 'gap' }]);
    };
    const before = store.get().questions;
    const close = catalog.dispatch(request);
    try {
      await waitForStep(entered.promise, 'the close-settled checklist call to start', 25_000);
      if (retire) catalog.dispose();
      release.resolve();
      const error = retire ? { kind: 'notFound' } : { kind: 'rejected', closeBlocked: { kind: 'changed', count: 1 } };
      expect(await close).toMatchObject({ ok: false, error });
      expect(store.get().questions).toEqual(before);
    } finally {
      release.resolve();
      catalog.dispose();
    }
  }
}

test('the approved close uses the mark and refuses a changed item revision', async () => {
  const app = recoveryApp();
  const { store } = app;
  const dealId = await recoveryDeal(app);
  const text = 'Insurance is in place';
  const id = itemId(dealId, text);
  resultValue(await store.dispatch(AddDealItems, { dealId, items: [{ text, from: [{ layer: 'deal', value: '' }] }] }));
  const created = resultValue(await store.dispatch(CreateQuestion, {
    dealId, text: 'Confirm coverage', linkedItem: id,
  }));
  const questionId = created.created!.id;
  resultValue(await store.dispatch(SetResponse, { dealId, questionId, response: 'Confirmed' }));
  store.services.ai.checklist = async () => ok([{ id, text, result: 'gap', docs: [] }]);
  let inventory = [{ docId: 'policy', name: 'Policy.pdf', folder: '' }];
  store.services.docs.list = async () => ok(inventory);
  const session = createCatalogSession(store);
  const mark = async (fields: Record<string, unknown>) => resultValue(await session.dispatch({
    name: 'MarkItems', input: { dealId, itemId: id, ...fields },
  }));
  const read = async () => actionData<{ items: unknown[] }>(await session.dispatch({
    name: 'PreviewCloseSettledQuestions', input: { dealId },
  })).items;
  const request = { name: 'CloseSettledQuestions', input: { dealId, questionIds: [questionId] } };
  try {
    expect(await read()).toEqual([]);
    await mark({ status: 'not-resolved', reason: 'Exclusion applies' });
    expect(await read()).toEqual([]);
    for (const [source, where] of [
      [{ docId: 'policy' }, 'policy'],
      [{ docId: 'policy', page: 7 }, 'policy, p. 7'],
      [{ questionId }, `Response to ${questionId}`],
      [{ note: 'Confirmed on call' }, 'Confirmed on call'],
    ] as const) {
      await mark({ status: 'resolved', ...source });
      expect(await read()).toMatchObject([{ questionId, where }]);
    }
    const stale = await preview(session, request);
    await mark({ status: 'clear' });
    expect(await session.confirm(stale.receipt, { kind: 'approve' })).toMatchObject({ ok: false });
    await mark({ status: 'resolved', docId: 'policy' });
    const reviewed = await preview(session, request);
    inventory = [];
    expect(await read()).toMatchObject([{ questionId, where: 'policy' }]);
    const closed = resultValue(await session.confirm(reviewed.receipt, { kind: 'approve' }));
    if (closed.kind !== 'command') throw new Error('Expected a close operation');
    expect(store.get().questions[questionId].status).toBe('closed');
    resultValue(await session.dispatch({ name: 'Undo', input: { opId: closed.opId } }));
    expect(store.get().questions[questionId].status).toBe('open');
    expect(store.get().items[id].resolution).toEqual({
      status: 'resolved', source: { kind: 'document', docId: 'policy' },
    });
  } finally {
    session.dispose();
    await store.quiesce();
  }
});
