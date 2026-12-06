import type { Result } from '../../domain/result';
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
      if (reuse && prior?.key === key) return prior.pending;
      const pending = load();
      byDeal.set(dealId, { key, pending, extra: {} });
      const result = await pending;
      if (!result.ok && byDeal.get(dealId)?.pending === pending) byDeal.delete(dealId);
      return result;
    },
  };
}
