import { z } from 'zod';
import { familyLinkId } from '../../domain/familyLink';
import { fail, ok, rejected } from '../../domain/result';
import { notedFailure } from '../../ports/errorNotes';
import type { DraftFamily, FamilyLinkProblem } from '../../ports';
import type { Store } from '../store';
import { defineAction } from '../action';
import { settled } from '../settled';
import { dealField, pageField, paged, readDeal } from './reads';

/** #1804: A link in two versions names its record and versions, so the person can choose one with ResolveConflict. */
function withConflictVersions(store: Store, dealId: string, problems: FamilyLinkProblem[]): FamilyLinkProblem[] {
  return problems.map((problem) => {
    if (problem.reason !== 'conflict') return problem;
    const recordId = familyLinkId(dealId, problem.docId);
    const conflict = store.get().familyLinkConflicts[recordId];
    if (!conflict) return problem;
    const versions = conflict.versions.map(({ id, by, from, at, here, deleted }) => (
      { id, by, from, at, here, deleted }
    ));
    return { ...problem, recordId, versions };
  });
}

/** The drafts of a family as the data room knows them: asked of each draft in turn until one is still there. */
async function knownDrafts(store: Store, dealId: string, family: DraftFamily) {
  for (const { docId } of family.drafts) {
    const known = await settled(() => store.services.docs.drafts(dealId, docId));
    if (!known.ok || known.value.length) return known;
  }
  return ok([]);
}

/** Each draft of the families with its stated date, when available and its folder in the data room. */
async function familiesWithDates(store: Store, dealId: string, families: DraftFamily[]) {
  const dated = [];
  for (const family of families) {
    const known = await knownDrafts(store, dealId, family);
    if (!known.ok) return known;
    const refs = new Map(known.value.map((draft) => [draft.docId, draft]));
    const drafts = family.drafts.map((draft) => (
      { ...draft, date: refs.get(draft.docId)?.date ?? null, folder: refs.get(draft.docId)?.folder ?? null }
    ));
    dated.push({ ...family, drafts });
  }
  return ok(dated);
}

export const ListFamilies = defineAction({
  name: 'ListFamilies',
  description: "List a deal's draft families, their clues and any links that need review, a page at a time",
  confirms: false,
  input: z.object({
    deal: dealField,
    page: pageField,
    document: z.string().min(1).optional().describe("Only the family that has this document's id among its drafts"),
  }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const docs = store.services.docs;
    if (!docs.families) return fail(rejected('The backend does not offer this'));
    const listed = await docs.families(deal.value.id);
    if (!listed.ok) return listed;
    const wanted = listed.value.families.filter((family) => (
      !input.document || family.drafts.some(({ docId, renditionIds }) =>
        (renditionIds ?? [docId]).includes(input.document!))
    ));
    const { items: shown, ...page } = paged(wanted, input.page);
    const dated = await familiesWithDates(store, deal.value.id, shown);
    if (!dated.ok) return dated;
    const families = dated.value;
    const live = families.flatMap(({ drafts }) => drafts.filter(({ gone }) => !gone).map(({ docId }) => docId));
    const queue = docs.queueFamilyDescriptions?.bind(docs);
    if (queue && live.length) {
      // the queue runs on its own; its failure is kept in the failure log, not dropped with the result
      void settled(() => queue(deal.value.id, live)).then((r) => notedFailure(r, 'queuing family descriptions'));
    }
    return ok({ ...page, families, problems: withConflictVersions(store, deal.value.id, listed.value.problems) });
  },
});
