import { z } from 'zod';
import { familyLinkId } from '../../domain/familyLink';
import { fail, ok, rejected } from '../../domain/result';
import type { FamilyLinkProblem } from '../../ports';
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

export const ListFamilies = defineAction({
  name: 'ListFamilies',
  description: "List a deal's draft families, their clues and any links that need review, a page at a time",
  confirms: false,
  input: z.object({ deal: dealField, page: pageField }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const docs = store.services.docs;
    if (!docs.families) return fail(rejected('The backend does not offer this'));
    const listed = await docs.families(deal.value.id);
    if (!listed.ok) return listed;
    const { items: families, ...page } = paged(listed.value.families, input.page);
    const live = families.flatMap(({ drafts }) => drafts.filter(({ gone }) => !gone).map(({ docId }) => docId));
    const queue = docs.queueFamilyDescriptions?.bind(docs);
    if (queue && live.length) void settled(() => queue(deal.value.id, live));
    return ok({ ...page, families, problems: withConflictVersions(store, deal.value.id, listed.value.problems) });
  },
});
