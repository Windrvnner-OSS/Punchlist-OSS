import { withStopSignal } from '../backend/signInToken';
import { stoppedFailure } from '../backend/stopped';
import { samePerson } from '../domain/names';
import { ok, type Result } from '../domain/result';
import { Ask, modelTier } from './actions/ask';
import { checkedOffer } from './answerOffer';
import { followResearch, setResearchSteps } from './chatResearch';
import { queueConversationTurn, startConversationRun } from './conversationRuns';
import { convKey, dealIdOf, type Scope } from './conversationScope';
import { addTaken } from './pastedQuestions';
import { settled } from './settled';
import type { Message } from './state';
import type { Store } from './store';
import { proposeQuestion } from './suggestedQuestion';
import { answeredTexts, carriedThread } from './threads';
import { noted } from '../ports/errorNotes';

const activeAnswers = new WeakMap<Store, Map<string, Promise<Result<void>>>>();

export function answerWork(store: Store, key: string, messageId: string) {
  return activeAnswers.get(store)?.get(JSON.stringify([key, messageId]));
}

export function answer(
  store: Store, scope: Scope, messageId: string, text: string,
  attachments: { doc: string; docId: string }[], model?: string,
  live = () => true,
) {
  const key = convKey(scope);
  const work = activeAnswers.get(store) ?? new Map<string, Promise<Result<void>>>();
  activeAnswers.set(store, work);
  const token = JSON.stringify([key, messageId]);
  const before = work.get(key);
  const queued = before ? queueConversationTurn(store, key, messageId) : undefined;
  // #2009: an answer outlives its request (a waiting chat ends it through Stop); it ends when the host stops. It is
  // its caller's own work, neither background work nor a shared read, so it keeps its caller's sign-in wait
  // (`store.detached` would drop it, `store.shared` would give it the host's): the caller hears of a pause, and
  // leaving releases the wait (decisions.md, #1739).
  const done = store.track(withStopSignal(store.stopping, async () => {
    if (before) await before.catch((error) => noted(error, 'waiting for the earlier answer'));
    queued?.leave();
    if (!live()) return ok(undefined);
    if (queued?.turn.stop) return stoppedInQueue(store, scope, messageId, queued.turn.stop.reason, model);
    return answerTurn(store, scope, messageId, text, attachments, model);
  }));
  work.set(key, done);
  work.set(token, done);
  const release = () => {
    if (work.get(key) === done) work.delete(key);
    if (work.get(token) === done) work.delete(token);
  };
  void done.then(release, release);
  return done;
}

/**
 * #2009: an answer whose caller stopped while it waited for its turn asks no model. Its reply fails, as an answer that
 * cannot be asked does, so the person's question stays and Retry asks it again with the model chosen.
 */
async function stoppedInQueue(store: Store, scope: Scope, messageId: string, reason: unknown, model?: string) {
  const key = convKey(scope);
  const list = store.get().threads[key] ?? [];
  const tier = modelTier(store.get(), model);
  const isPending = (message: Message) => message.id === messageId && message.state === 'pending';
  if (list.some(isPending)) {
    const saved = await store.setThread(key, list.map((message) =>
      isPending(message) ? { ...message, model: tier, state: 'failed' as const } : message));
    if (!saved.ok) return saved;
  }
  return stoppedFailure(reason);
}

async function answerTurn(
  store: Store, scope: Scope, messageId: string, text: string,
  attachments: { doc: string; docId: string }[], model?: string,
) {
  const key = convKey(scope);
  const isPendingReply = (message: Message) =>
    message.id === messageId && message.role === 'ai' && message.state === 'pending';
  const messages = store.get().threads[key] ?? [];
  const position = messages.findIndex(isPendingReply);
  const pending = messages[position];
  if (!pending) return ok(undefined);
  const prior = messages.slice(0, position - 1);
  const person = store.get().user?.name;
  const run = startConversationRun(store, key, pending);
  const ai = store.services.ai;
  // The Researching view shows these steps beside the message while the agent works.
  let following = !!ai.research;
  if (following) {
    store.track(followResearch(store, (id) => ai.research!(id), messageId, () => following && run.current(),
      (research) => setResearchSteps(store, messageId, research)));
  }
  const tier = modelTier(store.get(), model);
  const r = await settled(() => Ask.run(store, {
    dealId: dealIdOf(scope),
    findingId: scope.kind === 'finding' ? scope.findingId : undefined,
    questionId: scope.kind === 'question' ? scope.questionId : undefined,
    message: text,
    history: prior.filter((m) => m.state === 'done').map((m) => ({ role: m.role, text: historyText(m) })),
    attachments, model: tier, runId: messageId, conversation: key,
    // the model service's conversation, as the last answer left it, is carried on
    ...((t) => (t ? { thread: t } : {}))(carriedThread(prior)),
  })).finally(() => {
    following = false;
    if (run.current()) setResearchSteps(store, messageId, null);
  });
  // apply only to the message this request was made for, if it is still pending
  const list = store.get().threads[key] ?? [];
  const stillPending = run.current() && samePerson(store.get().user?.name, person) && list.some(isPendingReply);
  run.finish();
  if (!stillPending) return ok(undefined);
  const messagesToSave = list.map((message) =>
    isPendingReply(message) ? answered(store, scope, message, r, tier) : message);
  const saved = await store.setThread(key, messagesToSave);
  // The save can outlast the signed-in person, whose conversation the follow-up work must not touch.
  if (!samePerson(store.get().user?.name, person)) return saved;
  if (r.ok && scope.kind === 'deal') await addTaken(store, scope.dealId, r.value.questions ?? [], messageId);
  if (r.ok && r.value.text.trim()) await proposeFor(store, scope, messageId);
  return saved;
}

/** Once an answer on a deal's or a finding's conversation finishes, the model proposes an open question (#1120). */
async function proposeFor(store: Store, scope: Scope, messageId: string) {
  if (scope.kind !== 'deal' && scope.kind !== 'finding') return;
  const key = convKey(scope);
  const list = store.get().threads[key] ?? [];
  const answer = list.find((message) => message.id === messageId && message.state === 'done');
  if (!answer) return;
  await proposeQuestion(store, key, scope.dealId, answer, answeredTexts(list));
}

type Replied = Awaited<ReturnType<Store['services']['ai']['answer']>>;

/**
 * What the model is shown of an earlier message: its text, and, for an answer that ended without one, its research
 * notes under a label, so a follow-up continues from what was found (they stay apart from the answer text elsewhere).
 */
function historyText(message: Message): string {
  if (!message.notes || message.ending === undefined) return message.text;
  const notes = `Research notes from an unfinished answer:\n${message.notes}`;
  return message.text ? `${message.text}\n\n${notes}` : notes;
}

/**
 * The pending message once its reply is in: the answer, with what the agent did, its conversation, and the action it
 * offered once checked (none when it offered none or the offer does not check out); or failed.
 */
function answered(store: Store, scope: Scope, pending: Message, replied: Replied, model: string): Message {
  // the failed message keeps the model chosen, so a retry asks the same one
  if (!replied.ok) return { ...pending, model, state: 'failed' };
  const { text, sources, research, thread, ending, notes } = replied.value;
  const offer = checkedOffer(store.get(), scope, replied.value.offer);
  return {
    ...pending, text, sources, model, ...(research ? { research } : {}), ...(thread ? { thread } : {}),
    ...(ending && ending !== 'answered' ? { ending } : {}), ...(notes ? { notes } : {}),
    ...(offer ? { offer } : {}), state: 'done',
  };
}
