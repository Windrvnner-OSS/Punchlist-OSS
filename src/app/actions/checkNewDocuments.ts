/** Run the first pass on a deal: follow new and changed documents through to settled items and findings (#1739). */
import { z } from 'zod';
import { dealMissing, defineAction } from '../action';
import { clearDeclined } from '../autoRun';
import { fail, unavailable, type Result } from '../../domain/result';
import type { FirstPassSummary } from '../../ports';
import type { Store } from '../store';
import { storeMap } from '../storeMap';
import { CHECK_RUNNING } from './checkEverything';

/** The deals whose first pass runs from this action, so a second one is refused as a second check is. */
const running = storeMap<true>();

function busy(store: Store, dealId: string): boolean {
  return !!store.get().checks[dealId]?.busy || running(store).has(dealId);
}

export const CheckNewDocuments = defineAction({
  name: 'CheckNewDocuments',
  description: 'Check the deal’s new and changed documents against the checklist and the findings, without judging '
    + 'every item again; run it after documents arrive',
  confirms: false,
  stoppable: true,
  input: z.object({ dealId: z.string().min(1).describe('The deal to check') }),
  async run(store, { dealId }): Promise<Result<FirstPassSummary>> {
    const missing = dealMissing(store, dealId);
    if (missing) return missing;
    const firstPass = store.services.ai.firstPass;
    if (!firstPass) return unavailable('Checking is not available');
    if (busy(store, dealId)) return fail({ kind: 'rejected', reason: 'busy', message: CHECK_RUNNING });
    running(store).set(dealId, true);
    clearDeclined(store, dealId);
    try {
      return await firstPass.call(store.services.ai, dealId);
    } finally {
      running(store).delete(dealId);
    }
  },
});
