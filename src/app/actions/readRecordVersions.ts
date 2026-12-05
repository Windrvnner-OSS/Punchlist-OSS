/** The records in two versions, and the deleted records, handed back as data (step 3 of the CLI plan). */
import { z } from 'zod';
import { ok } from '../../domain/result';
import { defineAction } from '../action';
import { deletedIssuesLists, deletedRows, visibleDeletedNotes } from '../deletedView';
import { storedConflict, type Conflict } from '../state';
import { dealField, pageField, paged, readDeal } from './reads';


/** Family link clashes are read with `ListFamilies`; a firm checklist clash is in no deal, so every deal lists it. */
const CONFLICT_KINDS = ['question', 'finding', 'deal', 'item', 'firmList'] as const;

/** What names a record in a clash: the words of its first readable version, or nothing. */
function titleOf(conflict: Conflict): string {
  const datas = conflict.versions.map(({ data }) => data as { text?: string; title?: string; name?: string } | null);
  const named = datas.find((data) => data);
  return named?.text ?? named?.title ?? named?.name ?? '';
}

export const Conflicts = defineAction({
  name: 'Conflicts',
  description: 'List the records in two versions, each with who wrote it, on which PC and when, a page at a time',
  confirms: false,
  input: z.object({
    deal: dealField,
    page: pageField,
    kind: z.enum(CONFLICT_KINDS).optional().describe('Only this kind of record'),
  }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const { id } = deal.value;
    const rows = Object.values(store.get().conflicts)
      .filter((conflict) => conflict.dealId === id || conflict.id === id || conflict.kind === 'firmList')
      .filter((conflict) => !input.kind || conflict.kind === input.kind)
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id))
      .map((conflict) => ({ kind: conflict.kind, title: titleOf(conflict), ...storedConflict(conflict) }));
    return ok(paged(rows, input.page));
  },
});

export const Deleted = defineAction({
  name: 'Deleted',
  description: 'List the deleted questions and findings, newest first, with each copy a PC kept, a page at a time',
  confirms: false,
  input: z.object({ deal: dealField, page: pageField }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const state = store.get();
    const rows = deletedRows(visibleDeletedNotes(state, deal.value.id)).map((row) => ({
      kind: row.t.kind,
      id: row.t.id,
      title: row.t.title,
      at: row.at,
      actor: row.actor,
      ...(row.from && { from: row.from }),
      ...(row.copy && { copy: row.copy.ver }),
      snapshot: row.snapshot,
    }));
    const lists = deletedIssuesLists(state, deal.value.id).map((list) => ({
      doc: list.doc,
      list: list.list,
      title: list.title,
      imported: list.when,
      revision: list.revision,
      findingsDeleted: list.made.map(({ id }) => id),
      findingsUnmarked: list.joined.map(({ id }) => id),
    }));
    return ok({ ...paged(rows, input.page), lists });
  },
});
