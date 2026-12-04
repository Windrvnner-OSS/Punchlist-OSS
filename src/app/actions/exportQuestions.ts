/** Write the deal's Q&A list to a file, for the questions a filter selects (#1628). */
import { z } from 'zod';
import { defineAction } from '../action';
import { settled } from '../settled';
import { loadedDeal } from './loadedDeal';
import { exportQuestions, type QaExportFilter } from '../transfer';

export const ExportQuestions = defineAction({
  name: 'ExportQuestions',
  description:
    'Export a deal\'s Q&A list to an Excel file: saved path or canceled, with row count, file name and '
    + 'cells cut at Excel\'s cell limit',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).describe('The deal whose questions are exported'),
    status: z.enum(['open', 'answered', 'closed', 'all']).describe('Which questions to export by status'),
    workstream: z.string().describe('Only this workstream\'s questions, or empty for every workstream'),
    askedBy: z.array(z.string()).describe(
      'The firms whose questions are exported; list every firm wanted, since an empty list exports nothing',
    ),
  }),
  run: (store, input) => runExportQuestions(store, input),
});

export async function runExportQuestions(
  store: Parameters<typeof loadedDeal>[0], input: QaExportFilter & { dealId: string }, live?: () => boolean,
): ReturnType<typeof exportQuestions> {
  const loaded = await settled(() => loadedDeal(store, input.dealId));
  if (!loaded.ok) return loaded;
  const { dealId, ...filter } = input;
  return exportQuestions(store, dealId, filter, live);
}
