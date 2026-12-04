import { logOf, runLogUpdate } from '../../src/app/qaLog';
import type { PlaceKept } from '../../src/app/qaLogFile';
import type { Store } from '../../src/app/store';
import { fail, rejected } from '../../src/domain/result';

/** Observe the raw result of one write, without the update's notices or automatic retries. */
export function exportQaLog(store: Store, dealId: string, place?: PlaceKept) {
  return runLogUpdate(store, dealId, fail(rejected('Q&A log is being updated')),
    async (_updates, write) => {
      const { retryLink: _, ...result } = await write(place, logOf(store, dealId));
      return result;
    });
}
