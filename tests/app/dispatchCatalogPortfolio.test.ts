// @vitest-environment node
import { expect, test } from 'vitest';
import { dispatchCatalog } from '../../src/app/dispatchCatalog';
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
