import { samePerson } from '../domain/names';
import { fail, ok, rejected, signedOut, type Result } from '../domain/result';
import { unsendableOf } from './attachments';
import { answer } from './conversationAnswer';
import { convKey, filesDealOf, scopeValid, type Scope } from './conversationScope';
import type { Message } from './state';
import type { Store } from './store';
import { unanswered } from './threads';

let seq = 0;
const mid = () => `m${Date.now().toString(36)}${(seq++).toString(36)}`;

type SentFile = { doc: string; docId: string };
export type ConversationSubmission = { scope: Scope; text: string; attachments?: SentFile[] };
export type ConversationReceipt = { key: string; messageId: string };
type Accepted = { receipt: ConversationReceipt; done: Promise<void> };
const intakes = new WeakMap<Store, Map<string, Promise<Result<Accepted>>>>();

export async function submitConversation(
  store: Store, input: ConversationSubmission, options?: { checked: true; live: () => boolean },
): Promise<Result<ConversationReceipt>> {
  const accepted = await queueConversation(store, input, options?.checked ?? false, options?.live);
  return accepted.ok ? ok(accepted.value.receipt) : accepted;
}

export function queueConversation(
  store: Store, input: ConversationSubmission, checked: boolean, live = () => !store.quiescing,
) {
  const key = convKey(input.scope);
  const person = store.get().user?.name;
  const refusal = signInRefusal(store, person);
  if (refusal) return Promise.resolve(fail<Accepted>(refusal));
  const queue = intakes.get(store) ?? new Map<string, Promise<Result<Accepted>>>();
  intakes.set(store, queue);
  const before = queue.get(key);
  const queued = store.track((async () => {
    await before?.catch(() => undefined);
    return acceptConversation(store, key, input, checked, person, live);
  })());
  queue.set(key, queued);
  const release = () => {
    if (queue.get(key) === queued) queue.delete(key);
  };
  void queued.then(release, release);
  return queued;
}

async function acceptConversation(
  store: Store, key: string, input: ConversationSubmission, checked: boolean, person: string | undefined,
  live: () => boolean,
): Promise<Result<Accepted>> {
  const { scope, attachments = [] } = input;
  const text = input.text.trim();
  // #1739: Queue and restore waits can outlast the identity that submitted the question.
  const queuedRefusal = signInRefusal(store, person);
  if (queuedRefusal) return fail(queuedRefusal);
  const restored = await store.conversationsRestored();
  const restoredRefusal = signInRefusal(store, person);
  if (restoredRefusal) return fail(restoredRefusal);
  if (!restored.ok) return restored;
  if (!text || scopeValid(store.get(), scope) !== true) return fail(rejected('This conversation cannot be sent'));
  if (!checked && attachments.length) {
    const valid = await validateAttachments(store, scope, attachments);
    if (!valid.ok) return valid;
  }
  // #1739: Attachment validation can outlast the signed-in session that submitted it.
  const signedOutWhileChecking = signInRefusal(store, person);
  if (signedOutWhileChecking) return fail(signedOutWhileChecking);
  if (!live() || scopeValid(store.get(), scope) !== true) {
    return fail(rejected('This conversation is unavailable'));
  }
  return keepConversation(store, key, scope, text, attachments, person, live);
}

async function keepConversation(
  store: Store, key: string, scope: Scope, text: string, attachments: SentFile[], person: string | undefined,
  live: () => boolean,
): Promise<Result<Accepted>> {
  const prior = store.get().threads[key] ?? [];
  const at = store.services.clock.now();
  const me: Message = { id: mid(), role: 'me', text, state: 'done', at,
    ...(attachments.length ? { attached: attachments } : {}) };
  const pending: Message = { id: mid(), role: 'ai', text: '', state: 'pending', at };
  const saved = await store.saveConversationIntake(key, [...prior, me, pending]);
  if (!saved.ok) return saved;
  // #1739: A local save notification may already have published this question.
  const own = new Set([me.id, pending.id, unanswered(me.id)]);
  const current = (store.get().threads[key] ?? []).filter((message) => !own.has(message.id));
  const receipt = { key, messageId: pending.id };
  const kept = () => ok({ receipt, done: Promise.resolve() });
  const ownsRuntime = () => live() && samePerson(store.get().user?.name, person);
  const canAsk = () => ownsRuntime() && !signInRefusal(store, person) && scopeValid(store.get(), scope) === true;
  // #1739: The saved turn belongs to its original runtime, even if it has already retired.
  if (!ownsRuntime()) return kept();
  if (!canAsk()) {
    store.publishThread(key, [...current, me, { ...pending, state: 'failed' }]);
    return kept();
  }
  store.publishThread(key, [...current, me, pending]);
  // A synchronous Store listener may retire the session while the pending message is being published.
  if (!canAsk()) {
    const latest = store.get().threads[key];
    if (ownsRuntime() && latest?.includes(pending)) {
      const failed = { ...pending, state: 'failed' as const };
      store.publishThread(key, latest.map((message) => message === pending ? failed : message));
    }
    return kept();
  }
  const done = store.track(answer(store, scope, pending.id, text, prior, attachments));
  return ok({ receipt, done });
}

async function validateAttachments(store: Store, scope: Scope, attachments: SentFile[]): Promise<Result<void>> {
  const dealId = filesDealOf(store.get(), scope);
  if (!dealId || !attachments.every(({ doc, docId }) => doc && docId)) {
    return fail(rejected('An attachment cannot be sent'));
  }
  const missing = await unsendableOf(store, dealId, attachments.map(({ docId }) => docId));
  if (!missing.ok) return missing;
  return missing.value.length ? fail(rejected('An attachment cannot be sent')) : ok(undefined);
}

export const conversationIntakePending = (store: Store, key: string) => !!intakes.get(store)?.has(key);

function signInRefusal(store: Store, person: string | undefined) {
  const text = store.readOnly();
  if (text || person === undefined || !samePerson(store.get().user?.name, person)) {
    return signedOut(text ?? 'Sign in to send a question');
  }
}
