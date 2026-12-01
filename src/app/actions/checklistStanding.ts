/** Every checklist item of a deal and how it stands, with the sources that settled it, handed back as data (#1625). */
import { z } from 'zod';
import { defineAction } from '../action';
import { fail, rejected } from '../../domain/result';

export const ChecklistStanding = defineAction({
  name: 'ChecklistStanding',
  description: 'List every checklist item of a deal with how it stands and the sources that settled it',
  confirms: false,
  input: z.object({ dealId: z.string().min(1).describe('The deal whose checklist to read') }),
  async run(store, input) {
    const { checklist } = store.services.ai;
    if (!checklist) return fail(rejected('The checklist is not available'));
    return checklist(input.dealId);
  },
});
