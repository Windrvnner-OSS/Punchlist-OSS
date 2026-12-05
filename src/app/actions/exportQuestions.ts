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
    status: z.enum(['open', 'answered', 'closed', 'all', 'changed', 'versions']).optional()
      .describe('Only questions with this status; all when left out'),
    workstream: z.string().optional().describe('Only this workstream\'s questions'),
    text: z.string().optional().describe('Only questions with words starting with this text'),
    from: z.string().min(1).optional().describe('Only questions from this sender'),
  }),
  async run(store, input) {
    const loaded = await loadedDeal(store, input.dealId);
    if (!loaded.ok) return loaded;
    const { dealId, ...filter } = input;
    return exportQuestions(store, dealId, filter);
  },
});
