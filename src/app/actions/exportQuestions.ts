/** Write the deal's Q&A list to a file, for the questions a filter selects (#1628). */
import { z } from 'zod';
import { dealMissing, defineAction } from '../action';
import { exportQuestions } from '../transfer';

export const ExportQuestions = defineAction({
  name: 'ExportQuestions',
  description:
    'Export a deal\'s Q&A list to an Excel file: saved or canceled, with the rows, the file name and '
    + 'the number of cells cut at Excel\'s cell limit',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).describe('The deal whose questions are exported'),
    status: z.enum(['open', 'answered', 'closed', 'all']).describe('Which questions to export by status'),
    workstream: z.string().describe('Only this workstream\'s questions, or empty for every workstream'),
    askedBy: z.array(z.string()).describe(
      'The firms whose questions are exported; list every firm wanted, since an empty list exports nothing',
    ),
  }),
  async run(store, input) {
    const missing = dealMissing(store, input.dealId);
    if (missing) return missing;
    const { dealId, ...filter } = input;
    return exportQuestions(store, dealId, filter);
  },
});
