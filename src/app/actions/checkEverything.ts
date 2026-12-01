/** Check everything on a deal again, and hand back what the check came to (#1624). */
import { z } from 'zod';
import { defineAction } from '../action';
import { fail, ok, rejected } from '../../domain/result';
import type { CheckSummary } from '../../ports';
import { freshen, FOLDER_CHECK } from '../folderWatch';
import type { State } from '../state';
import type { Store } from '../store';

export const CHECK_RUNNING = 'A check is already running for this deal';

/** Whether a check of the deal is running here: one check a deal at a time. */
export const checkIsRunning = (state: State, dealId: string): boolean => !!state.checks[dealId]?.busy;

/**
 * The deal's folders are listed first, and anything added, changed or removed since they were read is indexed before
 * the check. It waits at most `checkWait`: a large upload goes on being read, and a first pass checks it later.
 */
async function waitForFolders(store: Store, dealId: string): Promise<void> {
  let waited: ReturnType<typeof setTimeout> | undefined;
  // a run that ends in time leaves its new documents to this check, which reads everything
  const by = Date.now() + FOLDER_CHECK.checkWait;
  const timeout = new Promise<void>((resolve) => { waited = setTimeout(resolve, FOLDER_CHECK.checkWait); });
  await Promise.race([freshen(store, dealId, { forCheckBy: by }), timeout]);
  clearTimeout(waited);
}

export const CheckEverything = defineAction({
  name: 'CheckEverything',
  description: 'Check everything on a deal again: findings that may no longer stand come back marked',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).describe('The deal to check'),
    deep: z.boolean().optional().describe('Check every finding in full, in place of a quick sample'),
    onlyLeft: z.boolean().optional().describe('Check only what the latest check left out'),
  }),
  async run(store, input) {
    const check = store.services.ai.checkAll;
    if (!check) return fail<CheckSummary>(rejected('Checking is not available'));
    if (checkIsRunning(store.get(), input.dealId)) return fail<CheckSummary>(rejected(CHECK_RUNNING));
    store.markCheckRunning(input.dealId, input.deep ? 'deep' : 'quick');
    try {
      await waitForFolders(store, input.dealId);
      // `onlyLeft`: only what the latest check left out; offered only while the documents are the ones it checked
      const only = input.onlyLeft ? { only: 'left' as const } : {};
      return await check({ dealId: input.dealId, deep: input.deep ?? false, ...only });
    } finally {
      store.clearCheckRunning(input.dealId);
    }
  },
});
