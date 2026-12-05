/** A deal's findings, and one finding by its id, handed back as data (#1616). */
import { z } from 'zod';
import { fail, notFound } from '../../domain/result';
import { defineAction } from '../action';
import { numberedIssuesLists } from '../issuesList';
import { dealFindings } from '../state';
import { dealField, pageField, paged, readDeal } from './reads';

export const ListFindings = defineAction({
  name: 'ListFindings',
  description: "List a deal's findings, a page at a time",
  confirms: false,
  input: z.object({ deal: dealField, page: pageField }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const rows = dealFindings(store.get(), deal.value.id);
    return { ok: true, value: { ...paged(rows, input.page), issuesLists: numberedIssuesLists(rows) } };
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
