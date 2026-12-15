import type { Item, ListRecord } from '../domain/checklist';
import type { FamilyLink } from '../domain/familyLink';
import {
  AuditEntry, type Deal, type Finding, type Member, type Operation, type Question, type RecordKind, type Tombstone,
} from '../domain/model';
import { firstReadableVersionData } from '../domain/versions';
import type { Transaction, Version } from '../ports';
import { affectedOf, type Plan } from './command';
import { bucketKey, clearConflict, putConflict } from './recordBuckets';
import type { RecordConflict, State } from './state';
import { resultsOf } from './storeRecords';

interface TargetProjection {
  conflictOf(kind: RecordKind, id: string, rev: number, versions: Version[]): RecordConflict | null;
  shownQuestion(question: Question): Question;
}

// #1739: An audited write supersedes an in-flight read even when no history has loaded.
function receiptAudit(before: State['audit'], entries: AuditEntry[]): State['audit'] {
  if (!entries.length) return before;
  const audit = { ...before };
  for (const entry of entries) {
    const history = audit[entry.recordId];
    if (history) audit[entry.recordId] = [...history, entry];
  }
  return audit;
}

const PURGED_RECORD_BUCKETS = ['questions', 'findings', 'tombstones', 'items', 'familyLinks'] as const;
const CONFLICT_BUCKETS = ['conflicts', 'familyLinkConflicts'] as const;

function purgeDeal(state: State, dealId: string) {
  for (const key of PURGED_RECORD_BUCKETS) {
    const bucket = state[key];
    for (const [id, record] of Object.entries(bucket)) {
      if (record.dealId === dealId && id !== dealId) delete bucket[id];
    }
  }
  for (const key of CONFLICT_BUCKETS) {
    const bucket = state[key];
    for (const [id, conflict] of Object.entries(bucket)) {
      if (conflict.dealId === dealId) delete bucket[id];
    }
  }
}

function applyUpsert(
  state: State, write: Pick<Plan['upserts'][number], 'kind' | 'record'>, rev: number, projection: TargetProjection,
) {
  const record = { ...write.record };
  if ('rev' in record) record.rev = rev;
  const { id } = record;
  switch (write.kind) {
    case 'deal':
      state.deals[id] = record as Deal;
      break;
    case 'question':
      state.questions[id] = projection.shownQuestion(record as Question);
      break;
    case 'finding':
      state.findings[id] = record as Finding;
      break;
    case 'tombstone':
      state.tombstones[id] = record as Tombstone;
      break;
    case 'item':
      state.items[id] = record as Item;
      break;
    case 'familyLink':
      state.familyLinks[id] = record as FamilyLink;
      break;
    case 'firmList':
      state.firmList[id] = record as ListRecord;
      break;
    case 'member':
      state.members[id] = record as Member;
      break;
    case 'op':
      state.ops[id] = record as Operation;
      break;
  }
}

function applyRemove(state: State, { id, kind }: NonNullable<Plan['removes']>[number]) {
  switch (kind) {
    case 'deal':
      delete state.deals[id];
      break;
    case 'question':
      delete state.questions[id];
      break;
    case 'finding':
      delete state.findings[id];
      break;
    case 'tombstone':
      delete state.tombstones[id];
      break;
    case 'item':
      delete state.items[id];
      break;
    case 'familyLink':
      delete state.familyLinks[id];
      break;
    case 'firmList':
      delete state.firmList[id];
      break;
    case 'member':
      delete state.members[id];
      break;
  }
}

function applyConflicts(state: State, plan: Plan, revs: Record<string, number>, projection: TargetProjection) {
  for (const write of plan.upserts) {
    if (write.resolves) clearConflict(state, write.record.id);
  }
  for (const remove of plan.removes ?? []) {
    if (remove.resolves) clearConflict(state, remove.id);
  }
  for (const reopened of plan.reopen ?? []) {
    const { kind, id, versions } = reopened;
    const rev = revs[id] ?? 0;
    const conflict = projection.conflictOf(kind, id, rev, versions);
    if (!conflict) continue;
    putConflict(state, conflict);
    // Undo keeps raw alternatives, but the Store shows the parsed version just as it does on load (#2062).
    const shown = firstReadableVersionData(conflict.versions);
    if (shown) applyUpsert(state, { kind, record: shown }, rev, projection);
  }
}

/** Receipts own the buckets they edit, leaving unrelated deal records untouched and unscanned. */
function copyChangedBuckets(state: State, before: State, plan: Plan) {
  const writes = [...plan.upserts, ...(plan.removes ?? [])];
  const changed = new Set(writes.map((write) => bucketKey(write.kind)));
  if (plan.purgeDeal) {
    for (const key of PURGED_RECORD_BUCKETS) changed.add(key);
  }
  for (const key of changed) {
    if (key) Object.assign(state, { [key]: { ...before[key] } });
  }
  if (plan.purgeDeal || plan.reopen?.length || writes.some((write) => write.resolves)) {
    for (const key of CONFLICT_BUCKETS) Object.assign(state, { [key]: { ...before[key] } });
  }
}

export function applyTarget(
  before: State, plan: Plan, revs: Record<string, number>, op: Operation, entries: AuditEntry[],
  projection: TargetProjection,
): State {
  const state = {
    ...before,
    ops: { ...before.ops, [op.id]: op },
    audit: receiptAudit(before.audit, entries),
  };
  copyChangedBuckets(state, before, plan);
  if (plan.purgeDeal) purgeDeal(state, plan.purgeDeal);
  for (const write of plan.upserts) {
    // Reopening restores the original heads. Its upsert is not a new record to show (#2062).
    if (plan.reopen?.some(({ kind, id }) => kind === write.kind && id === write.record.id)) continue;
    applyUpsert(state, write, revs[write.record.id], projection);
  }
  applyConflicts(state, plan, revs, projection);
  for (const remove of plan.removes ?? []) applyRemove(state, remove);
  return state;
}

function completedOperation(plan: Plan, op: Operation, at: string): Operation {
  return {
    ...op,
    ...(plan.settledInput !== undefined ? { input: plan.settledInput } : {}),
    state: 'succeeded',
    settledAt: at,
    inverse: plan.inverse,
  };
}

export function settledTarget(plan: Plan, revs: Record<string, number>, op: Operation, at: string): Operation {
  const results = resultsOf(plan, revs);
  const undoResults = plan.undoRecords
    ? Object.fromEntries(Object.entries(results).filter(([key]) =>
      plan.undoRecords?.includes(key.slice(key.indexOf('/') + 1))))
    : results;
  return {
    ...completedOperation(plan, op, at),
    resultRevs: Object.fromEntries(plan.upserts.map((write) => [write.record.id, revs[write.record.id]])),
    resultAt: Object.fromEntries(plan.upserts.flatMap(({ record }) => {
      const { updatedAt } = record as { updatedAt?: unknown };
      return typeof updatedAt === 'string' ? [[record.id, updatedAt]] : [];
    })),
    results: plan.undoesSafely ? {} : undoResults,
    // listed for every plan: the receipt reports it even where Undo records no results to check
    affected: affectedOf(results),
  };
}

/** Draft all settles two operations per question. Save their full receipts with the first journal settlement. */
function draftReceipt(plan: Plan, op: Operation, now: () => string) {
  if (op.command !== 'RequestDraft' && op.command !== 'ApplyDraft') return undefined;
  let settled: Operation | undefined;
  return {
    complete(revs: Record<string, number>) {
      settled = settledTarget(plan, revs, op, now());
      return settled;
    },
    saved(revs: Record<string, number>) {
      // The repository returns the operation's revision only when it wrote the settled receipt.
      return revs[op.id] === undefined ? undefined : settled;
    },
  };
}

export function itemDealsTouched(state: State, plan: Plan) {
  return new Set([
    ...plan.upserts.flatMap((write) => write.kind === 'item' ? [(write.record as Item).dealId] : []),
    ...(plan.removes ?? []).flatMap((remove) => remove.kind === 'item' ? [state.items[remove.id]?.dealId] : []),
  ]);
}

type SeenOf = (kind: RecordKind, id: string) => { seen?: string[] };

function targetTransaction(
  plan: Plan, op: Operation, at: string, actor: string, pendingRev: number,
  seenOf: SeenOf,
): Transaction {
  const settled = completedOperation(plan, op, at);
  // Keep result identities in the first receipt, so losing its reply cannot lose Import Undo.
  if (op.command === 'ImportQuestions' && op.idempotencyKey?.startsWith('qa-import:')) {
    settled.results = resultsOf(plan, {});
    settled.affected = affectedOf(settled.results);
  }
  return {
    writes: [
      ...plan.upserts.map(({ kind, record, expectedRev, resolves, beside }) => ({
        kind, id: record.id, data: record, expectedRev,
        ...(resolves ? { resolves } : {}),
        ...(beside ? { beside: true } : {}),
        ...seenOf(kind, record.id),
      })),
      { kind: 'op', id: op.id, data: settled, expectedRev: pendingRev },
    ],
    deletes: (plan.removes ?? []).map(({ kind, id, rev, resolves, undoesImport }) => ({
      kind, id, expectedRev: rev,
      ...(resolves ? { resolves } : {}),
      ...(undoesImport ? { undoesImport: true as const } : {}),
      ...seenOf(kind, id),
    })),
    ...(plan.expects ? { expects: plan.expects } : {}),
    ...(plan.expectsMembers ? { expectsMembers: plan.expectsMembers } : {}),
    index: plan.index,
    purgeDeal: plan.purgeDeal,
    ...(plan.seen ? { seen: plan.seen, checkLocalSeen: plan.checkLocalSeen } : {}),
    ...(plan.reopen ? { reopen: plan.reopen } : {}),
    audit: plan.audit.map((entry) => AuditEntry.parse({ ...entry, at, actor, opId: op.id })),
  };
}

export interface TargetReceipt {
  operation: Operation;
  durable: boolean;
}

export function prepareTargetReceipt(
  plan: Plan, op: Operation, at: string, actor: string, pendingRev: number,
  seenOf: SeenOf, now: () => string,
) {
  const tx = targetTransaction(plan, op, at, actor, pendingRev, seenOf);
  const draft = draftReceipt(plan, op, now);
  if (draft) tx.completeReceipt = draft.complete;
  return {
    tx,
    settle(revs: Record<string, number>): TargetReceipt {
      const saved = draft?.saved(revs);
      return { operation: saved ?? settledTarget(plan, revs, op, now()), durable: saved !== undefined };
    },
  };
}
