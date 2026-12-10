import type { Store } from './store';

/**
 * A per-store map keyed by a string such as a deal or conversation ID.
 * Created on first use and dropped with the store unless the caller deletes its entry sooner.
 */
export function storeMap<Value>(
  byStore = new WeakMap<Store, Map<string, Value>>(),
): (store: Store) => Map<string, Value> {
  return (store) => {
    const existing = byStore.get(store);
    if (existing) return existing;
    const values = new Map<string, Value>();
    byStore.set(store, values);
    return values;
  };
}
