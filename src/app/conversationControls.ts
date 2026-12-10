import { currentRequestSignal } from '../backend/signInToken';
import { onStop } from '../backend/stopped';
import { samePerson } from '../domain/names';
import { fail, notFound, ok, rejected, signedOut, type Result } from '../domain/result';
import { stopAnswer } from './chatResearch';
import { answer } from './conversationAnswer';
import { liveConversationRun, stopQueuedTurn } from './conversationRuns';
import { filesDealOf, scopeOfKey, scopeValid, type Scope } from './conversationScope';
import type { Message } from './state';
import type { Store } from './store';

function controlSession(store: Store, scope: Scope, live: () => boolean): Result<() => boolean> {
  const actor = store.get().user?.name;
  const signedIn = () => live() && !!actor && samePerson(store.get().user?.name, actor) && !store.readOnly();
  if (!signedIn()) return fail(signedOut(`${store.readOnly() ?? 'Sign in to work on a conversation'}. Run login.`));
  return ok(() => signedIn() && scopeValid(store.get(), scope) === true);
}

export function latestReply(store: Store, key: string) {
  const reply = (store.get().threads[key] ?? []).slice().reverse().find((message) => message.role === 'ai');
  return reply ? { messageId: reply.id, state: reply.state } : null;
}

export function runningReply(store: Store, key: string) {
  return store.get().threads[key]?.find((message) =>
    message.state === 'pending' && liveConversationRun(store, key, message.id))?.id;
}

const unavailable = () => fail(notFound('This conversation answer is unavailable'));

function failedReply(store: Store, key: string, messageId: string) {
  const list = store.get().threads[key] ?? [];
  const reply = [...list].reverse().find((message) => message.id === messageId);
  const question = reply?.replyTo
    ? [...list].reverse().find((message) => message.id === reply.replyTo && message.role === 'me')
    : reply && list[list.indexOf(reply) - 1];
  if (reply?.role === 'ai' && reply.state === 'failed' && question?.role === 'me') {
    return { list, reply, question };
  }
}

export async function retryConversation(
  store: Store, key: string, messageId: string, live = () => !store.quiescing, wait = true,
): Promise<Result<void>> {
  const scope = scopeOfKey(key);
  if (!scope) return unavailable();
  const session = controlSession(store, scope, live);
  if (!session.ok) return session;
  const ownsScope = session.value;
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
  const validate = retryFileCheck(store, scope, failed.question.attached ?? []);
  if (validate && !(await validate(() => !!currentReply()))) return fail(rejected('An attachment cannot be sent'));
  // #1739: The failed reply is claimed only after the last await, on the same Store and account.
  const current = currentReply();
  if (!current) return unavailable();
  return resumeReply(store, key, scope, current, ownsScope, wait);
}

function retryFileCheck(store: Store, scope: Scope, files: { doc: string; docId: string }[]) {
  const filesDeal = filesDealOf(store.get(), scope);
  if (!filesDeal || !files.length) return;
  return async (current: () => boolean) => {
    const { filesSendable } = await import('./attachments');
    return filesSendable(store, filesDeal, files, current);
  };
}

async function resumeReply(
  store: Store, key: string, scope: Scope, current: NonNullable<ReturnType<typeof failedReply>>,
  ownsScope: () => boolean, wait: boolean,
): Promise<Result<void>> {
  const { list, question, reply } = current;
  const pending = { ...reply, state: 'pending' as const, ...(reply.event ? { replaces: reply.event } : {}) };
  const actor = store.get().user?.name;
  const eventOf = store.services.conversations?.savedEvent;
  // Claim the retry before its local commit, so another caller cannot start the same failed reply during that await.
  store.publishThread(key, list.map((message) => message === reply ? pending : message));
  if (eventOf) {
    const saved = await store.saveConversationIntake(key, [pending]);
    if (!saved.ok) {
      if (samePerson(store.get().user?.name, actor)) restoreFailedReply(store, key, pending, reply);
      return saved;
    }
  }
  const stillOwnsReply = () => {
    const latest = store.get().threads[key];
    const version = eventOf?.(pending);
    const visible = latest?.some((message) => message === pending ||
      (version && message.event?.id === version.id && message.event.digest === version.digest));
    if (!visible) return false;
    if (ownsScope()) return true;
    if (samePerson(store.get().user?.name, actor)) restoreFailedReply(store, key, pending, reply);
    return false;
  };
  if (!stillOwnsReply()) return retryUnavailable(store);
  const done = answer(store, scope, pending, question.text, question.attached ?? [], reply.model, stillOwnsReply);
  if (!wait) return ok(undefined);
  const result = await stoppingAnswerOnStop(store, key, pending.id, () => done);
  return store.readOnly() ? retryUnavailable(store) : result;
}

function restoreFailedReply(store: Store, key: string, pending: Message, reply: Message) {
  const latest = store.get().threads[key];
  if (latest?.includes(pending)) {
    store.publishThread(key, latest.map((message) => message === pending ? reply : message));
  }
}

function retryUnavailable(store: Store) {
  return store.readOnly() ? fail(signedOut('Sign in to retry the answer. Run login.')) : unavailable();
}

/**
 * #2009: a chat that waits for its answer, new or retried, ends the answer as Stop does (`ai.stop` answers from what
 * the agent has found) when its request ends: its caller's connection closes or the host starts to close. An answer
 * still waiting for an earlier one keeps the stop for its turn, and the earlier answer runs on.
 */
export function stoppingAnswerOnStop<T>(store: Store, key: string, messageId: string, wait: () => Promise<T>) {
  const signal = currentRequestSignal();
  const stop = () => {
    if (!stopQueuedTurn(store, key, messageId, signal?.reason)) void stopConversation(store, key, messageId);
  };
  const release = onStop(signal, stop);
  return wait().finally(release);
}

export async function stopConversation(
  store: Store, key: string, messageId: string, live = () => !store.quiescing,
): Promise<Result<void>> {
  const scope = scopeOfKey(key);
  if (!scope) return unavailable();
  const session = controlSession(store, scope, live);
  if (!session.ok) return session;
  const ownsScope = session.value;
  const run = liveConversationRun(store, key, messageId);
  if (!ownsScope() || !run || run.stopping) return fail(rejected('No answer is running'));
  if (!store.services.ai.stop) return fail(rejected('This model service cannot stop an answer'));
  const current = () => ownsScope() && liveConversationRun(store, key, messageId) === run;
  run.stopping = true;
  const result = await stopAnswer(store, messageId, current);
  if (!result?.ok || !result.value) run.stopping = false;
  if (!result) return unavailable();
  if (!result.ok) return result;
  return result.value ? ok(undefined) : fail(rejected('No answer is running'));
}
