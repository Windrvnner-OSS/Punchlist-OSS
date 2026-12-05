// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { fail, ok, resultValue } from '../../src/domain/result';
import { withCatalogHost } from '../desktop/dispatchCatalogFixture';
import { processTimeout, seed } from '../desktop/hostLifecycleHarness';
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
    expect(await call(store, 'RequestQuestionDraft', input)).toEqual({
      ok: false, error: { kind: 'failed', message: 'Draft write refused' },
    });
    const operation = Object.values(store.get().ops).find((op) => op.command === 'RequestDraft')!;
    expect(operation).toMatchObject({ state: 'failed', baseRevs: { [input.questionId]: expect.any(Number) } });
    expect(draft).not.toHaveBeenCalled();
    const window = createCatalogSession(store, { kind: 'desktop', window: true });
    const retried = await window.dispatch({ name: 'Retry', input: { opId: operation.id } });
    expect(retried).toEqual(ok({ kind: 'command', opId: operation.id }));
    await store.settled(operation.id);
    expect(draft).toHaveBeenCalledTimes(1);
    const saved = resultValue(await backend.repo.get('op', operation.id));
    expect(saved?.envelope.data).toMatchObject({
      id: operation.id, state: 'succeeded', baseRevs: operation.baseRevs,
    });
  }, async (options) => { input = await seed(options); }, repo.services);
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
    await call(store, 'RequestQuestionDraft', input);
    const operation = Object.values(store.get().ops).find((op) => op.command === 'RequestDraft')!;
    const outside = createCatalogSession(store, { kind: 'outside' });
    expect(await outside.dispatch({ name: 'RequestDraft', input })).toMatchObject({ ok: false });
    expect(outside.describe().map(({ name }) => name)).not.toContain('RequestDraft');
    expect(await outside.dispatch({ name: 'Retry', input: { opId: operation.id } }))
      .toEqual(ok({ kind: 'command', opId: operation.id }));
  }, async (options) => { input = await seed(options); }, repo.services);
}, processTimeout);
