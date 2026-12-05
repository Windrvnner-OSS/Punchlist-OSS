// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { createCatalogSession, dispatchCatalog } from '../../src/app/dispatchCatalog';
import { Operation } from '../../src/domain/model';
import { ok, resultValue } from '../../src/domain/result';
import { seedCatalogPortfolio, withCatalogHost } from '../desktop/dispatchCatalogFixture';
import { deferred, processTimeout } from '../desktop/hostLifecycleHarness';

test('a portfolio reserves 120 distinct draft targets independently and releases every key', async () => {
  let input: Awaited<ReturnType<typeof seedCatalogPortfolio>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const { dealId } = input;
    await store.loadDeal(dealId);
    const { questions, conflicts } = store.get();
    expect(Object.keys(questions)).toHaveLength(2376);
    expect(Object.keys(conflicts)).toHaveLength(101);
    const targets = Object.keys(questions).filter((id) => !conflicts[id]).slice(-120);
    const release = deferred<void>();
    const entered = deferred<void>();
    const drafting = new Set<string>();
    store.services.ai.draft = async ({ questionId }) => {
      drafting.add(questionId);
      if (drafting.size === targets.length) entered.resolve();
      await release.promise;
      return ok({ status: 'none', text: '', sources: [] });
    };
    const request = (name: string, questionId: string) => host.accept(({ store }) =>
      dispatchCatalog(store, { name, input: { dealId, questionId } }, { kind: 'desktop' }));
    const first = Promise.all(targets.map((id) => request('RequestDraft', id)));
    const duplicates = targets.filter((_, index) => index % 10 === 0)
      .map((id) => request('RequestQuestionDraft', id));
    try {
      for (const result of await first) resultValue(result);
      for (const result of await Promise.all(duplicates)) {
        expect(result).toMatchObject({ ok: false, error: { kind: 'rejected', reason: 'busy' } });
      }
      await entered.promise;
      expect(drafting).toEqual(new Set(targets));
    } finally {
      release.resolve();
      await Promise.allSettled([first, ...duplicates]);
      await store.quiesce();
    }
    const retried = await Promise.all(targets.map((id) => request('RequestQuestionDraft', id)));
    for (const [index, result] of retried.entries()) {
      expect(resultValue(result)).toMatchObject({ data: { questionId: targets[index], outcome: 'noAnswer' } });
    }
  }, async (options) => { input = await seedCatalogPortfolio(options); });
}, processTimeout);

test.each(['window', 'outside'] as const)(
  '%s can settle one cold portfolio interruption with its original ID',
  async (winner) => {
    let input!: Awaited<ReturnType<typeof seedCatalogPortfolio>>;
    await withCatalogHost(async (host) => {
      const { store, backend } = host.active()!;
      const { dealId, questionId } = input;
      const repo = backend.repo;
      const row = resultValue(await repo.get('question', questionId))!;
      const opId = store.services.ids.next('op');
      const operation = Operation.parse({
        id: opId, dealId, command: 'EditQuestionField', state: 'interrupted',
        input: { dealId, questionId, field: 'text', value: 'Recovered portfolio question' },
        targets: [questionId], baseRevs: { [questionId]: row.rev }, startedAt: store.services.clock.now(),
      });
      resultValue(await repo.transaction({ writes: [{ kind: 'op', id: opId, data: operation, expectedRev: null }] }));
      const before = resultValue(await repo.list('question', dealId));
      const journalBefore = resultValue(await repo.list('op')).filter(({ id }) => id !== opId);
      expect(resultValue(await repo.get('op', opId))?.envelope.data).toEqual(operation);
      expect(store.get().dealLoad[dealId]).toBeUndefined();
      const outside = createCatalogSession(store, { kind: 'outside' });
      const window = createCatalogSession(store, { kind: 'desktop', window: true });
      const request = { name: 'Retry', input: { opId } };
      const [first, second] = winner === 'window' ? [window, outside] : [outside, window];
      const retry = first.dispatch(request);
      await expect(second.dispatch(request)).resolves.toMatchObject({
        ok: false, error: { kind: 'rejected', reason: 'busy' },
      });
      await expect(retry).resolves.toMatchObject({ ok: true, value: { kind: 'command', opId } });
      expect(store.get().dealLoad[dealId]).toBe('loaded');
      expect(Object.keys(store.get().questions)).toHaveLength(2376);
      expect(Object.keys(store.get().conflicts)).toHaveLength(101);
      const previous = new Map(before.map((each) => [each.id, each.rev]));
      const after = resultValue(await repo.list('question', dealId));
      expect(after.filter((each) => previous.get(each.id) !== each.rev).map((each) => each.id))
        .toEqual([questionId]);
      expect(store.get().questions[questionId].text).toBe('Recovered portfolio question');
      const journalAfter = resultValue(await repo.list('op'));
      expect(journalAfter.filter(({ id }) => id !== opId)).toEqual(journalBefore);
      expect(journalAfter.find(({ id }) => id === opId)?.envelope.data).toMatchObject({ id: opId, state: 'succeeded' });
    }, async (options) => { input = await seedCatalogPortfolio(options); });
  }, processTimeout,
);

test('a cold SearchAllDeals and full open share the portfolio record reads', async () => {
  let input!: Awaited<ReturnType<typeof seedCatalogPortfolio>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const { dealId } = input;
    const repo = backend.repo;
    const before = resultValue(await repo.list('question', dealId));
    const list = repo.list.bind(repo);
    const responses = vi.spyOn(store.services.ai, 'responses').mockResolvedValue(ok({ heard: [], marked: [] }));
    const entered = deferred<void>();
    const release = deferred<void>();
    let reads = 0;
    const loading = vi.spyOn(repo, 'list').mockImplementation(async (kind, owner) => {
      if (kind === 'question' && owner === dealId) {
        reads++;
        entered.resolve();
        await release.promise;
      }
      return list(kind, owner);
    });
    const session = createCatalogSession(store, { kind: 'desktop', window: true });
    const searcher = createCatalogSession(store, { kind: 'outside' });
    try {
      expect(store.get().dealLoad[dealId]).toBeUndefined();
      const search = searcher.dispatch({ name: 'SearchAllDeals', input: { query: '' } });
      await Promise.race([search, entered.promise]);
      expect(responses).not.toHaveBeenCalled();
      const open = session.dispatch({ name: 'LoadDeal', input: { dealId, view: 'full' } });
      release.resolve();
      const settled = await Promise.all([search, open]);
      expect(settled).toMatchObject([{ ok: true }, { ok: true }]);
      expect(reads).toBe(1);
      expect(responses).toHaveBeenCalledExactlyOnceWith(dealId);
      const { questions, conflicts } = store.get();
      expect(Object.keys(conflicts)).toHaveLength(101);
      expect(Object.keys(questions).sort()).toEqual(before.map(({ id }) => id).sort());
      expect(resultValue(await repo.list('question', dealId))).toEqual(before);
    } finally {
      release.resolve();
      loading.mockRestore();
      responses.mockRestore();
      session.dispose();
      searcher.dispose();
    }
  }, async (options) => { input = await seedCatalogPortfolio(options); });
}, processTimeout);
