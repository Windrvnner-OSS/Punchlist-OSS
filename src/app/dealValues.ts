import type { Store } from './store';

export function dealValues<Value>(): (store: Store) => Map<string, Value> {
  const byStore = new WeakMap<Store, Map<string, Value>>();
  return (store) => {
    const existing = byStore.get(store);
    if (existing) return existing;
    const values = new Map<string, Value>();
    byStore.set(store, values);
    return values;
  };
}
