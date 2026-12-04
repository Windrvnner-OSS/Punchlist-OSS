import { z } from 'zod';
import { ok } from '../domain/result';
import { scopedEntry } from './catalogPolicy';
import { scopeOfKey } from './conversationScope';
import type { Store } from './store';
import { finishedAnswer, stillAsks } from './suggestedQuestion';
import { answerText } from './threads';

const proposalInput = z.strictObject({
  conversation: z.string(),
  answerId: z.string(),
  answer: z.string(),
  questionId: z.string(),
  text: z.string(),
  order: z.number().int().nonnegative(),
});

export type ProposalRequest = { name: 'KeepSuggestionProposal'; input: z.infer<typeof proposalInput> };

// #1120: A model proposal can be saved only for the finished answer and exact question it was offered.
export const keepSuggestionProposal = scopedEntry(['window'], proposalInput, async (
  store: Store, { conversation, answerId, answer, questionId, text, order },
) => {
  const refused = store.commandAdmission('KeepSuggestionProposal');
  if (refused) return refused;
  const scope = scopeOfKey(conversation);
  if (scope?.kind !== 'deal' && scope?.kind !== 'finding') return ok(null);
  const state = store.get();
  const message = finishedAnswer(state, conversation, answerId);
  if (!message || answerText(message) !== answer) return ok(null);
  if (state.questions[questionId]?.dealId !== scope.dealId || !stillAsks(state, { id: questionId, text })) {
    return ok(null);
  }
  const entry = { answer: answerId, question: questionId, text, proposed: true, order } as const;
  const result = await store.keepSuggested(conversation, entry);
  return result.ok ? ok(null) : result;
});
