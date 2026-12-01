/** Load a deal's records before an action reads them, refusing as the store does when they cannot be loaded (#1627). */
import { fail, ok, type Result } from '../../domain/result';
import type { Store } from '../store';

/** The store's own refusal text when a deal's records cannot be loaded (`Store.rerun`). */
const NOT_LOADED = 'The deal could not be loaded. Retry when it is available.';

export async function loadedDeal(store: Store, dealId: string): Promise<Result<void>> {
  await store.loadDeal(dealId, { gaps: false });
  if (store.get().dealLoad[dealId] !== 'loaded') return fail({ kind: 'unreachable', message: NOT_LOADED });
  return ok(undefined);
}
