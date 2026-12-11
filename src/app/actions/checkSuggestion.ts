import { endedByStop } from '../../backend/stopped';
import { samePerson } from '../../domain/names';
import { z } from 'zod';
import { fail, notFound, ok, signedOut } from '../../domain/result';
import { defineAction } from '../action';
import { scopeOfKey } from '../conversationScope';
import type { Message } from '../state';
import type { Store } from '../store';
import { setSuggestionCheck, suggestionCheckKey } from '../suggestionCheck';
import { answerForSuggestion, finishedAnswer, stillAsks, suggestionVersion } from '../suggestedQuestion';
import { answerText } from '../threads';
import { CheckAnswer } from './checkAnswer';
import { loadedDeal } from './loadedDeal';

export const CheckSuggestion = defineAction({
  name: 'CheckSuggestion',
  description: 'Check whether a saved answer addresses an open question and keep the verdict with the conversation',
  confirms: false,
  stoppable: true,
  input: z.strictObject({
    conversation: z.string().min(1).describe('The key of the deal or finding conversation'),
    answerId: z.string().min(1).describe('The id of the finished answer'),
    answerVersion: z.string().min(1).optional().describe('The exact answer version from chats'),
    questionId: z.string().min(1).describe('The id of the open Q&A question'),
  }),
  async run(store, { conversation, answerId, answerVersion, questionId }) {
    const scope = scopeOfKey(conversation);
    if (scope?.kind !== 'deal' && scope?.kind !== 'finding') {
      return fail(notFound('Deal or finding conversation not found', conversation));
    }
    const { dealId } = scope;
    const person = store.get().user?.name;
    const restored = await store.conversationsRestored();
    if (!restored.ok) return restored;
    const ready = await loadedDeal(store, dealId);
    if (!ready.ok) return ready;
    const refused = store.commandAdmission('CheckSuggestion');
    if (refused) return refused;

    const state = store.get();
    if (!samePerson(state.user?.name, person)) return fail(signedOut('Sign-in changed'));
    const message = answerForSuggestion(state, conversation, answerId, answerVersion);
    if (!message) return fail(notFound('Conversation answer not found', answerId));
    const question = state.questions[questionId];
    if (question?.dealId !== dealId || question.status !== 'open') {
      return fail(notFound('Open question not found on this deal', questionId));
    }
    return runCheck(store, {
      conversation, dealId, person, message, questionId, version: answerVersion, text: question.text,
    });
  },
});

type CheckBasis = {
  conversation: string;
  dealId: string;
  person: string | undefined;
  message: Message;
  questionId: string;
  version?: string;
  text: string;
};

async function runCheck(
  store: Store, { conversation, dealId, person, message, questionId, version, text }: CheckBasis,
) {
  const answerId = message.id;
  const answer = answerText(message);
  const answerVersion = suggestionVersion(message, version);
  const key = suggestionCheckKey(conversation, answerId, questionId, answerVersion);
  // #1120: Reserve the pair before awaiting the model so peers cannot start the same check.
  if (store.get().activity.suggestionChecks[key] === 'asking') {
    return fail({ kind: 'rejected', message: 'This check is already running', recordId: questionId });
  }
  let failed = false;
  try {
    setSuggestionCheck(store, conversation, answerId, questionId, 'asking', answerVersion);
    const checked = await CheckAnswer.run(store, { dealId, question: text, answer });
    const current = store.get();
    if (!samePerson(current.user?.name, person)) return fail(signedOut('Sign-in changed'));
    const latest = finishedAnswer(current, conversation, answerId, message.event);
    // #1120: A retry can replace the answer under the same id.
    const unchanged = latest?.text === message.text && answerText(latest) === answer;
    if (!unchanged || !stillAsks(current, { id: questionId, text })) {
      return ok(null);
    }
    const cannotSave = store.commandAdmission('CheckSuggestion');
    if (cannotSave) return cannotSave;
    if (!checked.ok) {
      // #2009: a stop frees the pair; a provider failure that lands as the stop fires failed on its own
      failed = !endedByStop(checked);
      return checked;
    }
    const kept = await store.keepSuggested(conversation, {
      answer: answerId, question: questionId, text, verdict: checked.value,
      ...(answerVersion ? { answerVersion } : {}),
    });
    // #1120: The conversation notice retries the save, even when the model returned the same verdict.
    return kept.ok ? checked : { ...kept, suggestionSavePending: true as const };
  } finally {
    setSuggestionCheck(store, conversation, answerId, questionId, failed ? 'failed' : null, answerVersion);
  }
}
