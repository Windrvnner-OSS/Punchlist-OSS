import { currentRequestSignal } from '../backend/signInToken';
import { onStop } from '../backend/stopped';
import { samePerson } from '../domain/names';
import { fail, notFound, ok, rejected, resultError, signedOut, type Result } from '../domain/result';
import { noted } from '../ports/errorNotes';
import { settled } from './settled';
import { stopAnswer } from './chatResearch';
import { answer } from './conversationAnswer';
import { selectIn, targetIn, targetKey, type MessageTarget, type ReplySelection } from './conversationMessage';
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
  if (!reply) return null;
  const { version } = targetIn(store, reply);
  return { messageId: reply.id, state: reply.state, ...(version ? { version } : {}) };
}

const unavailable = () => fail(notFound('This conversation answer is unavailable'));

function failedReply(store: Store, key: string, target: MessageTarget) {
  const list = store.get().threads[key] ?? [];
  const reply = selectIn(store, key, target);
  const question = reply?.replyTo
    ? [...list].reverse().find((message) => message.id === reply.replyTo && message.role === 'me')
    : reply && list[list.indexOf(reply) - 1];
  if (reply?.role === 'ai' && reply.state === 'failed' && question?.role === 'me') {
    return { list, reply, question };
  }
}

export async function retryConversation(store: Store, key: string, messageId: string, live?: () => boolean) {
  const result = await retryReply(store, key, { id: messageId }, live);
  return result.ok ? ok(undefined) : result;
}

export async function retryReply(
  store: Store, key: string, target: MessageTarget, live = () => !store.quiescing, wait = true,
): Promise<Result<ReplySelection | undefined>> {
  const scope = scopeOfKey(key);
  if (!scope) return unavailable();
  const session = controlSession(store, scope, live);
  if (!session.ok) return session;
  const ownsScope = session.value;
  const beforeRestore = failedReply(store, key, target);
  // #1739: Only cold history can supply a target that was unavailable at dispatch.
  if (store.get().threads[key] && !beforeRestore) return unavailable();
  const restored = await store.conversationsRestored();
  if (!restored.ok) return restored;
  if (!ownsScope()) return unavailable();
  const failed = failedReply(store, key, target);
  if (!failed) return unavailable();
  if (beforeRestore && (beforeRestore.reply !== failed.reply || beforeRestore.question !== failed.question)) {
    return unavailable();
  }
  const currentReply = () => {
    const current = failedReply(store, key, target);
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
): Promise<Result<ReplySelection | undefined>> {
  const { list, question, reply } = current;
  const { event, ...content } = reply;
  const pending = { ...content, state: 'pending' as const, ...(event ? { replaces: event } : {}) };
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
  const admitted = ownsScope();
  const done = answer(store, scope, pending, question, question.attached ?? [], {
    person: actor, model: reply.model, live: () => admitted && ownsScope(),
  });
  const target = targetIn(store, pending);
  // #2100: A committed retry has a receipt even if its handed-off turn cannot start the model.
  if (!wait && (admitted || target.version)) return ok({ target, snapshot: pending });
  if (!admitted) {
    const result = await done;
    return result.ok ? retryUnavailable(store) : result;
  }
  const result = await stoppingAnswerOnStop(store, key, target, () => done);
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
export function stoppingAnswerOnStop<T>(store: Store, key: string, target: MessageTarget, wait: () => Promise<T>) {
  const signal = currentRequestSignal();
  const stop = () => {
    if (!stopQueuedTurn(store, key, target, signal?.reason)) void stopWaitingAnswer(store, key, target);
  };
  const release = onStop(signal, stop);
  return wait().finally(release);
}

/** #2009: A disconnected caller does not wait for Stop, but a refusal still has a diagnostic owner. */
async function stopWaitingAnswer(store: Store, key: string, target: MessageTarget) {
  const result = await settled(() => stopConversation(store, key, target));
  if (!result.ok) noted(resultError(result.error), 'stopping a disconnected conversation answer');
}

export async function stopConversation(
  store: Store, key: string, reply: string | MessageTarget, live = () => !store.quiescing,
): Promise<Result<void>> {
  const scope = scopeOfKey(key);
  if (!scope) return unavailable();
  const session = controlSession(store, scope, live);
  if (!session.ok) return session;
  const ownsScope = session.value;
  const target = typeof reply === 'string' ? { id: reply } : reply;
  const run = liveConversationRun(store, key, target);
  if (!ownsScope() || !run || run.stopping) return fail(rejected('No answer is running'));
  if (!store.services.ai.stop) return fail(rejected('This model service cannot stop an answer'));
  const current = () => ownsScope() && liveConversationRun(store, key, target) === run;
  run.stopping = true;
  const result = await stopAnswer(store, targetKey(target), current);
  if (!result?.ok || !result.value) run.stopping = false;
  if (!result) return unavailable();
  if (!result.ok) return result;
  return result.value ? ok(undefined) : fail(rejected('No answer is running'));
}
