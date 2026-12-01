/** Every checklist item of a deal and how it stands, with the sources that settled it, handed back as data (#1625). */
import { z } from 'zod';
import { dealMissing, defineAction } from '../action';
import { fail, rejected } from '../../domain/result';
import { settled } from '../settled';

export const ChecklistStanding = defineAction({
  name: 'ChecklistStanding',
  description: 'List every checklist item of a deal with how it stands and the sources that settled it',
  confirms: false,
  input: z.object({ dealId: z.string().min(1).describe('The deal whose checklist to read') }),
  async run(store, input) {
    const missing = dealMissing(store, input.dealId);
    if (missing) return missing;
    const ai = store.services.ai;
    if (!ai.checklist) return fail(rejected('The checklist is not available'));
    const checklist = ai.checklist;
    return settled(() => checklist.call(ai, input.dealId));
  },
});
