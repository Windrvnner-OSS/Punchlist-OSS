import { z } from 'zod';
import { defineAction } from '../action';
import { checklistReviewPlan, reviewChecklistPlan } from '../checklistImport';
import { ChecklistReviewReading, omittedChecklistLines, tieChecklistReading } from '../checklistReadingData';
import {
  checklistDestination, checklistDestinationRefusal, checklistReviewRevisions, checklistReviewTarget,
} from '../checklistReview';
import { checklistItemsAsRead } from '../listRead';
import { fail, ok, rejected } from '../../domain/result';
import { ChecklistDestinationInput } from './checklistImport';

function reviewItems(reading: z.infer<typeof ChecklistReviewReading>, bringIn: Set<number>) {
  if (!('reads' in reading)) {
    if (bringIn.size) return fail(rejected('A selected line is not an omitted source line'));
    const { source } = reading;
    const { columns, mapping } = source;
    const { item, section, subsection } = mapping;
    if (item === null || [item, section, subsection].some((index) => index != null && index >= columns.length)) {
      return fail(rejected('A chosen column is missing from the worksheet'));
    }
    const { items } = checklistItemsAsRead(true, source, mapping, null)!;
    return ok({ items, left: [] });
  }

  const base = tieChecklistReading(reading);
  const allowed = new Set(base.left);
  if ([...bringIn].some((line) => !allowed.has(line))) {
    return fail(rejected('A selected line is not an omitted source line'));
  }
  const tied = bringIn.size ? tieChecklistReading(reading, bringIn) : base;
  const { items } = checklistItemsAsRead(false, null, { item: null, section: null }, tied)!;
  return ok({ items, left: omittedChecklistLines(tied) });
}

export const ReviewChecklistImport = defineAction({
  name: 'ReviewChecklistImport',
  description: 'Review a model-read or manually mapped checklist',
  confirms: false,
  input: ChecklistDestinationInput.extend({
    reading: ChecklistReviewReading,
    bringIn: z.array(z.number().int().positive()).optional().describe('One-based omitted source lines to include'),
    askSame: z.boolean().describe('Ask the model for items with the same meaning'),
    askReword: z.boolean().describe('Ask the model for suggested wording'),
  }),
  async run(store, input) {
    const target = checklistDestination(store, input);
    const refused = checklistDestinationRefusal(target);
    if (refused) return fail(rejected(refused));
    const prepared = reviewItems(input.reading, new Set(input.bringIn));
    if (!prepared.ok) return prepared;
    const { items, left } = prepared.value;
    const plan = checklistReviewPlan(store.get().can, items, target, input, null, '');
    const result = await reviewChecklistPlan(store, plan);
    if (!result.ok) return result;
    const { review, checked } = result.value;
    const { source } = input.reading;
    return ok({
      layer: target.layer, name: target.name, file: source.kind === 'paste' ? '' : source.file,
      left, target: checklistReviewTarget(target), review,
      useReword: [...checked], revisions: checklistReviewRevisions(review, target),
    });
  },
});
