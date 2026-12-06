/** Every checklist item of a deal and how it stands, with the sources that settled it, handed back as data (#1625). */
import { z } from 'zod';
import type { Finding, Tombstone } from '../../domain/model';
import { fail, rejected, type Result } from '../../domain/result';
import type { ChecklistRow } from '../../ports';
import { dealMissing, defineAction } from '../action';
import { askedLinks, type AskedQuestion } from '../asking';
import { checklistRowsOf, listedChecklistRows } from '../checklistView';
import { settled } from '../settled';
import { itemStanding, type ItemKind } from '../state';
import type { Store } from '../store';
import { pageField, paged, readDeal } from './reads';

export const checklistDealInput = z.strictObject({
  dealId: z.string().min(1).describe('The deal whose checklist to read'),
});

/** The checklist as the backend records it, with no filter: what the app keeps and the actions below read. */
export async function readChecklistRows(store: Store, dealId: string): Promise<Result<ChecklistRow[]>> {
  const missing = dealMissing(store, dealId);
  if (missing) return missing;
  const ai = store.services.ai;
  if (!ai.checklist) return fail(rejected('The checklist is not available'));
  const checklist = ai.checklist;
  return settled(() => checklist.call(ai, dealId));
}

const FILTERS = ['all', 'finding', 'gone', 'gap', 'open', 'person', 'satisfied', 'off'] as const;

/** A checklist row with how it stands now: the finding it raised, in how many versions, or deleted and restorable. */
export type StandingRow = ChecklistRow & {
  standing: ItemKind | 'off';
  asked: AskedQuestion[];
  section?: string;
  subsection?: string;
  finding?: Finding;
  versions?: number;
  gone?: Tombstone;
};

export const ChecklistStanding = defineAction({
  name: 'ChecklistStanding',
  description: 'List the checklist items of a deal with how each stands and what settled it, a page at a time',
  confirms: false,
  input: checklistDealInput.extend({
    filter: z.enum(FILTERS).optional()
      .describe('Which items: finding, gone (finding deleted), gap, open, person (settled by a person), satisfied, '
        + 'off (turned off) or all'),
    page: pageField,
  }).strip(),
  async run(store, input) {
    const deal = await readDeal(store, input.dealId);
    if (!deal.ok) return deal;
    const read = await readChecklistRows(store, deal.value.id);
    if (!read.ok) return read;
    const state = store.get();
    const checklist = checklistRowsOf(state, deal.value.id, read.value);
    const filter = input.filter ?? 'all';
    const kept = [...checklist.active, ...checklist.offRows]
      .filter((row) => filter === 'all' || (checklist.kinds.get(row.id) ?? 'off') === filter);
    const asked = askedLinks(state, deal.value.id);
    const rows = listedChecklistRows(state, checklist, kept).map((row): StandingRow => {
      const item = state.items[row.id];
      const kind = checklist.kinds.get(row.id);
      const details = { section: item?.section, subsection: item?.subsection, asked: asked(row.id, row.findingId) };
      if (!kind) return { ...row, ...details, standing: 'off' };
      const { finding, versions, gone } = itemStanding(state, deal.value.id, row);
      return {
        ...row,
        ...details,
        standing: kind,
        ...(finding && { finding }),
        ...(versions && { versions: versions.versions.length }),
        ...(gone && { gone }),
      };
    });
    return { ok: true, value: { ...paged(rows, input.page), counts: checklist.counts } };
  },
});
