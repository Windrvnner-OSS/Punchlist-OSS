/** Whether an answer addresses a question, as a verdict for a person to read; nothing is changed (#1625). */
import { z } from 'zod';
import { defineAction } from '../action';
import { fail, rejected } from '../../domain/result';

export const CheckAnswer = defineAction({
  name: 'CheckAnswer',
  description: 'Check whether an answer addresses a question: yes, partly or no, with the reason',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).describe('The deal the question is on'),
    question: z.string().min(1).describe('The text of the question'),
    answer: z.string().min(1).describe('The text of the answer to check against the question'),
  }),
  async run(store, input) {
    const { addresses } = store.services.ai;
    if (!addresses) return fail(rejected('Checking an answer is not available'));
    return addresses(input);
  },
});
