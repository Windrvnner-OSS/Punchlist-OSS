/**
 * Draft all: request a draft for every eligible open question, four in flight, stoppable, and say how each ended
 * (#1626). Progress lives in UI state; every change to a question still goes through RequestDraft/ApplyDraft, so a
 * stopping or restarting leaves no write half-done.
 */
import { z } from 'zod';
import { dealMissing, defineAction } from '../action';
import { RequestDraft, canRequestDraft } from '../commands/drafts';
import { currentStopSignal } from '../../backend/signInToken';
import { dealQuestions } from '../state';
import { isDraftStale } from '../../domain/transitions';
import { fail, notFound, ok, rejected, type Result } from '../../domain/result';
import type { Question } from '../../domain/model';
import type { Store } from '../store';
import { loadedDeal } from './loadedDeal';
import { draftRequestKey, endedEntry, retryKeptDraft, type DraftEnding } from './requestQuestionDraft';

type DraftAllEntry = DraftEnding;

const WORKERS = 4;
const SIGN_IN_POLL_MS = 500;

/**
 * A draft that found nothing (`none`) is asked again by every Draft all, as the documents may have changed since:
 * Decision: new documents reopen every no-answer question. A found draft is kept until its question changes.
 */
export const eligibleForDraft = (q: Question) => canRequestDraft(q) && !q.response.trim()
  && (!q.draft || q.draft.status === 'failed' || q.draft.status === 'none' || isDraftStale(q));

const batchStops = new WeakMap<Store, Map<string, boolean>>();

function stopsOf(store: Store): Map<string, boolean> {
  const stops = batchStops.get(store);
  if (stops) return stops;
  const added = new Map<string, boolean>();
  batchStops.set(store, added);
  return added;
}

export function stopDraftAll(store: Store, dealId: string) {
  const stops = stopsOf(store);
  if (stops.get(dealId) !== false) return false;
  stops.set(dealId, true);
  store.activity(({ batch }) => ({
    batch: batch?.dealId === dealId ? { ...batch, stopping: true } : batch,
  }));
  return true;
}

/** Advance draft-batch progress after processing one question. */
function countDone(store: Store, dealId: string) {
  store.activity(({ batch }) => ({
    batch: batch?.dealId === dealId ? { ...batch, done: batch.done + 1 } : batch,
  }));
}

/**
 * While nobody is signed in (read-only), the batch waits for the sign-in and then carries on, as calls under way
 * do; Stop still ends it (decisions: "Intelligence sign-in"). Whether it waited.
 */
async function waitForSignIn(store: Store, dealId: string): Promise<boolean> {
  let waited = false;
  const stops = stopsOf(store);
  while (store.readOnly() && !store.quiescing && !stops.get(dealId)) {
    waited = true;
    await store.wait(SIGN_IN_POLL_MS);
  }
  return waited;
}

type Held = (question: Question) => boolean;
type Tally = { refused: Map<string, string>; skipped: Set<string> };

/** The question as it is now when its turn comes, or nothing when a draft would no longer be right for it. */
function stillToDraft(store: Store, dealId: string, question: Question, held: Held): Question | undefined {
  // A response saved since the batch began is never replaced by a draft.
  const now = store.get().questions[question.id];
  if (now?.dealId !== dealId || !eligibleForDraft(now)) return undefined;
  if (held(now)) return undefined;
  return now;
}

/** Ask the model for one question's draft and wait for it; false when signed out just now, so its turn comes again. */
async function askOne(
  store: Store, dealId: string, question: Question, tally: Tally, approved?: Held,
): Promise<boolean> {
  const request = { dealId, questionId: question.id, empty: true };
  const command = approved ? guardedBatchDraft(store, question, approved) : RequestDraft;
  const requested = await store.dispatch(command, request, {
    quiet: true, idempotencyKey: draftRequestKey(question.id),
  });
  if (!requested.ok && store.readOnly()) return false;
  if (requested.ok) {
    await store.settled(requested.value.opId);
  } else if (requested.error === worklistChanged) {
    tally.skipped.add(question.id);
  } else {
    tally.refused.set(question.id, requested.error.message);   // refused (a paused deal, say): failed, with why
  }
  return true;
}

const worklistChanged = rejected('This question changed after the batch was approved');

// #1739: A worker can wait behind another write on the same question before its plan runs.
function guardedBatchDraft(store: Store, question: Question, approved: Held): typeof RequestDraft {
  return {
    ...RequestDraft,
    plan(state, input, context) {
      const denied = store.commandAdmission(RequestDraft.name, { quiet: true });
      if (denied) return denied;
      const current = stillToDraft(store, input.dealId, question, approved);
      if (!current) return fail(worklistChanged);
      return RequestDraft.plan(state, input, context);
    },
  };
}

// #1739: Hosted batches report skipped turns on sign-out so the host can drain its admitted work.
function batchStopped(store: Store, dealId: string, pauseForSignIn: boolean) {
  return store.quiescing || stopsOf(store).get(dealId) || (!pauseForSignIn && !!store.readOnly());
}

/** A worker: takes questions off the queue until it is empty or the batch is stopped. */
async function work(
  store: Store, dealId: string, queue: Question[], held: Held, tally: Tally, pauseForSignIn: boolean,
  approved?: Held,
) {
  while (queue.length) {
    if (batchStopped(store, dealId, pauseForSignIn)) {
      for (const left of queue.splice(0)) tally.skipped.add(left.id);
      break;
    }
    const question = queue.shift()!;
    // Recheck held text and the record after waiting. Both can change while signed out.
    if ((pauseForSignIn && await waitForSignIn(store, dealId)) || batchStopped(store, dealId, pauseForSignIn)) {
      queue.unshift(question);
      continue;
    }
    const now = stillToDraft(store, dealId, question, held);
    if (!now) {
      tally.skipped.add(question.id);
      countDone(store, dealId);
      continue;
    }
    // a draft whose text came back but could not be saved is written from that text, not asked of the model again
    const kept = retryKeptDraft(store, now.draft?.opId);
    if (!kept && !(await askOne(store, dealId, question, tally, approved))) {
      queue.unshift(question);
      continue;
    }
    countDone(store, dealId);
  }
}

/** How each question the batch took on ended: by how its draft ended, never "without an answer" for an error. */
function entriesOf(store: Store, todo: Question[], tally: Tally): DraftAllEntry[] {
  const now = store.get().questions;
  return todo.map((question) => {
    if (tally.skipped.has(question.id)) return { questionId: question.id, outcome: 'skipped' as const };
    const refusal = tally.refused.get(question.id);
    if (refusal !== undefined) return { questionId: question.id, outcome: 'failed' as const, error: refusal };
    return endedEntry(question.id, now[question.id]);
  });
}

/**
 * The batch itself. `held`: a question whose response box holds text that is not saved, which a draft would hide: it
 * is left alone too. The recorded batch ends here, however the run ends.
 */
export function runDraftAll(
  store: Store, dealId: string, held?: Held, pauseForSignIn = true, approved?: Question[],
): Promise<Result<DraftAllEntry[]>> {
  return store.track(draftBatch(store, dealId, held, pauseForSignIn, approved));
}

/**
 * #2009: the stop of the request that runs the batch (its caller's connection closing, or the host closing) is the
 * batch's own stop: workers start no new draft, and the drafts in flight end because they run under that same signal.
 * Returns the release of the listener.
 */
function stopWithRequest(store: Store, dealId: string): () => void {
  const request = currentStopSignal();
  if (!request) return () => undefined;
  const stop = () => void stopDraftAll(store, dealId);
  if (request.aborted) stop();
  request.addEventListener('abort', stop, { once: true });
  return () => request.removeEventListener('abort', stop);
}

async function draftBatch(
  store: Store, dealId: string, held: Held | undefined, pauseForSignIn: boolean, approved?: Question[],
): Promise<Result<DraftAllEntry[]>> {
  const stops = stopsOf(store);
  if (stops.has(dealId)) return fail(rejected('A draft batch is already running for this deal'));
  stops.set(dealId, false);
  let release: () => void = () => undefined;
  try {
    const isHeld = held ?? (() => false);
    const todo = approved ?? dealQuestions(store.get(), dealId).filter((q) => eligibleForDraft(q) && !isHeld(q));
    if (!todo.length) return ok([]);
    store.activity({ batch: { dealId, total: todo.length, done: 0, stopping: false } });
    release = stopWithRequest(store, dealId);
    const tally: Tally = { refused: new Map(), skipped: new Set() };
    const queue = todo.slice();
    // Keep the deal reserved until every worker has stopped, even if one throws (#1708).
    const guard = approved || held ? isHeld : undefined;
    const runWorker = () => work(store, dealId, queue, isHeld, tally, pauseForSignIn, guard).catch((error) => {
      stops.set(dealId, true);
      throw error;
    });
    const workers = Array.from({ length: WORKERS }, runWorker);
    const finished = await Promise.allSettled(workers);
    const failed = finished.find((worker) => worker.status === 'rejected');
    if (failed) throw failed.reason;
    return ok(entriesOf(store, todo, tally));
  } finally {
    release();
    stops.delete(dealId);
    if (store.get().activity.batch?.dealId === dealId) store.activity({ batch: null });
  }
}

export const DraftAll = defineAction({
  name: 'DraftAll',
  description: 'Draft a response for every open question without one: how each ended, one entry per question',
  confirms: true,
  input: z.object({ dealId: z.string().min(1).describe('The deal whose open questions are drafted') }),
  async run(store, input, mode) {
    const missing = dealMissing(store, input.dealId);
    if (missing) return missing;
    // #1739: A cold host must read the deal's questions before counting eligible drafts.
    if (store.get().dealLoad[input.dealId] !== 'loaded') {
      const loaded = await loadedDeal(store, input.dealId);
      if (!loaded.ok) return loaded;
    }
    return runDraftAll(store, input.dealId, undefined, mode !== 'hosted');
  },
});

export const StopDraftAll = defineAction({
  name: 'StopDraftAll',
  description: 'Stop the running Draft All batch for a deal; questions it had not reached are left as they were',
  confirms: false,
  input: z.object({ dealId: z.string().min(1).describe('The deal whose Draft All batch is stopped') }),
  async run(store, input) {
    // #1739: The stop claims synchronously, including while the batch is paused for sign-in.
    return stopDraftAll(store, input.dealId) ? ok(null) : fail(notFound('No running draft batch', input.dealId));
  },
});
