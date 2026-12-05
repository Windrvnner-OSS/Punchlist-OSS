// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { retireWindowCatalog, windowCatalog } from '../../src/app/windowCatalog';
import { gate } from '../fixtures/gate';
import { ok, resultValue } from '../../src/domain/result';
import type { ChecklistRow } from '../../src/ports';
import { seedCatalogPortfolio, withCatalogHost } from '../desktop/dispatchCatalogFixture';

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

});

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
