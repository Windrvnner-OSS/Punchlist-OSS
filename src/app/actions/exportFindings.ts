/** Write the deal's findings to a file, for the findings a filter selects (#1628). */
import { z } from 'zod';
import { defineAction } from '../action';
import { loadedDeal } from './loadedDeal';
import { exportFindings } from '../transfer';

export const ExportFindings = defineAction({
  name: 'ExportFindings',
  description: 'Write the filtered findings to a spreadsheet and return its rows and cut cells',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).describe('The deal to export'),
    to: z.string().min(1).describe('The full destination path'),
    replace: z.boolean().optional().describe('Allow replacing an existing file'),
    status: z.enum(['open', 'reassess', 'closed', 'all']).optional()
      .describe('Only findings with this status; all when left out'),
    workstream: z.string().optional().describe('Only this workstream\'s findings'),
    reviewed: z.enum(['yes', 'no']).optional().describe('Only findings a person has, or has not, reviewed'),
  }),
  async run(store, input) {
    const loaded = await loadedDeal(store, input.dealId);
    if (!loaded.ok) return loaded;
    const { dealId, ...filter } = input;
    return exportFindings(store, dealId, filter);
  },
});
