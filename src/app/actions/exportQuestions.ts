/** Write the deal's Q&A list to a file, for the questions a filter selects (#1628). */
import { z } from 'zod';
import { defineAction } from '../action';
import { loadedDeal } from './loadedDeal';
import { exportQuestions } from '../transfer';

export const ExportQuestions = defineAction({
  name: 'ExportQuestions',
  description: 'Write the filtered questions to a spreadsheet and return its rows and cut cells',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).describe('The deal to export'),
    to: z.string().min(1).describe('The full destination path'),
    replace: z.boolean().optional().describe('Allow replacing an existing file'),
    status: z.enum(['open', 'answered', 'closed', 'all', 'changed', 'versions']).optional(),
    workstream: z.string().optional(),
    text: z.string().optional(),
    from: z.string().min(1).optional(),
  }),
  async run(store, input) {
    const loaded = await loadedDeal(store, input.dealId);
    if (!loaded.ok) return loaded;
    const { dealId, ...filter } = input;
    return exportQuestions(store, dealId, filter);
  },
});
