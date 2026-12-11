import {
  optionalChecklistRead, requiredChecklistRead, withOwnSurvivor,
  type ActualReads, type ChecklistReadPolicy, type ChosenRecords,
} from './checklistReadPolicy';
import type { Source } from '../domain/model';
import type { BatchResult } from './agentCheck';
import {
  collectStandardRecords, itemsWithChecklistEvidence, type CandidateCompanions,
} from './checklistEvidence';
import { checklistRefusal } from './checklistRunState';
import type { DocRecord } from './documents';
import type { UnresolvedEvidence } from './evidenceSelection';
import type { CheckLine, ChecklistItem } from './ai';
import { isWideOwn, packOwn, weakOne, type LookDocuments, type OwnCompleteness, type Seen } from './ownReads';

export type RoutedArrivals = ReadonlyMap<string, ReadonlySet<string>>;
type ArrivalQueue = Map<string, ReadonlySet<string>>;
export type ArrivalRecovery = { queue: ArrivalQueue; correctionOnly?: true; packedOnly?: true }
  | { routed: RoutedArrivals; survivorReads?: ActualReads };
export type ChecklistPlacementRecovery = { routed: RoutedArrivals; survivorReads: ActualReads };

const noRoutedArrivals: ReadonlySet<string> = new Set();

export function routedArrivalIds(state: RoutedArrivals | undefined, itemId: string): ReadonlySet<string> {
  return state?.get(itemId) ?? noRoutedArrivals;
}

const arrivalQueue = (recovery?: ArrivalRecovery) => recovery && 'queue' in recovery ? recovery.queue : undefined;

/** #417: The recovery search may replace or clear the current attempt's scratch reads. */
export function snapshotChecklistPlacement(routed: RoutedArrivals, reads: ActualReads): ChecklistPlacementRecovery {
  const survivorReads = new Map([...routed.keys()].map((id) => [id, new Set(reads.get(id))]));
  return { routed, survivorReads };
}

export function markRoutedArrivals(state: ArrivalQueue, itemId: string, ids: ReadonlySet<string>): boolean {
  if (!ids.size || state.has(itemId)) return false;
  state.set(itemId, ids);
  return true;
}

type SettleReply = (
  it: ChecklistItem, reply: Seen, last: boolean, policy?: ChecklistReadPolicy, recovery?: ArrivalRecovery,
) => Promise<boolean>;
type ChecklistSettlementDependencies = {
  accept: (reply: Seen, item: ChecklistItem, policy?: ChecklistReadPolicy) => Promise<Seen>;
  unreadNamedLossIds: (it: ChecklistItem) => ReadonlySet<string>;
  unreadCorrectionNamedLossIds?: (it: ChecklistItem) => ReadonlySet<string>;
  waivedArrivals?: (it: ChecklistItem, routed: ReadonlySet<string>, saved: ReadonlySet<string>) => ReadonlySet<string>;
  missingArrival: (it: ChecklistItem, waived?: ReadonlySet<string>) => boolean | undefined;
  leaveForArrival: (it: ChecklistItem, standardSelection?: true) => Promise<void>;
  pass: (it: ChecklistItem, where: Source[], standardSelection?: true) => Promise<void>;
  raise: (it: ChecklistItem, reply: Extract<Seen, { kind: 'finding' }>, standardSelection?: true) => Promise<void>;
  needs: Map<string, string>;
  gap: (it: ChecklistItem, standardSelection?: true) => Promise<void>;
  weak: (it: ChecklistItem, reply: Extract<Seen, { kind: 'weak' }>, standardSelection?: true) => Promise<void>;
};

export function makeSettleReply(deps: ChecklistSettlementDependencies): SettleReply {
  return async (it, reply, last, policy, recovery) => {
    const queue = arrivalQueue(recovery);
    if (queue?.has(it.id)) return false;
    reply = await deps.accept(reply, it, policy);
    if (!last && queue && routeChecklistArrival(deps, it, queue, recovery)) return true;
    const waived = last ? waivedChecklistArrivals(deps, it, recovery) : undefined;
    return writeChecklistReply(deps, it, reply, last, policy, waived);
  };
}

/** #417: The legacy work lane routes only named losses observed during correction admission. */
function routeChecklistArrival(
  deps: ChecklistSettlementDependencies, it: ChecklistItem, queue: ArrivalQueue, recovery?: ArrivalRecovery,
): boolean {
  if (checklistRefusal()) return false;
  const ids = recovery && 'queue' in recovery && recovery.correctionOnly
    ? deps.unreadCorrectionNamedLossIds?.(it) ?? noRoutedArrivals : deps.unreadNamedLossIds(it);
  return markRoutedArrivals(queue, it.id, ids);
}

/** #417: Compare the replacement reads with the verified reads saved before search. */
function waivedChecklistArrivals(
  deps: ChecklistSettlementDependencies, it: ChecklistItem, recovery?: ArrivalRecovery,
): ReadonlySet<string> | undefined {
  if (!recovery || !('routed' in recovery)) return;
  const routed = routedArrivalIds(recovery.routed, it.id);
  const saved = recovery.survivorReads?.get(it.id);
  return saved ? deps.waivedArrivals?.(it, routed, saved) ?? routed : routed;
}

async function writeChecklistReply(
  deps: ChecklistSettlementDependencies, it: ChecklistItem, reply: Seen, last: boolean, policy?: ChecklistReadPolicy,
  waived?: ReadonlySet<string>,
): Promise<boolean> {
  const standardSelection = policy?.attempt.onReplyLoss === 'withhold' ? true : undefined;
  if (reply.kind !== 'weak' && deps.missingArrival(it, waived)) {
    await deps.leaveForArrival(it, standardSelection);
  } else if (reply.kind === 'ok') {
    await deps.pass(it, reply.where, standardSelection);
  } else if (reply.kind === 'finding') {
    await deps.raise(it, reply, standardSelection);
  } else if (reply.kind === 'none') {
    deps.needs.set(it.id, reply.need);
    if (!last) return true;
    await deps.gap(it, standardSelection);
  } else {
    await deps.weak(it, reply, standardSelection);
  }
  return false;
}

/** #417: Recovery waives only the losses already routed, not losses introduced by the replacement. */
export function holdChecklistReplacement(
  unresolved: readonly UnresolvedEvidence[], routed?: ReadonlySet<string>,
): boolean {
  return !routed || unresolved.some(({ kind, docId }) => kind !== 'departed' && !routed.has(docId));
}

type PlaceChecklistBatch = (
  part: ChecklistItem[], out: Map<string, BatchResult>, recovery?: ChecklistPlacementRecovery,
) => Promise<void>;
type ChecklistPlacementDependencies = {
  keep: (it: ChecklistItem, why: string) => Promise<void>;
  unreplaced: (it: ChecklistItem, ids: ReadonlySet<string>, saved?: ReadonlySet<string>) => Promise<void>;
  trail: Map<string, Exclude<BatchResult, { kind: 'weak' }>['trail']>;
  gap: (it: ChecklistItem, reply: Extract<BatchResult, { kind: 'gap' }>) => Promise<void>;
  select: (it: ChecklistItem, ids: string[], routed?: ReadonlySet<string>)
    => DocRecord[] | Promise<DocRecord[] | undefined>;
  settle: (items: ChecklistItem[], selected: Map<string, DocRecord[]>, recovery?: ArrivalRecovery)
    => Promise<ChecklistItem[]>;
};

async function placeChecklistRow(
  deps: ChecklistPlacementDependencies, it: ChecklistItem, reply: BatchResult, recovery?: ChecklistPlacementRecovery,
): Promise<DocRecord[] | undefined> {
  const ids = recovery?.routed.get(it.id);
  const saved = recovery?.survivorReads.get(it.id);
  if (ids && checklistRefusal()) return;
  if (reply.kind !== 'weak') deps.trail.set(it.id, reply.trail);
  if (reply.kind === 'weak' || reply.kind === 'gap') {
    if (ids) await deps.unreplaced(it, ids, saved);
    else if (reply.kind === 'gap') await deps.gap(it, reply);
    else if (!checklistRefusal()) await deps.keep(it, reply.why);
    return;
  }
  const docs = await deps.select(it, reply.where.map(({ docId }) => docId), ids);
  if (!docs || !ids || docs.length) return docs;
  await deps.unreplaced(it, ids, saved);
}

export function makePlaceChecklistBatch(deps: ChecklistPlacementDependencies): PlaceChecklistBatch {
  return async (part, out, recovery) => {
    const selected = new Map<string, DocRecord[]>();
    for (const it of part) {
      const docs = await placeChecklistRow(deps, it, out.get(it.id)!, recovery);
      if (docs) selected.set(it.id, docs);
    }
    const routed = recovery?.routed;
    const reentry = routed && [...selected.keys()].some((id) => routed.has(id)) ? recovery : undefined;
    await deps.settle(itemsWithChecklistEvidence(part, selected), selected, reentry);
  };
}

type ChecklistKeepDependencies = {
  prior: ReadonlyMap<string, CheckLine>;
  readFor: Map<string, Set<string>>;
  needOf: Map<string, string>;
  trailOf: ChecklistPlacementDependencies['trail'];
  rejected: ReadonlySet<string>;
  restore: (it: ChecklistItem, line: CheckLine) => Promise<void>;
  unsettled: (it: ChecklistItem, why: string) => Promise<void>;
};

/** Keep a usable prior result when a new look cannot settle the same item. */
export function makeChecklistKeep({
  prior, readFor, needOf, trailOf, rejected, restore, unsettled,
}: ChecklistKeepDependencies) {
  return async (it: ChecklistItem, why: string): Promise<void> => {
    const line = prior.get(it.id);
    if (!line || line.result === 'unsettled' || line.text !== it.text || rejected.has(it.id)) {
      await unsettled(it, why);
      return;
    }
    readFor.set(it.id, new Set(line.docs ?? []));
    if (line.need) needOf.set(it.id, line.need);
    // Keep an earlier gap's search trail only when this check has none.
    if (line.result === 'gap' && line.trail?.length && !trailOf.get(it.id)?.length) trailOf.set(it.id, line.trail);
    await restore(it, line);
  };
}

type ChecklistAgentGapDependencies = {
  readFor: Map<string, Set<string>>;
  needOf: Map<string, string>;
  closedWhy: (ids: string[]) => string;
  awayWhy: (ids: string[]) => string;
  write: (it: ChecklistItem, outcome: 'gap' | 'unsettled', why?: string) => Promise<void>;
};

export function makeRecordAgentGap({
  readFor, needOf, closedWhy, awayWhy, write,
}: ChecklistAgentGapDependencies): ChecklistPlacementDependencies['gap'] {
  return async (it, reply) => {
    readFor.set(it.id, new Set(reply.read));
    if (reply.need) needOf.set(it.id, reply.need);
    const why = reply.closed ? closedWhy(reply.closed) : reply.unread ? awayWhy(reply.unread) : '';
    if (why) await write(it, 'unsettled', why);
    else await write(it, 'gap');
  };
}

type WideOverride = { policy: ChecklistReadPolicy; requireComplete: OwnCompleteness };

type SettleOwn = (
  items: ChecklistItem[], own: ChosenRecords, last: boolean, policy: ChecklistReadPolicy,
  extra?: CandidateCompanions, wideOverride?: WideOverride, recovery?: ArrivalRecovery,
) => Promise<ChecklistItem[]>;
type SettleOwnDependencies = {
  heldOwn: ReadonlyMap<string, string>;
  hold: (it: ChecklistItem, why?: string) => Promise<void>;
  width: number;
  readWide: (items: ChecklistItem[], own: ChosenRecords, policy: ChecklistReadPolicy,
    requireComplete: OwnCompleteness) => Promise<Map<string, Seen>>;
  settleReply: SettleReply;
  settle: (items: ChecklistItem[], docs: DocRecord[], last: boolean, own: ChosenRecords,
    policy: ChecklistReadPolicy, extra?: CandidateCompanions, recovery?: ArrivalRecovery) => Promise<ChecklistItem[]>;
};

/** #417: Route empty selections without putting them on another owner's model request. */
function packChecklistSettlement(items: ChecklistItem[], own: ChosenRecords, width: number, queue?: ArrivalQueue) {
  const packed = itemsWithChecklistEvidence(items, own);
  if (!queue) return packOwn(packed, own, width);
  const empty = packed.filter(({ id }) => !own.get(id)?.length);
  const ready = packed.filter(({ id }) => !!own.get(id)?.length);
  const groups = packOwn(ready, own, width);
  if (empty.length) groups.unshift({ items: empty, docs: [] });
  return groups;
}

/** Keep the wide read and its replies ahead of packed settlement. */
async function settleWideChecklist(
  items: ChecklistItem[], own: ChosenRecords, width: number, last: boolean, { policy, requireComplete }: WideOverride,
  recovery: ArrivalRecovery | undefined, readWide: SettleOwnDependencies['readWide'], settleReply: SettleReply,
): Promise<ChecklistItem[]> {
  const back: ChecklistItem[] = [];
  const wide = items.filter((it) => isWideOwn(it, own, width));
  const replies = await readWide(wide, own, policy, requireComplete);
  for (const it of wide) {
    if (await settleReply(it, replies.get(it.id) ?? weakOne, last, policy, recovery)) back.push(it);
  }
  return back;
}

/** Settle wide owners before packed reads and return the rows that still need search. */
export function makeSettleOwn({
  heldOwn, hold, width, readWide, settleReply, settle,
}: SettleOwnDependencies): SettleOwn {
  return async (items, own, last, policy, extra, wideOverride, recovery) => {
    const queue = recovery && 'queue' in recovery && recovery.correctionOnly ? undefined : arrivalQueue(recovery);
    const wideRead = wideOverride ?? { policy, requireComplete: policy.requireComplete };
    // Only unmigrated required work consumes the Standard selection holds.
    const held = (it: ChecklistItem) => {
      const readPolicy = isWideOwn(it, own, width) ? wideRead.policy : policy;
      return readPolicy.attempt.onReplyLoss === 'legacy-group' && heldOwn.has(it.id);
    };
    for (const it of items.filter(held)) {
      await hold(it, heldOwn.get(it.id));
    }
    items = items.filter((it) => !held(it));
    const back = recovery && 'queue' in recovery && recovery.packedOnly ? []
      : await settleWideChecklist(items, own, width, last, wideRead, recovery, readWide, settleReply);
    for (const { items: part, docs } of packChecklistSettlement(items, own, width, queue)) {
      back.push(...await settle(part, docs, last, own, policy, extra, recovery));
    }
    return back;
  };
}

type ChecklistWork = (
  todo: ChecklistItem[], recorded?: boolean, from?: Map<string, LookDocuments>,
) => Promise<void>;
type ChecklistWorkDependencies = {
  narrow: ChecklistReadPolicy;
  width: number;
  chooseChecklistEvidence: (it: ChecklistItem, look: LookDocuments | undefined, recorded: boolean,
    own: Map<string, DocRecord[]>, optional: Map<string, DocRecord[]>) => void;
  settleOwn: SettleOwn;
  rejected: Set<string>;
  search: (items: ChecklistItem[], routed?: RoutedArrivals) => Promise<void>;
};

/** #417: Legacy required work demands complete wide reads and routes only correction losses. */
function settleRequiredStandard(
  settleOwn: SettleOwn, items: ChecklistItem[], own: ChosenRecords, survivorPolicy: ChecklistReadPolicy,
  queue: ArrivalQueue,
): Promise<ChecklistItem[]> {
  return settleOwn(items, own, false, requiredChecklistRead, undefined,
    { policy: survivorPolicy, requireComplete: true }, { queue, correctionOnly: true });
}

/** Search rows without selected evidence and rows that the selected evidence could not settle. */
export function makeChecklistWork({
  chooseChecklistEvidence, settleOwn, rejected, search, narrow, width,
}: ChecklistWorkDependencies): ChecklistWork {
  return async (todo, recorded = false, from = new Map()) => {
    const own = new Map<string, DocRecord[]>();
    const optional = new Map<string, DocRecord[]>();
    for (const it of todo) chooseChecklistEvidence(it, from.get(it.id), recorded, own, optional);
    const selected = collectStandardRecords(todo, own, optional);
    const searching = todo.filter((it) => !selected.has(it.id));
    const queue: ArrivalQueue = new Map();
    const pooledPolicy = withOwnSurvivor(narrow);
    const requiredWide = todo.filter((it) => isWideOwn(it, own, width));
    const candidateWide = todo.filter((it) => isWideOwn(it, optional, width));
    const back = requiredWide.length
      ? await settleRequiredStandard(settleOwn, requiredWide, own, pooledPolicy, queue) : [];
    if (candidateWide.length) back.push(...await settleOwn(candidateWide, optional, false, optionalChecklistRead,
      undefined, { policy: optionalChecklistRead, requireComplete: false }));
    if (selected.size) back.push(...await settleOwn(itemsWithChecklistEvidence(todo, selected), selected, false,
      pooledPolicy, undefined, undefined, { queue, packedOnly: true }));
    for (const it of back) rejected.add(it.id);
    if (queue.size && checklistRefusal()) return;
    const wanted = new Set([...searching, ...back]);
    if (queue.size) await search(todo.filter((item) => wanted.has(item)), queue);
    else await search([...wanted]);
  };
}

/** Select first-pass rows without reopening a finding, even if it has not synced yet. */
export function checklistFirstPass(
  latest: ReadonlyMap<string, CheckLine>, knownFindingIds: ReadonlySet<string>, current: ReadonlySet<string>,
  run: string,
) {
  const hasFinding = (it: ChecklistItem) => {
    const line = latest.get(it.id);
    return line?.result === 'finding' && !!line.finding;
  };
  // A live or deleted finding belongs to the person reviewing it.
  const owned = (it: ChecklistItem) => hasFinding(it) && knownFindingIds.has(latest.get(it.id)!.finding!);
  const why = (it: ChecklistItem): 'new' | 'gone' | null => {
    const line = latest.get(it.id);
    if (!line) return 'new';
    if (hasFinding(it)) return null;
    if (line.text !== it.text || line.result === 'unsettled') return 'new';
    if (line.run === run) return null;
    // A document leaving can undo a settled result, but it cannot fill a gap.
    if (line.result !== 'gap' && (line.docs ?? []).some((id) => !current.has(id))) return 'gone';
    return null;
  };
  return { hasFinding, owned, why };
}
