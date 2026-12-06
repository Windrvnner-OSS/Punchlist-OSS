/** The records in two versions, and the deleted records, handed back as data (step 3 of the CLI plan). */
import { z } from 'zod';
import { ok } from '../../domain/result';
import { defineAction } from '../action';
import type { Finding, Question } from '../../domain/model';
import {
  deletedIssuesLists, deletedRows, deletedVersionText, visibleDeletedNotes, type DeletedRow,
} from '../deletedView';
import { storedConflict, type Conflict } from '../state';
import { dealField, pageField, paged, readDeal } from './reads';


/** ListFamilies reads family link clashes. Firm checklist clashes are listed with or without a deal. */
const CONFLICT_KINDS = ['question', 'finding', 'deal', 'item', 'firmList'] as const;

/** What names a record in a clash: the words of its first readable version, or nothing. */
function titleOf(conflict: Conflict): string {
  const datas = conflict.versions.map(({ data }) => data as { text?: string; title?: string; name?: string } | null);
  const named = datas.find((data) => data);
  return named?.text ?? named?.title ?? named?.name ?? '';
}

export const Conflicts = defineAction({
  name: 'Conflicts',
  description: 'List records in two versions with who wrote them, on which PC and when. With no deal, list firm lists',
  confirms: false,
  input: z.object({
    deal: dealField.optional(),
    page: pageField,
    kind: z.enum(CONFLICT_KINDS).optional().describe('Only this kind of record'),
  }),
  async run(store, input) {
    const deal = input.deal === undefined ? ok(undefined) : await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const id = deal.value?.id;
    const rows = Object.values(store.get().conflicts)
      .filter((conflict) => conflict.kind === 'firmList' || (id !== undefined
        && (conflict.dealId === id || conflict.id === id)))
      .filter((conflict) => !input.kind || conflict.kind === input.kind)
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id))
      .map((conflict) => ({ kind: conflict.kind, title: titleOf(conflict), ...storedConflict(conflict) }));
    return ok(paged(rows, input.page));
  },
});

/** A deleted record: its words, a question's number, and what tells versions apart. */
function deletedRowView(row: DeletedRow) {
  const question = row.t.kind === 'question' ? (row.snapshot as Question | undefined) : undefined;
  const finding = row.t.kind === 'finding' ? (row.snapshot as Finding | undefined) : undefined;
  const words = question?.text ?? finding?.title ?? '';
  return {
    kind: row.t.kind,
    id: row.t.id,
    title: row.t.title,
    text: words || row.t.title,
    ...(question?.n !== undefined && { number: String(question.n) }),
    at: row.at,
    actor: row.actor,
    ...(row.from && { from: row.from, detail: deletedVersionText(row), superseded: !!row.t.edited }),
    ...(!row.from && { superseded: false }),
    ...(row.copy && { copy: row.copy.ver }),
    snapshot: row.snapshot,
  };
}

/** A removed issues list: its import, revision and what removing it would do. */
function deletedListView(list: ReturnType<typeof deletedIssuesLists>[number]) {
  return {
    doc: list.doc,
    list: list.list,
    title: list.title,
    imported: list.when,
    revision: list.revision,
    twin: list.twin,
    raised: list.raised,
    kept: list.kept,
    findingsDeleted: list.made.map(({ id }) => id),
    findingsUnmarked: list.joined.map(({ id }) => id),
  };
}

export const Deleted = defineAction({
  name: 'Deleted',
  description: 'List the deleted questions and findings, newest first, with each copy a PC kept, a page at a time',
  confirms: false,
  input: z.object({ deal: dealField, page: pageField }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const state = store.get();
    const rows = deletedRows(visibleDeletedNotes(state, deal.value.id), state.conflicts).map(deletedRowView);
    const lists = deletedIssuesLists(state, deal.value.id).map(deletedListView);
    const counts = { finding: 0, question: 0 };
    for (const row of rows) counts[row.kind === 'finding' ? 'finding' : 'question']++;
    return ok({ ...paged(rows, input.page), counts, lists });
  },
});
