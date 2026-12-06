import { z } from 'zod';
import { DealId, QuestionId } from '../../domain/model';
import { fail, notFound, ok } from '../../domain/result';
import { defineAction } from '../action';
import { markQaLogSeen } from '../qaLog';
import { loadedDeal } from './loadedDeal';

export const MarkQuestionsSeen = defineAction({
  name: 'MarkQuestionsSeen',
  description: 'Clear the Changed mark on this PC. For example, mark questions 4 9 --seen.',
  confirms: false,
  input: z.object({
    dealId: DealId,
    questions: z.array(QuestionId).min(1).describe('The IDs of the questions to mark seen'),
  }),
  async run(store, { dealId, questions }) {
    const loaded = await loadedDeal(store, dealId);
    if (!loaded.ok) return loaded;
    const state = store.get();
    for (const id of questions) {
      if (state.questions[id]?.dealId !== dealId) return fail(notFound('Question not found', id));
    }
    for (const id of questions) {
      const seen = markQaLogSeen(store, id);
      if (!seen.ok) return seen;
    }
    return ok(null);
  },
});
