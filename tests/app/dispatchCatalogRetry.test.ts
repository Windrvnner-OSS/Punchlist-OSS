// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { Operation } from '../../src/domain/model';
import { fail, ok, resultValue } from '../../src/domain/result';
import { withCatalogHost } from '../host/dispatchCatalogFixture';
import { processTimeout, seed } from '../host/hostLifecycleHarness';
import { call, transactions } from './dispatchCatalogWrites';

test('failed draft write releases intake and Retry keeps the original operation', async () => {
  let input: Awaited<ReturnType<typeof seed>>;
  let refuse = true;
  const repo = transactions(async ({ writes }) => {
    if (refuse && writes.some((write) => write.id === input.questionId)) {
      refuse = false;
      return fail({ kind: 'failed', message: 'Draft write refused' });
    }
  });
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const draft = vi.fn(async () => ok({ status: 'none' as const, text: '', sources: [] }));
    store.services.ai.draft = draft;
    expect(await call(store, 'RequestQuestionDraft', { dealId: input.dealId, questionId: input.questionId })).toEqual({
      ok: false, error: { kind: 'failed', message: 'Draft write refused' },
    });
    const operation = Object.values(store.get().ops).find((op) => op.command === 'RequestDraft')!;
    expect(operation).toMatchObject({ state: 'failed', baseRevs: { [input.questionId]: expect.any(Number) } });
    expect(draft).not.toHaveBeenCalled();
    const window = createCatalogSession(store);
    const retried = await window.dispatch({ name: 'Retry', input: { opId: operation.id } });
    expect(retried).toEqual(ok({
      kind: 'command', opId: operation.id, affected: [{ kind: 'question', id: input.questionId, rev: 2 }],
    }));
    await store.settled(operation.id);
    expect(draft).toHaveBeenCalledTimes(1);
    const saved = resultValue(await backend.repo.get('op', operation.id));
    expect(saved?.envelope.data).toMatchObject({
      id: operation.id, state: 'succeeded', baseRevs: operation.baseRevs,
    });
  }, async (options) => { input = await seed(options); }, repo.services);
}, processTimeout);

test('a hosted catalog session cannot retry a private follow-up write', async () => {
  await withCatalogHost(async (host) => {
    const { store, backend: { repo } } = host.active()!;
    const operation = Operation.parse({
      id: store.services.ids.next('op'), state: 'interrupted', command: 'ApplyDraft', input: {},
      targets: [], startedAt: store.services.clock.now(),
    });
    resultValue(await repo.transaction({
      writes: [{ kind: 'op', id: operation.id, data: operation, expectedRev: null }],
    }));
    const peer = createCatalogSession(store);
    expect(await peer.dispatch({ name: 'Retry', input: { opId: operation.id } }))
      .toMatchObject({ ok: false, error: { kind: 'notFound', recordId: 'ApplyDraft' } });
    expect(resultValue(await repo.get('op', operation.id))?.envelope.data).toEqual(operation);
  });
}, processTimeout);

test('an outside caller retries the write behind a public wrapper', async () => {
  let input: Awaited<ReturnType<typeof seed>>;
  let refuse = true;
  const repo = transactions(async ({ writes }) => {
    if (refuse && writes.some((write) => write.id === input.questionId)) {
      refuse = false;
      return fail({ kind: 'failed', message: 'Draft write refused' });
    }
  });
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    store.services.ai.draft = vi.fn(async () => ok({ status: 'none' as const, text: '', sources: [] }));
    await call(store, 'RequestQuestionDraft', { dealId: input.dealId, questionId: input.questionId });
    const operation = Object.values(store.get().ops).find((op) => op.command === 'RequestDraft')!;
    const outside = createCatalogSession(store);
    expect(await outside.dispatch({ name: 'RequestDraft', input })).toMatchObject({ ok: false });
    expect(outside.describe().map(({ name }) => name)).not.toContain('RequestDraft');
    expect(await outside.dispatch({ name: 'Retry', input: { opId: operation.id } }))
      .toEqual(ok({
        kind: 'command', opId: operation.id, affected: [{ kind: 'question', id: input.questionId, rev: 2 }],
      }));
  }, async (options) => { input = await seed(options); }, repo.services);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
