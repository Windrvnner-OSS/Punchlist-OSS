/** Start indexing a deal's folders, handing back whether the start was taken. */
import { z } from 'zod';
import { fail, ok, rejected, type Result } from '../../domain/result';
import type { Folder } from '../../domain/model';
import { dealMissing, defineAction } from '../action';
import { chooseAutoRun } from '../autoRun';
import { AutoRunInput } from '../autoRunInput';
import { beginIndexing, foldersToResume } from '../indexing';
import { settled } from '../settled';
import type { Store } from '../store';
import { waitUnlessStopped } from '../../backend/stopped';

/** Indexing starts only on a deal being indexed; a ready deal finds its new documents by a look. */
const NOT_INDEXING = 'The deal is not being indexed; new documents in a ready deal are found with LookForNewDocuments';

/**
 * The start of the run: a start that throws is a failed result; `undefined` means the deal went while asked. #2009:
 * the start and the run it makes outlive the caller, so they take only the host's stop. The Store tracks the start, so
 * the host's drain waits for it.
 */
async function startRun(store: Store, dealId: string, folders: Folder[]): Promise<Result<unknown>> {
  return store.track(store.detached(() => settled(async () => (await beginIndexing(
    store, dealId, folders, () => store.get().deals[dealId]?.stage === 'indexing',
  )) ?? ok(undefined))));
}

const indexDealInput = z.object({
  dealId: z.string().min(1).describe('The deal whose folders to index'),
  autoRun: AutoRunInput,
});

export const IndexDeal = defineAction({
  name: 'IndexDeal',
  description: 'Start indexing the folders of a deal. When the start is refused, the app tries again by itself, '
    + 'further apart each time, as it does for a person\'s start, and the refusal is returned',
  confirms: false,
  stoppable: true,
  input: indexDealInput,
  run: async (store: Store, input): Promise<Result<{ started: true }>> => {
    const missing = dealMissing(store, input.dealId);
    if (missing) return missing;
    const deal = store.get().deals[input.dealId];
    if (deal.stage !== 'indexing') return fail(rejected(NOT_INDEXING));
    chooseAutoRun(store, input.dealId, input.autoRun);
    // Resume unfinished folders, or all folders if none are pending.
    // #2009: a stop ends the caller's wait; the start, and the run it makes, go on
    const begun = await waitUnlessStopped(startRun(store, input.dealId, foldersToResume(store, deal)));
    if (!begun.ok) return begun;
    return dealMissing(store, input.dealId) ?? ok({ started: true as const });
  },
});
