import { z } from 'zod';
import { defineAction } from '../action';
import { makeMemo } from '../memo';

export const MakeDealMemo = defineAction({
  name: 'MakeDealMemo',
  description: 'Write the deal memo to a Word document or PDF and return its path and format',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).describe('The deal to make the memo for'),
    to: z.string().min(1).describe('The full destination path ending in .docx or .pdf'),
    replace: z.boolean().optional().describe('Allow replacing an existing file'),
  }),
  run: (store, { dealId, ...destination }) => makeMemo(store, dealId, destination),
});
