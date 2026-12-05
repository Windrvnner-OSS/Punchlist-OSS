/**
 * Bringing in one of the firm's checklists, and undoing it (linking design, section 13: a batch).
 *
 * The list itself is one operation; each deal it adds items to is one more, since each deal's records are kept apart.
 * "Undo all" undoes each of them that has not changed since, and names the deals where something had.
 */
import { settled } from './settled';
import type { Store } from './store';
import {
  BringInList, AddDealItems, RegroupDealItems, dealsForBringIn, missingItems, regrouped, LIST_CHANGED_SINCE_REVIEW,
  type ListReviewRevisions,
} from './commands/checklist';
import {
  firmOf, key, LAYERS, listId, type FirmLayerList, type ListItem,
} from '../domain/checklist';
import { sameWording, earlierRewordings } from '../domain/checklistImport';
import type { AiService } from '../ports';
import type { Capabilities } from './capabilities';
import type { checklistRequests } from './listRead';
import { ok, fail, notFound, rejected, type Failure, type Result } from '../domain/result';
import type { Plan } from './command';
import type { ListTarget } from './checklistReview';
import type { State } from './state';

export { submitChecklist } from './checklistKept';
export { undoBringIn } from './checklistImportUndo';
export { listTarget, theList, type ListTarget } from './checklistReview';

export interface BringInResult {
  opIds: string[];
  items: number;
  deals: number;
  missed: { deal: string; why: string }[];
}

type ListForImport = Pick<FirmLayerList, 'layer' | 'name' | 'items' | 'file' | 'fileDate'>;

/** Check edits not yet projected into this Store before its journal starts the list operation (#1739). */
function currentChecklistImport(store: Store, reviewed: ListReviewRevisions): typeof BringInList {
  let refusal: Failure | undefined;
  return {
    ...BringInList,
    async prepare(_, input) {
      const [id] = BringInList.targets(store.get(), input);
      const expects = [{ kind: 'firmList' as const, id, rev: reviewed.destination ?? 0 }];
      if (reviewed.general !== undefined) {
        expects.push({ kind: 'firmList', id: listId('broad', ''), rev: reviewed.general });
      }
      const checked = await settled(() => store.services.repo.transaction({ writes: [], expects }));
      if (!checked.ok) {
        refusal = checked.error.kind === 'conflict' ? rejected(LIST_CHANGED_SINCE_REVIEW) : checked.error;
      }
    },
    plan: (state, input, context) => refusal ? fail(refusal) : BringInList.plan(state, input, context),
  };
}

export async function bringIn(
  store: Store, list: ListForImport, reviewed?: ListReviewRevisions, live?: () => boolean,
) {
  const input = { list, reviewed };
  const admit = () => live?.() === false ? fail(notFound('The checklist import is no longer available')) : undefined;
  const command = live && reviewed ? currentChecklistImport(store, reviewed) : BringInList;
  const written = await store.dispatch(command, input, { quiet: true, idempotencyKey: 'bring-in-list', admit });
  if (!written.ok) return written;
  // An unchanged list adds no undo handle. Only committed operations can be reverted.
  const { opId } = written.value;
  const opIds = store.get().ops[opId] ? [opId] : [];
  const result: BringInResult = { opIds, items: 0, deals: 0, missed: [] };
  for (const deal of dealsForBringIn(store.get(), list)) {
    await bringInDeal(store, deal.id, result);
  }
  return ok(result);
}

async function bringInDeal(store: Store, dealId: string, result: BringInResult) {
  await store.loadDeal(dealId, { gaps: false });
  const state = store.get();
  const deal = state.deals[dealId];
  if (!deal) return;
  const miss = (why: string) => result.missed.push({ deal: deal.name, why });
  if (state.dealLoad[dealId] !== 'loaded') {
    miss('it could not be read');
    return;
  }
  // Update the items the deal already holds before adding what it is missing.
  const groups = regrouped(state, deal);
  if (groups.length) {
    const grouped = await store.dispatch(RegroupDealItems, { dealId, groups }, { quiet: true });
    if (grouped.ok) result.opIds.push(grouped.value.opId);
    else miss(grouped.error.message);
  }
  const wanted = missingItems(store.get(), deal);
  if (!wanted.length) return;
  const added = await store.dispatch(AddDealItems, { dealId, items: wanted }, { quiet: true });
  if (!added.ok) {
    miss(added.error.message);
    return;
  }
  result.opIds.push(added.value.opId);
  result.items += wanted.length;
  result.deals++;
}

/** The inverse names all checklist writes, including newly added items (#1739). */
export function editChecklistImpact(plan: Plan): { off: number; on: number } {
  const inverse = plan.inverse?.input as { itemsOff?: string[]; itemsOn?: string[] } | undefined;
  return { off: inverse?.itemsOn?.length ?? 0, on: inverse?.itemsOff?.length ?? 0 };
}

/**
 * what became of asking the model: not asked, done, or failed because it could not be reached or its reply could not
 * be used
 */
export type Asked = 'off' | 'done' | 'unreachable' | 'failed';
export const failedAs = (reply: { ok: boolean; error?: { kind: string } } | null): 'unreachable' | 'failed' =>
  reply && !reply.ok && reply.error?.kind === 'unreachable' ? 'unreachable' : 'failed';
type RewordReply = Awaited<ReturnType<NonNullable<AiService['reword']>>>;
type SameMeaningReply = Awaited<ReturnType<NonNullable<AiService['sameMeaning']>>>;
type SameMeaning = Extract<SameMeaningReply, { ok: true }>['value'];

/** two items that ask for the same thing; `inAgainst` means `b` is an item of the general list, not of this one */
export interface Pair { a: number; b: number; inAgainst: boolean; why: string }
/** `earlier` marks a rewording a person took when this list was last brought in: it starts checked */
export interface Rewording {
  at: number;
  text: string;
  earlier?: boolean;
}
export type WordingChoice = Pick<Rewording, 'at' | 'text' | 'earlier'> & { checked: boolean };
export type RemovalChoice = { at: number; pairs: string[] };

export interface Review {
  choicesKey: string;
  destination: string;
  destinationItems: ListItem[] | null;
  generalTexts: string[];
  items: ListItem[];
  rewords: Rewording[];
  /** Choices for suggestions absent after a failed wording request, until the service returns them again. */
  pendingWording?: WordingChoice[];
  /** Checked removals whose matches have not all been found by an incomplete duplicate check. */
  pendingRemovals?: RemovalChoice[];
  pairs: Pair[];
  asked: { reword: Asked; same: Asked };
  sameMissed?: { kind: 'unreachable' | 'failed'; at: number[] };
  /** rows offered no rewording: a later copy of the same wording, or one worded as in the general list */
  noReword?: number[];
}

export const pairKey = (pair: { a: number; b: number; inAgainst: boolean }) => `${pair.a}:${pair.b}:${pair.inAgainst}`;
const byRow = (one: { at: number }, other: { at: number }) => one.at - other.at;

/** What a new review is made from: the items, the person's choices, and the model's replies (null when not asked). */
interface ReviewInput {
  items: ListItem[];
  target: ListTarget;
  choicesKey: string;
  earlier: ReturnType<typeof earlierRewordings>;
  askReword: boolean;
  askSame: boolean;
  can: Pick<Capabilities, 'reword' | 'sameMeaning'>;
  rewordReply: RewordReply | null;
  sameReply: SameMeaningReply | null;
}

// Each look-up below goes through a Set or Map, so a list of 2,000 items and thousands of pairs takes no time
function pairsWordedTheSame(items: ListItem[], generalTexts: string[]) {
  const groups = sameWording(items);
  // a later copy of the same wording is offered for removal, so it is not offered a rewording as well
  const later = new Set(groups.flatMap((group) => group.slice(1)));
  const same: Pair[] = groups.flatMap((group) =>
    group.slice(1).map((b) => ({ a: group[0], b, inAgainst: false, why: 'Worded the same' })));
  const generalAt = new Map<string, number>();
  generalTexts.forEach((text, b) => {
    if (!generalAt.has(key(text))) generalAt.set(key(text), b);
  });
  const inGeneral: Pair[] = items.flatMap((item, a) => {
    const b = generalAt.get(key(item.text));
    return b === undefined ? [] : [{ a, b, inAgainst: true, why: 'Worded the same as in the general list' }];
  });
  return { later, same, inGeneral };
}

function rewordAsked({ askReword, can, rewordReply }: ReviewInput): Asked {
  if (!askReword || !can.reword) return 'off';
  return rewordReply?.ok ? 'done' : failedAs(rewordReply);
}

function sameAsked({ askSame, can, sameReply }: ReviewInput): Asked {
  if (!askSame) return 'off';
  return !can.sameMeaning || sameReply?.ok ? 'done' : failedAs(sameReply);
}

/**
 * Step 2's review: what the model proposes, and the items worded the same, which need no model. A model that could not
 * be asked leaves its part out and says so. `checked` holds the rewordings taken last time, which start checked.
 */
export function makeReview(input: ReviewInput): { review: Review; checked: Set<number> } {
  const { items, rewordReply, sameReply, target } = input;
  const worded = input.askSame
    ? pairsWordedTheSame(items, target.generalTexts)
    : { later: new Set<number>(), same: [], inGeneral: [] };
  const found = new Set([...worded.same, ...worded.inGeneral].map(pairKey));
  const inGeneralAt = new Set(worded.inGeneral.map((pair) => pair.a));
  const model = sameReply?.ok ? sameReply.value.pairs.filter((pair) => !found.has(pairKey(pair))) : [];
  const offered = (at: number) => !worded.later.has(at) && !inGeneralAt.has(at);
  // a rewording taken last time comes back checked, in place of anything the model suggests for that row
  const earlier = input.earlier
    .filter((rewording) => offered(rewording.at))
    .map((rewording) => ({ ...rewording, earlier: true }));
  const checked = new Set(earlier.map((rewording) => rewording.at));
  const suggested = rewordReply?.ok
    ? rewordReply.value.filter((rewording) => offered(rewording.at) && !checked.has(rewording.at))
    : [];
  const review: Review = {
    choicesKey: input.choicesKey, destination: target.id,
    destinationItems: target.replaces?.items ?? null, generalTexts: target.generalTexts,
    items,
    rewords: [...earlier, ...suggested].sort(byRow),
    pairs: [...worded.same, ...worded.inGeneral, ...model],
    noReword: items.flatMap((_, at) => (offered(at) ? [] : [at])),
    asked: { reword: rewordAsked(input), same: sameAsked(input) },
    ...(sameReply?.ok && sameReply.value.missed ? { sameMissed: sameReply.value.missed } : {}),
  };
  return { review, checked };
}

/** The review with what the duplicate check found when asked again about the items it missed. */
function withMissedPairs(was: Review, again: SameMeaning): Review {
  const have = new Set(was.pairs.map(pairKey));
  const { sameMissed: _, ...rest } = was;
  return {
    ...rest,
    asked: { ...was.asked, same: 'done' },
    pairs: [...was.pairs, ...again.pairs.filter((pair) => !have.has(pairKey(pair)))],
    ...(again.missed ? { sameMissed: again.missed } : {}),
  };
}

/** The review with the wording suggestions asked for again, added beside any taken last time. */
function withRewordings(was: Review, suggested: Rewording[]): Review {
  const skip = new Set([...(was.noReword ?? []), ...was.rewords.map((rewording) => rewording.at)]);
  const added = suggested.filter((rewording) => !skip.has(rewording.at));
  return { ...was, asked: { ...was.asked, reword: 'done' }, rewords: [...was.rewords, ...added].sort(byRow) };
}

/**
 * The items as they will be brought in. A reworded item keeps the file's own wording as `was`, so that bringing the
 * same file in again offers the rewording checked.
 */
function itemsToBringIn(
  review: Pick<Review, 'items'>, remove: Set<number>, useReword: Set<number>, rewordAt: Map<number, string>,
): ListItem[] {
  return review.items.flatMap((item, at) => {
    if (remove.has(at)) return [];
    if (!useReword.has(at)) return [item];
    return [{ ...item, text: rewordAt.get(at)!, was: item.text }];
  });
}

type ReviewOptions = Pick<ReviewInput, 'askReword' | 'askSame'>;

export function checklistReviewPlan(
  can: Pick<Capabilities, 'reword' | 'sameMeaning'>, items: ListItem[], target: ListTarget, choices: ReviewOptions,
  review: Review | null, askedFor: string,
) {
  const texts = items.map((item) => item.text);
  const earlier = earlierRewordings(items, target.replaces?.items);
  // Reuse a review only for the same items and sections (#821) and the same list and applicable wording (#56).
  const { askReword, askSame } = choices;
  const choicesKey = JSON.stringify([askReword, askSame, target.id]);
  const signature = JSON.stringify([items, target.generalTexts, choicesKey, earlier]);
  const cached = review && askedFor === signature ? review : null;
  const needsCall = cached ? can.sameMeaning && hasMissedDuplicates(cached)
    : (askReword && can.reword) || (askSame && can.sameMeaning);
  return { can, items, target, options: choices, texts, earlier, choicesKey, signature, cached, needsCall };
}

function hasMissedDuplicates(review: Review) {
  return !!review.sameMissed || review.asked.same === 'unreachable' || review.asked.same === 'failed';
}

/** The wording and duplicate requests run concurrently, and only for choices the model offers. */
export async function requestChecklistReview(
  store: Store, texts: string[], options: ReviewOptions, generalTexts: string[],
) {
  const { can } = store.get();
  const { ai } = store.services;
  const reword = async () => options.askReword && can.reword ? ai.reword!({ items: texts }) : null;
  const compare = async () => options.askSame && can.sameMeaning
    ? ai.sameMeaning!({ items: texts, against: generalTexts })
    : null;
  const calls = [reword(), compare()] as const;
  try {
    return await Promise.all(calls);
  } catch (error) {
    // A thrown request does not release the review while its parallel request is still in flight.
    await Promise.allSettled(calls);
    throw error;
  }
}

/** Retries ask for the missed rows only, or all rows after a failed full request. */
async function retryChecklistDuplicates(
  store: Store, review: Review, generalTexts: string[], items = review.items.map((item) => item.text),
) {
  const only = review.sameMissed?.at ?? items.map((_, at) => at);
  const reply = await settled(() => store.services.ai.sameMeaning!({ items, against: generalTexts, only }));
  if (reply.ok) return { review: withMissedPairs(review, reply.value), failure: reply.value.missed?.kind ?? null };
  const reason = failedAs(reply);
  if (!review.sameMissed) {
    return { review: { ...review, asked: { ...review.asked, same: reason } }, failure: reason };
  }
  return { review: { ...review, sameMissed: { ...review.sameMissed, kind: reason } }, failure: reason };
}

async function retryChecklistWording(store: Store, review: Review) {
  const items = review.items.map((item) => item.text);
  const reply = await settled(() => store.services.ai.reword!({ items }));
  if (reply.ok) return { review: withRewordings(review, reply.value), failure: null };
  const reason = failedAs(reply);
  return { review: { ...review, asked: { ...review.asked, reword: reason } }, failure: reason };
}

export type ReviewPlan = ReturnType<typeof checklistReviewPlan>;

export async function reviewChecklistPlan(store: Store, plan: ReviewPlan) {
  const { texts, options, target, needsCall } = plan;
  const replies = needsCall
    ? await settled(async () => ok(await requestChecklistReview(store, texts, options, target.generalTexts)))
    : ok([null, null] as const);
  if (!replies.ok) return replies;
  const [rewordReply, sameReply] = replies.value;
  const reviewed = makeReview({ ...plan, ...options, rewordReply, sameReply });
  const missed = reviewed.review.sameMissed;
  return ok({ ...reviewed, errors: {
    ...(rewordReply?.ok === false ? { reword: rewordReply.error } : {}),
    ...(sameReply?.ok === false ? { same: sameReply.error }
      : missed ? { same: { kind: missed.kind, message: 'Some items could not be compared' } } : {}),
  } });
}
type ReviewFailure = 'unreachable' | 'failed';

export type ChecklistReviewChange =
  | { kind: 'open'; review: Review }
  | { kind: 'fresh'; review: Review; checked: Set<number>; signature: string }
  | { kind: 'retry'; review: Review; failure: ReviewFailure | null; open: boolean };

type ShowReview = (change: ChecklistReviewChange) => void;
type ChecklistRequests = ReturnType<typeof checklistRequests>;
interface ReviewRequestEvents {
  started(): void;
  settled(isCurrent: boolean): void;
  failed?(message: string): void;
}

/** All model review requests share one flight until the reply settles, even after Back (#378). */
function checklistReviewFlight(requests: ChecklistRequests, events: ReviewRequestEvents) {
  let pending = false;
  async function ask<T>(call: () => Promise<T>, apply: (reply: T) => void) {
    if (pending) return;
    pending = true;
    const ticket = requests.newToken();
    let reply: T;
    try {
      events.started();
      reply = await call();
    } finally {
      pending = false;
      events.settled(requests.isLatest(ticket));
    }
    if (requests.isLatest(ticket)) apply(reply);
  }
  return { ask, get pending() { return pending; } };
}

/** The current review, including retries and the local review that can open while an older model reply is pending. */
export function checklistReviewSession(store: Store, requests: ChecklistRequests, events: ReviewRequestEvents) {
  const flight = checklistReviewFlight(requests, events);
  let signature = '';
  let currentTexts: string[] = [];
  function plan(
    items: ListItem[] | null, target: ListTarget, options: ReviewOptions, review: Review | null, askedFor: string,
  ) {
    const next = items && checklistReviewPlan(store.get().can, items, target, options, review, askedFor);
    signature = next?.signature ?? '';
    currentTexts = next?.texts ?? [];
    return next && { ...next, waiting: !!next.texts.length && next.needsCall && flight.pending };
  }
  async function askModel<T>(call: () => Promise<T>, show: (reply: T) => void) {
    const askedFor = signature;
    await flight.ask(call, (reply) => {
      if (signature === askedFor) show(reply);
    });
  }
  function duplicates(review: Review, generalTexts: string[], show: ShowReview, open = false, texts?: string[]) {
    if (!store.get().can.sameMeaning || requests.tableReadPending()) return;
    return askModel(() => retryChecklistDuplicates(store, review, generalTexts, texts), (next) => {
      show({ kind: 'retry', ...next, open });
    });
  }
  function wording(review: Review, show: ShowReview) {
    if (!store.get().can.reword || requests.tableReadPending()) return;
    const requested = currentTexts;
    return flight.ask(() => retryChecklistWording(store, review), (next) => {
      // Wording uses the imported items. General's items are only inputs to duplicate matching.
      const changed = requested.length !== currentTexts.length
        || requested.some((text, index) => text !== currentTexts[index]);
      if (!changed) show({ kind: 'retry', ...next, open: false });
    });
  }
  function next(
    plan: ReviewPlan, show: ShowReview,
    freshReview: (plan: ReviewPlan) => Promise<Result<ReturnType<typeof makeReview>>>,
  ) {
    const { target, texts, cached, needsCall } = plan;
    // The worksheet being read supplies the items only once its read ends (#821).
    if (requests.tableReadPending()) return;
    if (!texts.length || !target.named || signature !== plan.signature) return;
    if (cached) {
      const review = { ...cached, destinationItems: target.replaces?.items ?? null };
      if (!needsCall) return show({ kind: 'open', review });
      return duplicates(review, target.generalTexts, show, true, texts);
    }
    const fresh = (result: Result<ReturnType<typeof makeReview>>) => {
      if (!result.ok) return events.failed?.(result.error.message);
      show({ kind: 'fresh', ...result.value, signature: plan.signature });
    };
    if (needsCall) return askModel(() => freshReview(plan), fresh);
    const ticket = requests.newToken();
    return freshReview(plan).then((result) => {
      if (requests.isLatest(ticket) && signature === plan.signature) fresh(result);
    });
  }
  return { plan, next, duplicates, wording };
}

export function checklistReviewCounts(review: Review) {
  return {
    suggestions: review.rewords.length,
    duplicates: review.pairs.length,
    missed: review.sameMissed?.at.length ?? 0,
  };
}

/** The items a review brings in, less the rows removed and with the rewordings taken. */
export function checklistSelection(
  review: Pick<Review, 'items' | 'rewords'> | null, remove: Set<number>, useReword: Set<number>,
) {
  const rewordAt = new Map((review?.rewords ?? []).map(({ at, text }) => [at, text]));
  const items = review ? itemsToBringIn(review, remove, useReword, rewordAt) : [];
  const taken = [...useReword].filter((at) => !remove.has(at));
  return { items, counts: { items: items.length, reworded: taken.length, removed: remove.size } };
}

export function checklistWordingChoices(
  review: Review, remove: Set<number>, useReword: Set<number>, importing: boolean,
) {
  // A removed item's wording, and every wording while the list is brought in, cannot be changed.
  const locked = (at: number) => importing || remove.has(at);
  const eligible = review.rewords.map(({ at }) => at).filter((at) => !locked(at));
  return { eligible, locked, allChecked: eligible.length > 0 && eligible.every((at) => useReword.has(at)) };
}

export function checklistTotals(lists: FirmLayerList[]) {
  const general = lists.some((list) => list.layer === 'broad');
  const items = lists.reduce((sum, list) => sum + list.items.length, 0);
  return { lists: lists.length, items, general, others: lists.length - (general ? 1 : 0) };
}

export function checklistShelf(state: State) {
  const { lists } = firmOf(state.firmList);
  const sections = LAYERS.map((layer) => {
    const rows = lists.filter((list) => list.layer === layer).map((list) => {
      const clash = state.conflicts[list.id];
      return { list, items: list.items.length, clash, versions: clash?.versions.length ?? 0 };
    });
    return { layer, rows, count: rows.length };
  });
  return { sections, totals: checklistTotals(lists) };
}

/** A reviewed list brought in as its target names it: the general list has no name. */
export function bringInReviewed(
  store: Store, target: Pick<ListTarget, 'layer' | 'name'>, items: ListItem[], file: string,
  reviewed?: ListReviewRevisions, live?: () => boolean,
) {
  const name = target.layer === 'broad' ? '' : target.name;
  return bringIn(store, { layer: target.layer, name, items, file, fileDate: '' }, reviewed, live);
}
