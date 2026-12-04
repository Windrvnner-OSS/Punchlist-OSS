import { samePerson } from '../../domain/names';
import { z } from 'zod';
import { fail, notFound, ok, signedOut } from '../../domain/result';
import { defineAction } from '../action';
import { scopeOfKey } from '../conversationScope';
import { finishedAnswer, stillAsks } from '../suggestedQuestion';
import { answerText } from '../threads';
import { CheckAnswer } from './checkAnswer';
import { loadedDeal } from './loadedDeal';

export const CheckSuggestion = defineAction({
  name: 'CheckSuggestion',
  description: 'Check whether a saved answer addresses an open question and keep the verdict with the conversation',
  confirms: false,
  input: z.strictObject({
    conversation: z.string().min(1).describe('The key of the deal or finding conversation'),
    answerId: z.string().min(1).describe('The id of the finished answer'),
    questionId: z.string().min(1).describe('The id of the open Q&A question'),
  }),
  async run(store, { conversation, answerId, questionId }) {
    const scope = scopeOfKey(conversation);
    if (scope?.kind !== 'deal' && scope?.kind !== 'finding') {
      return fail(notFound('Deal or finding conversation not found', conversation));
    }
    const { dealId } = scope;
    const person = store.get().user?.name;
    const admission = () => store.commandAdmission('CheckSuggestion');
    const restored = await store.conversationsRestored();
    if (!restored.ok) return restored;
    const ready = await loadedDeal(store, dealId);
    if (!ready.ok) return ready;
    const refused = admission();
    if (refused) return refused;

    const state = store.get();
    if (!samePerson(state.user?.name, person)) return fail(signedOut('Sign-in changed'));
    const message = finishedAnswer(state, conversation, answerId);
    if (!message) return fail(notFound('Conversation answer not found', answerId));
    const question = state.questions[questionId];
    if (question?.dealId !== dealId || question.status !== 'open') {
      return fail(notFound('Open question not found on this deal', questionId));
    }
    const original = message.text;
    const answer = answerText(message);
    const text = question.text;
    const checked = await CheckAnswer.run(store, { dealId, question: text, answer });

    const current = store.get();
    if (!samePerson(current.user?.name, person)) return fail(signedOut('Sign-in changed'));
    const latest = finishedAnswer(current, conversation, answerId);
    // #1120: A retry can replace the answer under the same id.
    if (latest?.text !== original || answerText(latest) !== answer || !stillAsks(current, { id: questionId, text })) {
      return ok(null);
    }
    if (!checked.ok) return checked;
    const cannotSave = admission();
    if (cannotSave) return cannotSave;
    const kept = await store.keepSuggested(conversation, {
      answer: answerId, question: questionId, text, verdict: checked.value,
    });
    // #1120: The conversation notice retries the save, even when the model returned the same verdict.
    return kept.ok ? checked : { ...kept, suggestionSavePending: true as const };
  },
});
