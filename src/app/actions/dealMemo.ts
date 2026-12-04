/** Make the deal memo where the person picks, and say whether it was saved or canceled (#1625). */
import { z } from 'zod';
import { ok } from '../../domain/result';
import { actionParseFailure, defineAction } from '../action';
import { memoOnce, runMemo } from '../memo';
import type { Store } from '../store';

export const MakeDealMemo = defineAction({
  name: 'MakeDealMemo',
  description: 'Make the deal memo as a Word document or PDF and return the saved path or canceled',
  confirms: false,
  input: z.object({ dealId: z.string().min(1).describe('The deal to make the memo for') }),
  run: (store, input) => memoOnce(store, input.dealId),
});

/** #1739: The window handles progress and subsequent actions through the memo's notices. */
export async function dispatchWindowMemo(store: Store, input: unknown, live: () => boolean) {
  const parsed = MakeDealMemo.input.safeParse(input);
  if (!parsed.success) return actionParseFailure(parsed.error);
  await runMemo(store, parsed.data.dealId, live);
  return ok({ kind: 'action' as const, data: null });
}
