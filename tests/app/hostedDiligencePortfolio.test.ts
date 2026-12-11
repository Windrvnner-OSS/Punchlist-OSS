// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import type { Store } from '../../src/app/store';
import { ok, resultValue } from '../../src/domain/result';
import { seedCatalogPortfolio, withCatalogHost } from '../host/dispatchCatalogFixture';
import { deferred, processTimeout } from '../host/hostLifecycleHarness';
import { preview } from './recordCatalogFixture';

async function stopPortfolioBatch(store: Store, dealId: string) {
  const before = structuredClone(store.get().questions);
  const release = deferred<void>();
  const asked = new Set<string>();
  store.services.ai.draft = async ({ questionId }) => {
    asked.add(questionId);
    await release.promise;
    return ok({ status: 'none', text: '', sources: [] });
  };
  const catalog = createCatalogSession(store);
  const reviewed = await preview(catalog, { name: 'DraftAll', input: { dealId } });
  const run = catalog.confirm(reviewed.receipt, { kind: 'approve' });
  try {
    await vi.waitFor(() => expect(asked.size).toBe(4));
    resultValue(await catalog.dispatch({ name: 'StopDraftAll', input: { dealId } }));
  } finally {
    release.resolve();
    await run;
    catalog.dispose();
  }
  resultValue(await run);
  const after = store.get().questions;
  expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
  expect(new Set(Object.keys(before).filter((id) => JSON.stringify(after[id]) !== JSON.stringify(before[id]))))
    .toEqual(asked);
}

async function applyOnePortfolioChoice(store: Store, dealId: string) {
  store.services.ai.checklist = async () => ok([]);
  store.services.ai.askedAlready = async () => ok(null);
  const phrases = vi.fn<NonNullable<Store['services']['ai']['phrase']>>()
    .mockImplementationOnce(async ({ items }) => ok(items.map((_, index) => index === 0 ? null : 'Provide evidence.')))
    .mockImplementationOnce(async ({ items }) => ok(items.map(() => 'Provide the missing evidence.')));
  store.services.ai.phrase = phrases;
  const catalog = createCatalogSession(store);
  const prepared = resultValue(await catalog.dispatch({ name: 'PreviewUnresolved', input: { dealId } }));
  if (prepared.kind !== 'action') throw new Error('Expected a prepared preview');
  type Point = { key: string; text: string; findingId?: string };
  const { points, out } = prepared.data as { points: Point[]; out: { key: string; findingId: string }[] };
  expect(out).toHaveLength(1);
  const retried = resultValue(await catalog.dispatch({
    name: 'RetryUnresolved',
    input: { dealId, points: points.map(({ key, text }) => ({ key, text })), keys: out.map(({ key }) => key) },
  }));
  if (retried.kind !== 'action') throw new Error('Expected a retried preview');
  const ready = retried.data as { points: Point[]; out: unknown[] };
  expect(ready.out).toHaveLength(0);
  expect(phrases.mock.calls[1][0].items.map(({ id }) => id)).toEqual([out[0].findingId]);
  const kept = ready.points.find((point) => point.key === out[0].key)!;
  const before = structuredClone(store.get().questions);
  const approval = await preview(catalog, {
    name: 'ApplyUnresolved', input: { dealId, points: [{ key: kept.key, text: kept.text }], links: [] },
  });
  expect(store.get().questions).toEqual(before);
  const applied = resultValue(await catalog.confirm(approval.receipt, { kind: 'approve' }));
  expect(applied).toMatchObject({ kind: 'action', data: { added: 1, linked: 0 } });
  if (applied.kind !== 'action') throw new Error('Expected an added question');
  const journal = resultValue(await store.services.repo.get('op', (applied.data as { opId: string }).opId));
  expect(journal?.envelope.data).toMatchObject({ command: 'AddUnresolved', state: 'succeeded' });
  catalog.dispose();
  const after = store.get().questions;
  const added = Object.keys(after).filter((id) => !before[id]);
  expect(added).toHaveLength(1);
  expect(after[added[0]]).toMatchObject({ linkedFinding: kept.findingId, text: kept.text });
  expect(Object.keys(after).sort()).toEqual([...Object.keys(before), ...added].sort());
  for (const [id, question] of Object.entries(before)) expect(JSON.stringify(after[id])).toBe(JSON.stringify(question));
}

test('Hosted Draft All, Stop and Apply Unresolved preserve unrelated portfolio records', async () => {
  let input!: Awaited<ReturnType<typeof seedCatalogPortfolio>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const { dealId } = input;
    await store.loadDeal(dealId);
    expect(Object.keys(store.get().questions)).toHaveLength(2376);
    const conflicts = structuredClone(store.get().conflicts);
    expect(Object.keys(conflicts)).toHaveLength(101);
    await stopPortfolioBatch(store, dealId);
    await applyOnePortfolioChoice(store, dealId);
    expect(store.get().conflicts).toEqual(conflicts);
  }, async (options) => { input = await seedCatalogPortfolio(options); });
}, processTimeout);


vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
