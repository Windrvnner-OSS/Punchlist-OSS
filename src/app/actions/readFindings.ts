/** A deal's findings, and one finding by its id, handed back as data (#1616). */
import { z } from 'zod';
import { fail, notFound, ok, type Result } from '../../domain/result';
import type { Finding } from '../../domain/model';
import { defineAction } from '../action';
import { numberedIssuesLists } from '../issuesList';
import { findingRows, findingWithAsked } from '../findingRows';
import { dealFindings, type State } from '../state';
import type { Store } from '../store';
import { readChecklistRows } from './checklistStanding';
import { dealField, pageField, paged, readDeal } from './reads';

/** The checklist can name a finding that has no item of its own (#2). A cold read still follows that link. */
async function withAskedChecklist(store: Store, dealId: string, findings: Finding[]): Promise<Result<State>> {
  const state = store.get();
  if (Array.isArray(state.checklists[dealId]) || !findings.some((finding) => !finding.itemId)) return ok(state);
  const linksItems = Object.values(state.questions).some((question) => (
    question.dealId === dealId && question.linkedItem
  ));
  if (!linksItems) return ok(state);
  const rows = await readChecklistRows(store, dealId);
  if (!rows.ok) return rows;
  return ok({ ...state, checklists: { ...state.checklists, [dealId]: rows.value } });
}

export const ListFindings = defineAction({
  name: 'ListFindings',
  description: "List a deal's findings in finding order, a page at a time, with each row's marks and the counts",
  confirms: false,
  input: z.object({
    deal: dealField,
    page: pageField,
    status: z.enum(['open', 'reassess', 'closed', 'all']).optional()
      .describe('Which findings: open, reassess (open and out of date), closed or all'),
    workstream: z.string().optional().describe('Only this workstream (capitals and accents ignored)'),
    reviewed: z.enum(['yes', 'no']).optional().describe('Only findings a person has reviewed (yes) or not (no)'),
  }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const { id } = deal.value;
    const findings = dealFindings(store.get(), id);
    const state = await withAskedChecklist(store, id, findings);
    if (!state.ok) return state;
    const { rows, counts } = findingRows(state.value, id, input);
    const issuesLists = numberedIssuesLists(findings);
    return { ok: true, value: { ...paged(rows, input.page), counts, issuesLists } };
  },
});

export const GetFinding = defineAction({
  name: 'GetFinding',
  description: "Read one of a deal's findings by its id",
  confirms: false,
  input: z.object({ deal: dealField, finding: z.string().min(1).describe("A finding's id") }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const { id } = deal.value;
    const found = dealFindings(store.get(), id).find((finding) => finding.id === input.finding);
    if (!found) return fail(notFound('Finding not found', input.finding));
    const state = await withAskedChecklist(store, id, [found]);
    return state.ok ? ok(findingWithAsked(state.value, found)) : state;
  },
});
