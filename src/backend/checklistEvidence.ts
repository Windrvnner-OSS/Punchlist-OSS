import type { ActualReads, ChecklistReadPolicy, ChosenRecords } from './checklistReadPolicy';
// #417: A later checklist batch can cite only the earlier sources shown for that item.
import { keepsSourcePlaces } from '../domain/cite';
import { key } from '../domain/checklist';
import { causeOf } from './aiFailure';
import { recordChecklistSelectionLoss, recordRowSources, recordSelectedChecklistIds } from './checklistLosses';
import type { SourceLossLedger } from './checklistLosses';
import { evidenceNotices } from './evidenceAvailability';
import type { UnresolvedEvidence } from './evidenceSelection';
import type { MissingSource } from './presentSources';
import { checklistRefusal } from './checklistRunState';
import { headsOf } from './aiRepositoryReads';
import type { Checklist, ChecklistItem } from './ai';
import type { RoundState } from './rounds';
import type { Sent } from './agentKit';
import type { DocRecord } from './documents';
import { readJson } from './lenient';
import {
  checklistPlaces, keepBatchRejection, type Checked, type CheckHow, type HandfulOptions,
  type LookDocuments, type Seen, type SeenChecked, weakOne,
} from './ownReads';
import { overlongText } from './overlongText';
import { docsUnusable, idsNotGiven, unknownValuesReason, unsentCitations } from './recordIds';

type Item = { id: string };
type Where = (rec: DocRecord, dealId: string) => string;

export function carryChecklistSources(
  items: Item[], earlier: ReadonlyMap<string, Seen> | undefined, sent: ReadonlyMap<string, Sent> | undefined,
) {
  return new Map(items.map(({ id }) => [
    id, checklistPlaces(earlier?.get(id)).flatMap(({ docId }) => {
      const doc = docId && sent?.get(docId);
      return doc ? [doc] : [];
    }),
  ]));
}

export function checklistSources(current: readonly Sent[], carried: readonly Sent[]): Sent[] {
  return [...new Map([...carried, ...current].map((doc) => [doc.rec.docId, doc])).values()];
}

/** A check reply has a list of rows, or the same rows keyed by item ID. */
const checkRows = (items: unknown): Record<string, unknown>[] => (Array.isArray(items) ? items
  : Object.entries(items as Record<string, unknown>)
    .map(([id, v]) => (v && typeof v === 'object' ? { id, ...(v as object) } : { id, result: v })));

export function checklistReplyRows(reply: { items?: unknown } | null, cut: boolean) {
  if (!reply?.items || typeof reply.items !== 'object') return null;
  const rows = checkRows(reply.items);
  // The last item before a cut may itself be incomplete.
  return cut ? rows.slice(0, -1) : rows;
}

export function checkUnusable(
  items: Item[], sent: () => Sent[], carried: (id: string) => Sent[], listed: () => string[], where: Where,
) {
  const ids = items.map(({ id }) => id);
  let citationOnly: { reason: string; items: Set<unknown> } | undefined;
  const unusable = (text: string) => {
    citationOnly = undefined;
    const current = sent();
    const union = checklistSources(current, ids.flatMap(carried));
    const docs = docsUnusable(union, false, ['items'], where, ids, [], listed())(text);
    const said = readJson(text, ['items'])?.items;
    const rows = said && typeof said === 'object' ? checkRows(said) : [];
    const other = unknownValuesReason(rows.map((row) => row?.id), ids) || overlongText(text);
    const rejected = new Set<unknown>();
    const citations = idsNotGiven(rows.flatMap((row) => {
      const earlier = typeof row?.id === 'string' ? carried(row.id) : [];
      const unknown = unsentCitations(row, checklistSources(current, earlier), false, where);
      if (unknown.length) rejected.add(row?.id);
      return unknown;
    }));
    const reason = docs || citations || other;
    if (citations && !other && (!docs || docs === citations)) citationOnly = { reason: citations, items: rejected };
    return reason;
  };
  return Object.assign(unusable, {
    rejectedItems(error?: Error): Set<unknown> | undefined {
      const reason = (error as { reason?: unknown } | undefined)?.reason;
      return citationOnly && citationOnly.reason === reason ? citationOnly.items : undefined;
    },
  });
}

/** #417: Only rows rejected for their citations can preserve a prior finding. */
export function checklistRejections<T extends Map<string, Seen>>(out: T, items: Item[], rejected?: Set<unknown>): T {
  for (const { id } of items) {
    if (rejected?.has(id)) out.set(id, { ...weakOne, unshownCitation: true });
  }
  return out;
}

/** Keep empty required entries so the caller can report why the item was held. */
export function keepChecklistRecords(
  own: Map<string, DocRecord[]>, item: Item, docs: DocRecord[], named: boolean, held: boolean,
): void {
  if (docs.length || named || held) own.set(item.id, docs);
}

/** #1553: An earlier pass is a baseline, but a first-pass or peer-look list is not itself required. */
export function usesChecklistBaseline(
  baseline: string[], look: LookDocuments | undefined, recorded: boolean, width: number, round?: RoundState,
) {
  if (round?.def.kind === 'first' || !baseline.length) return false;
  if (!look?.docs) return recorded || !!look?.held || (!!look && baseline.length > width);
  return baseline.length > width || look.docs.every((id) => baseline.includes(id));
}

type RequiredChecklistWork = {
  standardOwn: (item: ChecklistItem, ids: string[]) => { docs: DocRecord[]; hold?: string };
  requiredPlaceIds: Map<string, ReadonlySet<string>>;
  legacyStandardHolds: Map<string, string>;
  own: Map<string, DocRecord[]>;
};

/** #417: Read the full look alongside the baseline or arrivals that make it required work. */
function selectRequiredChecklistWork(
  item: ChecklistItem, arrivals: readonly string[], baseline: string[], required: string[],
  look: LookDocuments | undefined, { standardOwn, requiredPlaceIds, legacyStandardHolds, own }: RequiredChecklistWork,
): void {
  const { docs, hold } = standardOwn(item, [...(arrivals.length ? baseline : []), ...required, ...(look?.docs ?? [])]);
  requiredPlaceIds.set(item.id, new Set([...required, ...arrivals]));
  if (hold) legacyStandardHolds.set(item.id, hold);
  else legacyStandardHolds.delete(item.id);
  keepChecklistRecords(own, item, docs, !!arrivals.length, !!hold);
}

type StandardSelectionDependencies = Omit<RequiredChecklistWork, 'own'> & {
  named: ReadonlyMap<string, readonly string[]>;
  baselineIds: (item: ChecklistItem) => string[];
  requiredCheckIds: (ids: string[]) => string[];
  width: number;
  round?: RoundState;
};

export function chooseChecklistEvidence(
  deps: StandardSelectionDependencies, item: ChecklistItem, look: LookDocuments | undefined, recorded: boolean,
  own: Map<string, DocRecord[]>, optional: Map<string, DocRecord[]>,
): void {
  const baseline = deps.baselineIds(item);
  const arrivals = deps.named.get(item.id) ?? [];
  const required = usesChecklistBaseline(baseline, look, recorded, deps.width, deps.round)
    ? baseline : deps.requiredCheckIds(look?.docs ?? []);
  if (arrivals.length || required.length) {
    selectRequiredChecklistWork(item, arrivals, baseline, required, look, { ...deps, own });
  } else {
    const ids = look?.docs ?? (recorded ? baseline : []);
    if (!ids.length) return;
    const { docs } = deps.standardOwn(item, ids);
    keepChecklistRecords(optional, item, docs, false, false);
  }
}

export type CandidateCompanions = { items: ChecklistItem[]; records: Map<string, DocRecord[]> };

export async function foldChecklistReplies(
  items: ChecklistItem[], seen: ReadonlyMap<string, Seen>,
  settle: (item: ChecklistItem, reply: Seen) => Promise<boolean>, extra?: CandidateCompanions,
): Promise<ChecklistItem[]> {
  const wanting: ChecklistItem[] = [];
  for (const item of items) {
    const reply = seen.get(item.id) ?? weakOne;
    if (extra?.records.has(item.id) && reply.kind === 'weak') continue;
    extra?.records.delete(item.id);
    if (await settle(item, reply)) wanting.push(item);
  }
  return wanting;
}

/** Share a call only on the same inputs. A held required read does not consume an optional look. */
export function withChecklistCompanions(items: ChecklistItem[], docs: DocRecord[], extra?: CandidateCompanions) {
  if (!extra) return items;
  const ids = new Set(docs.map(({ docId }) => docId));
  return extra.items.filter((item) => {
    if (items.includes(item)) return true;
    const candidates = extra.records.get(item.id);
    return candidates?.length === ids.size && candidates.every(({ docId }) => ids.has(docId));
  });
}

/** #417: Record the selected documents before dispatch. */
export function planChecklistRecords(
  planned: Map<string, ReadonlySet<string>>, item: Item, docs: DocRecord[],
) {
  planned.set(item.id, new Set(docs.map(({ docId }) => docId)));
  return docs;
}

/** #417: Keep earlier plans for notices when a later tier selects different evidence. */
export function checklistPlans(
  dealId: string, planned: Map<string, ReadonlySet<string>>, losses: () => SourceLossLedger,
) {
  return (item: Item, docs: DocRecord[], completeSelection?: readonly string[]) => {
    if (completeSelection) recordSelectedChecklistIds(
      losses(), dealId, item.id, [...completeSelection, ...docs.map(({ docId }) => docId)],
    );
    recordRowSources(losses(), docs.map((rec) => ({ dealId, rec })), [item]);
    return planChecklistRecords(planned, item, docs);
  };
}

export function checklistSelectionNotices(
  dealId: string, unresolved: UnresolvedEvidence[], note: MissingSource, ledger?: SourceLossLedger,
) {
  if (!ledger) return evidenceNotices(dealId, unresolved, note);
  const nondeparted = new Set(unresolved.filter(({ kind }) => kind !== 'departed').map(({ docId }) => docId));
  return evidenceNotices(dealId, unresolved, (source, reason) => {
    if (nondeparted.has(source.rec.docId)) {
      recordChecklistSelectionLoss(ledger, dealId, source.rec.docId, reason);
    }
    note(source, reason);
  });
}

/** #417: Keep the existing hold reason for callers that still require the original selection. */
export function checklistSelectionHold(held: string[], departed: string[], hasRecords: boolean): string | undefined {
  if (held.length) return held.join(' ');
  if (!hasRecords && departed.length) return departed.join(' ');
}

/** #417: Let unrouted Standard placement use surviving own evidence that fits one ask unless a named input is lost. */
export function canCompleteNarrowPlace(
  docs: readonly DocRecord[], unresolved: readonly UnresolvedEvidence[], named: readonly string[],
  width: number, routed?: ReadonlySet<string>,
): boolean {
  const namedLost = unresolved.some(({ docId }) => named.includes(docId));
  return !routed && !namedLost && docs.length > 0 && docs.length <= width;
}

/** #417: Keep the dispatched receipt across ordered batches of the same reply attempt. */
export function appendChecklistReceipt(reads: Map<string, Set<string>>, receipt: ActualReads | undefined) {
  for (const [id, sent] of receipt ?? []) {
    const credit = reads.get(id) ?? new Set<string>();
    for (const docId of sent) credit.add(docId);
    reads.set(id, credit);
  }
}

type ChecklistRead = {
  items: Item[];
  seen: NonNullable<Checked>;
  track: boolean;
  planned: ReadonlyMap<string, ReadonlySet<string>>;
  readFor: Map<string, Set<string>>;
  earlier: Map<string, Sent>;
  named: ReadonlyMap<string, readonly string[]>;
  awayByItem?: Map<string, ReadonlySet<string>>;
};

/** #417: Pooled sends count only for the rows that selected them. */
export function rememberChecklistRead({
  items, seen, track, planned, readFor, earlier, named, awayByItem,
}: ChecklistRead) {
  for (const { id } of items) {
    if ((!track && !named.get(id)?.length) || !seen.docs || seen.away?.length) continue;
    // Every dispatched row has selected its evidence before packing, including optional companions.
    const chosen = planned.get(id)!;
    const sent = seen.docs.filter((docId) => chosen.has(docId));
    readFor.set(id, new Set([...(readFor.get(id) ?? []), ...sent]));
  }
  if (track) for (const doc of seen.sent ?? []) earlier.set(doc.rec.docId, doc);
  if (!awayByItem || !seen.away?.length) return;
  const away = new Set(seen.away);
  for (const { id } of items) awayByItem.set(id, away);
}

/** Required membership wins even when its selection is empty. Results follow checklist order. */
export function collectStandardRecords(items: readonly ChecklistItem[], required: ChosenRecords,
  candidate: ChosenRecords): ChosenRecords {
  return new Map(items.flatMap(({ id }) => {
    const records = required.get(id) ?? candidate.get(id);
    return records === undefined ? [] : [[id, records] as const];
  }));
}

/** Keep checklist order when dispatching the items assigned to an evidence lane. */
export function itemsWithChecklistEvidence(items: ChecklistItem[], records: ChosenRecords) {
  return items.filter(({ id }) => records.has(id));
}

/** Pool mixed narrow lanes without crossing a row that still takes the wide path. */
export function poolNarrowChecklistWork(
  items: ChecklistItem[], own: Map<string, DocRecord[]>, optional: Map<string, DocRecord[]>,
  eligible: (item: ChecklistItem) => boolean, width: number,
) {
  const cohorts: Map<string, DocRecord[]>[] = [];
  let pooled = new Map<string, DocRecord[]>();
  const finish = () => {
    const ids = [...pooled.keys()];
    if (ids.some((id) => own.has(id)) && ids.some((id) => optional.has(id))) {
      cohorts.push(pooled);
      for (const id of ids) {
        own.delete(id);
        optional.delete(id);
      }
    }
    pooled = new Map();
  };
  for (const item of items) {
    const docs = own.get(item.id) ?? optional.get(item.id);
    if (docs && docs.length > width) finish();
    else if (docs && eligible(item)) pooled.set(item.id, docs);
  }
  finish();
  return cohorts;
}

type ChecklistRetry = {
  ask: (
    items: ChecklistItem[], docs: DocRecord[], model: string, options: HandfulOptions,
  ) => Promise<SeenChecked>;
  readFor: Map<string, Set<string>>;
  standard: string;
  thorough: string;
  standardRoom: () => { whole?: boolean; stuck: number } | undefined;
  revalidateRetained?: (id: string, reply: Seen, reads: Map<string, Set<string>>) => Promise<Seen>;
};

/** All direct checks and tier retries stop here before rebuilding their evidence. */
export function guardChecklistAsk(ask: ChecklistRetry['ask']): ChecklistRetry['ask'] {
  return (items, docs, model, options) => {
    const stopped = checklistRefusal();
    if (stopped) {
      const reason = causeOf(stopped);
      return Promise.resolve(new Map(items.map(({ id }) => [id, { ...weakOne, last: true, reason }])));
    }
    return ask(items, docs, model, options);
  };
}

type ChecklistReplyReader = (
  items: ChecklistItem[], docs: DocRecord[], track: boolean, chosen: ChosenRecords | undefined,
  policy: ChecklistReadPolicy, earlier?: HandfulOptions['earlier'], batch?: HandfulOptions['batch'],
) => Promise<SeenChecked>;

function checklistReplyOptions(
  track: boolean, chosen: ChosenRecords | undefined, { attempt, continueChosen }: ChecklistReadPolicy,
  earlier?: HandfulOptions['earlier'], batch?: HandfulOptions['batch'],
): HandfulOptions {
  return { track, chosen, attempt, continueChosen, earlier, batch, ...(attempt.holdBeforeAsk ? { own: chosen } : {}) };
}

/** Retry unusable replies on Standard, then Thorough, for this handful. */
export function checklistReplySettler(deps: ChecklistRetry): ChecklistReplyReader {
  const { ask, readFor, standard, thorough, standardRoom } = deps;
  return async (items, docs, track, chosen, policy, earlier, batch) => {
    const options = checklistReplyOptions(track, chosen, policy, earlier, batch);
    const correctionDocs = new Map<Seen, Set<string>>();
    const rememberCorrectionDocs = (replies: Map<string, Seen>) => {
      for (const [id, reply] of replies) {
        if (reply.kind !== 'weak' || !reply.beforeCorrection) continue;
        const sent = readFor.get(id);
        if (sent) correctionDocs.set(reply, sent);
      }
    };
    const seen = await ask(items, docs, standard, options);
    rememberCorrectionDocs(seen);
    // A disconnected folder or a reply that was cut off even alone ends the look.
    const lost = (x: Seen) => x.kind === 'weak' && x.away;
    const again = (x: Seen) => x.kind === 'weak' && !x.last && !lost(x);
    const weak = items.filter((it) => again(seen?.get(it.id) ?? weakOne));
    // Ask unreached items afresh. For an unusable reply, tell the model what was wrong.
    const unasked = weak.filter((it) => (seen.get(it.id) as { unasked?: boolean } | undefined)?.unasked);
    const worn = weak.filter((it) => !unasked.includes(it));
    // Resume beyond long items if earlier replies were whole. If every reply was cut, keep the probe count.
    const std = standardRoom();
    if (unasked.length && std?.whole) std.stuck = 0;
    const redo: NonNullable<CheckHow['redo']> = new Map(worn.map((it) => {
      const reply = (seen.get(it.id) ?? weakOne) as Extract<Seen, { kind: 'weak' }>;
      return [it.id, { why: reply.why, said: reply.said }];
    }));
    const resumed = unasked.length ? await ask(unasked, docs, standard, options) : undefined;
    const correction = worn.length
      ? await ask(worn, docs, standard, { ...options, redo, batch: undefined }) : undefined;
    const second = new Map([...(resumed ?? []), ...(correction ?? [])]);
    rememberCorrectionDocs(second);
    const weaker = weak.filter((it) => again(second.get(it.id) ?? weakOne));
    const third = weaker.length ? await ask(weaker, docs, thorough, { ...options, fix: false }) : null;
    const selected = new Map(items.map((it) => {
      const first = seen.get(it.id) ?? weakOne;
      const secondLook = again(first) ? second.get(it.id) ?? weakOne : first;
      const final = again(secondLook) ? third?.get(it.id) ?? weakOne : secondLook;
      const reply = keepBatchRejection(final, first, secondLook);
      if (lost(reply)) return [it.id, reply];
      return [it.id, keepChecklistPlaces(it.id, reply, [first, secondLook], correctionDocs, readFor)];
    }));
    const revalidate = policy.attempt.onReplyLoss === 'withhold' ? deps.revalidateRetained : undefined;
    return withSelectedChecklistReceipts(selected, [seen, resumed, correction, third], readFor, revalidate);
  };
}

/** #417: The retained verdict carries its own attempt's receipt, never a later retry's. */
async function withSelectedChecklistReceipts(
  selected: SeenChecked, attempts: readonly (Checked | undefined)[], readFor: Map<string, Set<string>>,
  revalidate?: ChecklistRetry['revalidateRetained'],
): Promise<SeenChecked> {
  const reads = new Map<string, ReadonlySet<string>>();
  for (const [id, reply] of selected) {
    if (reply.kind === 'weak') continue;
    const attempt = attempts.find((candidate) => {
      const original = candidate?.get(id);
      return original === reply || (original?.kind === 'weak' && original.beforeCorrection === reply);
    });
    const receipt = attempt?.readFor?.get(id);
    if (!revalidate || !attempt || attempt.get(id) === reply) {
      if (receipt) reads.set(id, receipt);
      continue;
    }
    const credit = new Set(receipt);
    readFor.set(id, credit);
    const verified = await revalidate(id, reply, readFor);
    selected.set(id, verified);
    if (verified.kind !== 'weak') reads.set(id, credit);
    else credit.clear();
  }
  return Object.assign(selected, { readFor: reads });
}

function keepChecklistPlaces(
  id: string, reply: Seen, earlier: Seen[], correctionDocs: Map<Seen, Set<string>>, readFor: Map<string, Set<string>>,
): Seen {
  let retained: { item: Extract<Seen, { kind: 'ok' | 'finding' }>; attempt: Seen } | undefined;
  for (const attempt of earlier) {
    const item = attempt.kind === 'weak' && attempt.beforeCorrection;
    if (item && (!retained || keepsSourcePlaces(checklistPlaces(retained.item), checklistPlaces(item)))) {
      retained = { item, attempt };
    }
  }
  if (!retained) return reply;
  const keeps = reply.kind !== 'weak' && keepsSourcePlaces(checklistPlaces(retained.item), checklistPlaces(reply));
  if (keeps) return reply;
  const sent = correctionDocs.get(retained.attempt);
  if (sent) readFor.set(id, sent);
  return retained.item;
}

/** Broad first, with repeated wording checked once. Kept here so the D3 stop fits ai.ts's line budget. */
export function mergeChecklist(c: Checklist): ChecklistItem[] {
  const seenText = new Set<string>();
  const seenId = new Set<string>();
  const out: ChecklistItem[] = [];
  for (const raw of [...(c?.broad ?? []), ...(c?.product ?? []), ...(c?.sector ?? []), ...(c?.technology ?? [])]) {
    const { id, text, heads } = givenItem(raw);
    const wording = key(text);
    if (!id || !text.trim() || seenId.has(id) || seenText.has(wording)) continue;
    seenId.add(id);
    seenText.add(wording);
    out.push({ id, text, ...(heads ? { heads } : {}) });
  }
  return out;
}
/** an item's id (a handle, its edge white space dropped) and its wording as given; anything not text is empty */
function givenItem(it: ChecklistItem | undefined): { id: string; text: string; heads: string } {
  const id = typeof it?.id === 'string' ? it.id.trim() : '';
  const text = typeof it?.text === 'string' ? it.text : '';
  return { id, text, heads: headsOf(it ?? {}) };
}

/** #1162: Validate whole rows before a cut as a reply. Kept here to fit the D3 stop within ai.ts's line budget. */
export function cutRowsRefused(
  unusable: (text: string) => boolean | string, rows: unknown[], cutText: string | undefined,
  keep: (text: string, reason: boolean | string) => void,
): boolean {
  const prefix = JSON.stringify({ items: rows });
  const said = unusable(prefix);
  if (said) keep(cutText ?? prefix, said);
  return !!said;
}

// Use only the item's recorded candidates within this read, never a new ranking or the pooled evidence (#464).
type IsolateAwayItems = (
  part: ChecklistItem[], docs: DocRecord[], model: string, options: HandfulOptions,
  awayByItem: ReadonlyMap<string, ReadonlySet<string>>,
) => Promise<Map<string, Seen | undefined>>;
type IsolationDependencies = Pick<ChecklistRetry, 'readFor' | 'ask'> & {
  holdReason: (ids: string[]) => string;
};
export function makeIsolateAwayItems({ readFor, holdReason, ask }: IsolationDependencies): IsolateAwayItems {
  return async (part, docs, model, options, awayByItem) => {
    const isolated = new Map<string, Seen | undefined>();
    if (!awayByItem.size) return isolated;
    const available = new Set(docs.map((doc) => doc.docId));
    for (const item of part) {
      const away = awayByItem.get(item.id);
      if (!away) continue;
      const own = options.own?.get(item.id)?.filter((doc) => available.has(doc.docId));
      if (!own?.length) continue;
      options.isolated?.add(item.id);
      readFor.delete(item.id);
      const missing = own.filter((doc) => away.has(doc.docId)).map((doc) => doc.docId);
      if (missing.length) {
        const why = holdReason(missing);
        isolated.set(item.id, { kind: 'weak', why, reason: why, away: true });
        continue;
      }
      const reply = await ask([item], own, model, { ...options, batch: undefined, track: true });
      isolated.set(item.id, reply.get(item.id));
    }
    return isolated;
  };
}
