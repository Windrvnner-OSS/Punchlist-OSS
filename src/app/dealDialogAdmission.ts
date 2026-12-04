import type { DealForm } from './dealFolders';
import type { Store } from './store';

export function updateDealDialog(store: Store, patch: Partial<DealForm>) {
  store.ui(({ newDeal }) => {
    if (!newDeal || newDeal.busy) return {};
    const kinds = patch.kinds && { ...newDeal.kinds, ...patch.kinds };
    return { newDeal: { ...newDeal, ...patch, kinds: kinds ?? newDeal.kinds } };
  });
}
