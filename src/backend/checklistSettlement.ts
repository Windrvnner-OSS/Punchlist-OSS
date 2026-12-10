import {
  optionalChecklistRead, requiredChecklistRead, type ChecklistReadPolicy, type ChosenRecords,
} from './checklistReadPolicy';
import type { Source } from '../domain/model';
import type { BatchResult } from './agentCheck';
import { itemsWithChecklistEvidence, poolNarrowChecklistWork, type CandidateCompanions } from './checklistEvidence';
import { checklistRefusal } from './checklistRunState';
import type { DocRecord } from './documents';
import type { CheckLine, ChecklistItem } from './ai';
import { isWideOwn, packOwn, weakOne, type LookDocuments, type Seen } from './ownReads';

type SettleReply = (it: ChecklistItem, reply: Seen, last: boolean, policy?: ChecklistReadPolicy) => Promise<boolean>;
type ChecklistSettlementDependencies = {
  accept: (reply: Seen, item: ChecklistItem, policy?: ChecklistReadPolicy) => Promise<Seen>;
  missingArrival: (it: ChecklistItem) => boolean | undefined;
  leaveForArrival: (it: ChecklistItem, standardSelection?: true) => Promise<void>;
  pass: (it: ChecklistItem, where: Source[], standardSelection?: true) => Promise<void>;
  raise: (it: ChecklistItem, reply: Extract<Seen, { kind: 'finding' }>, standardSelection?: true) => Promise<void>;
  needs: Map<string, string>;
  gap: (it: ChecklistItem, standardSelection?: true) => Promise<void>;
  weak: (it: ChecklistItem, reply: Extract<Seen, { kind: 'weak' }>, standardSelection?: true) => Promise<void>;
};

export function makeSettleReply(deps: ChecklistSettlementDependencies): SettleReply {
  return async (it, reply, last, policy) => {
    reply = await deps.accept(reply, it, policy);
    const standardSelection = policy?.attempt.onReplyLoss === 'withhold' ? [true] as const : [] as const;
    if (reply.kind !== 'weak' && deps.missingArrival(it)) {
      await deps.leaveForArrival(it, ...standardSelection);
    } else if (reply.kind === 'ok') {
      await deps.pass(it, reply.where, ...standardSelection);
    } else if (reply.kind === 'finding') {
      await deps.raise(it, reply, ...standardSelection);
    } else if (reply.kind === 'none') {
      deps.needs.set(it.id, reply.need);
      if (!last) return true;
      await deps.gap(it, ...standardSelection);
    } else {
      await deps.weak(it, reply, ...standardSelection);
    }
    return false;
  };
}

type PlaceChecklistBatch = (part: ChecklistItem[], out: Map<string, BatchResult>) => Promise<void>;
type ChecklistPlacementDependencies = {
  keep: (it: ChecklistItem, why: string) => Promise<void>;
  trail: Map<string, Exclude<BatchResult, { kind: 'weak' }>['trail']>;
  gap: (it: ChecklistItem, reply: Extract<BatchResult, { kind: 'gap' }>) => Promise<void>;
  select: (it: ChecklistItem, ids: string[]) => DocRecord[];
  settle: (items: ChecklistItem[], selected: Map<string, DocRecord[]>) => Promise<ChecklistItem[]>;
};

export function makePlaceChecklistBatch(deps: ChecklistPlacementDependencies): PlaceChecklistBatch {
  return async (part, out) => {
    const selected = new Map<string, DocRecord[]>();
    for (const it of part) {
      const r = out.get(it.id)!;
      if (r.kind === 'weak') {
        if (!checklistRefusal()) await deps.keep(it, r.why);
        continue;
      }
      deps.trail.set(it.id, r.trail);
      if (r.kind === 'gap') {
        await deps.gap(it, r);
        continue;
      }
      const ids = r.where.map(({ docId }) => docId);
      selected.set(it.id, deps.select(it, ids));
    }
    await deps.settle(itemsWithChecklistEvidence(part, selected), selected);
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

type SettleOwn = (
  items: ChecklistItem[], own: ChosenRecords, last: boolean, policy: ChecklistReadPolicy,
  extra?: CandidateCompanions, wideOverride?: ChecklistReadPolicy,
) => Promise<ChecklistItem[]>;
type SettleOwnDependencies = {
  heldOwn: ReadonlyMap<string, string>;
  hold: (it: ChecklistItem, why?: string) => Promise<void>;
  width: number;
  readWide: (items: ChecklistItem[], own: ChosenRecords, policy: ChecklistReadPolicy) => Promise<Map<string, Seen>>;
  settleReply: SettleReply;
  settle: (items: ChecklistItem[], docs: DocRecord[], last: boolean, own: ChosenRecords,
    policy: ChecklistReadPolicy, extra?: CandidateCompanions) => Promise<ChecklistItem[]>;
};

/** Settle wide owners before packed reads and return the rows that still need search. */
export function makeSettleOwn({
  heldOwn, hold, width, readWide, settleReply, settle,
}: SettleOwnDependencies): SettleOwn {
  return async (items, own, last, policy, extra, wideOverride) => {
    const widePolicy = wideOverride ?? policy;
    const back: ChecklistItem[] = [];
    for (const it of items.filter(({ id }) => heldOwn.has(id))) {
      await hold(it, heldOwn.get(it.id));
    }
    items = items.filter(({ id }) => !heldOwn.has(id));
    const wide = items.filter((it) => isWideOwn(it, own, width));
    const wideReplies = await readWide(wide, own, widePolicy);
    for (const it of wide) {
      if (await settleReply(it, wideReplies.get(it.id) ?? weakOne, last, widePolicy)) back.push(it);
    }
    for (const { items: part, docs } of packOwn(items.filter((it) => own.has(it.id)), own, width)) {
      back.push(...await settle(part, docs, last, own, policy, extra));
    }
    return back;
  };
}

type ChecklistWork = (
  todo: ChecklistItem[], recorded?: boolean, from?: Map<string, LookDocuments>,
) => Promise<void>;
type ChecklistWorkDependencies = {
  narrow: ChecklistReadPolicy;
  eligible: (item: ChecklistItem) => boolean;
  width: number;
  chooseChecklistEvidence: (it: ChecklistItem, look: LookDocuments | undefined, recorded: boolean,
    own: Map<string, DocRecord[]>, optional: Map<string, DocRecord[]>) => void;
  settleOwn: SettleOwn;
  rejected: Set<string>;
  search: (items: ChecklistItem[]) => Promise<void>;
};

/** Search rows without selected evidence and rows that the selected evidence could not settle. */
export function makeChecklistWork({
  chooseChecklistEvidence, settleOwn, rejected, search, narrow, eligible, width,
}: ChecklistWorkDependencies): ChecklistWork {
  return async (todo, recorded = false, from = new Map()) => {
    const own = new Map<string, DocRecord[]>();
    const optional = new Map<string, DocRecord[]>();
    for (const it of todo) chooseChecklistEvidence(it, from.get(it.id), recorded, own, optional);
    const searching = todo.filter((it) => !own.has(it.id) && !optional.has(it.id));
    const cohorts = poolNarrowChecklistWork(todo, own, optional, eligible, width);
    const back: ChecklistItem[] = [];
    for (const pooled of cohorts) {
      back.push(...await settleOwn(itemsWithChecklistEvidence(todo, pooled), pooled, false, narrow));
    }
    const legacy = todo.filter(({ id }) => !cohorts.some((cohort) => cohort.has(id)));
    back.push(...await settleOwn(legacy.filter((it) => !optional.has(it.id)), own, false, requiredChecklistRead,
      { items: legacy, records: optional }));
    back.push(...await settleOwn(itemsWithChecklistEvidence(todo, optional), optional, false, optionalChecklistRead));
    for (const it of back) rejected.add(it.id);
    await search([...searching, ...back]);
  };
}
