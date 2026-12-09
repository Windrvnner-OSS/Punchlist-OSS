import type { Result } from '../../domain/result';
import type { Store } from '../store';
import { joinable, startSharedRead, waitOnSharedRead, type SharedRead } from '../sharedRead';

type PreviewRead<T, Extra> = { key: string; read: SharedRead<Result<T>>; extra: Partial<Extra> };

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
      if (reuse && prior?.key === key && joinable(prior.read)) return waitOnSharedRead(store, prior.read);
      // #2009: later callers join this read; it belongs to the callers waiting on it, and each waits with its own
      // stop. A failed read is dropped here, whichever caller still waits. The Store tracks it through that cleanup, so
      // the host's drain waits for it.
      const read: SharedRead<Result<T>> = startSharedRead(store, load, (settled) => settled.then((result) => {
        if (!result.ok && byDeal.get(dealId)?.read === read) byDeal.delete(dealId);
        return result;
      }));
      byDeal.set(dealId, { key, read, extra: {} });
      return waitOnSharedRead(store, read);
    },
  };
}
