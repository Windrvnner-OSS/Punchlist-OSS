/**
 * The questions the chat model took from a person's paste (domain/pastedQuestions.ts), added to the deal's Q&A log once
 * its answer is good: one import, matched like the Q&A log import, with one Undo (decisions: Chat).
 */
import { ImportQuestions } from './commands/importQuestions';
import { questionRow } from '../domain/pastedQuestions';
import type { Store } from './store';

/** add the texts as one import; nothing taken adds nothing. `key` names the answer they came from. */
export async function addPasted(store: Store, dealId: string, texts: string[], key: string) {
  if (!texts.length) return { ok: true as const, value: { opId: '' } };
  return store.dispatch(ImportQuestions, {
    dealId, mode: 'merge', rows: texts.map(questionRow), answerResponded: false, accepted: [],
  }, { idempotencyKey: `chat-add-questions:${key}` });
}
