import { z } from 'zod';
import { defineAction } from '../action';
import { checklistReviewPlan, reviewChecklistPlan } from '../checklistImport';
import { ChecklistReadingData, omittedChecklistLines, tieChecklistReading } from '../checklistReadingData';
import {
  checklistDestination, checklistDestinationRefusal, checklistReviewRevisions, checklistReviewTarget,
} from '../checklistReview';
import { checklistItemsAsRead } from '../listRead';
import { fail, ok, rejected } from '../../domain/result';
import { ChecklistDestinationInput } from './checklistImport';

export const ReviewChecklistImport = defineAction({
  name: 'ReviewChecklistImport',
  description: 'Review a checklist reading with selected omitted lines included',
  confirms: false,
  input: ChecklistDestinationInput.extend({
    reading: ChecklistReadingData,
    bringIn: z.array(z.number().int().positive()).optional().describe('One-based omitted source lines to include'),
    askSame: z.boolean().describe('Ask the model for items with the same meaning'),
    askReword: z.boolean().describe('Ask the model for suggested wording'),
  }),
  async run(store, input) {
    const target = checklistDestination(store, input);
    const refused = checklistDestinationRefusal(target);
    if (refused) return fail(rejected(refused));
    const base = tieChecklistReading(input.reading);
    const bringIn = new Set(input.bringIn);
    const allowed = new Set(base.left);
    if ([...bringIn].some((line) => !allowed.has(line))) {
      return fail(rejected('A selected line is not an omitted source line'));
    }
    const tied = bringIn.size ? tieChecklistReading(input.reading, bringIn) : base;
    const items = checklistItemsAsRead(false, null, { item: null, section: null }, tied)!.items;
    const plan = checklistReviewPlan(store.get().can, items, target, input, null, '');
    const result = await reviewChecklistPlan(store, plan);
    if (!result.ok) return result;
    const { review, checked } = result.value;
    const { source } = input.reading;
    return ok({
      layer: target.layer, name: target.name, file: source.kind === 'paste' ? '' : source.file,
      left: omittedChecklistLines(tied), target: checklistReviewTarget(target), review,
      useReword: [...checked], revisions: checklistReviewRevisions(review, target),
    });
  },
});
