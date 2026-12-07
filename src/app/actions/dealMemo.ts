import { z } from 'zod';
import { defineAction } from '../action';
import { makeMemo } from '../memo';

export const MakeDealMemo = defineAction({
  name: 'MakeDealMemo',
  description: 'Write the deal memo as a Word document and a PDF side by side and return both paths',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).describe('The deal to make the memo for'),
    to: z.string().min(1)
      .describe('The full destination path ending in .docx or .pdf; both files are written under that name'),
  }),
  run: (store, { dealId, ...destination }, _mode, connection) => makeMemo(store, dealId, destination, connection),
});
