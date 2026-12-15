import { combineErrors } from '../backend/sharedSavePlacement';
import { withStopSignal } from '../backend/signInToken';
import { endedByStop, stoppedFailure } from '../backend/stopped';
import { samePerson } from '../domain/names';
import {
  errorText, fail, failedWith, ok, resultError, type AgentMemoryChanges, type Failure, type Result,
} from '../domain/result';
import { Ask, modelTier } from './actions/ask';
import { checkedOffer } from './answerOffer';
import { applyAgentMemory, applyFailureMemory } from './agentMemory';
import { followResearch, setResearchSteps } from './chatResearch';
import {
  messageTarget, selectIn, targetIn, targetKey, type MessageTarget, type ReplySelection,
} from './conversationMessage';
import { queueConversationTurn, startConversationRun } from './conversationRuns';
import { convKey, dealIdOf, type Scope } from './conversationScope';
import { addTaken } from './pastedQuestions';
import { settled } from './settled';
import type { ConversationEvent, ConversationFollowUpInput } from '../ports/conversations';
import type { Message } from './state';
import type { Store } from './store';
import { proposeQuestion, questionsForSuggestion } from './suggestedQuestion';
import {
  answeredTexts, carriedSummary, carriedThread, transcriptEvents, versionedModelThread, versionedSummary,
} from './threads';
import { noted } from '../ports/errorNotes';
import { storeMap } from './storeMap';

type Origin = { person: string | undefined; event: ConversationEvent | undefined };
type AnswerOptions = { person: string | undefined; model?: string; live: () => boolean };

const activeAnswers = storeMap<Promise<Result<ReplySelection | undefined>>>();

export function answerWork(store: Store, key: string, target: MessageTarget) {
  return activeAnswers(store).get(JSON.stringify([key, targetKey(target)]));
}

export function answer(
  store: Store, scope: Scope, pending: Message, prompt: Message,
  attachments: { doc: string; docId: string }[], options: AnswerOptions,
) {
  const key = convKey(scope);
  const { person } = options;
  const event = store.services.conversations?.savedEvent?.(pending);
  const work = activeAnswers(store);
  const target = messageTarget(pending, event);
  const token = JSON.stringify([key, targetKey(target)]);
  const before = work.get(key);
  const queued = before ? queueConversationTurn(store, key, target) : undefined;
  // #2009: an answer outlives its request (a waiting chat ends it through Stop); it ends when the host stops. It is
  // its caller's own work, neither background work nor a shared read, so it keeps its caller's sign-in wait
  // (`store.detached` would drop it, `store.shared` would give it the host's): the caller hears of a pause, and
  // leaving releases the wait (decisions.md, #1739).
  const done = store.track(withStopSignal(store.stopping, async () => {
    if (before) await before.catch((error) => noted(error, 'waiting for the earlier answer'));
    queued?.leave();
    return settleTurn(store, scope, pending, { person, event }, options, queued?.turn.stop,
      (tier) => requestReply(store, scope, pending, prompt, attachments, tier, { person, event }));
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

// #2100: model admission can end, but the exact pending event still needs one terminal save.
async function settleTurn(
  store: Store, scope: Scope, pending: Message, origin: Origin, options: AnswerOptions,
  stop: { reason: unknown } | undefined, request: (tier: string) => ReturnType<typeof requestReply>,
) {
  const tier = modelTier(store.get(), options.model);
  const key = convKey(scope);
  const outcome = await settled(async () => ok(options.live() && !stop ? await request(tier) : null),
    (error) => failedWith('Running the conversation answer', error));
  const completed = outcome.ok ? outcome.value : undefined;
  if (!origin.event && outcome.ok && outcome.value === undefined) return ok(undefined);
  const reply = completed?.reply ?? { ...pending, model: tier, state: 'failed' as const };
  const saved = await saveReply(store, key, pending, reply, { ...origin, followUp: completed?.followUp });
  const failure = outcome.ok ? completed?.failure : outcome.error;
  const dealId = dealIdOf(scope);
  if (!saved.ok) return replySaveFailure(store, dealId, origin, saved.error, failure, completed?.result);
  if (dealId && failure?.agentMemory) {
    if (!endedByStop(fail(failure))) noted(resultError(failure), 'answering the conversation');
    return fail(await applyFailureMemory(store, dealId, failure, origin.person, 'The chat did not finish.'));
  }
  // #2009: the result carries the stop marker, but the exception rebuilt for the note does not.
  if (failure && !endedByStop(fail(failure))) noted(resultError(failure), 'answering the conversation');
  if (!outcome.ok) return outcome;
  if (stop) return stoppedFailure(stop.reason);
  if (!completed?.result || !saved.value || !samePerson(store.get().user?.name, origin.person)) return saved;
  const memory = dealId ? await applyAgentMemory(store, dealId, completed.result, origin.person) : ok({});
  if (!memory.ok) noted(resultError(memory.error), 'saving conversation memory changes');
  if (completed.unversioned) {
    await followUnversionedReply(store, scope, saved.value.target, completed.result);
  }
  return memory.ok ? ok({ ...saved.value, ...memory.value }) : memory;
}

async function replySaveFailure(
  store: Store, dealId: string | undefined, origin: Origin, save: Failure, answer: Failure | undefined,
  memory: AgentMemoryChanges | undefined,
) {
  const failure = answer ? combineReplyFailures(answer, save) : save;
  const agentMemory = answer?.agentMemory ?? memory;
  if (!dealId || !agentMemory) return fail(failure);
  noted(resultError(failure), 'saving the conversation reply');
  return fail(await applyFailureMemory(
    store, dealId, { ...failure, agentMemory }, origin.person, 'The chat reply could not be saved.',
  ));
}

// Decision: No error is thrown away. Keep the save refusal's kind and render both causes once.
function combineReplyFailures(answer: Failure, save: Failure) {
  const combined = combineErrors('Answering and saving the conversation reply', resultError(answer), resultError(save));
  const failure = { ...save, message: errorText(combined) };
  if ('cause' in failure) delete failure.cause;
  return failure;
}

async function requestReply(
  store: Store, scope: Scope, pending: Message, prompt: Message,
  attachments: { doc: string; docId: string }[], tier: string, origin: Origin,
) {
  const key = convKey(scope);
  const messageId = pending.id;
  const context = answerContext(store, key, pending, prompt, origin.event);
  if (!context) return;
  const { messages, prior, modelThread, summary, contextEvents } = context;
  const originalState = store.get();
  const run = startConversationRun(store, key, pending);
  const runId = targetKey(messageTarget(pending, origin.event));
  const ai = store.services.ai;
  // The Researching view shows these steps beside the message while the agent works.
  let following = !!ai.research;
  if (following) {
    store.track(followResearch(store, (id) => ai.research!(id), runId, () => following && run.current(),
      (research) => setResearchSteps(store, runId, research)));
  }
  const r = await settled(() => Ask.run(store, {
    dealId: dealIdOf(scope),
    findingId: scope.kind === 'finding' ? scope.findingId : undefined,
    questionId: scope.kind === 'question' ? scope.questionId : undefined,
    message: prompt.text,
    history: prior.filter((m) => m.state === 'done').map((m) => ({ id: m.id, role: m.role, text: historyText(m) })),
    ...(summary ? { summary } : {}),
    asked: prompt.id,
    attachments, model: tier, runId, conversation: key,
    // the model service's conversation, as the last answer left it, is carried on
    ...(modelThread ? { thread: modelThread } : {}),
  })).finally(() => {
    following = false;
    if (run.current()) setResearchSteps(store, runId, null);
  });
  const current = run.current();
  run.finish();
  if (!origin.event && (!current || !hasActivePending(store, key, messageId, origin.person))) return;
  const reply = answered(originalState, scope, pending, r, tier, contextEvents);
  const durableEffects = !!origin.event && !!store.services.conversations?.followUps;
  const followUp = r.ok && durableEffects ? replyFollowUp(originalState, scope, messages, reply, r.value.questions)
    : undefined;
  return {
    reply, followUp, result: r.ok ? r.value : undefined, unversioned: !durableEffects,
    failure: r.ok ? undefined : r.error,
  };
}

function answerContext(store: Store, key: string, pending: Message, prompt: Message, event?: ConversationEvent) {
  const messages = store.get().threads[key] ?? [];
  const eventOf = store.services.conversations?.savedEvent;
  const selected = selectIn(store, key, messageTarget(pending, event));
  const position = selected?.state === 'pending' ? messages.indexOf(selected) : -1;
  if (position < 0) return;
  const question = selectIn(store, key, targetIn(store, prompt));
  const linked = question ? messages.indexOf(question) : -1;
  const prior = messages.slice(0, linked < 0 ? position : linked);
  const modelThread = eventOf ? versionedModelThread(prior, eventOf) : carriedThread(prior);
  const summary = eventOf ? versionedSummary(prior, eventOf) : carriedSummary(prior);
  const contextEvents = eventOf ? transcriptEvents([...prior, prompt], eventOf) : undefined;
  return { messages, prior, modelThread, summary, contextEvents };
}

async function followUnversionedReply(
  store: Store, scope: Scope, target: MessageTarget, reply: Extract<Replied, { ok: true }>['value'],
) {
  if (scope.kind === 'deal') await addTaken(store, scope.dealId, reply.questions ?? [], target.id);
  if (reply.text.trim()) await proposeFor(store, scope, target);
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

function hasActivePending(store: Store, key: string, id: string, person: string | undefined) {
  const selected = selectIn(store, key, { id });
  return samePerson(person, store.get().user?.name) && selected?.role === 'ai' && selected.state === 'pending';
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
    const saved = await store.saveConversationReply(key, { ...reply, replaces: event }, person, followUp);
    return saved.ok ? ok({ target: messageTarget(reply, saved.value), snapshot: reply }) : saved;
  }
  // The local-only port has no independently versioned peer events.
  const list = store.get().threads[key] ?? [];
  if (!samePerson(person, store.get().user?.name)) return ok(undefined);
  const selected = selectIn(store, key, targetIn(store, pending));
  if (selected?.state !== 'pending' || selected.role !== 'ai') return ok(undefined);
  const saved = await store.setThread(key, list.map((message) => message === selected ? reply : message));
  return saved.ok ? ok({ target: messageTarget(reply), snapshot: reply }) : saved;
}

/** Once an answer on a deal's or a finding's conversation finishes, the model proposes an open question (#1120). */
async function proposeFor(store: Store, scope: Scope, target: MessageTarget) {
  if (scope.kind !== 'deal' && scope.kind !== 'finding') return;
  const key = convKey(scope);
  const list = store.get().threads[key] ?? [];
  const answer = selectIn(store, key, target);
  if (answer?.state !== 'done') return;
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
  const { text, sources, research, thread, summary, ending, notes } = replied.value;
  const offer = checkedOffer(state, scope, replied.value.offer);
  return {
    ...pending,
    text,
    sources,
    model,
    ...(research ? { research } : {}),
    ...(thread ? { thread } : {}),
    ...(summary ? { summary } : {}),
    ...(ending && ending !== 'answered' ? { ending } : {}),
    ...(notes ? { notes } : {}),
    ...(offer ? { offer } : {}),
    ...((thread || summary) && contextEvents ? { contextEvents } : {}),
    state: 'done',
  };
}
