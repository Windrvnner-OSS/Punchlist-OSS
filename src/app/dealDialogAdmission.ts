import { matchesDealName } from './commands/deals';
import type { DealForm } from './dealFolders';
import type { Store } from './store';

export function updateDealDialog(store: Store, patch: Partial<DealForm>) {
  store.ui(({ newDeal }) => {
    if (!newDeal || newDeal.busy) return {};
    const kinds = patch.kinds && { ...newDeal.kinds, ...patch.kinds };
    return { newDeal: { ...newDeal, ...patch, kinds: kinds ?? newDeal.kinds } };
  });
}

export function confirmDealName(store: Store, dealId: string) {
  const { deals, ui: { deleteDeal } } = store.get();
  const deal = deals[dealId];
  if (deleteDeal?.dealId !== dealId || deleteDeal.reading || !deal || !matchesDealName(deleteDeal.typed, deal.name)) {
    return;
  }
  store.ui({ deleteDeal: { ...deleteDeal, sure: true, error: '' } });
}
