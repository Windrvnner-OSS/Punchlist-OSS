/** Two short paragraphs on a deal's findings, handed back as data (#1625). */
import { z } from 'zod';
import { dealMissing, defineAction } from '../action';

export const DealBrief = defineAction({
  name: 'DealBrief',
  description: 'Write a short brief on a deal’s findings: a phrase may link to the finding it names',
  confirms: false,
  stoppable: true,
  input: z.object({ dealId: z.string().min(1).describe('The deal to brief') }),
  run: async (store, input) => dealMissing(store, input.dealId) ?? store.services.ai.dealBrief(input.dealId),
});
