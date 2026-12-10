/**
 * The questions the chat model took from a person's paste (domain/pastedQuestions.ts), added to the deal's Q&A log once
 * its answer is good: one import, matched like the Q&A log import, with one Undo (decisions: Chat).
 */
import { ImportQuestions } from './commands/importQuestions';
import { questionRow } from '../domain/pastedQuestions';
import { ok } from '../domain/result';
import { settled } from './settled';
import type { Store } from './store';

/** add the texts as one import; nothing taken adds nothing. `key` names the answer they came from. */
export async function addPasted(store: Store, dealId: string, texts: string[], key: string) {
  if (!texts.length) return { ok: true as const, value: { opId: '' } };
  return store.dispatch(ImportQuestions, {
    dealId, rows: texts.map(questionRow), answerResponded: false, accepted: [],
  }, { idempotencyKey: `chat-add-questions:${key}` });
}

/** The questions the model took from a paste are added now that its answer is good: one import, one Undo. */
export async function addTaken(store: Store, dealId: string, texts: string[], messageId: string) {
  const result = await settled(async () => ok(await addPasted(store, dealId, texts, messageId)));
  // biome-ignore lint/plugin: render-error allowance, area PR 8
  if (!result.ok) store.toast(result.error.message, 'warn');
  // biome-ignore lint/plugin: render-error allowance, area PR 8
  else if (!result.value.ok && result.value.error.kind === 'invalid') store.toast(result.value.error.message, 'warn');
}
