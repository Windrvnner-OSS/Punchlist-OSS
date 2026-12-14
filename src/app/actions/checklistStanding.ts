/** Every checklist item of a deal and how it stands, with the sources that settled it, handed back as data (#1625). */
import { z } from 'zod';
import { plainCited } from '../../domain/citedValue';
import type { ItemResolution } from '../../domain/checklist';
import type { Finding, Tombstone } from '../../domain/model';
import { fail, ok, rejected, type Result } from '../../domain/result';
import type { ChecklistRow } from '../../ports';
import { dealMissing, defineAction } from '../action';
import { askedLinks, type AskedQuestion } from '../asking';
import { checklistRowsOf, listedChecklistRows } from '../checklistView';
import { staleResponseSource } from '../itemStanding';
import { settled } from '../settled';
import type { ItemKind, State } from '../state';
import type { Store } from '../store';
import { resolutionDocuments } from './markItems';
import { pageField, paged, readDeal } from './reads';

const checklistDealInput = z.strictObject({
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
type StandingRow = ChecklistRow & {
  standing: ItemKind | 'off';
  asked: AskedQuestion[];
  resolution?: ItemResolution;
  sourceStatus?: 'source no longer present' | 'response changed since marked';
  sourceResponse?: string;
  section?: string;
  subsection?: string;
  finding?: Finding;
  versions?: number;
  gone?: Tombstone;
};

/** #2: Availability describes the citation as it stands now without changing the stored mark. */
function describeSource(state: State, dealId: string, row: StandingRow, documents: ReadonlySet<string>): StandingRow {
  const source = row.resolution?.status === 'resolved' ? row.resolution.source : undefined;
  if (!source || source.kind === 'note') return row;
  if (source.kind === 'document' && documents.has(source.docId)) return row;
  if (source.kind === 'response') {
    const question = state.questions[source.questionId];
    const response = question?.dealId === dealId ? plainCited(question.response) : '';
    if (response.trim()) {
      // #2: A changed response is shown beside the mark, which no longer settles the item until reconfirmed.
      const changed = staleResponseSource(state, source);
      return { ...row, sourceResponse: response, ...(changed && { sourceStatus: 'response changed since marked' }) };
    }
  }
  return { ...row, sourceStatus: 'source no longer present' };
}

export const ChecklistStanding = defineAction({
  name: 'ChecklistStanding',
  description: 'List the checklist items of a deal with how each stands and what settled it, a page at a time',
  confirms: false,
  input: checklistDealInput.extend({
    filter: z.enum(FILTERS).optional()
      .describe('Which items: finding, gone (finding deleted), gap, open, person (resolved mark or closed finding), '
        + 'satisfied, off (turned off) or all'),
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
      const standing = checklist.standings.get(row.id);
      const details = {
        section: item?.section, subsection: item?.subsection,
        asked: asked(row.id, standing?.finding?.id ?? row.findingId, standing?.kind === 'gap'),
        ...(item?.resolution && { resolution: item.resolution }),
      };
      if (!standing) return { ...row, ...details, standing: 'off' };
      const { kind, finding, versions, gone } = standing;
      return {
        ...row,
        ...details,
        standing: kind,
        ...(finding && { finding }),
        ...(versions && { versions: versions.versions.length }),
        ...(gone && { gone }),
      };
    });
    const page = paged(rows, input.page);
    const hasDocument = page.items.some(({ resolution }) =>
      resolution?.status === 'resolved' && resolution.source.kind === 'document');
    const documents = hasDocument ? await resolutionDocuments(store, deal.value.id) : ok(new Set<string>());
    if (!documents.ok) return documents;
    const items = page.items.map((row) => describeSource(state, deal.value.id, row, documents.value));
    return ok({ ...page, items, counts: checklist.counts });
  },
});
