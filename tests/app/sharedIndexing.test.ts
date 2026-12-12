import { expect, it } from 'vitest';
import { Store } from '../../src/app/store';
import { DeleteDeal } from '../../src/app/commands/deals';
import { followDeals, pickUpIndexing, RETRY, startIndexing, watchIndexing } from '../../src/app/indexing';
import { fail, resultValue } from '../../src/domain/result';
import type { DocumentService } from '../../src/ports';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { MemoryLocal } from '../adapters/local';
import { disk, memRepo } from '../adapters/memRepo';
import { mockAi, mockDocuments, mockSession, type MockOptions } from '../adapters/mocks';
import { deferred } from '../fixtures/deferred';
import { observeStoreWork, whenStore } from '../fixtures/storeWork';
import { runNoticeAction } from './runNoticeAction';
import { clock, deal, ids, make } from './sharedStoreFixture';

const indexingFolder = (indexed: number) => ({
  path: 'C:/vdr/reports', label: 'reports', files: 40, size: '0.1 GB', indexed, reviewed: 0,
});

it('a deal deleted while its indexing waits to be tried again gets no retry or later notice', async () => {
  const attempts: string[] = [];
  const docs: DocumentService = { ...mockDocuments({ latency: [0, 0] }),
    index: async (id) => {
      attempts.push(`start:${id}`);
      return fail({ kind: 'notFound', message: 'C:/vdr/reports could not be opened on this PC' });
    },
    poll: async (id) => {
      attempts.push(`poll:${id}`);
      return { ok: true, value: { folders: [indexingFolder(0)], log: [], done: false, stopped: true } };
    },
  };
  const { store, ...rest } = make(disk(), docs);
  const dealId = await deal({ store, ...rest }, 'Proseware', [indexingFolder(0)]);
  const stop = followDeals(store);
  const scheduled = deferred<void>();
  const retry = deferred<void>();
  const delays: number[] = [];
  const originalWait = store.wait.bind(store);
  store.wait = (ms, register) => {
    if (!register) return originalWait(ms);
    delays.push(ms);
    register(retry.resolve);
    scheduled.resolve();
    return retry.promise;
  };
  const away = whenStore(store, (state) => state.activity.indexWaiting[dealId] === 'away');
  await startIndexing(store, dealId, store.get().deals[dealId].folders);
  const watching = watchIndexing(store, dealId);
  try {
    await away;
    await scheduled.promise;
    expect(delays).toEqual([RETRY.first]);
    expect(attempts).toEqual([`start:${dealId}`, `poll:${dealId}`]);
    const notice = store.get().ui.toasts.find(({ text }) => text === 'Couldn’t start indexing')!;
    const cleaned = whenStore(store, ({ activity }) =>
      !activity.indexWaiting[dealId] && !activity.indexStalled.includes(dealId));
    const removed = resultValue(await store.dispatch(DeleteDeal, { dealId, typedName: 'Project Proseware' }));
    await store.settled(removed.opId);
    await cleaned;
    const baseline = structuredClone(store.get().ui.toasts);
    retry.resolve();
    await watching;
    expect(store.get().ui.toasts).toEqual(baseline);
    await runNoticeAction(store, notice.action);
    expect(attempts).toEqual([`start:${dealId}`, `poll:${dealId}`]);
    expect(delays).toEqual([RETRY.first]);
    expect(store.get().ui.toasts).toEqual(baseline.map((toast) =>
      toast.id === notice.id ? { ...toast, action: undefined } : toast));
    expect(store.get().indexing[dealId]).toBeUndefined();
    expect(store.get().activity.indexWhy[dealId]).toBeUndefined();
    expect(baseline.some((toast) => toast.text === 'Project Proseware deleted' && !toast.action)).toBe(true);
  } finally {
    retry.resolve();
    await watching;
    store.wait = originalWait;
    stop();
  }
});

function reopenIndexing(kv: ReturnType<typeof disk>, unreachable: () => boolean) {
  // Reopen the same storage while the backend is unreachable. It last reported 17 of 40 files.
  let asked = 0;
  const opts: MockOptions = { latency: [0, 0], unreachable };
  const docs: DocumentService = {
    ...mockDocuments({ latency: [0, 0] }),
    index: async () => {
      asked++;
      return { ok: true, value: undefined };
    },
    poll: async () => ({
      ok: true,
      value: asked
        ? { folders: [indexingFolder(40)], log: ['Indexed 40 files'], done: true }
        : { folders: [indexingFolder(17)], log: [], done: false, stopped: true },
    }),
  };
  const repo = memRepo(clock.now, { ...kv, label: 'PC A' });
  const store = new Store({
    repo,
    ai: mockAi(opts, repo),
    docs,
    fs: {},
    sheets: csvCodec,
    session: mockSession(opts),
    local: new MemoryLocal(),
    clock,
    ids,
  });
  return { store, attempts: () => asked };
}

it('indexing left unfinished is picked up once when the host starts offline', async () => {
  const kv = disk();
  const d = await deal(make(kv), 'Proseware', [{ ...indexingFolder(0), label: 'Reports' }]);
  let down = true;
  const { store, attempts } = reopenIndexing(kv, () => down);
  const drained = observeStoreWork(store);
  const stop = pickUpIndexing(store);
  const waits: number[] = [];
  const originalWait = store.wait.bind(store);
  store.wait = (ms, register) => {
    if (register) {
      waits.push(ms);
      return Promise.resolve();
    }
    return originalWait(ms);
  };
  try {
    const indexed = whenStore(store, (state) => state.deals[d]?.stage === 'ready');
    await store.boot();
    expect(store.get().boot.stage).toBe('ready');
    expect(store.get().net.down).toBe(true);
    down = false;
    await store.probeOnce();
    await indexed;
    await drained();
    expect(attempts()).toBe(1);
    expect(store.get().deals[d].folders[0].indexed).toBe(40);
    const registered = waits.length;
    await store.retryBoot();
    await drained();
    expect(attempts()).toBe(1);
    expect(waits).toHaveLength(registered);
  } finally {
    store.wait = originalWait;
    stop();
  }
});
