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
import type { ConversationEvent, ConversationFollowUpInput } from '../ports/conversations';
import type { Message } from './state';
import type { Store } from './store';
import { proposeQuestion, questionsForSuggestion } from './suggestedQuestion';
import { answeredTexts, carriedThread, transcriptEvents, versionedModelThread } from './threads';
import { noted } from '../ports/errorNotes';

const activeAnswers = new WeakMap<Store, Map<string, Promise<Result<void>>>>();

export function answerWork(store: Store, key: string, messageId: string) {
  return activeAnswers.get(store)?.get(JSON.stringify([key, messageId]));
}

export function answer(
  store: Store, scope: Scope, pending: Message, text: string,
  attachments: { doc: string; docId: string }[], model?: string,
  live = () => true,
) {
  const key = convKey(scope);
  const messageId = pending.id;
  const person = store.get().user?.name;
  const event = store.services.conversations?.savedEvent?.(pending);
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
    if (queued?.turn.stop) {
      return stoppedInQueue(store, scope, pending, { person, event }, queued.turn.stop.reason, model);
    }
    return answerTurn(store, scope, pending, text, attachments, model, { person, event });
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
async function stoppedInQueue(
  store: Store, scope: Scope, pending: Message,
  origin: { person: string | undefined; event: ConversationEvent | undefined }, reason: unknown, model?: string,
) {
  const tier = modelTier(store.get(), model);
  const reply = { ...pending, model: tier, state: 'failed' as const };
  const saved = await saveReply(store, convKey(scope), pending, reply, origin);
  return saved.ok ? stoppedFailure(reason) : saved;
}

async function answerTurn(
  store: Store, scope: Scope, pending: Message, text: string,
  attachments: { doc: string; docId: string }[], model: string | undefined,
  origin: { person: string | undefined; event: ConversationEvent | undefined },
) {
  const key = convKey(scope);
  const messageId = pending.id;
  const context = answerContext(store, key, pending, origin.event);
  if (!context) return ok(undefined);
  const { messages, prior, modelThread, contextEvents } = context;
  const originalState = store.get();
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
    ...(modelThread ? { thread: modelThread } : {}),
  })).finally(() => {
    following = false;
    if (run.current()) setResearchSteps(store, messageId, null);
  });
  const current = run.current();
  run.finish();
  if (!origin.event && (!current || !hasActivePending(store, key, messageId, origin.person))) return ok(undefined);
  const reply = answered(originalState, scope, pending, r, tier, contextEvents);
  const durableEffects = !!origin.event && !!store.services.conversations?.followUps;
  const followUp = r.ok && durableEffects ? replyFollowUp(originalState, scope, messages, reply, r.value.questions)
    : undefined;
  const saved = await saveReply(store, key, pending, reply, { ...origin, followUp });
  if (durableEffects || !saved.ok || !samePerson(store.get().user?.name, origin.person)) return saved;
  if (r.ok) await followUnversionedReply(store, scope, messageId, r.value);
  return saved;
}

function answerContext(store: Store, key: string, pending: Message, event?: ConversationEvent) {
  const messages = store.get().threads[key] ?? [];
  const eventOf = store.services.conversations?.savedEvent;
  const position = messages.findIndex((message) => message === pending ||
    (event && sameEvent(eventOf?.(message), event)));
  if (position < 0) return;
  const linked = pending.replyTo ? messages.findIndex((message) => message.id === pending.replyTo) : -1;
  const prompt = linked < 0 ? position - 1 : linked;
  const prior = messages.slice(0, Math.max(0, prompt));
  const modelThread = eventOf ? versionedModelThread(prior, eventOf) : carriedThread(prior);
  const contextEvents = eventOf && prompt >= 0 ? transcriptEvents([...prior, messages[prompt]], eventOf) : undefined;
  return { messages, prior, modelThread, contextEvents };
}

async function followUnversionedReply(
  store: Store, scope: Scope, messageId: string, reply: Extract<Replied, { ok: true }>['value'],
) {
  if (scope.kind === 'deal') await addTaken(store, scope.dealId, reply.questions ?? [], messageId);
  if (reply.text.trim()) await proposeFor(store, scope, messageId);
}

function replyFollowUp(
  state: ReturnType<Store['get']>, scope: Scope, messages: Message[], reply: Message, questions: string[] = [],
): ConversationFollowUpInput | undefined {
  if (scope.kind !== 'deal' && scope.kind !== 'finding') return;
  const taken = scope.kind === 'deal' ? questions : [];
  const suggestions = reply.text.trim()
    ? questionsForSuggestion(state, scope.dealId, reply.id, answeredTexts([...messages, reply])) : [];
  if (taken.length || suggestions.length) return { dealId: scope.dealId, taken, suggestions };
}

function sameEvent(left: ConversationEvent | undefined, right: ConversationEvent) {
  return left?.id === right.id && left.digest === right.digest;
}

function pendingReply(message: Message, id: string) {
  return message.id === id && message.role === 'ai' && message.state === 'pending';
}

function hasActivePending(store: Store, key: string, id: string, person: string | undefined) {
  return samePerson(person, store.get().user?.name) &&
    !!store.get().threads[key]?.some((message) => pendingReply(message, id));
}

async function saveReply(
  store: Store, key: string, pending: Message, reply: Message,
  { person, event, followUp }: {
    person: string | undefined;
    event: ConversationEvent | undefined;
    followUp?: ConversationFollowUpInput;
  },
) {
  if (event) {
    return store.saveConversationReply(key, { ...reply, replaces: event }, person, followUp);
  }
  // The local-only port has no independently versioned peer events.
  const list = store.get().threads[key] ?? [];
  if (!samePerson(person, store.get().user?.name)) return ok(undefined);
  const matches = (message: Message) => pendingReply(message, pending.id);
  if (!list.some(matches)) return ok(undefined);
  return store.setThread(key, list.map((message) => matches(message) ? reply : message));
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
function answered(
  state: ReturnType<Store['get']>, scope: Scope, pending: Message, replied: Replied, model: string,
  contextEvents?: ConversationEvent[],
): Message {
  // the failed message keeps the model chosen, so a retry asks the same one
  if (!replied.ok) return { ...pending, model, state: 'failed' };
  const { text, sources, research, thread, ending, notes } = replied.value;
  const offer = checkedOffer(state, scope, replied.value.offer);
  return {
    ...pending, text, sources, model, ...(research ? { research } : {}), ...(thread ? { thread } : {}),
    ...(ending && ending !== 'answered' ? { ending } : {}), ...(notes ? { notes } : {}),
    ...(offer ? { offer } : {}), ...(thread && contextEvents ? { contextEvents } : {}), state: 'done',
  };
}
