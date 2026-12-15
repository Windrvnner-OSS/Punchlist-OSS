/**
 * Draft all uses the shared job limit and reports how each eligible question ended (#1626).
 * Question changes go through RequestDraft/ApplyDraft so a stop leaves no write half-done.
 */
import { plainCited } from '../../domain/citedValue';
import { z } from 'zod';
import { dealMissing, defineAction } from '../action';
import { RequestDraft, canRequestDraft } from '../commands/drafts';
import { currentStopSignal } from '../../backend/signInToken';
import { combineCheckMemory } from '../../backend/agentCheck';
import { applyAgentMemory, type AgentMemory } from '../agentMemory';
import { isStopCut, onStop } from '../../backend/stopped';
import { dealQuestions } from '../state';
import { isDraftStale } from '../../domain/transitions';
import { fail, notFound, ok, rejected, type Result, failureText } from '../../domain/result';
import { noted } from '../../ports/errorNotes';
import type { Question } from '../../domain/model';
import type { Store } from '../store';
import { loadedDeal } from './loadedDeal';
import {
  draftMemoryEffect, draftRequestKey, endedEntry, retryKeptDraft, type DraftEnding,
} from './requestQuestionDraft';
import { storeMap } from '../storeMap';

type DraftAllEntry = DraftEnding;

const SIGN_IN_POLL_MS = 500;

/**
 * A draft that found nothing (`none`) is asked again by every Draft all, as the documents may have changed since:
 * Decision: new documents reopen every no-answer question. A found draft is kept until its question changes.
 */
export type SkipReason = 'notOpen' | 'blank' | 'answered' | 'draftKept';

/** Why Draft all passes a question over, or nothing when it drafts it (#295). */
export function skipReason(q: Question): SkipReason | undefined {
  if (!canRequestDraft(q)) return q.status === 'open' ? 'blank' : 'notOpen';
  if (plainCited(q.response).trim()) return 'answered';
  const asksAgain = !q.draft || q.draft.status === 'failed' || q.draft.status === 'none' || isDraftStale(q);
  return asksAgain ? undefined : 'draftKept';
}

export const eligibleForDraft = (q: Question) => skipReason(q) === undefined;

/** What the Draft all preview adds to its list: the open questions it leaves out, by id, and why (#295). */
export function draftAllImpact(questions: Question[]) {
  const leftOut: Record<'blank' | 'answered' | 'draftKept', string[]> = { blank: [], answered: [], draftKept: [] };
  let open = 0;
  for (const question of questions) {
    if (question.status !== 'open') continue;
    open += 1;
    const reason = skipReason(question);
    if (reason && reason !== 'notOpen') leftOut[reason].push(question.id);
  }
  const skipped = leftOut.blank.length + leftOut.answered.length + leftOut.draftKept.length;
  return { open, drafting: open - skipped, leftOut };
}

const stopsOf = storeMap<AbortController>();

export function stopDraftAll(store: Store, dealId: string) {
  const stops = stopsOf(store);
  const stop = stops.get(dealId);
  if (!stop || stop.signal.aborted) return false;
  stop.abort(new Error('Draft batch stopped'));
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
  while (store.readOnly() && !store.quiescing && !stops.get(dealId)?.signal.aborted) {
    waited = true;
    await store.wait(SIGN_IN_POLL_MS);
  }
  return waited;
}

type Held = (question: Question) => boolean;
type Tally = { refused: Map<string, string>; skipped: Set<string>; memory: AgentMemory[] };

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
    onEffect: draftMemoryEffect((result) => { tally.memory.push(result); }),
  });
  if (!requested.ok && store.readOnly()) return false;
  if (requested.ok) {
    await store.settled(requested.value.opId);
  } else if (requested.error === worklistChanged) {
    tally.skipped.add(question.id);
  } else {
    tally.refused.set(question.id, failureText(requested.error));   // refused (a paused deal, say): failed, with why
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
  return store.quiescing || stopsOf(store).get(dealId)?.signal.aborted || (!pauseForSignIn && !!store.readOnly());
}

/** Recheck the question after waiting for admission or for sign-in (#1739). */
async function draftJob(
  store: Store, dealId: string, question: Question, held: Held, tally: Tally, pauseForSignIn: boolean,
  approved?: Held,
) {
  while (!batchStopped(store, dealId, pauseForSignIn)) {
    if (pauseForSignIn && await waitForSignIn(store, dealId)) continue;
    if (batchStopped(store, dealId, pauseForSignIn)) break;
    const now = stillToDraft(store, dealId, question, held);
    if (!now) tally.skipped.add(question.id);
    else if (!retryKeptDraft(store, now.draft?.opId) && !await askOne(store, dealId, question, tally, approved)) {
      continue;
    }
    countDone(store, dealId);
    return;
  }
  tally.skipped.add(question.id);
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

async function draftBatch(
  store: Store, dealId: string, held: Held | undefined, pauseForSignIn: boolean, approved?: Question[],
): Promise<Result<DraftAllEntry[]>> {
  const stops = stopsOf(store);
  if (stops.has(dealId)) return fail(rejected('A draft batch is already running for this deal'));
  const stop = new AbortController();
  stops.set(dealId, stop);
  let release: () => void = () => undefined;
  try {
    const isHeld = held ?? (() => false);
    const todo = approved ?? dealQuestions(store.get(), dealId).filter((q) => eligibleForDraft(q) && !isHeld(q));
    if (!todo.length) return ok([]);
    store.activity({ batch: { dealId, total: todo.length, done: 0, stopping: false } });
    // #2009: the stop of the request that runs the batch (its caller's connection closing, or the host closing) is
    // the batch's own stop: workers start no new draft, and the drafts in flight end under that same signal
    release = onStop(currentStopSignal(), () => void stopDraftAll(store, dealId));
    const person = store.get().user?.name;
    const tally: Tally = { refused: new Map(), skipped: new Set(), memory: [] };
    const guard = approved || held ? isHeld : undefined;
    const started = new Set<string>();
    await store.services.ai.jobs.map(todo, async (question) => {
      started.add(question.id);
      await draftJob(store, dealId, question, isHeld, tally, pauseForSignIn, guard);
    }, stop.signal, 0).catch((error) => {
      if (!isStopCut(error)) throw error;
      noted(error, 'stopping draft jobs');
    });
    for (const question of todo) {
      if (!started.has(question.id)) tally.skipped.add(question.id);
    }
    const entries = entriesOf(store, todo, tally);
    return await finishDraftBatch(store, dealId, entries, tally.memory, person);
  } finally {
    release();
    stops.delete(dealId);
    if (store.get().activity.batch?.dealId === dealId) store.activity({ batch: null });
  }
}

/** Keep the per-question output and include the batch's single memory receipt on its last row. */
async function finishDraftBatch(
  store: Store, dealId: string, entries: DraftAllEntry[], results: AgentMemory[], person: string | undefined,
): Promise<Result<DraftAllEntry[]>> {
  if (!results.length) return ok(entries);
  const applied = await applyAgentMemory(store, dealId, combineCheckMemory(results), person);
  if (!applied.ok) return applied;
  Object.assign(entries.at(-1)!, applied.value);
  return ok(entries);
}

export const DraftAll = defineAction({
  name: 'DraftAll',
  description: 'Draft a response for every open question without one: how each ended, one entry per question',
  confirms: true,
  stoppable: true,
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
    const { dealId } = input;
    if (!stopDraftAll(store, dealId)) return fail(notFound('No running draft batch', dealId));
    // Only one batch can run per deal. Its Draft All caller still gets every question's outcome.
    return ok({ outcome: 'stopped' as const, dealId });
  },
});
