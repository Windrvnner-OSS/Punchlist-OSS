import { followRailPreferences } from '../app/railPreferences';
import type { Store } from '../app/store';
import { openDeal } from '../app/unattended';

/** Open the deal when a ready window navigates to it. The host has no window route. */
export function followDealRoute(store: Store, openingHash?: string): () => void {
  let opened: string | undefined;
  const stopRail = openingHash === undefined ? undefined : followRailPreferences(store, openingHash);
  const stopRoute = store.subscribe((state) => {
    if (state.boot.stage !== 'ready') return;
    const dealId = (state.ui.route as { dealId?: string }).dealId;
    if (dealId === opened) return;
    opened = dealId;
    if (dealId) queueMicrotask(() => void store.track(openDeal(store, dealId)));
  });
  return () => {
    stopRail?.();
    stopRoute();
  };
}
