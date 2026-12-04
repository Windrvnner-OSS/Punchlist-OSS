import type { Loaded } from '../ports';
import type { State } from './state';
import type { Store } from './store';

/** #1739: Publish the promise before records and keep it through draft recovery. */
export function pendingDealLoad(
  pending: Map<string, Promise<void>>, dealId: string, status: State['dealLoad'][string], load: () => Promise<void>,
): Promise<void> | undefined {
  const active = pending.get(dealId);
  if (active || status === 'loaded') return active;
  const loading = Promise.resolve().then(load).finally(() => pending.delete(dealId));
  pending.set(dealId, loading);
  return loading;
}

/** #1739: A kept reply can advance a question while the deal snapshot is being read. */
export function takeQuestionSnapshot(store: Store, rows: Loaded[], take: (row: Loaded) => void) {
  for (const row of rows) {
    const current = store.get().questions[row.id];
    if (!current || current.rev <= row.rev) take(row);
  }
}
