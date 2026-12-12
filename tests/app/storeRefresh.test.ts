import { setImmediate } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { ok } from '../../src/domain/result';
import type { SyncState } from '../../src/ports';
import { deferred } from '../fixtures/deferred';
import { createStoreFixture } from './storeFixture';

function overlappingReads<T>(older: T, newer: T) {
  const firstRead = deferred<T>();
  let called = false;
  return {
    finishFirst: () => firstRead.resolve(older),
    read: async () => {
      if (called) {
        // Finish promptly, but let the first response reach the Store while this read is pending.
        await setImmediate();
        return ok(newer);
      }
      called = true;
      return ok(await firstRead.promise);
    },
  };
}

it('awaiting a superseded cached refresh sees the newest loaded documents', async () => {
  const { store } = createStoreFixture().makeStore();
  const reads = overlappingReads(['doc_old'], ['doc_new']);
  store.services.docs.cached = reads.read;
  const first = store.refreshCached();
  const second = store.refreshCached();
  reads.finishFirst();
  await first;
  const cached = store.get().cached;
  await second;
  expect(cached).toEqual({ doc_new: true });
});

it('awaiting a superseded sync refresh sees the newest sync status', async () => {
  const { store } = createStoreFixture().makeStore();
  const older: SyncState = { self: { id: 'pc', label: 'Older' }, peers: [], waiting: [] };
  const newer: SyncState = { ...older, self: { id: 'pc', label: 'Newer' } };
  const reads = overlappingReads(older, newer);
  store.services.repo.sync = reads.read;
  const first = store.refreshSync();
  const second = store.refreshSync();
  reads.finishFirst();
  await first;
  const sync = store.get().sync;
  await second;
  expect(sync).toEqual(newer);
});

it('awaiting a superseded gaps refresh sees the newest gaps for the deal', async () => {
  const { store } = createStoreFixture().makeStore();
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Datum', folders: [] });
  const dealId = Object.keys(store.get().deals)[0];
  const reads = overlappingReads([{ id: 'a', title: 'Older gap' }], [{ id: 'b', title: 'Newer gap' }]);
  store.services.ai.gaps = reads.read;
  const first = store.refreshGaps(dealId);
  const second = store.refreshGaps(dealId);
  reads.finishFirst();
  await first;
  const gaps = store.get().gaps[dealId];
  await second;
  expect(gaps).toEqual([{ id: 'b', title: 'Newer gap' }]);
});
