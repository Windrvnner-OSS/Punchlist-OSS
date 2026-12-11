import type { Store } from '../../src/app/store';

/** Observe work accepted by the Store without replacing the consumer or stopping further intake. */
export function observeStoreWork(store: Store) {
  const pending = new Set<Promise<unknown>>();
  const track = store.track.bind(store);
  const sync = store.refreshSync.bind(store);
  function watch<T>(work: Promise<T>): Promise<T> {
    pending.add(work);
    const done = () => { pending.delete(work); };
    void work.then(done, done);
    return work;
  }
  store.track = (work) => track(watch(work));
  store.refreshSync = () => watch(sync());
  return async () => {
    while (pending.size) await Promise.all([...pending]);
  };
}

/** Resolve at the actual published Store state, including one that already arrived. */
export function whenStore(store: Store, ready: (state: ReturnType<Store['get']>) => boolean) {
  return new Promise<void>((resolve) => {
    const check = (state: ReturnType<Store['get']>) => {
      if (!ready(state)) return;
      stop();
      resolve();
    };
    const stop = store.subscribe(check);
    check(store.get());
  });
}
