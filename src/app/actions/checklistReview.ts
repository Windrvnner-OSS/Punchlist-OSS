import { z } from 'zod';
import { defineAction } from '../action';
import { FirmLayerList } from '../../domain/checklist';
import { checklistColumnItem } from '../../domain/checklistImport';
import { tableRowsAsWritten } from '../../domain/listRead';
import { LIST_HAS_NO_ITEMS } from '../commands/checklist';
import { checklistReviewPlan, reviewChecklistPlan } from '../checklistImport';
import { ChecklistReviewReading, omittedChecklistLines, tieChecklistReading } from '../checklistReadingData';
import {
  checklistDestination, checklistDestinationRefusal, checklistReviewRevisions, checklistReviewTarget,
} from '../checklistReview';
import { checklistItemsAsRead } from '../listRead';
import { fail, ok, rejected } from '../../domain/result';

const { layer, name } = FirmLayerList.shape;
export const ChecklistDestinationInput = z.object({ layer, name: name.optional() });
export const BringInLines = z.array(z.number().int().positive()).optional()
  .describe('One-based omitted source lines to include');

type MappedSource = Extract<z.infer<typeof ChecklistReviewReading>, { source: { mapping: unknown } }>['source'];

function reviewColumns(source: MappedSource, bringIn: Set<number>) {
  if (bringIn.size) return fail(rejected('A selected line is not an omitted model-read line'));
  const { columns, mapping, rows, rowNumbers } = source;
  const { item, section, subsection } = mapping;
  if (item === null || [item, section, subsection].some((index) => index != null && index >= columns.length)) {
    return fail(rejected('A chosen column is missing from the worksheet'));
  }
  const { items, skipped } = checklistItemsAsRead(true, source, mapping, null)!;
  const written = tableRowsAsWritten(columns, rows);
  const left = rows.flatMap((row, at) => checklistColumnItem(row, item) === null
    ? [{ line: rowNumbers?.[at] ?? at + 2, text: written[at + 1] }] : []);
  return ok({ items, left, omissions: left.map((row) => ({ ...row, included: false })), skipped });
}

function reviewItems(reading: z.infer<typeof ChecklistReviewReading>, bringIn: Set<number>) {
  if (!('reads' in reading)) return reviewColumns(reading.source, bringIn);

  const base = tieChecklistReading(reading);
  const allowed = new Set(base.left);
  if ([...bringIn].some((line) => !allowed.has(line))) {
    return fail(rejected('A selected line is not an omitted source line'));
  }
  const tied = bringIn.size ? tieChecklistReading(reading, bringIn) : base;
  const { items } = checklistItemsAsRead(false, null, { item: null, section: null }, tied)!;
  const omissions = omittedChecklistLines(base).map((row) => ({ ...row, included: bringIn.has(row.line) }));
  return ok({ items, left: omittedChecklistLines(tied), omissions, skipped: 0 });
}

export const ReviewChecklistImport = defineAction({
  name: 'ReviewChecklistImport',
  description: 'Review a model-read or manually mapped checklist',
  confirms: false,
  input: ChecklistDestinationInput.extend({
    reading: ChecklistReviewReading,
    bringIn: BringInLines,
    askSame: z.boolean().describe('Ask the model for items with the same meaning'),
    askReword: z.boolean().describe('Ask the model for suggested wording'),
  }),
  async run(store, input) {
    const target = checklistDestination(store, input);
    const refused = checklistDestinationRefusal(target);
    if (refused) return fail(rejected(refused));
    const prepared = reviewItems(input.reading, new Set(input.bringIn));
    if (!prepared.ok) return prepared;
    const { items, left, omissions, skipped } = prepared.value;
    if (!items.length) return fail(rejected(LIST_HAS_NO_ITEMS));
    const plan = checklistReviewPlan(store.get().can, items, target, input, null, '');
    const result = await reviewChecklistPlan(store, plan);
    if (!result.ok) return result;
    const { review, checked, errors } = result.value;
    const { source } = input.reading;
    return ok({
      layer: target.layer, name: target.name, file: source.kind === 'paste' ? '' : source.file,
      left, omissions, skipped, target: checklistReviewTarget(target), review, errors,
      useReword: [...checked], revisions: checklistReviewRevisions(review, target),
    });
  },
});
