/** The checklist items of a deal that no document settles, handed back as data (#1625). */
import { z } from 'zod';
import { dealMissing, defineAction } from '../action';

export const OpenGaps = defineAction({
  name: 'OpenGaps',
  description: 'List the checklist items of a deal that no document settles',
  confirms: false,
  input: z.object({ dealId: z.string().min(1).describe('The deal whose gaps to list') }),
  run: async (store, input) => dealMissing(store, input.dealId) ?? store.services.ai.gaps(input.dealId),
});
