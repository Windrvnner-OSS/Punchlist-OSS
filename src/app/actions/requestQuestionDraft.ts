/** Ask for a draft response to a question from the deal's documents, and say how the draft ended (#1626). */
import { z } from 'zod';
import { defineAction } from '../action';
import { RequestDraft } from '../commands/drafts';
import { ok } from '../../domain/result';
import type { Question } from '../../domain/model';
import type { Store } from '../store';
import { loadedDeal } from './loadedDeal';

/** How a question's draft ended: written, written with no answer found, not made, not finished, or gone. */
export type DraftOutcome = 'drafted' | 'noAnswer' | 'failed' | 'stillDrafting' | 'skipped' | 'gone';

const OUTCOMES = { found: 'drafted', none: 'noAnswer', failed: 'failed', pending: 'stillDrafting' } as const;

/** The outcome of the draft a question carries now; a question or draft that is gone has none to report. */
export const draftOutcome = (question: Pick<Question, 'draft'> | undefined): DraftOutcome =>
  (question?.draft ? OUTCOMES[question.draft.status] : 'gone');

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

/** Retry a kept reply before making another request to the model. */
export function requestQuestionDraft(store: Store, question: DraftQuestion) {
  if (resumeKeptDraft(store, question.dealId, question)) return;
  return store.dispatch(RequestDraft, { dealId: question.dealId, questionId: question.id }, {
    idempotencyKey: draftRequestKey(question.id),
  });
}

/** The stored question with this id: an own key only, as "toString" is not a question id. */
const ownQuestion = (store: Store, id: string) =>
  (Object.hasOwn(store.get().questions, id) ? store.get().questions[id] : undefined);

export const RequestQuestionDraft = defineAction({
  name: 'RequestQuestionDraft',
  description: 'Draft a response to a question from the deal\'s documents: drafted, no answer found, or failed',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).describe('The deal the question is on'),
    questionId: z.string().min(1).describe('The question to draft a response for'),
  }),
  /** The window starts the request with `requestQuestionDraft` and shows it pending; a caller waits for its end. */
  async run(store, input) {
    const { dealId } = input;
    const state = store.get();
    // #1739: A hosted draft can be the first call that needs this deal's questions.
    const cold = Object.hasOwn(state.deals, dealId) && state.dealLoad[dealId] !== 'loaded';
    const prepare = cold ? () => loadedDeal(store, dealId) : undefined;
    const resume = () => resumeKeptDraft(store, dealId, ownQuestion(store, input.questionId));
    const started = await store.dispatch(RequestDraft, input, {
      idempotencyKey: draftRequestKey(input.questionId),
    }, prepare, resume);
    if (!started.ok) return started;
    await store.settled(started.value.opId);
    return ok({ questionId: input.questionId, outcome: draftOutcome(ownQuestion(store, input.questionId)) });
  },
});

/** Ask for a draft of a question from the window: it shows as pending at once, and its end is not waited for. */
export function requestDraft(store: Store, question: Pick<Question, 'dealId' | 'id'>): void {
  void RequestQuestionDraft.run(store, { dealId: question.dealId, questionId: question.id });
}
