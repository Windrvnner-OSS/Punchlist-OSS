import type { Store } from './store';

const unchecked = new WeakMap<Store, Map<string, Set<string>>>();

export function uncheckedSettledPicks(store: Store, dealId: string): ReadonlySet<string> {
  return unchecked.get(store)?.get(dealId) ?? new Set();
}

export function setSettledPick(store: Store, dealId: string, questionId: string, checked: boolean) {
  const byDeal = unchecked.get(store) ?? new Map<string, Set<string>>();
  unchecked.set(store, byDeal);
  const choices = new Set(uncheckedSettledPicks(store, dealId));
  if (checked) choices.delete(questionId);
  else choices.add(questionId);
  byDeal.set(dealId, choices);
  return choices;
}

export function clearSettledPicks(store: Store, dealId: string) {
  unchecked.get(store)?.delete(dealId);
}
