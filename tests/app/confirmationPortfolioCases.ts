import { expect, test } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { Question } from '../../src/domain/model';
import { resultValue } from '../../src/domain/result';
import type { FolderRuntime } from '../../src/host/runtime';
import { seedCatalogPortfolio, withCatalogHost } from '../desktop/dispatchCatalogFixture';
import { processTimeout } from '../desktop/hostLifecycleHarness';

type Peer = ReturnType<typeof createCatalogSession>;
type Portfolio = Awaited<ReturnType<typeof seedCatalogPortfolio>>;

async function onPortfolio(
  work: (runtime: FolderRuntime, seed: Portfolio, peer: Peer) => Promise<void>,
) {
  let seed!: Portfolio;
  await withCatalogHost(async (host) => {
    const runtime = host.active()!;
    const questions = resultValue(await runtime.backend.repo.list('question', seed.dealId));
    expect(questions).toHaveLength(2376);
    expect(questions.filter(({ conflict }) => conflict)).toHaveLength(101);
    await work(runtime, seed, createCatalogSession(runtime.store, { kind: 'outside' }));
  }, async (options) => {
    seed = await seedCatalogPortfolio(options);
  });
}

async function preview(peer: Peer, name: string, input: object) {
  const outcome = resultValue(await peer.dispatch({ name, input }));
  if (outcome.kind !== 'confirmation') throw new Error(`Expected ${name} confirmation`);
  return outcome;
}

test('portfolio list removal previews only its own findings and keeps a linked finding', async () => {
  await onPortfolio(async ({ store, backend }, { dealId, questionId }, peer) => {
    await store.loadDeal(dealId);
    resultValue(await store.dispatch(store.commandNamed('ImportIssuesList')!, {
      dealId, doc: 'portfolio-list', list: 'Portfolio issues.xlsx',
      points: [
        { n: '1', title: 'Portfolio deadline', text: 'Check the deadline', workstream: 'Legal' },
        { n: '2', title: 'Portfolio consent', text: 'Check consent', workstream: 'Legal' },
      ],
    }));
    const kept = Object.values(store.get().findings).find(({ title }) => title === 'Portfolio consent')!;
    const repo = backend.repo;
    const row = resultValue(await repo.get('question', questionId))!;
    const data = { ...Question.parse(row.envelope.data), linkedFinding: kept.id };
    resultValue(await repo.transaction({
      writes: [{ kind: 'question', id: questionId, expectedRev: row.rev, data }],
    }));
    await store.retryDeal(dealId);
    const shown = await preview(peer, 'RemoveIssuesList', { dealId, doc: 'portfolio-list' });
    expect(shown.impact).toMatchObject({ kept: 1, removed: 1, marks: 0 });
    expect(shown.affected).toMatchObject([{ kind: 'finding', label: 'Portfolio deadline' }]);
    expect(resultValue(await repo.list('finding', dealId))).toHaveLength(122);
    await expect(peer.confirm(shown.receipt, { kind: 'approve' })).resolves.toMatchObject({
      ok: true, value: { kind: 'command' },
    });
    expect(resultValue(await repo.list('finding', dealId))).toHaveLength(121);
    expect(resultValue(await repo.get('finding', kept.id))?.envelope.data).toMatchObject({ title: kept.title });
  });
}, processTimeout);

test('portfolio edit previews only the selected checklist change', async () => {
  await onPortfolio(async ({ store, backend }, { dealId }, peer) => {
    await store.loadDeal(dealId);
    resultValue(await store.dispatch(store.commandNamed('AddDealItems')!, {
      dealId, items: ['Contracts', 'Approvals'].map((text) => ({ text, from: [{ layer: 'broad' }] })),
    }));
    const item = Object.values(store.get().items).find(({ text }) => text === 'Approvals')!;
    const shown = await preview(peer, 'EditDeal', { dealId, itemsOff: [item.id] });
    expect(shown.impact).toMatchObject({ off: 1, on: 0 });
    expect(shown.affected).toMatchObject([{ kind: 'deal', id: dealId }, { kind: 'item', id: item.id }]);
    expect(store.get().items[item.id]).toEqual(item);
    await expect(peer.confirm(shown.receipt, { kind: 'approve' })).resolves.toMatchObject({
      ok: true, value: { kind: 'command' },
    });
    const rows = resultValue(await backend.repo.list('item', dealId));
    expect(rows.map(({ envelope }) => envelope.data)).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: 'Approvals', off: true }),
      expect.objectContaining({ text: 'Contracts', off: false }),
    ]));
  });
}, processTimeout);

test('portfolio conflict choice changes only the selected conflict', async () => {
  await onPortfolio(async ({ backend }, { dealId }, peer) => {
    const repo = backend.repo;
    const before = resultValue(await repo.list('question', dealId));
    const chosen = before.filter(({ conflict }) => conflict).at(-1)!;
    const [, kept] = chosen.conflict!;
    const shown = await preview(peer, 'ResolveConflict', { dealId, recordId: chosen.id, keep: kept.id });
    expect(shown.impact).toMatchObject({ keep: kept.id, conflict: { recordId: chosen.id } });
    await expect(peer.confirm(shown.receipt, { kind: 'approve' })).resolves.toMatchObject({
      ok: true, value: { kind: 'command' },
    });
    const after = resultValue(await repo.list('question', dealId));
    expect(after.filter(({ id }) => id !== chosen.id)).toEqual(before.filter(({ id }) => id !== chosen.id));
    const resolved = after.find(({ id }) => id === chosen.id)!;
    expect(resolved.conflict).toBeUndefined();
    expect(Question.parse(resolved.envelope.data).text).toBe(Question.parse(kept.data).text);
  });
}, processTimeout);

test('portfolio DraftAll shows the complete eligible worklist', async () => {
  await onPortfolio(async ({ backend }, { dealId, questionId }, peer) => {
    const repo = backend.repo;
    const original = resultValue(await repo.get('question', questionId))!;
    const data = { ...Question.parse(original.envelope.data), response: 'Already answered' };
    resultValue(await repo.transaction({
      writes: [{ kind: 'question', id: questionId, data, expectedRev: original.rev }],
    }));
    const before = resultValue(await repo.list('question', dealId));
    const shown = await preview(peer, 'DraftAll', { dealId });
    expect(shown.affected).toHaveLength(2375);
    expect(new Set(shown.affected.map(({ id }) => id))).toEqual(
      new Set(before.filter(({ id }) => id !== questionId).map(({ id }) => id)),
    );
    await expect(peer.confirm(shown.receipt, { kind: 'cancel' })).resolves.toEqual({
      ok: true, value: { kind: 'canceled' },
    });
    expect(resultValue(await repo.list('question', dealId))).toEqual(before);
  });
}, processTimeout);

test('a canceled window receipt leaves portfolio heads, journal, and audit intact', async () => {
  await onPortfolio(async ({ store, backend }, { dealId }) => {
    const repo = backend.repo;
    const before = resultValue(await repo.list('question', dealId));
    const chosen = before.find(({ conflict }) => conflict)!;
    const journal = resultValue(await repo.list('op'));
    const audit = resultValue(await repo.audit(chosen.id));
    const window = createCatalogSession(store, { kind: 'desktop', window: true });
    try {
      const request = { dealId, recordId: chosen.id, keep: chosen.conflict![0].id };
      const shown = await preview(window, 'ResolveConflict', request);
      await expect(window.confirm(shown.receipt, { kind: 'cancel' })).resolves.toEqual({
        ok: true, value: { kind: 'canceled' },
      });
      expect(await window.confirm(shown.receipt, { kind: 'approve' })).toMatchObject({ ok: false });
      expect(resultValue(await repo.list('question', dealId))).toEqual(before);
      expect(resultValue(await repo.list('op'))).toEqual(journal);
      expect(resultValue(await repo.audit(chosen.id))).toEqual(audit);
    } finally {
      window.dispose();
    }
  });
}, processTimeout);
