import { uncheckedSettledPicks } from './closeSettledPicks';
import type { settledPreview } from './settledView';
import type { Store } from './store';

// #1739: Only the rows on display are offered. Checkbox changes can arrive before the next render.
export function closeSettledAdmission(store: Store, dealId: string, shown: ReturnType<typeof settledPreview>) {
  const unchecked = uncheckedSettledPicks(store, dealId);
  const pickedIds = shown.close.map(({ q }) => q.id).filter((id) => !unchecked.has(id));
  return { ...shown, pickedIds };
}
