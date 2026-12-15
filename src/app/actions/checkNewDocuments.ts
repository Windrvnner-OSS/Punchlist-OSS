/** Run the first pass on a deal: follow new and changed documents through to settled items and findings (#1739). */
import { z } from 'zod';
import { dealMissing, defineAction } from '../action';
import { clearDeclined } from '../autoRun';
import { fail, unavailable, type Result } from '../../domain/result';
import type { FirstPassSummary } from '../../ports';
import type { Store } from '../store';
import { firstPassRuns } from './firstPassRuns';
import { CHECK_RUNNING } from './checkEverything';

function busy(store: Store, dealId: string): boolean {
  return !!store.get().checks[dealId]?.busy || firstPassRuns(store).has(dealId);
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
    firstPassRuns(store).set(dealId, true);
    clearDeclined(store, dealId);
    try {
      return await firstPass.call(store.services.ai, dealId);
    } finally {
      firstPassRuns(store).delete(dealId);
    }
  },
});
