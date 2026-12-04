import { z } from 'zod';
import { fail, notFound, ok, rejected, signedOut, type Result } from '../domain/result';
import { actionParseFailure } from './action';
import { filesSendable } from './attachments';
import { stopAnswer } from './chatResearch';
import { answer } from './conversationAnswer';
import { liveConversationRun } from './conversationRuns';
import { convKey, filesDealOf, scopeValid, type Scope } from './conversationScope';
import type { ActionOutcome, CatalogRequest } from './dispatchCatalog';
import type { Store } from './store';

const id = z.string().min(1);
const scopeInput = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('all'), conv: id.optional() }),
  z.strictObject({ kind: z.literal('deal'), dealId: id, conv: id.optional() }),
  z.strictObject({ kind: z.literal('finding'), dealId: id, findingId: id }),
  z.strictObject({ kind: z.literal('question'), dealId: id, questionId: id }),
]);
const conversationInput = z.strictObject({ scope: scopeInput, messageId: id });

export type WindowConversationRequest = {
  name: 'RetryConversation' | 'StopConversation';
  input: { scope: Scope; messageId: string };
};

export function dispatchWindowConversation(store: Store, request: CatalogRequest, live: () => boolean) {
  if (request.name === 'RetryConversation' || request.name === 'StopConversation') {
    return runIntent(store, request, live);
  }
}

async function runIntent(
  store: Store, request: CatalogRequest, live: () => boolean,
): Promise<Result<ActionOutcome>> {
  const input = conversationInput.safeParse(request.input);
  if (!input.success) return actionParseFailure(input.error);
  const actor = store.get().user?.name;
  const signedIn = () => live() && !!actor && store.get().user?.name === actor && !store.readOnly();
  if (!signedIn()) {
    const message = store.readOnly() ?? 'Sign in to work on a conversation';
    if (live()) store.toast(message, 'warn');
    return fail(signedOut(message));
  }
  const { scope, messageId } = input.data;
  const ownsScope = () => signedIn() && scopeValid(store.get(), scope) === true;
  const result = request.name === 'RetryConversation'
    ? await retryConversation(store, scope, messageId, ownsScope)
    : await stopConversation(store, scope, messageId, ownsScope);
  return result.ok ? ok({ kind: 'action', data: null }) : result;
}

const unavailable = () => fail(notFound('This conversation answer is unavailable'));

function failedReply(store: Store, key: string, messageId: string) {
  const list = store.get().threads[key] ?? [];
  const index = list.findIndex((message) => message.id === messageId);
  const reply = list[index];
  const question = list[index - 1];
  if (reply?.role === 'ai' && reply.state === 'failed' && question?.role === 'me') {
    return { list, index, reply, question };
  }
}

async function retryConversation(store: Store, scope: Scope, messageId: string, ownsScope: () => boolean) {
  const key = convKey(scope);
  const beforeRestore = failedReply(store, key, messageId);
  // #1739: Only cold history can supply a target that was unavailable at dispatch.
  if (store.get().threads[key] && !beforeRestore) return unavailable();
  const restored = await store.conversationsRestored();
  if (!restored.ok) return restored;
  if (!ownsScope()) return unavailable();
  const failed = failedReply(store, key, messageId);
  if (!failed) return unavailable();
  if (beforeRestore && (beforeRestore.reply !== failed.reply || beforeRestore.question !== failed.question)) {
    return unavailable();
  }
  const currentReply = () => {
    const current = failedReply(store, key, messageId);
    if (ownsScope() && current?.reply === failed.reply && current.question === failed.question) return current;
  };
  const attachments = failed.question.attached ?? [];
  const filesDeal = filesDealOf(store.get(), scope);
  if (filesDeal && attachments.length) {
    const sendable = await filesSendable(store, filesDeal, attachments, () => !!currentReply());
    if (!sendable) return fail(rejected('An attachment cannot be sent'));
  }
  // #1739: The failed reply is claimed only after the last await, on the same Store and account.
  const current = currentReply();
  if (!current) return unavailable();
  const { list, index, question, reply } = current;
  const pending = { ...reply, state: 'pending' as const };
  store.setThread(key, list.map((message) => message === reply ? pending : message));
  await store.track(answer(store, scope, pending.id, question.text, list.slice(0, index - 1), attachments));
  return ok(undefined);
}

async function stopConversation(store: Store, scope: Scope, messageId: string, ownsScope: () => boolean) {
  const key = convKey(scope);
  const run = liveConversationRun(store, key, messageId);
  if (!ownsScope() || !run || run.stopping || !store.services.ai.stop) return unavailable();
  const current = () => ownsScope() && liveConversationRun(store, key, messageId) === run;
  run.stopping = true;
  const result = await stopAnswer(store, messageId, current);
  if (!result?.ok || !result.value) run.stopping = false;
  return result ?? unavailable();
}
