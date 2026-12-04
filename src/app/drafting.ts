/**
 * Draft all: request a draft for every eligible open question, four in flight,
 * stoppable. Progress lives in UI state; every change to a question still goes
 * through RequestDraft/ApplyDraft, so a stop or a reload leaves nothing half-done.
 */
import type { Store } from './store';
import { settled } from './settled';
import { AcceptDraft, canRequestDraft } from './commands/drafts';
import { eligibleForDraft, runDraftAll, stopDraftAll, typingIn } from './actions/draftAll';
import { requestDraft, requestQuestionDraft } from './actions/requestQuestionDraft';
import { SetResponse } from './commands/questions';
import { isChangedElsewhere } from './changedElsewhere';
import { qaKept, type State } from './state';
import { chooseVersion, type VersionPick } from './qaLog';
import { hasTexts, keptDrafts } from './keptText';
import { windowCatalog } from './windowCatalog';
import {
  clearResolvedSides, mergeFields, mergeSides, settleMergeSides, type MergeFields, type MergeSide,
} from './mergeSideDrafts';
import type { handFieldText } from './fieldDrafts';
import type { Question } from '../domain/model';
import { fail, rejected, type Result } from '../domain/result';
import type { Services } from '../ports';

export { canRequestDraft };

export { eligibleForDraft, stopDraftAll, typingIn };
export { requestDraft, requestQuestionDraft };

export function draftReplacesResponse(question: Pick<Question, 'response'>, typed: string): boolean {
  return !!typed.trim() || !!question.response.trim();
}

type DraftReplacement = { typed: string; over: string; elsewhere: boolean };
type DraftAcceptance =
  | { kind: 'accepted'; opId: string }
  | { kind: 'reported' }
  | { kind: 'responseChanged' }
  | { kind: 'textNotSaved' }
  | { kind: 'refused'; message: string };

/** Save confirmed text before replacing it so Undo restores it. Each write checks the response it was based on. */
export async function useQuestionDraft(
  store: Store, question: Pick<Question, 'dealId' | 'id'>, replacement?: DraftReplacement,
): Promise<DraftAcceptance> {
  const target = { dealId: question.dealId, questionId: question.id };
  if (!replacement) {
    const result = await store.dispatch(AcceptDraft, target);
    return result.ok ? { kind: 'accepted', opId: result.value.opId } : { kind: 'reported' };
  }
  if (replacement.elsewhere) return { kind: 'responseChanged' };

  const current = store.get().questions[question.id];
  const result = await saveThenAcceptDraft({
    save: current && replacement.typed !== current.response
      ? () => store.dispatch(SetResponse, { ...target, response: replacement.typed }, {
        quiet: true, over: replacement.over,
      })
      : undefined,
    accept: () => store.dispatch(AcceptDraft, { ...target, replace: true, over: replacement.typed }, {
      quiet: true,
    }),
  }, (saved) => ({ ...saved, saveFailed: true }));
  if ('saveFailed' in result) return { kind: isChangedElsewhere(result.error) ? 'responseChanged' : 'textNotSaved' };
  if (result.ok) return { kind: 'accepted', opId: result.value.opId };
  if (isChangedElsewhere(result.error)) return { kind: 'responseChanged' };
  return { kind: 'refused', message: result.error.message };
}

// #1739: The acceptance uses only editor text that the first write successfully saved.
export async function saveThenAcceptDraft<S, A, F = Extract<Result<never>, { ok: false }>>(
  steps: { save?: () => Promise<Result<S>>; accept(saved: S | undefined): Promise<Result<A>> },
  saveFailure?: (failure: Extract<Result<never>, { ok: false }>) => F,
): Promise<Result<A> | F> {
  if (!steps.save) return steps.accept(undefined);
  const saved = await steps.save();
  if (!saved.ok) return saveFailure ? saveFailure(saved) : saved;
  return steps.accept(saved.value);
}

/** Draft all in the window: the batch runs as the action does, then one toast says how the questions ended. */
export async function draftAll(store: Store, dealId: string, held?: (q: Question) => boolean) {
  const result = await runDraftAll(store, dealId, held);
  if (!result.ok) return;
  const entries = result.value;
  if (!entries.length) {
    store.toast('Nothing left to draft', 'done');
    return entries;
  }
  const count = (outcome: string) => entries.filter((entry) => entry.outcome === outcome).length;
  const drafted = count('drafted');
  const none = count('noAnswer');
  const failed = count('failed');
  const pending = count('stillDrafting');
  const skipped = count('skipped');
  const counts = [`${drafted} drafted`, none && `${none} without an answer`, failed && `${failed} failed`,
    pending && `${pending} still drafting`, skipped && `${skipped} skipped`].filter(Boolean).join(' · ');
  store.toast(counts + (drafted ? '; review and accept' : ''), failed ? 'warn' : 'done');
  return entries;
}

type MergeDraft = { text: string; ai: string };
type MergeModel = NonNullable<Services['ai']['merge']>;

let keptMerges: Map<string, MergeDraft> | undefined;
// Keep the existing keys and load them after kept text is initialized.
const mergeDrafts = () => keptMerges ??= keptDrafts('qa-merge', hasTexts('text', 'ai'));
const merging = new Set<string>();
const mergeListeners = new Set<(questionId: string, error?: string) => void>();

/** Load both maps before recovery can move saved drafts to the copied questions' IDs. */
export function initializeResponseMergeDrafts() {
  mergeDrafts();
  mergeSides();
}

export function responseMergeView(questionId: string) {
  const draft = mergeDrafts().get(questionId);
  return {
    draft, hasDraft: !!draft?.text.trim(),
    busy: merging.has(questionId), fields: mergeFields(mergeSides().get(questionId)),
  };
}

export function editResponseMerge(questionId: string, text: string) {
  const drafts = mergeDrafts();
  drafts.set(questionId, { text, ai: drafts.get(questionId)?.ai ?? '' });
}

/** The open dialog's choices can outlive the kept copy after a peer resolves the question. */
export function setResponseMergeSide(questionId: string, shown: MergeFields, field: string, side: MergeSide) {
  const fields = { ...shown, [field]: side };
  mergeSides().set(questionId, fields);
  return fields;
}

export function watchResponseMerges(listener: (questionId: string, error?: string) => void) {
  mergeListeners.add(listener);
  return () => { mergeListeners.delete(listener); };
}

/** Select a kept draft, wait for an in-flight one, or draft from the versions shown. */
export function selectResponseMerge(
  store: Store, question: Question, logText: string, again = false,
): { text: string; busy: boolean } | undefined {
  const { draft, hasDraft, busy } = responseMergeView(question.id);
  const text = draft?.text ?? '';
  if (!again && hasDraft && !busy) return { text, busy: false };
  const ai = store.services.ai;
  if (!ai.merge) return;
  if (!busy) {
    merging.add(question.id);
    const input = { dealId: question.dealId, question: question.text, app: question.response, log: logText };
    void finishResponseMerge(store, question.id, ai.merge.bind(ai), input, text);
  }
  return { text, busy: true };
}

async function finishResponseMerge(
  store: Store, questionId: string, model: MergeModel, input: Parameters<MergeModel>[0], before: string,
) {
  const result = await settled(() => model(input));
  merging.delete(questionId);
  const drafts = mergeDrafts();
  const state = store.get();
  // Keep a reply for its question after stepping away, unless it was resolved or its draft was edited meanwhile.
  if (result.ok && hasLogVersion(state, state.questions[questionId])
      && (drafts.get(questionId)?.text ?? '') === before) {
    drafts.set(questionId, { text: result.value.text, ai: result.value.text });
  }
  for (const listener of mergeListeners) listener(questionId, result.ok ? undefined : result.error.message);
}

export function hasLogVersion(state: State, question: Question | undefined): boolean {
  return !!question && Object.keys(qaKept(state, question)).length > 0;
}

/** questions whose choice this PC is saving: their merge goes with the choice, not to the response box */
const choosing = new Set<string>();
export const keepingResponseVersion = (questionId: string) => choosing.has(questionId);

/** The person's own words in a merged response: typed, or an AI draft they edited. */
function typedMerge(draft: MergeDraft, question: Question): boolean {
  return !!draft.text.trim() && draft.text !== draft.ai && draft.text !== question.response;
}

/** set while the app watches for resolved merges: fieldDrafts loads only after kept text is read, so it is passed in */
let handText: typeof handFieldText | undefined;
/** the state the kept merges were last settled against */
let settledFrom: State | undefined;

/**
 * A kept merge whose question has no versions left (resolved on another PC, or settled by a log update) is cleared.
 * Words the person typed in it go to the question's response box as unsaved text, with "Changed elsewhere", so they
 * stay until the person uses or discards them (#939). Field sides are choices between versions that no longer exist.
 */
export function settleResolvedMerges(state: State) {
  if (!handText) return;
  settledFrom = state;
  for (const [questionId, draft] of [...mergeDrafts()]) {
    if (!settledQuestion(state, questionId)) continue;
    const question = state.questions[questionId];
    if (typedMerge(draft, question)) {
      handText(`${questionId}:response`, draft.text, { value: question.response, rev: question.rev });
    }
    mergeDrafts().delete(questionId);
  }
  for (const questionId of [...mergeSides().keys()]) {
    if (settledQuestion(state, questionId)) clearResolvedSides(questionId);
  }
}

/** A question loaded with its deal, not being chosen on this PC, with no versions left. Others wait. */
function settledQuestion(state: State, questionId: string): boolean {
  const question = state.questions[questionId];
  return !!question && !!state.deals[question.dealId] && !choosing.has(questionId) && !hasLogVersion(state, question);
}

/** Settle kept merges now and whenever the app's state changes, handing typed words to the response box. */
export function keepResolvedMerges(store: Store, hand: typeof handFieldText): () => void {
  handText = hand;
  settleResolvedMerges(store.get());
  const stop = store.subscribe(() => {
    const state = store.get();
    // Most changes are the screen's own (a selection, a scroll): questions and deals are then the same objects.
    if (state.questions !== settledFrom?.questions || state.deals !== settledFrom?.deals) settleResolvedMerges(state);
  });
  return () => {
    stop();
    handText = undefined;
    settledFrom = undefined;
  };
}

export async function keepResponseVersion(
  store: Store, dealId: string, questionId: string, pick: VersionPick,
  shown: { merged: string; fields: MergeFields; seen?: string }, live?: () => boolean,
) {
  if (choosing.has(questionId)) return fail(rejected('Already in progress'));
  const merge = pick === 'merged';
  const { merged, fields, seen } = shown;
  if (merge && (merging.has(questionId) || !merged.trim())) return fail(rejected('There is no merged draft to keep'));
  if (choosing.has(questionId)) return fail(rejected('A version is already being kept'));
  const draft = mergeDrafts().get(questionId);
  const sides = mergeSides().get(questionId);
  choosing.add(questionId);
  try {
    const result = await chooseVersion(store, dealId, questionId, pick, {
      merged, seen, drafted: draft?.ai, fields: merge ? fields : {}, live,
    });
    if (result.ok) {
      if (draft?.text === merged && mergeDrafts().get(questionId) === draft) mergeDrafts().delete(questionId);
      settleMergeSides(questionId, fields, sides);
    }
    return result;
  } finally {
    choosing.delete(questionId);
    // A choice refused because the question was resolved meanwhile leaves the merge to settle like any other.
    void windowCatalog(store).dispatch({ name: 'CheckpointMerge', input: { kind: 'settle', durable: true } });
  }
}

/** The name beside a clash is optional: a history that cannot be read leaves it blank (#1643). */
export async function lastQuestionEditor(store: Store, questionId: string): Promise<string> {
  const history = await settled(() => store.services.repo.audit(questionId));
  return history.ok ? history.value.at(-1)?.actor ?? '' : '';
}
