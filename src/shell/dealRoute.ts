import { ownWindowCleanup } from '../app/windowLifecycle';
import type { Store } from '../app/store';
import { openDeal } from '../app/unattended';

/** Open the deal when a ready window navigates to it. The host has no window route. */
export function followDealRoute(store: Store): () => void {
  let opened: string | undefined;
  const stop = store.subscribe((state) => {
    if (state.boot.stage !== 'ready') return;
    const dealId = (state.ui.route as { dealId?: string }).dealId;
    if (dealId === opened) return;
    opened = dealId;
    if (dealId) queueMicrotask(() => void store.track(openDeal(store, dealId)));
  });
  ownWindowCleanup(store, stop);
  return stop;
}
