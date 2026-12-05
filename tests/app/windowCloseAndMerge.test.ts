// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { retireWindowCatalog, windowCatalog } from '../../src/app/windowCatalog';
import { ok, resultValue } from '../../src/domain/result';
import type { ChecklistRow } from '../../src/ports';
import { seedCatalogPortfolio, withCatalogHost } from '../desktop/dispatchCatalogFixture';
import { processTimeout } from '../desktop/hostLifecycleHarness';
import { gate } from '../fixtures/gate';
import { keepResponseLog } from './windowMergeFixture';

test('closes only selected settled questions with one prewrite refresh and Undo', async () => {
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
    // the close's own refresh runs before its write; one after the write is the background reload (refreshGaps)
    const refreshedBeforeWrite: boolean[] = [];
    let closing: string[] = [];
    const original = store.refreshChecklist.bind(store);
    const refresh = vi.spyOn(store, 'refreshChecklist');
    refresh.mockImplementation((...args) => {
      refreshedBeforeWrite.push(closing.every((id) => store.get().questions[id].status !== 'closed'));
      return original(...args);
    });
    const catalog = windowCatalog(store);
    const all = selected.map(({ id }) => id);
    for (const [questionIds, base, suffix] of [
      [[all[0]], undefined, all[0]], [[all[0]], 'bulk', dealId], [all, 'bulk', dealId],
    ] as const) {
      refresh.mockClear();
      refreshedBeforeWrite.length = 0;
      closing = [...questionIds];
      const before = store.get().questions;
      const request = {
        name: 'CloseSettledQuestions' as const, input: { dealId, questionIds: [...questionIds] },
        ...(base ? { base } : {}),
      };
      const result = resultValue(await catalog.dispatch(request));
      if (result.kind !== 'command') throw new Error('Expected a close write');
      expect(refreshedBeforeWrite.filter(Boolean)).toHaveLength(1);
      const state = store.get();
      expect(state.ops[result.opId]?.idempotencyKey).toBe('close-settled-' + suffix);
      expect(Object.keys(before).filter((id) => before[id].status !== state.questions[id].status))
        .toEqual(questionIds);
      expect(state.conflicts).toEqual(conflicts);
      expect(await store.undo(result.opId)).toMatchObject({ ok: true });
      expect(questionIds.every((id) => store.get().questions[id].status === 'open')).toBe(true);
    }
    await refuseDeferredCloses(store, dealId, all, rows);
  }, async (options) => { ({ dealId } = await seedCatalogPortfolio(options)); });
}, processTimeout);

async function refuseDeferredCloses(
  store: import('../../src/app/store').Store, dealId: string, questionIds: string[], rows: ChecklistRow[],
) {
  const catalog = windowCatalog(store);
  const request = { name: 'CloseSettledQuestions' as const, input: { dealId, questionIds }, base: 'bulk' as const };
  for (const retire of [false, true]) {
    const entered = gate<void>();
    const release = gate<void>();
    store.services.ai.checklist = async () => {
      entered.resolve();
      await release.promise;
      return ok(retire ? rows : [rows[0], { ...rows[1], result: 'gap' }]);
    };
    const before = store.get().questions;
    const close = catalog.dispatch(request);
    await entered.promise;
    if (retire) retireWindowCatalog(store);
    release.resolve();
    expect(resultValue(await close)).toMatchObject({
      kind: 'closeSettledRefused', outcome: retire ? { kind: 'failed' } : { kind: 'changed', count: 1 },
    });
    expect(store.get().questions).toEqual(before);
  }
}

test('starts one merge for the shown log version and drops a reply from a retired session', async () => {
  const { CreateQuestion, SetResponse } = await import('../../src/app/commands/questions');
  const { initializeKeptText } = await import('../../src/app/keptText');
  const { responseMergeView, watchResponseMerges } = await import('../../src/app/drafting');
  const { deal, make } = await import('./conversationsKit');
  const reply = gate<ReturnType<typeof mergeReply>>();
  const merge = vi.fn(() => reply.promise);
  const { store, local } = make({ ai: { merge } });
  initializeKeptText(local);
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'What was signed?' }));
    const [questionId] = Object.keys(store.get().questions);
    resultValue(await store.dispatch(SetResponse, { dealId, questionId, response: 'App text' }));
    const shown = await keepResponseLog(store, dealId, questionId);
    const catalog = windowCatalog(store);
    const input = { ...shown, again: false };
    expect(await catalog.dispatch({ name: 'SelectResponseMerge', input: { ...input, rev: shown.rev - 1 } }))
      .toMatchObject({ ok: false });
    expect(merge).not.toHaveBeenCalled();
    for (const context of [{ kind: 'desktop' }, { kind: 'outside' }] as const) {
      expect(await createCatalogSession(store, context).dispatch({ name: 'SelectResponseMerge', input }))
        .toMatchObject({ ok: false, error: { kind: 'notFound' } });
    }
    const settled = vi.fn();
    const stop = watchResponseMerges(settled);
    try {
      const select = () => catalog.dispatch({ name: 'SelectResponseMerge', input });
      expect(resultValue(await select())).toEqual({ kind: 'responseMerge', outcome: 'started' });
      expect(resultValue(await select())).toEqual({
        kind: 'responseMerge', outcome: 'reuse', text: undefined, busy: true,
      });
      expect(await catalog.dispatch({ name: 'SelectResponseMerge', input: { ...input, again: true } }))
        .toMatchObject({ ok: false });
      expect(merge).toHaveBeenCalledExactlyOnceWith({
        dealId, question: 'What was signed?', app: 'App text', log: 'Log text',
      });
      retireWindowCatalog(store);
      reply.resolve(mergeReply());
      await vi.waitFor(() => expect(responseMergeView(questionId).busy).toBe(false));
      expect(responseMergeView(questionId).draft).toBeUndefined();
    } finally {
      stop();
    }
  } finally {
    reply.resolve(mergeReply());
    await store.quiesce();
  }
});

const mergeReply = () => ok({ text: 'Merged text' });
