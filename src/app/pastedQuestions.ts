/**
 * The questions the chat model took from a person's paste (domain/pastedQuestions.ts), added to the deal's Q&A log once
 * its answer is good: one import, matched like the Q&A log import, with one Undo (decisions: Chat).
 */
import { ImportQuestions } from './commands/importQuestions';
import { questionRow } from '../domain/pastedQuestions';
import { fail, failureText, ok, rejected, resultValue, type Failure } from '../domain/result';
import { settled } from './settled';
import type { FollowUpOutcome } from '../ports/conversations';
import type { DispatchOptions, Store } from './store';

/** add the texts as one import; nothing taken adds nothing. `key` names the answer they came from. */
export async function addPasted(
  store: Store, dealId: string, texts: string[], key: string, options?: Pick<DispatchOptions, 'admit'>,
) {
  if (!texts.length) return { ok: true as const, value: { opId: '' } };
  return store.dispatch(ImportQuestions, {
    dealId, rows: texts.map(questionRow), answerResponded: false, accepted: [],
  }, { idempotencyKey: `chat-add-questions:${key}`, ...options });
}

/** The questions the model took from a paste are added now that its answer is good: one import, one Undo. */
export async function addTaken(store: Store, dealId: string, texts: string[], messageId: string) {
  const result = await settled(async () => ok(await addPasted(store, dealId, texts, messageId)));
  if (!result.ok) store.toast(failureText(result.error), 'warn');
  else if (!result.value.ok && result.value.error.kind === 'invalid') {
    store.toast(failureText(result.value.error), 'warn');
  }
}

/** #2128: Only this invocation's queue admission proves the import never reached its write path. */
export async function addTakenFollowUp(
  store: Store, dealId: string, texts: string[], key: string, current: () => boolean,
): Promise<FollowUpOutcome> {
  let refusal: Failure | undefined;
  const result = await addPasted(store, dealId, texts, key, {
    admit: () => {
      if (current()) return;
      refusal = rejected('The original account can no longer run this import.');
      return fail(refusal);
    },
  });
  if (refusal) return { kind: 'refused', cause: refusal };
  resultValue(result);
  return { kind: 'applied' };
}
