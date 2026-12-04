import { z } from 'zod';
import { fail, notFound, ok } from '../domain/result';
import { requestDraftInput, startQuestionDraft } from './actions/requestQuestionDraft';
import type { Store } from './store';

export const windowDraftStart = z.strictObject({
  name: z.literal('RequestQuestionDraft'),
  input: requestDraftInput.strict(),
});

export async function dispatchWindowDraftRequest(
  store: Store, input: z.output<typeof requestDraftInput>, live: () => boolean,
) {
  const actor = store.get().user?.name;
  const admit = () => {
    if (!live()) return fail(notFound('Catalog session is no longer available'));
    if (store.get().user?.name !== actor) return fail({ kind: 'conflict', message: 'Sign-in changed' });
  };
  const result = await startQuestionDraft(store, input, admit);
  return result.ok ? ok({ kind: 'command' as const, ...result.value }) : result;
}
