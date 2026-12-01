/** Load a deal's records before an action reads them, refusing as the store does when they cannot be loaded (#1627). */
import { fail, ok, type Result } from '../../domain/result';
import { DEAL_NOT_LOADED, type Store } from '../store';

export async function loadedDeal(store: Store, dealId: string): Promise<Result<void>> {
  await store.loadDeal(dealId, { gaps: false });
  if (store.get().dealLoad[dealId] !== 'loaded') return fail({ kind: 'unreachable', message: DEAL_NOT_LOADED });
  return ok(undefined);
}
