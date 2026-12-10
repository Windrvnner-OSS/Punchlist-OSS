import { conversationVersion, type ConversationEvent } from '../domain/conversationEvent';
import { ok } from '../domain/result';
import { scopeOfKey } from './conversationScope';
import type { Store } from './store';
import { finishedAnswer, stillAsks } from './suggestedQuestion';
import { answerText } from './threads';

type ProposalInput = {
  conversation: string;
  answerId: string;
  answer: string;
  questionId: string;
  text: string;
  order: number;
  event?: ConversationEvent;
};

// #1120: A model proposal can be saved only for the finished answer and exact question it was offered.
export async function keepProposal(
  store: Store, { conversation, answerId, answer, questionId, text, order, event }: ProposalInput,
) {
  const refused = store.commandAdmission('KeepSuggestionProposal');
  if (refused) return refused;
  const scope = scopeOfKey(conversation);
  if (scope?.kind !== 'deal' && scope?.kind !== 'finding') return ok(null);
  const state = store.get();
  const message = finishedAnswer(state, conversation, answerId, event);
  if (!message || answerText(message) !== answer) return ok(null);
  if (state.questions[questionId]?.dealId !== scope.dealId || !stillAsks(state, { id: questionId, text })) {
    return ok(null);
  }
  if (state.questions[questionId].answerOrigin === answerId) return ok(null);
  const entry = {
    answer: answerId, question: questionId, text, proposed: true, order,
    ...(event ? { answerVersion: conversationVersion(event) } : {}),
  } as const;
  const result = await store.keepSuggested(conversation, entry);
  return result.ok ? ok(null) : result;
}
