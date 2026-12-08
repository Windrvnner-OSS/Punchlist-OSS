import { z } from 'zod';
import { defineAction } from '../action';
import { currentStopSignal } from '../../backend/signInToken';
import { makeMemo } from '../memo';

export const MakeDealMemo = defineAction({
  name: 'MakeDealMemo',
  description: 'Write the deal memo as a Word document and a PDF side by side and return both paths',
  confirms: false,
  stoppable: true,
  input: z.object({
    dealId: z.string().min(1).describe('The deal to make the memo for'),
    to: z.string().min(1)
      .describe('The full destination path ending in .docx or .pdf; both files are written under that name'),
  }),
  // the stop scope joins the connection with the host closing, so a stopping host ends the memo too
  run: (store, { dealId, ...destination }) => makeMemo(store, dealId, destination, currentStopSignal()),
});
