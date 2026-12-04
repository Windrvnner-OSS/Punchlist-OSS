import { samePerson } from '../domain/names';
import { z } from 'zod';
import { fail, notFound, ok, signedOut, type Result } from '../domain/result';
import { actionParseFailure } from './action';
import { dealCopied, startAttachments } from './attachments';
import { convKey, filesDealOf, scopeValid } from './conversationScope';
import type { ActionOutcome, CatalogRequest } from './dispatchCatalog';
import type { Store } from './store';
import { scopeInput } from './windowConversationScope';

const attachmentInput = z.strictObject({ scope: scopeInput, files: z.array(z.file()) });
export type ConversationFiles = z.infer<typeof attachmentInput>;

export async function dispatchConversationFiles(
  store: Store, request: CatalogRequest, live: () => boolean,
): Promise<Result<ActionOutcome>> {
  const input = attachmentInput.safeParse(request.input);
  if (!input.success) return actionParseFailure(input.error);
  const { scope, files } = input.data;
  const state = store.get();
  const actor = state.user?.name;
  const readOnly = store.readOnly();
  if (!actor || readOnly) return fail(signedOut(readOnly ?? 'Sign in to attach files'));
  const dealId = filesDealOf(state, scope);
  const scopeCurrent = () => !!dealId && scopeValid(store.get(), scope) === true && !dealCopied(store, dealId);
  if (!dealId || !scopeCurrent()) {
    return fail(notFound('This conversation is unavailable'));
  }
  const target = { dealId, findingId: scope.kind === 'finding' ? scope.findingId : undefined, conv: convKey(scope) };
  const current = () => live() && samePerson(store.get().user?.name, actor) && !store.readOnly();
  await Promise.all(startAttachments(store, target, files, current, scopeCurrent));
  return ok({ kind: 'action', data: null });
}
