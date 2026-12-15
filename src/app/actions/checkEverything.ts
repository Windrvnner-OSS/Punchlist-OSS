/** Check everything on a deal again, and hand back what the check came to (#1624). */
import { settled } from '../settled';
import { z } from 'zod';
import { dealMissing, defineAction } from '../action';
import { clearDeclined } from '../autoRun';
import { errorText, fail, ok, unavailable, type Failure, type Result } from '../../domain/result';
import type { ChecklistRow, CheckSummary } from '../../ports';
import { applyAgentMemory, applyFailureMemory, type AppliedAgentMemory } from '../agentMemory';
import { incompleteCheckMessage } from '../checking';
import { freshen, FOLDER_CHECK } from '../folderWatch';
import type { State } from '../state';
import type { Store } from '../store';
import { firstPassRuns } from './firstPassRuns';
import { readChecklistRows } from './checklistStanding';
import { currentStopSignal } from '../../backend/signInToken';
import { endedByStop, stoppedNow, untilStopped } from '../../backend/stopped';

export const CHECK_RUNNING = 'A check is already running for this deal';

/** Whether a check of the deal is running here: one check a deal at a time. */
const checkIsRunning = (state: State, dealId: string): boolean => !!state.checks[dealId]?.busy;

/**
 * The deal's folders are listed first, and anything added, changed or removed since they were read is indexed before
 * the check. It waits at most `checkWait`: a large upload goes on being read, and a later check covers it.
 */
async function waitForFolders(store: Store, dealId: string): Promise<Failure | undefined> {
  let waited: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => { waited = setTimeout(resolve, FOLDER_CHECK.checkWait); });
  // #2009: a stop ends the wait; the look goes on for whoever else joined it
  const looked = Promise.race([freshen(store, dealId), timeout]);
  try {
    const outcome = await untilStopped(looked, currentStopSignal(), () => undefined);
    if (outcome && typeof outcome === 'object') return outcome.failed;
    if (outcome === 'stopped') return { kind: 'failed', message: 'The indexing run stopped.' };
    return undefined;
  } finally {
    clearTimeout(waited);
  }
}

type Input = { dealId: string; deep?: boolean; onlyLeft?: boolean; items?: string[] };
type AppliedCheck = CheckSummary & AppliedAgentMemory;

/**
 * Claim the deal’s check synchronously. The caller releases the claim when it publishes the result.
 * A rejected backend call follows the same path as a failed result.
 */
export function runCheck(
  store: Store, input: Input,
): Result<Promise<Result<CheckSummary>>> {
  if (checkIsRunning(store.get(), input.dealId) || firstPassRuns(store).has(input.dealId)) {
    return fail({ kind: 'rejected', reason: 'busy', message: CHECK_RUNNING });
  }
  const check = store.services.ai.checkAll;
  if (!check) return unavailable('Checking is not available');
  // a recheck of chosen items shows the deal as checking but is not the deal's check: no poller, no record (#1739)
  if (input.items) store.markItemsCheckRunning(input.dealId);
  else {
    store.markCheckRunning(input.dealId, input.deep ? 'deep' : 'quick', input.onlyLeft);
    clearDeclined(store, input.dealId);
  }
  return ok(settled(async () => {
    const failed = await waitForFolders(store, input.dealId);
    const stopped = stoppedNow();
    if (stopped) return stopped;
    if (failed) return fail({ ...failed, message: `Not complete: ${failed.message}` });
    // `onlyLeft`: only what the latest check left out; offered only while the documents are the ones it checked
    const only = input.onlyLeft ? { only: 'left' as const } : {};
    return check(input.items ? { dealId: input.dealId, items: input.items }
      : { dealId: input.dealId, deep: input.deep ?? false, ...only });
  }));
}

export async function applyCheckMemory(
  store: Store, dealId: string, result: Result<CheckSummary>, person: string | undefined,
): Promise<Result<AppliedCheck>> {
  if (!result.ok) return fail(await applyFailureMemory(store, dealId, result.error, person));
  return settled(async () => {
    const { memory, memoryNotes, ...summary } = result.value;
    const applied = await applyAgentMemory(store, dealId, { memory, memoryNotes }, person);
    return applied.ok ? ok({ ...summary, ...applied.value }) : applied;
  });
}

const checkEverythingInput = z.object({
  dealId: z.string().min(1).describe('The deal to check'),
  deep: z.boolean().optional().describe('Check every finding in full, in place of a quick sample'),
  onlyLeft: z.boolean().optional().describe('Check only what the latest check left out'),
  items: z.array(z.string().min(1)).min(1).optional()
    .describe('Recheck only these items and their findings in full. Memory edits may be saved with one Undo.'),
});
const ITEMS_ALONE = 'Checking chosen items again takes no deep or only-left option';

/** The rows as the checklist now shows them, limited to the chosen items when supplied. */
async function rowsOf(store: Store, dealId: string, items?: string[]) {
  const rows = await readChecklistRows(store, dealId);
  return rows.ok && items ? ok(rows.value.filter((row) => items.includes(row.id))) : rows;
}

/** #2186: A stopped check still hands back every item as it stands, with what was finished before the stop. */
async function stoppedWithRows(store: Store, input: { dealId: string; items?: string[] }, error: Failure) {
  if (error.kind !== 'failed') return fail(error);
  const standing = await rowsOf(store, input.dealId, input.items);
  return fail(standing.ok ? { ...error, standing: standing.value } : error);
}

/**
 * Decision: Report incomplete checks, whole or of chosen items, as failures after recording the work that finished.
 * When the rows cannot be read as well, the failure keeps both facts: what was left out, and the read failure as its
 * cause.
 */
function checkResult(summary: AppliedCheck, standing: Result<ChecklistRow[]>) {
  const { unread, memory: _memory, memoryTopics, memoryNotes, undoOpId, ...counts } = summary;
  const memoryNote = { memoryTopics, memoryNotes, undoOpId };
  const hasMemory = !!(memoryTopics?.length || memoryNotes?.length || undoOpId);
  const outcome = { ...counts, ...(hasMemory ? memoryNote : {}) };
  const message = incompleteCheckMessage(summary);
  if (!message) {
    if (standing.ok) return ok({ ...outcome, standing: standing.value });
    return hasMemory ? fail({ ...standing.error, memoryNote }) : standing;
  }
  return fail({
    kind: 'failed',
    reason: 'incomplete',
    message,
    summary: outcome,
    ...(standing.ok ? { standing: standing.value } : { cause: errorText(standing.error) }),
    unreadFolders: (unread ?? []).map(({ id, path }) => ({ id, path })),
    unchecked: summary.unchecked ?? { items: 0, findings: 0 },
  });
}

export const CheckEverything = defineAction({
  name: 'CheckEverything',
  description: 'Check everything on a deal again: findings that may no longer stand come back marked',
  confirms: false,
  stoppable: true,
  input: checkEverythingInput,
  /** Release the running check after its result returns. */
  async run(store, input) {
    const missing = dealMissing(store, input.dealId);
    if (missing) return missing;
    if (input.items && (input.deep || input.onlyLeft)) return fail({ kind: 'rejected', message: ITEMS_ALONE });
    const person = store.get().user?.name;
    const run = runCheck(store, input);
    if (!run.ok) return run;
    const checked = await run.value;
    const result = checked.ok ? checked : await applyCheckMemory(store, input.dealId, checked, person);
    // #2009: a check its stop ended did not fail; a provider failure that lands as the stop fires is a failed check
    if (!result.ok && endedByStop(result)) {
      store.checkStopped(input.dealId, !!input.items);
      return stoppedWithRows(store, input, result.error);
    }
    if (input.items) store.endItemsCheck(input.dealId);
    else store.recordCheckResult(input.dealId, result);
    if (!result.ok) return result;
    const finished = await applyCheckMemory(store, input.dealId, result, person);
    if (!finished.ok) return finished;
    const standing = await rowsOf(store, input.dealId, input.items);
    return checkResult(finished.value, standing);
  },
});
