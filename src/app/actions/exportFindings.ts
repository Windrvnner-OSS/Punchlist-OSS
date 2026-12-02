/** Write the deal's findings to a file, for the findings a filter selects (#1628). */
import { z } from 'zod';
import { defineAction } from '../action';
import { loadedDeal } from './loadedDeal';
import { exportFindings } from '../transfer';

export const ExportFindings = defineAction({
  name: 'ExportFindings',
  description:
    'Export a deal\'s findings to an Excel file: saved path or canceled, with row count, file name and '
    + 'cells cut at Excel\'s cell limit',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).describe('The deal whose findings are exported'),
    status: z.enum(['open', 'closed', 'all']).describe('Which findings to export by status'),
    workstream: z.string().describe('Only this workstream\'s findings, or empty for every workstream'),
    reviewedOnly: z.boolean().describe('True to export only the findings a person has reviewed'),
  }),
  async run(store, input) {
    const loaded = await loadedDeal(store, input.dealId);
    if (!loaded.ok) return loaded;
    const { dealId, ...filter } = input;
    return exportFindings(store, dealId, filter);
  },
});
