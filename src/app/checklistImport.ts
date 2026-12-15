/**
 * Bringing in one of the firm's checklists, and undoing it (linking design, section 13: a batch).
 *
 * The list itself is one operation; each deal it adds items to is one more, since each deal's records are kept apart.
 * Undo restores the list first, then unchanged deal operations, and names any deal operations left in place.
 */
import { settled } from './settled';
import { cutByStop, stoppedFailure } from '../backend/stopped';
import type { Store } from './store';
import {
  BringInList, AddDealItems, RegroupDealItems, dealsForBringIn, missingItems, SetItemsOff, swappedOffNowWanted,
  regrouped,
  LIST_CHANGED_SINCE_REVIEW,
  type ListReviewRevisions,
} from './commands/checklist';
import {
  key, listId, type FirmLayerList, type ListItem,
} from '../domain/checklist';
import {
  sameWording, earlierRewordings, type ChecklistRewording, type ChecklistWording,
} from '../domain/checklistImport';
import { WORKSTREAMS } from '../domain/model';
import type { AiService } from '../ports';
import { noteSecondary } from '../ports/secondaryErrors';
import type { Capabilities } from './capabilities';
import {
  askedItems, planWorkstreams, withWorkstreams, type WorkstreamPlan, type WorkstreamReply,
} from './checklistWorkstreams';
import type { ChecklistChoices } from './checklistChoices';
import { ok, fail, failureText, notFound, rejected, resultError, type Failure, type Result } from '../domain/result';
import type { Plan } from './command';
import type { ListTarget } from './checklistReview';

interface BringInResult {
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
    else miss(failureText(grouped.error));
  }
  const swapped = swappedOffNowWanted(store.get(), deal);
  if (swapped.length) {
    const turnedOn = await store.dispatch(SetItemsOff, { dealId, off: [], on: swapped }, { quiet: true });
    if (turnedOn.ok) result.opIds.push(turnedOn.value.opId);
    else miss(failureText(turnedOn.error));
  }
  const wanted = missingItems(store.get(), deal);
  if (!wanted.length) return;
  const added = await store.dispatch(AddDealItems, { dealId, items: wanted }, { quiet: true });
  if (!added.ok) {
    miss(failureText(added.error));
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
type Asked = 'off' | 'done' | 'unreachable' | 'failed';
const failedAs = (reply: { ok: boolean; error?: { kind: string } } | null): 'unreachable' | 'failed' =>
  reply && !reply.ok && reply.error?.kind === 'unreachable' ? 'unreachable' : 'failed';
type RewordReply = Awaited<ReturnType<NonNullable<AiService['reword']>>>;
type SameMeaningReply = Awaited<ReturnType<NonNullable<AiService['sameMeaning']>>>;

/** two items that ask for the same thing; `inAgainst` means `b` is an item of the general list, not of this one */
interface Pair { a: number; b: number; inAgainst: boolean; why: string }
/** `earlier` marks a rewording a person took when this list was last brought in: it starts checked */
type Rewording = ChecklistRewording & { earlier?: boolean };
export interface Review {
  choicesKey: string;
  destination: string;
  destinationItems: ListItem[] | null;
  generalTexts: string[];
  items: ListItem[];
  rewords: Rewording[];
  pairs: Pair[];
  asked: { reword: Asked; same: Asked; workstream: Asked };
  sameMissed?: { kind: 'unreachable' | 'failed'; at: number[]; cause?: string };
  /** rows offered no rewording: a later copy of the same wording, or one worded as in the general list */
  noReword?: number[];
}

const pairKey = (pair: { a: number; b: number; inAgainst: boolean }) => `${pair.a}:${pair.b}:${pair.inAgainst}`;
const byRow = (one: { at: number }, other: { at: number }) => one.at - other.at;

/** What a new review is made from: the items, the person's choices, and the model's replies (null when not asked). */
interface ReviewInput {
  items: ListItem[];
  target: ListTarget;
  choicesKey: string;
  earlier: ReturnType<typeof earlierRewordings>;
  askReword: boolean;
  askSame: boolean;
  can: Pick<Capabilities, 'reword' | 'sameMeaning' | 'matchWorkstreams'>;
  workstreams: WorkstreamPlan;
  rewordReply: RewordReply | null;
  sameReply: SameMeaningReply | null;
  workstreamReply: WorkstreamReply | null;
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

function workstreamAsked({ workstreams, can, workstreamReply }: ReviewInput): Asked {
  if (!workstreams.ask.length || !can.matchWorkstreams) return 'off';
  if (workstreamReply?.ok) return reviewMissed(workstreamReply) ? 'failed' : 'done';
  return failedAs(workstreamReply);
}

function sameAsked({ askSame, can, sameReply }: ReviewInput): Asked {
  if (!askSame) return 'off';
  return !can.sameMeaning || sameReply?.ok ? 'done' : failedAs(sameReply);
}

/**
 * Step 2's review: what the model proposes, and the items worded the same, which need no model. A model that could not
 * be asked leaves its part out and says so. `checked` holds the rewordings and splits taken last time, which start
 * checked.
 */
function makeReview(input: ReviewInput): { review: Review; checked: Set<number> } {
  const { rewordReply, sameReply, target } = input;
  const sameMissed = reviewMissed(sameReply);
  const items = withWorkstreams(input.items, input.workstreams, input.workstreamReply);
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
    asked: { reword: rewordAsked(input), same: sameAsked(input), workstream: workstreamAsked(input) },
    ...(sameMissed ? { sameMissed } : {}),
  };
  return { review, checked };
}

function applyChecklistWording(item: ListItem, wording: ChecklistWording): ListItem[] {
  return (wording.parts ?? [wording.text]).map((text) => ({ ...item, text, was: item.text }));
}

/**
 * The items as they will be brought in. A reworded item keeps the file's own wording as `was`, so that bringing the
 * same file in again offers the rewording checked.
 */
function itemsToBringIn(
  review: Pick<Review, 'items'>, remove: Set<number>, useReword: Set<number>, rewordAt: Map<number, Rewording>,
): ListItem[] {
  return review.items.flatMap((item, at) => {
    if (remove.has(at)) return [];
    if (!useReword.has(at)) return [item];
    return applyChecklistWording(item, rewordAt.get(at)!);
  });
}

export function checklistReviewPlan(
  can: Pick<Capabilities, 'reword' | 'sameMeaning' | 'matchWorkstreams'>,
  items: ListItem[], target: ListTarget, choices: ChecklistChoices,
) {
  const texts = items.map((item) => item.text);
  const earlier = earlierRewordings(items, target.replaces?.items);
  const { askReword, askSame } = choices;
  const choicesKey = JSON.stringify([askReword, askSame, target.id]);
  const workstreams = planWorkstreams(items, target.replaces?.items);
  const needsCall = (askReword && can.reword) || (askSame && can.sameMeaning)
    || (can.matchWorkstreams && workstreams.ask.length > 0);
  return { can, items, target, options: choices, texts, earlier, choicesKey, needsCall, workstreams };
}

/**
 * The wording, duplicate and workstream requests run concurrently. The wording and duplicate checks are made only for
 * the choices the model offers; the workstream match is always made for the items it has to place.
 */
async function requestChecklistReview(store: Store, plan: ReviewPlan) {
  const { texts, options, target, items, workstreams } = plan;
  const { can } = store.get();
  const { ai } = store.services;
  const reword = async () => options.askReword && can.reword ? ai.reword!({ items: texts }) : null;
  const compare = async () => options.askSame && can.sameMeaning
    ? ai.sameMeaning!({ items: texts, against: target.generalTexts })
    : null;
  const match = async () => can.matchWorkstreams && workstreams.ask.length
    ? ai.matchWorkstreams!({ items: askedItems(items, workstreams), workstreams: WORKSTREAMS })
    : null;
  const calls = [reword(), compare(), match()] as const;
  try {
    return await Promise.all(calls);
  } catch (error) {
    // A thrown request does not release the review while its parallel request is still in flight.
    const outcomes = await Promise.allSettled(calls);
    noteSecondary(otherReviewFailures(outcomes, error), 'finishing other checklist review requests');
    throw error;
  }
}

type ReviewReply = RewordReply | SameMeaningReply | WorkstreamReply | null;

const MISSED_REVIEW = [
  'Some items could not be reworded', 'Some items could not be compared', 'Some items could not be matched',
] as const;

function reviewMissed(reply: ReviewReply): Review['sameMissed'] {
  return reply?.ok && 'missed' in reply.value ? reply.value.missed : undefined;
}

/** The failure for items no reply answered, with what the service said (Decision: No error is thrown away). */
function reviewFailure(reply: ReviewReply, message: string): Failure | undefined {
  if (reply?.ok === false) return reply.error;
  const missed = reviewMissed(reply);
  if (missed) return { kind: missed.kind, message, ...(missed.cause ? { cause: missed.cause } : {}) };
}

/** The thrown failure stays with the caller. Stop cuts are not additional failures (#2009). */
function otherReviewFailures(
  outcomes: readonly [
    PromiseSettledResult<RewordReply | null>,
    PromiseSettledResult<SameMeaningReply | null>,
    PromiseSettledResult<WorkstreamReply | null>,
  ],
  primary: unknown,
) {
  const first = outcomes.findIndex((outcome) => outcome.status === 'rejected' && Object.is(outcome.reason, primary));
  return outcomes.flatMap((outcome, index) => {
    if (outcome.status === 'rejected') return index === first ? [] : [outcome.reason];
    const reply = outcome.value;
    if (reply && cutByStop(reply)) return [];
    const failure = reviewFailure(reply, MISSED_REVIEW[index]);
    return failure ? [resultError(failure)] : [];
  });
}

type ReviewPlan = ReturnType<typeof checklistReviewPlan>;

/**
 * #2009: A stop ends each model call it cuts as the service not reached, marked as the stop's (`cutByStop`), which the
 * review would report as partial errors. A review with a reply the stop cut is stopped, not kept, and what each failed
 * reply said stays as its cause. A provider failure that lands as the stop fires is no cut: the review keeps it like
 * any other.
 */
function stoppedReview(replies: readonly (Result<unknown> | null)[]) {
  const stop = replies.map((reply) => reply && cutByStop(reply)).find(Boolean);
  if (!stop) return undefined;
  const said = replies.flatMap((reply) => (reply && !reply.ok ? [failureText(reply.error)] : []));
  return stoppedFailure(stop.reason, said.join('; '));
}

export async function reviewChecklistPlan(store: Store, plan: ReviewPlan) {
  const { options, needsCall } = plan;
  const replies = needsCall
    ? await settled(async () => ok(await requestChecklistReview(store, plan)))
    : ok([null, null, null] as const);
  if (!replies.ok) return replies;
  const stopped = stoppedReview(replies.value);
  if (stopped) return stopped;
  const [rewordReply, sameReply, workstreamReply] = replies.value;
  const reviewed = makeReview({ ...plan, ...options, rewordReply, sameReply, workstreamReply });
  const reword = reviewFailure(rewordReply, MISSED_REVIEW[0]);
  const same = reviewFailure(sameReply, MISSED_REVIEW[1]);
  const workstream = reviewFailure(workstreamReply, MISSED_REVIEW[2]);
  return ok({ ...reviewed, errors: {
    ...(reword ? { reword } : {}),
    ...(workstream ? { workstream } : {}),
    ...(same ? { same } : {}),
  } });
}

/**
 * The items a review brings in, less the rows removed and with the rewordings taken. A rewording a person took when the
 * list was last brought in is taken again whatever is chosen now, so the original wording never becomes a second item;
 * removing the row is the way to leave it out.
 */
export function checklistSelection(
  review: Pick<Review, 'items' | 'rewords'> | null, remove: Set<number>, useReword: Set<number>,
) {
  const rewords = review?.rewords ?? [];
  const rewordAt = new Map(rewords.map((wording) => [wording.at, wording]));
  const taken = new Set([...useReword, ...rewords.filter(({ earlier }) => earlier).map(({ at }) => at)]);
  const items = review ? itemsToBringIn(review, remove, taken, rewordAt) : [];
  const counted = [...taken].filter((at) => !remove.has(at));
  return { items, counts: { items: items.length, reworded: counted.length, removed: remove.size } };
}

/** A reviewed list brought in as its target names it: the general list has no name. */
export function bringInReviewed(
  store: Store, target: Pick<ListTarget, 'layer' | 'name'>, items: ListItem[], file: string,
  reviewed?: ListReviewRevisions, live?: () => boolean,
) {
  const name = target.layer === 'broad' ? '' : target.name;
  return bringIn(store, { layer: target.layer, name, items, file, fileDate: '' }, reviewed, live);
}
