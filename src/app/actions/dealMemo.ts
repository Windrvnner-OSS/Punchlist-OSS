/** Make the deal memo where the person picks, and say whether it was saved or canceled (#1625). */
import { z } from 'zod';
import { defineAction } from '../action';
import { memoOnce } from '../memo';

export const MakeDealMemo = defineAction({
  name: 'MakeDealMemo',
  description: 'Make the deal memo as a Word document or PDF, in the place you pick: saved or canceled',
  confirms: false,
  input: z.object({ dealId: z.string().min(1).describe('The deal to make the memo for') }),
  run: (store, input) => memoOnce(store, input.dealId),
});
