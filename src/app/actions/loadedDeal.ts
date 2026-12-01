/** Load a deal's records before an action reads them, refusing as the store does when they cannot be loaded (#1627). */
import { fail, ok, type Result } from '../../domain/result';
import { dealMissing } from '../action';
import { DEAL_NOT_LOADED } from '../dealLoad';
import type { Store } from '../store';

export async function loadedDeal(store: Store, dealId: string): Promise<Result<void>> {
  // a deal the store lacks loads as empty: nothing may be attached to it or written for it (#1642)
  const missing = dealMissing(store, dealId);
  if (missing) return missing;
  await store.loadDeal(dealId, { gaps: false });
  if (store.get().dealLoad[dealId] !== 'loaded') return fail({ kind: 'unreachable', message: DEAL_NOT_LOADED });
  return ok(undefined);
}
