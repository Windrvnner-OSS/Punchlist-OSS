import { conversationVersion, type ConversationEvent } from '../domain/conversationEvent';
import { samePerson } from '../domain/names';
import { resultValue } from '../domain/result';
import type { ConversationFollowUp, ConversationStore } from '../ports/conversations';
import { noted } from '../ports/errorNotes';
import { addPasted } from './pastedQuestions';
import type { Store } from './store';
import { finishedAnswer, proposeQuestion } from './suggestedQuestion';

type FollowUpPort = Required<Pick<ConversationStore, 'followUps' | 'followUpStatus' | 'dispatchFollowUp'>>;
type Effect = Parameters<FollowUpPort['dispatchFollowUp']>[1];
const work = new WeakMap<Store, Promise<void>>();
const activeJobs = new WeakMap<Store, Map<string, Promise<boolean>>>();
const notices = new WeakMap<Store, number>();

export function showHeldFollowUps(store: Store, held: boolean) {
  const notice = notices.get(store);
  if (held && notice === undefined) {
    const id = store.toast('Conversation follow-up is waiting for a verified save or dispatch record.',
      'warn', undefined, 'stays');
    if (id !== undefined) notices.set(store, id);
  } else if (!held && notice !== undefined) {
    store.hideToast(notice);
    notices.delete(store);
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
export function runConversationFollowUps(store: Store, event?: ConversationEvent) {
  const port = followUpPort(store.services.conversations);
  if (!port) return Promise.resolve();
  const person = store.get().user?.name;
  const current = () => samePerson(person, store.get().user?.name) && !store.readOnly() && !store.quiescing;
  if (event) {
    const version = conversationVersion(event);
    const job = port.followUps().find(({ message }) => message.event && conversationVersion(message.event) === version);
    if (job && current()) return runFollowUp(store, port, job, current).then(() => undefined);
    return Promise.resolve();
  }
  const next = (work.get(store) ?? Promise.resolve())
    .then(() => recoverFollowUps(store, port, current))
    .catch((error) => noted(error, 'recovering conversation follow-ups'));
  work.set(store, next);
  return next;
}

async function recoverFollowUps(store: Store, port: FollowUpPort, current: () => boolean) {
  if (!current()) return showHeldFollowUps(store, false);
  let held = false;
  for (const job of port.followUps()) {
    if (!current()) return;
    held = await runFollowUp(store, port, job, current) || held;
  }
  if (current()) showHeldFollowUps(store, held);
}

/** Foreground asks join only their own follow-up, even while background recovery handles another answer. */
function runFollowUp(
  store: Store, port: FollowUpPort, job: ConversationFollowUp, current: () => boolean,
) {
  const jobs = activeJobs.get(store) ?? new Map<string, Promise<boolean>>();
  activeJobs.set(store, jobs);
  let running = jobs.get(job.id);
  if (!running) {
    running = Promise.resolve().then(() => recoverFollowUp(store, port, job, current))
      .catch((error) => {
        noted(error, 'recovering conversation follow-up');
        return true;
      }).finally(() => jobs.delete(job.id));
    jobs.set(job.id, running);
  }
  return running;
}

async function recoverFollowUp(
  store: Store, port: FollowUpPort, { id, key, message, input }: ConversationFollowUp, current: () => boolean,
) {
  const remaining: Effect[] = [];
  if (input.taken.length && port.followUpStatus(id, 'taken') !== 'done') remaining.push('taken');
  if (input.suggestions.length && port.followUpStatus(id, 'suggestions') !== 'done') remaining.push('suggestions');
  if (!remaining.length) return false;
  if (!remaining.some((effect) => port.followUpStatus(id, effect) === 'ready')) return true;
  await store.loadDeal(input.dealId, { gaps: false });
  const ready = (effect: Effect) => {
    const state = store.get();
    if (!current() || !state.deals[input.dealId] || state.dealLoad[input.dealId] !== 'loaded') return false;
    if (effect === 'taken') return !store.sessionLoadPending();
    return !!store.services.ai.suggestQuestion && !!finishedAnswer(state, key, message.id, message.event);
  };
  const run = {
    taken: async () => { resultValue(await addPasted(store, input.dealId, input.taken, id)); },
    suggestions: () => proposeQuestion(store, key, input.dealId, message, new Set(), input.suggestions),
  };
  for (const effect of remaining) {
    if (port.followUpStatus(id, effect) !== 'ready') continue;
    const canDispatch = () => ready(effect);
    if (!canDispatch()) continue;
    await port.dispatchFollowUp(id, effect, run[effect], canDispatch)
      .catch((error) => noted(error, `recovering conversation follow-up ${effect}`));
  }
  return remaining.some((effect) => port.followUpStatus(id, effect) !== 'done');
}
