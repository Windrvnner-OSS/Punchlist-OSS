import { z } from 'zod';
import { ok } from '../domain/result';
import { requestDraftInput, startQuestionDraft } from './actions/requestQuestionDraft';
import type { Store } from './store';
import { windowWriteAdmission } from './windowWriteAdmission';

export const windowDraftStart = z.strictObject({
  name: z.literal('RequestQuestionDraft'),
  input: requestDraftInput.strict(),
});

export async function dispatchWindowDraftRequest(
  store: Store, input: z.output<typeof requestDraftInput>, live: () => boolean,
) {
  const admit = windowWriteAdmission(store, live);
  const result = await startQuestionDraft(store, input, admit);
  return result.ok ? ok({ kind: 'command' as const, ...result.value }) : result;
}
