/** Look at a deal's folders for new documents, wait for the run that starts, and hand back how it ended. */
import { z } from 'zod';
import { fail, ok, rejected, type Result } from '../../domain/result';
import { dealMissing, defineAction } from '../action';
import { AutoRunInput } from '../autoRunInput';
import { freshenOutcome } from '../folderWatch';
import { waitUnlessStopped } from '../../backend/stopped';

type Looked = 'same' | 'finished' | 'deferred' | 'stopped' | 'gaveUp';

const NOT_LOOKED = 'The deal could not be looked at: it is not ready, its folders are not known on this PC, '
  + 'the service cannot look for new documents, or the deal went away meanwhile';

/** a person's scan: its run owes its follow-up at once unless `--auto-run=false` (#1739) */
const lookFor = ({ autoRun }: { autoRun?: boolean }) => ({ byCommand: true, declined: autoRun === false });

export const LookForNewDocuments = defineAction({
  name: 'LookForNewDocuments',
  description: 'Look at the folders of a deal for new, changed or removed documents. When that starts a run, it waits '
    + 'for the run to end and records its counts on the deal, as the app does by itself now and then',
  confirms: false,
  stoppable: true,
  input: z.object({
    dealId: z.string().min(1).describe('The deal whose folders to look at'),
    autoRun: AutoRunInput,
  }),
  run: async (store, input): Promise<Result<{ outcome: Looked }>> => {
    const missing = dealMissing(store, input.dealId);
    if (missing) return missing;
    // #2009: a stop ends the caller's wait; the look goes on for anyone who joined it
    const look = freshenOutcome(store, input.dealId, lookFor(input));
    const looked = await waitUnlessStopped(look.then((outcome) => ok(outcome)));
    if (!looked.ok) return looked;
    const outcome = looked.value;
    if (outcome === 'notLooked') return fail(rejected(NOT_LOOKED));
    if (typeof outcome === 'object') return fail(outcome.failed);
    return ok({ outcome });
  },
});
