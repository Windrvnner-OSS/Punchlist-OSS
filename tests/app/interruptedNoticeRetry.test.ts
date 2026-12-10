import { expect, it, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { processTimeout } from '../deadlines';
import { interruptedCreation } from './interruptedCreation';
import { copyRecoveryDisk, operationWrite, recoveryApp } from './recoveryKit';

it('the failed handoff notice retries the original creation exactly once', async () => {
  const { saved, dealId } = await interruptedCreation();
  const next = recoveryApp(saved);
  await next.store.boot();
  const original = next.repo.transaction.bind(next.repo);
  next.repo.transaction = async (transaction) => {
    if (operationWrite(transaction, 'CreateQuestion', 'pending')) {
      return { ok: false, error: { kind: 'unreachable', message: 'Journal unavailable' } };
    }
    return original(transaction);
  };
  expect((await next.store.retryOp(next.store.interruptedOps()[0].id))?.ok).toBe(false);
  expect(next.store.interruptedOps()).toHaveLength(1);
  const retry = next.store.get().ui.toasts.find((notice) => notice.text === 'Couldn’t save ·')!.action!;
  next.repo.transaction = original;
  expect(retry).toEqual({ label: 'Retry', intentId: expect.any(String) });
  const window = createCatalogSession(next.store);
  const request = { name: 'Retry', input: { opId: next.store.interruptedOps()[0].id } };
  const first = window.dispatch(request);
  await expect(window.dispatch(request)).resolves.toMatchObject({ ok: false });
  await expect(first).resolves.toMatchObject({ ok: true });
  await vi.waitFor(() => expect(Object.values(next.store.get().questions)).toHaveLength(1));
  expect(next.store.interruptedOps()).toEqual([]);
  const restarted = recoveryApp(copyRecoveryDisk(next.saved));
  await restarted.store.boot();
  await restarted.store.loadDeal(dealId, { gaps: false });
  expect(Object.values(restarted.store.get().questions)).toHaveLength(1);
  expect(restarted.store.interruptedOps()).toEqual([]);
  await next.repo.close();
  await restarted.repo.close();
}, processTimeout);
