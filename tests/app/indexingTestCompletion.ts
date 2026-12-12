import { expect, vi } from 'vitest';
import type { Store } from '../../src/app/store';
import { resultValue } from '../../src/domain/result';
import { whenStore } from '../fixtures/storeWork';

/** Poll drives mock folder progress. Then the Store's own completion notification pins the recorded handoff. */
export async function whenIndexed(store: Store, dealId: string) {
  const recorded = whenStore(store, ({ deals, indexing }) =>
    deals[dealId]?.stage === 'ready' && indexing[dealId] === undefined);
  await vi.waitFor(async () => {
    const progress = resultValue(await store.services.docs.poll(dealId));
    const terminal = progress.done || progress.deferred === true;
    expect(terminal, `The test backend has not finished indexing ${dealId}`).toBe(true);
  }, { interval: 20 });
  await recorded;
}
