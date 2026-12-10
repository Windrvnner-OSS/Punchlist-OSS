import { conversationVersion, type ConversationEvent } from '../domain/conversationEvent';
import { samePerson } from '../domain/names';
import { errorChainText } from '../domain/result';
import type { ConversationFollowUp, ConversationStore, FollowUpStatus } from '../ports/conversations';
import { noted } from '../ports/errorNotes';
import { addTakenFollowUp } from './pastedQuestions';
import type { Store } from './store';
import { finishedAnswer, proposeQuestion } from './suggestedQuestion';

type FollowUpPort = Required<Pick<ConversationStore, 'followUps' | 'followUpStatus' | 'dispatchFollowUp'>>;
type Effect = Parameters<FollowUpPort['dispatchFollowUp']>[1];
export type FollowUpResume = 'explicit' | 'passive';
const work = new WeakMap<Store, Promise<void>>();
const activeJobs = new WeakMap<Store, Map<string, Promise<void>>>();
const notices = new WeakMap<Store, Map<string, { id: number; text: string }>>();

export function showHeldFollowUps(store: Store) {
  for (const notice of notices.get(store)?.values() ?? []) store.hideToast(notice.id);
  notices.delete(store);
}

function showFollowUp(store: Store, id: string, effect: Effect, status: FollowUpStatus) {
  const key = JSON.stringify([id, effect]);
  const shown = notices.get(store) ?? new Map<string, { id: number; text: string }>();
  notices.set(store, shown);
  const old = shown.get(key);
  const text = status.kind !== 'done' && status.cause
    ? `Conversation follow-up ${effect} is ${status.kind}: ${status.cause} (save ${id})` : undefined;
  if (old?.text === text) return;
  if (old) store.hideToast(old.id);
  shown.delete(key);
  if (text) {
    const toast = store.toast(text, 'warn', undefined, 'stays');
    if (toast !== undefined) shown.set(key, { id: toast, text });
  }
}

function followUpPort(port: ConversationStore | undefined): FollowUpPort | undefined {
  if (port?.followUps && port.followUpStatus && port.dispatchFollowUp) {
    return {
      followUps: port.followUps.bind(port), followUpStatus: port.followUpStatus.bind(port),
      dispatchFollowUp: port.dispatchFollowUp.bind(port),
    };
  }
}

/** Serialize recovery so an answer finished during another follow-up is still processed. */
export function runConversationFollowUps(
  store: Store, event?: ConversationEvent, resume: FollowUpResume = 'explicit',
) {
  const port = followUpPort(store.services.conversations);
  if (!port) return Promise.resolve();
  const person = store.get().user?.name;
  const current = () => samePerson(person, store.get().user?.name) && !store.readOnly() && !store.quiescing;
  if (event) {
    const version = conversationVersion(event);
    const job = port.followUps().find(({ message }) => message.event && conversationVersion(message.event) === version);
    if (job && current()) return runFollowUp(store, port, job, current);
    return Promise.resolve();
  }
  // Freeze the jobs at resume so a new ask cannot retry a release from its own answer.
  const jobs = port.followUps();
  const next = (work.get(store) ?? Promise.resolve())
    .then(() => recoverFollowUps(store, port, jobs, current, resume))
    .catch((error) => noted(error, 'recovering conversation follow-ups'));
  work.set(store, next);
  return next;
}

async function recoverFollowUps(
  store: Store, port: FollowUpPort, jobs: ConversationFollowUp[], current: () => boolean, resume: FollowUpResume,
) {
  for (const job of jobs) {
    if (!current()) return;
    await runFollowUp(store, port, job, current, resume);
  }
}

/** Foreground asks join only their own follow-up, even while background recovery handles another answer. */
function runFollowUp(
  store: Store, port: FollowUpPort, job: ConversationFollowUp,
  current: () => boolean, resume: FollowUpResume = 'explicit',
) {
  const jobs = activeJobs.get(store) ?? new Map<string, Promise<void>>();
  activeJobs.set(store, jobs);
  let running = jobs.get(job.id);
  if (!running) {
    running = Promise.resolve().then(() => recoverFollowUp(store, port, job, current, resume))
      .catch((error) => {
        noted(error, 'recovering conversation follow-up');
      }).finally(() => jobs.delete(job.id));
    jobs.set(job.id, running);
  }
  return running;
}

async function recoverFollowUp(
  store: Store, port: FollowUpPort, { id, key, message, input }: ConversationFollowUp,
  current: () => boolean, resume: FollowUpResume,
) {
  const effects: Effect[] = [];
  if (input.taken.length) effects.push('taken');
  if (input.suggestions.length) effects.push('suggestions');
  const eligible = (effect: Effect) => {
    const status = port.followUpStatus(id, effect);
    return status.kind === 'ready' && (resume === 'explicit' || status.cause === undefined);
  };
  if (effects.some(eligible)) {
    await store.loadDeal(input.dealId, { gaps: false });
  }
  const ready = (effect: Effect) => {
    const state = store.get();
    if (!current() || !state.deals[input.dealId] || state.dealLoad[input.dealId] !== 'loaded') return false;
    if (effect === 'taken') return !store.sessionLoadPending();
    return !!store.services.ai.suggestQuestion && !!finishedAnswer(state, key, message.id, message.event);
  };
  const run = {
    taken: () => addTakenFollowUp(store, input.dealId, input.taken, id, current),
    suggestions: () => proposeQuestion(store, key, input.dealId, message, new Set(), input.suggestions, current),
  };
  for (const effect of effects) {
    if (!current()) return;
    await recoverEffect(store, port, id, effect, run[effect], () => eligible(effect) && ready(effect), current);
  }
}

async function recoverEffect(
  store: Store, port: FollowUpPort, id: string, effect: Effect,
  run: Parameters<FollowUpPort['dispatchFollowUp']>[2], ready: () => boolean, current: () => boolean,
) {
  let failure: string | undefined;
  try {
    if (port.followUpStatus(id, effect).kind === 'ready' && ready()) {
      await port.dispatchFollowUp(id, effect, run, ready);
    }
  } catch (error) {
    noted(error, `recovering conversation follow-up ${effect}`);
    failure = errorChainText(error);
  }
  if (!current()) return;
  const status = port.followUpStatus(id, effect);
  showFollowUp(store, id, effect, status.kind === 'ready' && failure && !status.cause
    ? { kind: 'ready', cause: failure } : status);
}
