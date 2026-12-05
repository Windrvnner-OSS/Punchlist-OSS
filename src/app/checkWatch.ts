/** Follows every deal's check while it runs here or on another PC, with or without a window (#1739). */
import type { State } from './state';
import type { Store } from './store';

const CHECK_POLL_MS = 3000;

type CheckSource = Pick<Store, 'get' | 'subscribe' | 'repeat' | 'refreshChecked'>;

/**
 * Reads a deal's check every three seconds while one runs (`busy`) or is shared (`checking`), so a check held
 * back while the PC was out of sync starts once it is back, and a shared check's end shows.
 * Returns the function that stops it.
 */
export function watchChecks(store: CheckSource): () => void {
  const timers = new Map<string, () => void>();
  const update = (state: State) => {
    for (const [dealId, check] of Object.entries(state.checks)) {
      const following = timers.has(dealId);
      const wanted = !!(check?.busy || check?.checking) && !!state.deals[dealId];
      if (wanted === following) continue;
      if (!wanted) {
        timers.get(dealId)?.();
        timers.delete(dealId);
        continue;
      }
      timers.set(dealId, store.repeat(CHECK_POLL_MS, () => store.refreshChecked(dealId)));
    }
  };
  const unsubscribe = store.subscribe(update);
  update(store.get());
  return () => {
    unsubscribe();
    for (const stop of timers.values()) stop();
    timers.clear();
  };
}
