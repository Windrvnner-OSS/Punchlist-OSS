import { z } from 'zod';
import { DealId, QuestionId } from '../../domain/model';
import { fail, type Failure } from '../../domain/result';
import { define } from '../command';
import { settledChecklistAvailable, settledQuestionIds, unreadChecklist } from '../settledView';
import type { State } from '../state';
import type { ExecuteOptions, Store } from '../store';
import { SetQuestionsStatus } from './questions';

type CloseBlocked = { kind: 'checklist-unavailable'; message: string } | { kind: 'changed'; count: number };
export type CloseOutcome = CloseBlocked | { kind: 'closed' } | { kind: 'failed'; message: string };
type CloseRefusal = Extract<Failure, { kind: 'rejected' }> & { closeBlocked: CloseBlocked };

function closeBlocked(state: State, dealId: string, questionIds: readonly string[]): CloseBlocked | null {
  if (!settledChecklistAvailable(state, dealId)) {
    return { kind: 'checklist-unavailable', message: unreadChecklist(state, dealId) };
  }
  const settled = settledQuestionIds(state, dealId);
  const count = questionIds.filter((id) => !settled.has(id)).length;
  return count ? { kind: 'changed', count } : null;
}

function refusal(closeBlocked: CloseBlocked) {
  const count = closeBlocked.kind === 'changed' ? closeBlocked.count : 0;
  const label = count === 1 ? 'question' : 'questions';
  const message = closeBlocked.kind === 'changed'
    ? `${count.toLocaleString('en-US')} ${label} changed since, so nothing was closed`
    : closeBlocked.message;
  const error: CloseRefusal = { kind: 'rejected', message, closeBlocked };
  return fail(error);
}

const isCloseRefusal = (error: Failure): error is CloseRefusal =>
  error.kind === 'rejected' && 'closeBlocked' in error;

const refresh = (store: Pick<Store, 'refreshChecklist'>, { dealId }: { dealId: string }) =>
  store.refreshChecklist(dealId);

export const closeSettledInput = z.object({
  dealId: DealId,
  questionIds: z.array(QuestionId).min(1).describe('The questions to close'),
});

/** Closing from the checklist is guarded even if its caller bypasses the preview. */
export const CloseSettledQuestions = define({
  name: 'CloseSettledQuestions',
  description: 'Close the questions whose checklist items are settled, refusing if any has changed since',
  // #1774: The host confirms the reviewed selection.
  confirms: true,
  input: closeSettledInput,
  targets: (_state, input) => input.questionIds,
  prepare: (store, input) => refresh(store, input),
  plan(state, { dealId, questionIds }, ctx) {
    const blocked = closeBlocked(state, dealId, questionIds);
    if (blocked) return refusal(blocked);
    const set = questionIds.map((questionId) => ({ questionId, status: 'closed' as const }));
    return SetQuestionsStatus.plan(state, { dealId, set }, ctx);
  },
});

export function writeSettledQuestions(
  store: Store, input: z.output<typeof closeSettledInput>, idempotencyKey: string, admit?: ExecuteOptions['admit'],
) {
  return store.dispatch(CloseSettledQuestions, input, { idempotencyKey, quietRefusal: isCloseRefusal, admit });
}

export function closeDisposition(error: Failure): Exclude<CloseOutcome, { kind: 'closed' }> {
  return isCloseRefusal(error) ? error.closeBlocked : { kind: 'failed', message: error.message };
}

/** Let each control show its own wording for a checklist refusal. */
export async function closeSettledQuestions(
  store: Store, dealId: string, questionIds: string[], idempotencyKey: string,
): Promise<CloseOutcome> {
  const result = await writeSettledQuestions(store, { dealId, questionIds }, idempotencyKey);
  return result.ok ? { kind: 'closed' } : closeDisposition(result.error);
}
