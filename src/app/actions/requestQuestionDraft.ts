/** Ask for a draft response to a question from the deal's documents, and say how the draft ended (#1626). */
import { z } from 'zod';
import { defineAction } from '../action';
import { RequestDraft, draftMemoryReceipt } from '../commands/drafts';
import type { AppliedAgentMemory } from '../agentMemory';
import { failureText, ok, type Result } from '../../domain/result';
import type { Question } from '../../domain/model';
import type { Store } from '../store';
import { loadedDeal } from './loadedDeal';

/** How a question's draft ended: written, written with no answer found, not made, not finished, or gone. */
type DraftOutcome = 'drafted' | 'noAnswer' | 'failed' | 'stillDrafting' | 'skipped' | 'gone';

const OUTCOMES = { found: 'drafted', none: 'noAnswer', failed: 'failed', pending: 'stillDrafting' } as const;

/** The outcome of the draft a question carries now; a question or draft that is gone has none to report. */
const draftOutcome = (question: Pick<Question, 'draft'> | undefined): DraftOutcome =>
  (question?.draft ? OUTCOMES[question.draft.status] : 'gone');

/** A question's draft ending, with why when it failed. */
export type DraftEnding = { questionId: string; outcome: DraftOutcome; error?: string } & AppliedAgentMemory;

/** How one draft ended, with why when it failed. */
export function endedEntry(questionId: string, question: Pick<Question, 'draft'> | undefined): DraftEnding {
  const outcome = draftOutcome(question);
  return question?.draft?.error && outcome === 'failed'
    ? { questionId, outcome, error: question.draft.error }
    : { questionId, outcome };
}

/** A reply that came back and could not be saved is written again, not asked of the model again. */
export function retryKeptDraft(store: Store, opId: string | undefined): boolean {
  if (!opId || !store.hasKeptReply(opId)) return false;
  store.retryKeptReply(opId);
  return true;
}

type DraftQuestion = Pick<Question, 'dealId' | 'id' | 'draft'>;

function resumeKeptDraft(store: Store, dealId: string, question: DraftQuestion | undefined): string | undefined {
  if (question?.dealId !== dealId) return;
  const opId = question.draft?.opId;
  if (retryKeptDraft(store, opId)) return opId;
}

export const draftRequestKey = (questionId: string) => 'draft-' + questionId;

/** The stored question with this id: an own key only, as "toString" is not a question id. */
const ownQuestion = (store: Store, id: string) =>
  (Object.hasOwn(store.get().questions, id) ? store.get().questions[id] : undefined);

const requestDraftInput = z.object({
  dealId: z.string().min(1).describe('The deal the question is on'),
  questionId: z.string().min(1).describe('The question to draft a response for'),
});

export function startQuestionDraft(
  store: Store, input: z.output<typeof requestDraftInput>, admit?: () => Result<never> | undefined,
) {
  const { dealId, questionId } = input;
  const state = store.get();
  const cold = Object.hasOwn(state.deals, dealId) && state.dealLoad[dealId] !== 'loaded';
  const prepare = cold || admit ? async () => {
    const loaded = cold ? await loadedDeal(store, dealId) : ok(undefined);
    const refused = admit?.();
    if (refused) return refused;
    if (admit && !loaded.ok) store.toast(failureText(loaded.error), 'warn');
    return loaded;
  } : undefined;
  const resume = () => admit?.() ? undefined : resumeKeptDraft(store, dealId, ownQuestion(store, questionId));
  const options = { idempotencyKey: draftRequestKey(questionId), admit };
  return store.dispatch(RequestDraft, input, options, prepare, resume);
}

export const RequestQuestionDraft = defineAction({
  name: 'RequestQuestionDraft',
  description: 'Draft a response to a question from the deal\'s documents: drafted, no answer found, or failed',
  confirms: false,
  input: requestDraftInput,
  async run(store, input) {
    const started = await startQuestionDraft(store, input);
    if (!started.ok) return started;
    const requestOpId = started.value.opId;
    await store.settled(requestOpId);
    return ok({
      ...endedEntry(input.questionId, ownQuestion(store, input.questionId)),
      ...draftMemoryReceipt(store.get(), { requestOpId }),
    });
  },
});
