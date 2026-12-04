// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { windowCatalog } from '../../src/app/windowCatalog';
import { ok, resultValue } from '../../src/domain/result';
import type { ChecklistRow } from '../../src/ports';
import { seedCatalogPortfolio, withCatalogHost } from '../desktop/dispatchCatalogFixture';
import { processTimeout } from '../desktop/hostLifecycleHarness';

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
    store.services.ai.checklist = async () => ok(rows);
    const refresh = vi.spyOn(store, 'refreshChecklist');
    const catalog = windowCatalog(store);
    const all = selected.map(({ id }) => id);
    for (const [questionIds, base, suffix] of [
      [[all[0]], undefined, all[0]], [[all[0]], 'bulk', dealId], [all, 'bulk', dealId],
    ] as const) {
      refresh.mockClear();
      const before = store.get().questions;
      const request = {
        name: 'CloseSettledQuestions' as const, input: { dealId, questionIds: [...questionIds] },
        ...(base ? { base } : {}),
      };
      const result = resultValue(await catalog.dispatch(request));
      if (result.kind !== 'command') throw new Error('Expected a close write');
      expect(refresh).toHaveBeenCalledTimes(1);
      const state = store.get();
      expect(state.ops[result.opId]?.idempotencyKey).toBe('close-settled-' + suffix);
      expect(Object.keys(before).filter((id) => before[id].status !== state.questions[id].status))
        .toEqual(questionIds);
      expect(state.conflicts).toEqual(conflicts);
      expect(await store.undo(result.opId)).toMatchObject({ ok: true });
      expect(questionIds.every((id) => store.get().questions[id].status === 'open')).toBe(true);
    }
  }, async (options) => { ({ dealId } = await seedCatalogPortfolio(options)); });
}, processTimeout);
