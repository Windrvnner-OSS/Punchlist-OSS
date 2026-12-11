import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expect, test, vi } from 'vitest';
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
    const all = selected.map(({ id }) => id);
    for (const questionIds of [[all[0]], all]) {
      refresh.mockClear();
      refreshedBeforeWrite.length = 0;
      closing = [...questionIds];
      const before = store.get().questions;
      const request = { name: 'CloseSettledQuestions', input: { dealId, questionIds } };
      const reviewed = await preview(catalog, request);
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
