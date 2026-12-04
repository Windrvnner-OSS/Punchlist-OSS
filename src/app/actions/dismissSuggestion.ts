import { samePerson } from '../../domain/names';
import { z } from 'zod';
import { fail, notFound, ok, signedOut } from '../../domain/result';
import { defineAction } from '../action';
import { dealIdOf, scopeOfKey } from '../conversationScope';
import { finishedAnswer } from '../suggestedQuestion';

export const DismissSuggestion = defineAction({
  name: 'DismissSuggestion',
  description: 'Put away a suggested question for an answer in a conversation',
  confirms: false,
  input: z.strictObject({
    conversation: z.string().min(1).describe('The key of the conversation'),
    answerId: z.string().min(1).describe('The id of the finished answer'),
    questionId: z.string().min(1).describe('The id of the Q&A question'),
  }),
  async run(store, { conversation, answerId, questionId }) {
    const scope = scopeOfKey(conversation);
    if (!scope) return fail(notFound('Conversation not found', conversation));
    const person = store.get().user?.name;
    const restored = await store.conversationsRestored();
    if (!restored.ok) return restored;
    if (!samePerson(store.get().user?.name, person)) return fail(signedOut('Sign-in changed'));
    const refused = store.commandAdmission('DismissSuggestion');
    if (refused) return refused;
    const state = store.get();
    if (!finishedAnswer(state, conversation, answerId)) {
      return fail(notFound('Conversation answer not found', answerId));
    }
    const dealId = dealIdOf(scope);
    if (dealId && state.dealLoad[dealId] === 'loaded' && state.questions[questionId]?.dealId !== dealId) {
      return fail(notFound('Question not found on this deal', questionId));
    }
    const result = await store.keepSuggested(conversation, { answer: answerId, question: questionId, putAway: true });
    return result.ok ? ok(null) : result;
  },
});
