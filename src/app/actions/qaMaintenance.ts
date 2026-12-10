import { z } from 'zod';
import type { Question } from '../../domain/model';
import { fail, ok, rejected } from '../../domain/result';
import { defineAction } from '../action';
import { prepareGuardedCommand } from '../actionConfirmation';
import { CloseSettledQuestions } from '../commands/closeSettled';
import { UndoImportId, UndoLastImport, undoLastImportPlan } from '../commands/importQuestions';
import { undoChangeMessage } from '../commands/undo';
import { operationChanged, readJournalOperation } from '../operationControls';
import { settledChecklistAvailable, settledPreview, unreadChecklist } from '../settledView';
import { settledQuestions, type State } from '../state';
import type { Store } from '../store';
import { loadedDeal } from './loadedDeal';
import { pageField, paged } from './reads';

const previewInput = z.object({ dealId: z.string().min(1).describe('The id of a deal'), page: pageField });
type PreviewInput = z.output<typeof previewInput>;
type UndoPlan = Extract<ReturnType<typeof undoLastImportPlan>, { ok: true }>['value'];

function undoRow(questionId: string, question: Question | undefined, outcome: string) {
  return { questionId, n: question?.n, text: question?.text, outcome };
}

function undoRows(state: State, { keep, left }: UndoPlan) {
  const removed = [...keep.created, ...keep.buried.map(({ id }) => id)]
    .filter((id) => state.questions[id])
    .map((id) => undoRow(id, state.questions[id], 'to-deleted'));
  const restored = keep.restore.map((question) => undoRow(question.id, question, 'restored'));
  const changed = [...left].map((id) =>
    undoRow(id, state.questions[id] ?? state.tombstones[id]?.snapshot as Question | undefined, 'changed-since'));
  const rows = [...removed, ...restored, ...changed];
  rows.sort((first, second) => (first.n ?? Infinity) - (second.n ?? Infinity));
  return { rows, removed: removed.length, restored: restored.length, changed: changed.length };
}

function undoPage(undo: ReturnType<typeof undoRows>, page?: number) {
  const { rows, ...counts } = undo;
  return { ...counts, ...paged(rows, page) };
}

const undoPreviewInput = previewInput.extend({ importId: UndoImportId });

export const PreviewUndoLastImport = defineAction({
  name: 'PreviewUndoLastImport',
  description: 'Preview what an import undo would change, for example undo imports --preview',
  confirms: false,
  input: undoPreviewInput,
  output: z.object({
    importId: z.string(), removed: z.number(), restored: z.number(), changed: z.number(),
    page: z.number(), pages: z.number(), total: z.number(),
    items: z.array(z.object({
      questionId: z.string(), n: z.number().optional(), text: z.string().optional(), outcome: z.string(),
    })),
  }),
  async run(store, { dealId, page, importId }) {
    const ready = await loadedDeal(store, dealId);
    if (!ready.ok) return ready;
    const state = store.get();
    const undo = undoLastImportPlan(state, dealId, true, importId);
    return undo.ok ? ok({ importId: undo.value.op.id, ...undoPage(undoRows(state, undo.value), page) }) : undo;
  },
});

export async function prepareHostedUndoLastImport(
  store: Store, input: z.output<typeof UndoLastImport.input>, submissionId?: string,
) {
  const planned = undoLastImportPlan(store.get(), input.dealId, false, input.importId);
  if (!planned.ok) return planned;
  const { id } = planned.value.op;
  const durable = await readJournalOperation(store.services.repo, id);
  if (!durable.ok) return durable;
  if (!durable.value || durable.value.operation.undoneBy) return operationChanged(id);
  const { revision } = durable.value;
  const command: typeof UndoLastImport = {
    ...UndoLastImport,
    // #1774: Bind the original operation's durable revision in the inverse transaction.
    plan(state, canonical, ctx) {
      const result = UndoLastImport.plan(state, canonical, ctx);
      if (!result.ok) return result;
      const upserts = result.value.upserts.map((write) =>
        write.kind === 'op' && write.record.id === id ? { ...write, expectedRev: revision } : write);
      return ok({ ...result.value, upserts });
    },
  };
  return prepareGuardedCommand(store, {
    command, input: { ...input, importId: id }, submissionId,
    shouldConfirm: () => true,
    staleMessage: (state, changedIds) => changedIds.length
      ? undoChangeMessage(state, planned.value.op, changedIds).message
      : 'The import Undo preview is no longer current. Review it again',
    observe(state) {
      const plan = undoLastImportPlan(state, input.dealId);
      if (!plan.ok) return plan;
      if (plan.value.op.id !== id) return operationChanged(id);
      const undo = undoRows(state, plan.value);
      const affected = undo.rows.filter(({ outcome }) => outcome !== 'changed-since')
        .map(({ questionId, text }) => ({
          kind: 'question' as const, id: questionId, label: text ?? questionId,
          rev: state.questions[questionId]?.rev ?? null,
        }));
      return ok({ affected, impact: undoPage(undo) });
    },
  });
}

function settledRows(state: State, dealId: string) {
  if (!settledChecklistAvailable(state, dealId)) return fail(rejected(unreadChecklist(state, dealId)));
  const { close } = settledQuestions(state, dealId);
  return ok(close.map(({ q, item, where }) => ({ questionId: q.id, n: q.n, text: q.text, item, where })));
}

/** The settled-looking questions the close leaves out and why: reported by the Close Settled preview (#1739). */
function leftOutRows(state: State, dealId: string) {
  return settledPreview(state, dealId, new Set()).out.map(({ q, why }) => ({
    questionId: q.id, n: q.n, text: q.text, why,
  }));
}

async function checklistReady(store: Store, { dealId }: Pick<PreviewInput, 'dealId'>) {
  const ready = await loadedDeal(store, dealId);
  if (!ready.ok) return ready;
  await store.refreshChecklist(dealId);
  return ok(undefined);
}

export const PreviewCloseSettledQuestions = defineAction({
  name: 'PreviewCloseSettledQuestions',
  description: 'List the questions whose checklist items are settled and what settled each item, and those left out',
  confirms: false,
  input: previewInput,
  async run(store, input) {
    const ready = await checklistReady(store, input);
    if (!ready.ok) return ready;
    const rows = settledRows(store.get(), input.dealId);
    if (!rows.ok) return rows;
    return ok({ ...paged(rows.value, input.page), out: paged(leftOutRows(store.get(), input.dealId), input.page) });
  },
});

export async function prepareHostedCloseSettled(
  store: Store, input: z.output<typeof CloseSettledQuestions.input>, submissionId?: string,
) {
  const ready = await checklistReady(store, input);
  if (!ready.ok) return ready;
  const picked = new Set(input.questionIds);
  return prepareGuardedCommand(store, {
    command: CloseSettledQuestions, input, submissionId,
    shouldConfirm: () => true,
    observe(state) {
      const rows = settledRows(state, input.dealId);
      if (!rows.ok) return rows;
      const selected = rows.value.filter(({ questionId }) => picked.has(questionId));
      const affected = selected.map(({ questionId, text }) => ({
        kind: 'question' as const, id: questionId, label: text, rev: state.questions[questionId].rev,
      }));
      return ok({ affected, impact: selected, expects: settlementDependencies(state, input.dealId, picked) });
    },
    impact: () => {
      const rows = settledRows(store.get(), input.dealId);
      return paged(rows.ok ? rows.value.filter(({ questionId }) => picked.has(questionId)) : [], 1);
    },
  });
}

type Dependency = { kind: 'finding' | 'item'; id: string; rev: number };

/** The item and findings behind one question's settlement reason. */
function settlementRecords(state: State, items: ReadonlyMap<string, { id: string; findingId?: string }>, id: string) {
  const question = state.questions[id];
  if (!question) return [];
  const linked = state.findings[question.linkedFinding ?? ''];
  const row = items.get(question.linkedItem?.id ?? '') ?? items.get(linked?.itemId ?? '');
  const item = state.items[row?.id ?? ''];
  const settling = state.findings[row?.findingId ?? ''];
  const records: Dependency[] = [];
  if (item) records.push({ kind: 'item', id: item.id, rev: item.rev });
  for (const finding of [linked, settling]) {
    if (finding) records.push({ kind: 'finding', id: finding.id, rev: finding.rev });
  }
  return records;
}

// #1774: Watch the records behind the displayed settlement reason until the close commits.
function settlementDependencies(state: State, dealId: string, picked: ReadonlySet<string>) {
  const checklist = state.checklists[dealId];
  const items = new Map(Array.isArray(checklist) ? checklist.map((row) => [row.id, row]) : []);
  const dependencies = new Map<string, Dependency>();
  for (const id of picked) {
    for (const record of settlementRecords(state, items, id)) dependencies.set(record.id, record);
  }
  return [...dependencies.values()];
}
