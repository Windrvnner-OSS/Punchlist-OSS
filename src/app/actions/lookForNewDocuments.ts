/** Look at a deal's folders for new documents, wait for the run that starts, and hand back how it ended. */
import { z } from 'zod';
import { fail, ok, rejected, type Result } from '../../domain/result';
import { dealMissing, defineAction } from '../action';
import { freshenOutcome } from '../folderWatch';

type Looked = 'same' | 'finished' | 'stopped' | 'gaveUp';

const NOT_LOOKED = 'The deal is not ready, or its folders are not known on this PC';

export const LookForNewDocuments = defineAction({
  name: 'LookForNewDocuments',
  description: 'Look at the folders of a deal for new, changed or removed documents. When that starts a run, it waits '
    + 'for the run to end and records its counts on the deal, as the app does by itself now and then',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).describe('The deal whose folders to look at'),
  }),
  run: async (store, input): Promise<Result<{ outcome: Looked }>> => {
    const missing = dealMissing(store, input.dealId);
    if (missing) return missing;
    const outcome = await freshenOutcome(store, input.dealId);
    if (outcome === 'notLooked') return fail(rejected(NOT_LOOKED));
    if (typeof outcome === 'object') return fail(outcome.failed);
    return ok({ outcome });
  },
});
