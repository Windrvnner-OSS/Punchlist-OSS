/** A deal's findings, and one finding by its id, handed back as data (#1616). */
import { z } from 'zod';
import { fail, notFound } from '../../domain/result';
import { defineAction } from '../action';
import { numberedIssuesLists } from '../issuesList';
import { findingRows } from '../findingRows';
import { dealFindings } from '../state';
import { dealField, pageField, paged, readDeal } from './reads';

export const ListFindings = defineAction({
  name: 'ListFindings',
  description: "List a deal's findings in the screen's order, a page at a time, with each row's marks and the counts",
  confirms: false,
  input: z.object({
    deal: dealField,
    page: pageField,
    status: z.enum(['open', 'reassess', 'closed', 'all']).optional()
      .describe('Which findings: open, reassess (open and out of date), closed or all'),
    workstream: z.string().optional().describe('Only this workstream (capitals and accents ignored)'),
    queueText: z.string().optional().describe('Queue search. A phrase from a word start in the finding title'),
    reviewed: z.enum(['yes', 'no']).optional().describe('Only findings a person has reviewed (yes) or not (no)'),
  }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const { rows, counts } = findingRows(store.get(), deal.value.id, input);
    const issuesLists = numberedIssuesLists(dealFindings(store.get(), deal.value.id));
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
    const found = dealFindings(store.get(), deal.value.id).find((finding) => finding.id === input.finding);
    return found ? { ok: true, value: found } : fail(notFound('Finding not found', input.finding));
  },
});
