// @vitest-environment node
import { expect, test } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { Question } from '../../src/domain/model';
import { ok, resultValue } from '../../src/domain/result';
import { seedCatalogPortfolio, withCatalogHost } from '../desktop/dispatchCatalogFixture';
import { processTimeout } from '../desktop/hostLifecycleHarness';

const row = {
  id: 'insurance', text: 'Operating asset insurance', result: 'satisfied' as const, docs: [],
  sources: [{ docId: 'evidence', doc: 'Insurance Report.pdf', loc: 'p. 8' }],
};

async function setup(host: Parameters<Parameters<typeof withCatalogHost>[0]>[0], dealId: string) {
  const { store, backend } = host.active()!;
  const repo = backend.repo;
  const records = resultValue(await repo.list('question', dealId));
  resultValue(await repo.transaction({
    writes: records.filter(({ conflict }) => !conflict).map(({ id, rev, envelope }) => ({
      kind: 'question', id, expectedRev: rev, data: { ...Question.parse(envelope.data), linkedItem: { id: row.id } },
    })),
  }));
  await store.loadDeal(dealId, { gaps: false });
  const { questions, conflicts } = store.get();
  expect(Object.keys(questions)).toHaveLength(2376);
  expect(Object.keys(conflicts)).toHaveLength(101);
  store.services.ai.checklist = async () => ok([row]);
  return { store, repo, conflicts };
}

test('the window closes only picked settled questions, rejects stale and repeated picks, and undoes the close',
  async () => {
    let dealId: string;
    await withCatalogHost(async (host) => {
      const { store, repo, conflicts } = await setup(host, dealId);
      const catalog = createCatalogSession(store, { kind: 'desktop', window: true });
      const outside = createCatalogSession(store, { kind: 'outside' });
      const review = { name: 'ReviewCloseSettled', input: { dealId } };
      expect(await outside.dispatch(review)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
      const form = resultValue(await catalog.dispatch(review));
      if (form.kind !== 'closeSettledReview') throw new Error('Expected a Close Settled review receipt');
      const picks = Object.values(store.get().questions)
        .filter(({ id, status }) => !conflicts[id] && status === 'open').slice(0, 3).map(({ id }) => id);
      const submit = (questionIds: string[]) => catalog.dispatch({
        name: 'SubmitCloseSettled', input: { receipt: form.receipt, questionIds },
      });
      const before = resultValue(await repo.list('question', dealId));
      const journal = () => repo.list('op');
      const beforeOps = await journal();
      expect(await submit([picks[0], picks[0]])).toMatchObject({ ok: false });
      expect(await submit([picks[0], Object.keys(conflicts)[0]])).toMatchObject({ ok: false });
      store.services.ai.checklist = async () => ok([{ ...row, result: 'gap' }]);
      expect(await submit(picks.slice(0, 2))).toMatchObject({ ok: false, error: { closeBlocked: { count: 2 } } });
      expect(resultValue(await repo.list('question', dealId))).toEqual(before);
      expect(await journal()).toEqual(beforeOps);

      store.services.ai.checklist = async () => ok([row]);
      const selected = picks.slice(0, 2);
      const closed = resultValue(await submit(selected));
      if (closed.kind !== 'command') throw new Error('Expected a Close Settled operation');
      const after = resultValue(await repo.list('question', dealId));
      const revisions = new Map(before.map(({ id, rev }) => [id, rev]));
      expect(after.filter(({ id, rev }) => revisions.get(id) !== rev).map(({ id }) => id).sort())
        .toEqual(selected.sort());
      expect(selected.map((id) => store.get().questions[id].status)).toEqual(['closed', 'closed']);

      resultValue(await catalog.dispatch({ name: 'Undo', input: { opId: closed.opId } }));
      expect(picks.map((id) => store.get().questions[id].status)).toEqual(['open', 'open', 'open']);
      const undone = resultValue(await repo.list('question', dealId));
      const undoneOps = await journal();
      expect(await submit(selected)).toMatchObject({ ok: false });
      expect(resultValue(await repo.list('question', dealId))).toEqual(undone);
      expect(await journal()).toEqual(undoneOps);
    }, async (options) => { ({ dealId } = await seedCatalogPortfolio(options)); });
  }, processTimeout,
);
