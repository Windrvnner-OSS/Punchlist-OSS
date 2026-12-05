// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { selectUnresolved } from '../../src/app/addUnresolved';
import { unresolvedChoices } from '../../src/app/addUnresolvedChoices';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { initializeKeptText } from '../../src/app/keptText';
import type { Store } from '../../src/app/store';
import { windowCatalog } from '../../src/app/windowCatalog';
import { ok, resultValue } from '../../src/domain/result';
import { seedCatalogPortfolio, withCatalogHost } from '../desktop/dispatchCatalogFixture';
import { deferred, processTimeout } from '../desktop/hostLifecycleHarness';

async function stopPortfolioBatch(store: Store, dealId: string) {
  const before = structuredClone(store.get().questions);
  const release = deferred<void>();
  const asked = new Set<string>();
  store.services.ai.draft = async ({ questionId }) => {
    asked.add(questionId);
    await release.promise;
    return ok({ status: 'none', text: '', sources: [] });
  };
  const window = windowCatalog(store);
  store.ui({ route: { name: 'qa', dealId }, confirmDraftAll: true });
  const run = window.dispatch({ name: 'ConfirmDraftAll', input: { dealId } });
  try {
    await vi.waitFor(() => expect(asked.size).toBe(4));
    resultValue(await window.dispatch({ name: 'StopDraftAll', input: { dealId } }));
  } finally {
    release.resolve();
    await run;
  }
  resultValue(await run);
  const after = store.get().questions;
  expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
  expect(new Set(Object.keys(before).filter((id) => JSON.stringify(after[id]) !== JSON.stringify(before[id]))))
    .toEqual(asked);
}

async function applyOnePortfolioChoice(store: Store, dealId: string) {
  store.services.ai.checklist = async () => ok([]);
  store.services.ai.covers = async ({ checks }) => ok(checks.map(() => false));
  const phrases = vi.fn<NonNullable<Store['services']['ai']['phrase']>>()
    .mockImplementationOnce(async ({ items }) => ok(items.map((_, index) => index === 0 ? null : 'Provide evidence.')))
    .mockImplementationOnce(async ({ items }) => ok(items.map(() => 'Provide the missing evidence.')));
  store.services.ai.phrase = phrases;
  const window = windowCatalog(store);
  const prepared = resultValue(await window.dispatch({ name: 'PrepareUnresolved', input: { dealId } }));
  if (prepared.kind !== 'unresolvedPrepared') throw new Error('Expected a prepared preview');
  const { preview } = prepared;
  expect(preview.out).toHaveLength(1);
  const retried = resultValue(await window.dispatch({
    name: 'RetryUnresolved',
    input: {
      dealId, points: preview.points.map(({ key, text }) => ({ key, text })), keys: preview.out.map(({ key }) => key),
    },
  }));
  if (retried.kind !== 'action') throw new Error('Expected a retried preview');
  const ready = { ...preview, ...(retried.data as Pick<typeof preview, 'points' | 'out'>) };
  expect(phrases.mock.calls[1][0].items.map(({ id }) => id)).toEqual([preview.out[0].findingId]);
  const kept = ready.points.find((point) => point.key === preview.out[0].key)!;
  resultValue(await window.dispatch({
    name: 'KeepUnresolvedChoices',
    input: { dealId, off: ready.points.filter((point) => point !== kept).map(({ key }) => key), linked: [] },
  }));
  const { off, linked } = unresolvedChoices(dealId);
  const { points, links } = selectUnresolved(ready, off, linked);
  const before = structuredClone(store.get().questions);
  const applied = resultValue(await window.dispatch({
    name: 'SubmitUnresolvedReview', input: { dealId, points, links },
  }));
  if (applied.kind !== 'unresolvedApplied' || applied.result.kind !== 'added') {
    throw new Error('Expected an added question');
  }
  const journal = resultValue(await store.services.repo.get('op', applied.result.opId));
  expect(journal?.envelope.data).toMatchObject({ command: 'AddUnresolved', state: 'succeeded' });
  const after = store.get().questions;
  const added = Object.keys(after).filter((id) => !before[id]);
  expect(added).toHaveLength(1);
  expect(after[added[0]]).toMatchObject({ linkedFinding: kept.findingId, text: kept.text });
  expect(Object.keys(after).sort()).toEqual([...Object.keys(before), ...added].sort());
  for (const [id, question] of Object.entries(before)) expect(JSON.stringify(after[id])).toBe(JSON.stringify(question));
  expect(unresolvedChoices(dealId).off.size).toBe(0);
}

test('window Draft All, Stop and retained Apply preserve unrelated portfolio records', async () => {
  let input!: Awaited<ReturnType<typeof seedCatalogPortfolio>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const { dealId } = input;
    initializeKeptText(store.services.local);
    await store.loadDeal(dealId);
    expect(Object.keys(store.get().questions)).toHaveLength(2376);
    const conflicts = structuredClone(store.get().conflicts);
    expect(Object.keys(conflicts)).toHaveLength(101);
    await stopPortfolioBatch(store, dealId);
    await applyOnePortfolioChoice(store, dealId);
    expect(store.get().conflicts).toEqual(conflicts);
  }, async (options) => { input = await seedCatalogPortfolio(options); });
}, processTimeout);

test('diligence intents are private to the window session', async () => {
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const names = ['ConfirmDraftAll', 'KeepUnresolvedChoices'];
    const outside = createCatalogSession(store, { kind: 'outside' });
    const desktop = createCatalogSession(store, { kind: 'desktop' });
    for (const name of names) {
      for (const session of [outside, desktop]) {
        expect(session.describe().some((entry) => entry.name === name)).toBe(false);
        expect(await session.dispatch({ name, input: { dealId: 'missing' } })).toMatchObject({ ok: false });
      }
    }
  });
});
