import type { Item, ListRecord } from '../domain/checklist';
import type { FamilyLink } from '../domain/familyLink';
import {
  AuditEntry, type Deal, type Finding, type Member, type Operation, type Question, type RecordKind, type Tombstone,
} from '../domain/model';
import type { Transaction, Version } from '../ports';
import type { Plan } from './command';
import { clearConflict, putConflict } from './recordBuckets';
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

function purgeDeal(state: State, dealId: string) {
  for (const bucket of [state.questions, state.findings, state.tombstones, state.items, state.familyLinks]) {
    for (const [id, record] of Object.entries(bucket)) {
      if (record.dealId === dealId && id !== dealId) delete bucket[id];
    }
  }
  for (const bucket of [state.conflicts, state.familyLinkConflicts]) {
    for (const [id, conflict] of Object.entries(bucket)) {
      if (conflict.dealId === dealId) delete bucket[id];
    }
  }
}

function applyUpsert(state: State, write: Plan['upserts'][number], rev: number, projection: TargetProjection) {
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
      if (state.ui.selectedQuestion === id) state.ui = { ...state.ui, selectedQuestion: null };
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
    const conflict = projection.conflictOf(kind, id, revs[id] ?? 0, versions);
    if (conflict) putConflict(state, conflict);
  }
}

export function applyTarget(
  before: State, plan: Plan, revs: Record<string, number>, op: Operation, entries: AuditEntry[],
  projection: TargetProjection,
): State {
  const state = {
    ...before,
    deals: { ...before.deals },
    questions: { ...before.questions },
    findings: { ...before.findings },
    tombstones: { ...before.tombstones },
    items: { ...before.items },
    familyLinks: { ...before.familyLinks },
    familyLinkConflicts: { ...before.familyLinkConflicts },
    firmList: { ...before.firmList },
    members: { ...before.members },
    conflicts: { ...before.conflicts },
    ops: { ...before.ops, [op.id]: op },
    audit: receiptAudit(before.audit, entries),
  };
  if (plan.purgeDeal) purgeDeal(state, plan.purgeDeal);
  applyConflicts(state, plan, revs, projection);
  for (const write of plan.upserts) applyUpsert(state, write, revs[write.record.id], projection);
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
  return {
    ...completedOperation(plan, op, at),
    resultRevs: Object.fromEntries(plan.upserts.map((write) => [write.record.id, revs[write.record.id]])),
    resultAt: Object.fromEntries(plan.upserts.flatMap(({ record }) => {
      const { updatedAt } = record as { updatedAt?: unknown };
      return typeof updatedAt === 'string' ? [[record.id, updatedAt]] : [];
    })),
    results: plan.undoesSafely ? {} : resultsOf(plan, revs),
  };
}

export function itemDealsTouched(state: State, plan: Plan) {
  return new Set([
    ...plan.upserts.flatMap((write) => write.kind === 'item' ? [(write.record as Item).dealId] : []),
    ...(plan.removes ?? []).flatMap((remove) => remove.kind === 'item' ? [state.items[remove.id]?.dealId] : []),
  ]);
}

/** #1804: The deals whose family links this plan writes or removes, so their opened drafts are read afresh. */
export function familyLinkDealsTouched(state: State, plan: Plan) {
  const written = plan.upserts.flatMap((write) => write.kind === 'familyLink'
    ? [(write.record as FamilyLink).dealId] : []);
  const removed = (plan.removes ?? []).flatMap((remove) => remove.kind === 'familyLink'
    ? [state.familyLinks[remove.id]?.dealId] : []);
  return new Set([...written, ...removed].filter((dealId): dealId is string => !!dealId));
}

export function targetTransaction(
  plan: Plan, op: Operation, at: string, actor: string, pendingRev: number,
  seenOf: (kind: RecordKind, id: string) => { seen?: string[] },
): Transaction {
  const settled = completedOperation(plan, op, at);
  // Keep result identities in the first receipt, so losing its reply cannot lose Import Undo.
  if (op.command === 'ImportQuestions' && op.idempotencyKey?.startsWith('qa-import:')) {
    settled.results = resultsOf(plan, {});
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
