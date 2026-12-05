/**
 * Draft all: request a draft for every eligible open question, four in flight,
 * stoppable. Progress lives in UI state; every change to a question still goes
 * through RequestDraft/ApplyDraft, so a stop or a reload leaves nothing half-done.
 */
import type { Store } from './store';
import { canRequestDraft } from './commands/drafts';
import { eligibleForDraft, runDraftAll, stopDraftAll, typingIn } from './actions/draftAll';
import type { Question } from '../domain/model';

export { canRequestDraft };

export { eligibleForDraft, stopDraftAll, typingIn };
export { shownDraftBase, type DraftAcceptanceBase } from './draftAcceptanceBase';
export { useQuestionDraft, requestDraft } from './windowDraftRequests';

export function draftReplacesResponse(question: Pick<Question, 'response'>, typed: string): boolean {
  return !!typed.trim() || !!question.response.trim();
}

/** Draft all in the window: the batch runs as the action does, then one toast says how the questions ended. */
export async function draftAll(store: Store, dealId: string, held?: (q: Question) => boolean) {
  const result = await runDraftAll(store, dealId, held);
  if (!result.ok) return;
  const entries = result.value;
  if (!entries.length) {
    store.toast('Nothing left to draft', 'done');
    return entries;
  }
  const count = (outcome: string) => entries.filter((entry) => entry.outcome === outcome).length;
  const drafted = count('drafted');
  const none = count('noAnswer');
  const failed = count('failed');
  const pending = count('stillDrafting');
  const skipped = count('skipped');
  const counts = [`${drafted} drafted`, none && `${none} without an answer`, failed && `${failed} failed`,
    pending && `${pending} still drafting`, skipped && `${skipped} skipped`].filter(Boolean).join(' · ');
  store.toast(counts + (drafted ? '; review and accept' : ''), failed ? 'warn' : 'done');
  return entries;
}
