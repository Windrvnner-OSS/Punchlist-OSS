import type { Result } from '../../domain/result';
import { waitUnlessStopped } from '../../backend/stopped';
import type { Store } from '../store';

type PreviewRead<T, Extra> = { key: string; pending: Promise<Result<T>>; extra: Partial<Extra> };

/** #1739: Remember one preview per deal. Page one starts a new read, and a failed read is never kept. */
export function previewReads<T, Extra extends object = object>() {
  const stores = new WeakMap<Store, Map<string, PreviewRead<T, Extra>>>();
  return {
    get(store: Store, dealId: string) {
      return stores.get(store)?.get(dealId);
    },
    clear(store: Store, dealId: string) {
      stores.get(store)?.delete(dealId);
    },
    async read(store: Store, dealId: string, key: string, reuse: boolean, load: () => Promise<Result<T>>) {
      const byDeal = stores.get(store) ?? new Map<string, PreviewRead<T, Extra>>();
      stores.set(store, byDeal);
      const prior = byDeal.get(dealId);
      if (reuse && prior?.key === key) return waitUnlessStopped(prior.pending);
      // #2009: later callers join this read, so it never takes the stop of the caller that started it, only the
      // host's; each caller waits on it with its own stop. A failed read is dropped here, whichever caller still waits.
      // The Store tracks it through that cleanup, so the host's drain waits for it.
      const pending: Promise<Result<T>> = store.track(store.detached(load).then((result) => {
        if (!result.ok && byDeal.get(dealId)?.pending === pending) byDeal.delete(dealId);
        return result;
      }));
      byDeal.set(dealId, { key, pending, extra: {} });
      return waitUnlessStopped(pending);
    },
  };
}
