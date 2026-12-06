import { followCopies } from './attachments';
import { watchChecks } from './checkWatch';
import { freshen, watchFolders } from './folderWatch';
import { pickUpIndexing } from './indexing';
import { watchQaLogs } from './qaLogWatch';
import { lookForFolders } from './relink';
import type { State } from './state';
import type { Store } from './store';

function recoveryDeals(state: State): Set<string> {
  const deals = new Set<string>();
  for (const op of Object.values(state.ops)) {
    if (!op.dealId || !state.deals[op.dealId]) continue;
    // #1739: A succeeded request can still lack its draft reply after a restart.
    if (op.state === 'pending' || op.state === 'interrupted'
      || (op.command === 'RequestDraft' && op.state === 'succeeded')) {
      deals.add(op.dealId);
    }
  }
  return deals;
}

export function startUnattended(store: Store): () => void {
  const stops = [
    followCopies(store), pickUpIndexing(store), lookForFolders(store), watchFolders(store), watchChecks(store),
    watchQaLogs(store),
  ];
  let stopped = false;
  let started = false;
  const ready = (state: State) => {
    if (started || state.boot.stage !== 'ready') return;
    started = true;
    unsubscribe();
    const deals = recoveryDeals(state);
    // #1739: Let boot finish resuming journal replies before starting route-free loads.
    queueMicrotask(() => {
      if (stopped || store.quiescing) return;
      for (const dealId of deals) store.track(store.loadDeal(dealId, { gaps: false }));
    });
  };
  const unsubscribe = store.subscribe(ready);
  stops.push(unsubscribe);
  ready(store.get());
  return () => {
    if (stopped) return;
    stopped = true;
    for (const stop of stops) stop();
  };
}

export async function openDeal(store: Store, dealId: string): Promise<void> {
  if (store.quiescing || !store.get().deals[dealId]) return;
  await Promise.all([store.loadDeal(dealId), freshen(store, dealId)]);
}
