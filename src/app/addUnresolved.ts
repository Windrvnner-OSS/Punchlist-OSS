import { PROVIDER } from '../control';
import { plural } from '../domain/counts';
import { fail, ok, rejected, type Failure, type Result } from '../domain/result';
import type { Question } from '../domain/model';
import type { AiService } from '../ports';
import { AddUnresolved, isLinkChanged, type QuestionUpsert } from './commands/addUnresolved';
import { unresolvedPoints, unresolvedTargets, type State, type Unresolved } from './state';
import { searchUnresolved, type SearchProgress } from './searchUnresolved';
import { settled } from './settled';
import { stoppedNow } from '../backend/stopped';
import { joinable, startSharedRead, waitOnSharedRead, type SharedRead } from './sharedRead';
import { unreadChecklist } from './settledView';
import type { Store } from './store';
import { noted } from '../ports/errorNotes';
import {
  canLinkUnresolved, isApprovedLink, linkApproval, unresolvedPointFingerprint,
  type ApprovedLinks, type LinkApproval, type UnresolvedLink,
} from './unresolvedLinks';
import { storeMap } from './storeMap';

type DraftedPoint = Unresolved & { text: string };
/** A link an action's input sends back: its question by id, and the approval the preview gave it (#1627). */
export type SentLink = { point: Unresolved; q: Pick<Question, 'id'>; approval: LinkApproval };
type SelectedUnresolved = { points: DraftedPoint[]; links: (UnresolvedLink | SentLink)[] };
export type UnresolvedPreview = { points: DraftedPoint[]; links: UnresolvedLink[]; out: Unresolved[] };
type Changed = { kind: 'changed'; count: number; keys: ReadonlySet<string>; invalidLinks: ReadonlySet<string> };

type Phrase = NonNullable<AiService['phrase']>;
type PointInput = Parameters<Phrase>[0]['items'][number];
type Phrasing = { text: Map<string, string>; run?: SharedRead<Result<void>> };
const phrasingByDeal = storeMap<Phrasing>();

function phrasingFor(store: Store, dealId: string): Phrasing {
  const deals = phrasingByDeal(store);
  const phrasing = deals.get(dealId) ?? { text: new Map<string, string>() };
  deals.set(dealId, phrasing);
  return phrasing;
}

const phraseKey = ({ kind, what, need }: Omit<PointInput, 'id'>) => JSON.stringify([kind, what, need]);

/** The record a point is about, which the model is shown it by: a gap's item, or the finding (#1162). */
const recordOf = (p: Unresolved) => (p.kind === 'gap' ? p.itemId : p.findingId);

/** Ask the model to phrase the points, and keep each phrasing for later previews. */
async function askPhrasing(
  ai: Pick<AiService, 'phrase'>, phrasing: Phrasing, dealId: string, missing: Unresolved[],
): Promise<Result<void>> {
  const items = missing.map((p) => ({ kind: p.kind, id: recordOf(p), what: p.what, need: p.need }));
  // The port retries model calls quietly and reports exhausted points as null.
  const result = await settled(() => ai.phrase!({ dealId, items }));
  if (!result.ok) return result;
  if (result.value.length !== missing.length) {
    return fail({ kind: 'failed', message: `${PROVIDER}’s reply was cut off, so nothing was added` });
  }
  for (const [index, point] of missing.entries()) {
    const text = result.value[index];
    if (text !== null) phrasing.text.set(phraseKey(point), text);
  }
  return ok(undefined);
}

/**
 * A reopened preview waits for the current run and only asks for points without a kept question. #2009: the run is
 * shared, so it never takes the stop of the caller that started it, only the host's, and keeps what it phrased when
 * that caller stops; each caller waits on it with its own stop.
 */
async function phrasePoints(store: Store, dealId: string, points: Unresolved[]): Promise<Result<(string | null)[]>> {
  const ai = store.services.ai;
  if (!ai.phrase) return fail({ kind: 'failed', message: 'Questions can’t be phrased here' });
  const phrasing = phrasingFor(store, dealId);
  // #2009: a run another caller started is joined as one of its owners, so it goes on while any caller waits
  while (joinable(phrasing.run)) {
    await waitOnSharedRead(store, phrasing.run).catch((error) => noted(error, 'waiting for the phrasing'));
    const stopped = stoppedNow();
    if (stopped) return stopped;
  }
  const missing = points.filter((p) => !phrasing.text.has(phraseKey(p)));
  if (missing.length) {
    // the Store tracks the run through its cleanup, so the host's drain waits for it
    const run: SharedRead<Result<void>> = startSharedRead(
      store, () => askPhrasing(ai, phrasing, dealId, missing), (settled) => settled.finally(() => {
        if (phrasing.run === run) delete phrasing.run;
      }),
    );
    phrasing.run = run;
    const asked = await waitOnSharedRead(store, run);
    if (!asked.ok) return asked;
  }
  return ok(points.map((p) => phrasing.text.get(phraseKey(p)) ?? null));
}

function drafts(points: Unresolved[], text: (string | null)[]) {
  const drafted: DraftedPoint[] = [];
  const out: Unresolved[] = [];
  for (const [index, point] of points.entries()) {
    const question = text[index];
    if (question) drafted.push({ ...point, text: question });
    else out.push(point);
  }
  return { points: drafted, out };
}

async function previewPoints(
  store: Store, dealId: string, points: Unresolved[], pool: Question[], progress?: SearchProgress,
): Promise<Result<UnresolvedPreview>> {
  const searched = await searchUnresolved(store, dealId, points, pool, progress);
  const stoppedSearching = stoppedNow();
  if (stoppedSearching) return stoppedSearching;
  const result = searched.ask.length ? await phrasePoints(store, dealId, searched.ask) : ok([]);
  if (!result.ok) return result;
  const stoppedPhrasing = stoppedNow();
  if (stoppedPhrasing) return stoppedPhrasing;
  const drafted = drafts(searched.ask, result.value);
  const failed = new Set([...searched.out, ...drafted.out].map((point) => point.key));
  return ok({ points: drafted.points, links: searched.links, out: points.filter((point) => failed.has(point.key)) });
}

export async function prepareUnresolved(
  store: Store, dealId: string, progress?: SearchProgress,
): Promise<Result<UnresolvedPreview>> {
  await store.refreshChecklist(dealId);
  const stopped = stoppedNow();
  if (stopped) return stopped;
  const state = store.get();
  if (!Array.isArray(state.checklists[dealId])) {
    return fail({ kind: 'failed', message: unreadChecklist(state, dealId), reason: 'checklistUnread' });
  }
  const { points, pool } = unresolvedPoints(state, dealId);
  return previewPoints(store, dealId, points, pool, progress);
}

/** Retry both search and phrasing for the failed points, without reusing a question already offered (#1961). */
export async function retryUnresolved(
  store: Store, dealId: string, out: Unresolved[], offered: ReadonlySet<string> = new Set(), progress?: SearchProgress,
) {
  const { points, pool } = unresolvedPoints(store.get(), dealId);
  const available = pool.filter((q) => !offered.has(q.id));
  const result = await previewPoints(store, dealId, out, available, progress);
  if (!result.ok) return result;
  const order = new Map(points.map((point, index) => [point.key, index]));
  return ok((preview: UnresolvedPreview | null): UnresolvedPreview | null => {
    if (!preview) return preview;
    const drafted = [...preview.points, ...result.value.points];
    drafted.sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0));
    return { points: drafted, links: [...preview.links, ...result.value.links], out: result.value.out };
  });
}

export function selectUnresolved(
  preview: UnresolvedPreview | null,
  off: ReadonlySet<string>,
  linked: ApprovedLinks,
): Pick<UnresolvedPreview, 'points' | 'links'> & { linkedPoints: Set<string>; draftPoints: Set<string> } {
  const links = preview?.links.filter((link) => isApprovedLink(link, linked.get(link.point.key))) ?? [];
  const linkedPoints = new Set(links.map((link) => link.point.key));
  const points = preview?.points.filter((point) => !off.has(point.key) && !linkedPoints.has(point.key)) ?? [];
  return { points, links, linkedPoints, draftPoints: new Set(points.map((point) => point.key)) };
}

const target = (p: Unresolved) => (p.kind === 'finding' ? { linkedFinding: p.findingId } : { linkedItem: p.itemId });

type AppliedQuestion = {
  result: 'created' | 'linked';
  point: string;
  questionId: string;
  number: number;
  workstream: string;
} & ({ linkedItem: string } | { linkedFinding: string });

function appliedQuestion({ record, expectedRev }: QuestionUpsert): AppliedQuestion {
  const { id: questionId, n: number, workstream, linkedFinding, linkedItem } = record;
  const result: AppliedQuestion['result'] = expectedRev === null ? 'created' : 'linked';
  const base = { result, questionId, number, workstream };
  if (linkedFinding) return { ...base, point: 'f:' + linkedFinding, linkedFinding };
  if (linkedItem) return { ...base, point: 'i:' + linkedItem.id, linkedItem: linkedItem.id };
  throw new Error('Unresolved question has no linked point: ' + questionId);
}

type Submitted =
  | { kind: 'added'; opId: string; results: AppliedQuestion[] }
  | { kind: 'failed'; error: Failure }
  | Changed;

/** The refusal of a submit whose questions moved since they were shown: how many did. */
export const changedSinceShown = (count: number) =>
  rejected(`${plural(count, 'question')} changed since, so nothing was added`);

/** The approval a link is checked by: the one it was sent with, or for the Store's own link, its own. */
const approvalOf = (link: UnresolvedLink | SentLink) => ('approval' in link ? link.approval : linkApproval(link));

function changedUnresolved(state: State, dealId: string, selected: SelectedUnresolved): Changed {
  const targets = new Map(unresolvedTargets(state, dealId).map((point) => [point.key, point]));
  const keys = new Set(targets.keys());
  const invalidLinks = new Set<string>();
  for (const link of selected.links) {
    const point = targets.get(link.point.key);
    const q = state.questions[link.q.id];
    // If the target changed, its draft also belongs to the older wording. Offer it afresh on reopen.
    if (point && unresolvedPointFingerprint(point) !== unresolvedPointFingerprint(link.point)) keys.delete(point.key);
    const eligible = q?.dealId === dealId && canLinkUnresolved(q, !!state.conflicts[q.id]);
    if (!point || !eligible || !isApprovedLink({ point, q }, approvalOf(link))) invalidLinks.add(link.point.key);
  }
  // #89: a point whose need changed since the preview was drafted for the old need
  const needChanged = selected.points.filter((point) => {
    const current = targets.get(point.key);
    return current !== undefined && point.need !== undefined && current.need !== point.need;
  });
  for (const point of needChanged) keys.delete(point.key);
  const gone = selected.points.filter((point) => !targets.has(point.key)).length;
  const count = invalidLinks.size + needChanged.length + gone;
  return { kind: 'changed', count, keys, invalidLinks };
}

export async function submitUnresolved(store: Store, dealId: string, selected: SelectedUnresolved): Promise<Submitted> {
  await store.refreshChecklist(dealId);
  const state = store.get();
  if (!Array.isArray(state.checklists[dealId])) {
    return { kind: 'failed', error: { kind: 'failed', message: unreadChecklist(state, dealId) } };
  }
  const changed = changedUnresolved(state, dealId, selected);
  if (changed.count) return changed;
  // Capture the plan's results so a successful commit can return them without reading the questions again.
  let results: AppliedQuestion[] = [];
  const result = await store.dispatch({
    ...AddUnresolved,
    plan(state, input, context) {
      const planned = AddUnresolved.plan(state, input, context);
      if (planned.ok) results = planned.value.upserts.map(appliedQuestion);
      return planned;
    },
  }, {
    dealId,
    add: selected.points.map((point) => ({ text: point.text, workstream: point.workstream, ...target(point) })),
    link: selected.links.map((link) => ({
      questionId: link.q.id, ...target(link.point), approval: approvalOf(link).fingerprint,
    })),
  }, {
    idempotencyKey: 'add-unresolved-' + dealId,
    quietRefusal: isLinkChanged,
  });
  if (result.ok) return { kind: 'added', opId: result.value.opId, results };
  if (isLinkChanged(result.error)) {
    const latest = changedUnresolved(store.get(), dealId, selected);
    if (latest.count) return latest;
  }
  return { kind: 'failed', error: result.error };
}
