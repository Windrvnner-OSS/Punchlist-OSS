import { z } from 'zod';
import { defineAction } from '../action';
import { FirmLayerList } from '../../domain/checklist';
import {
  checklistColumnItem, keepChecklistTemplateWording, prepareChecklistTemplate,
} from '../../domain/checklistImport';
import { tableRowsAsWritten } from '../../domain/listRead';
import { LIST_HAS_NO_ITEMS } from '../commands/checklist';
import { checklistReviewPlan, reviewChecklistPlan } from '../checklistImport';
import {
  ChecklistReviewReading, omittedChecklistLines, shownChecklistLine, tieChecklistReading,
} from '../checklistReadingData';
import {
  checklistDestination, checklistDestinationRefusal, checklistReviewRevisions, checklistReviewTarget,
} from '../checklistReview';
import { checklistItemsAsRead } from '../listRead';
import { fail, ok, rejected } from '../../domain/result';

const { layer, name } = FirmLayerList.shape;
export const ChecklistDestinationInput = z.object({ layer, name: name.optional() });
export const BringInLines = z.array(z.number().int().positive()).optional()
  .describe('The omitted source lines to include, as the preview numbers them: a worksheet\'s own rows');

type MappedSource = Extract<z.infer<typeof ChecklistReviewReading>, { source: { mapping: unknown } }>['source'];

function reviewColumns(source: MappedSource, bringIn: Set<number>) {
  if (bringIn.size) return fail(rejected('A selected line is not an omitted model-read line'));
  const { columns, mapping, rows, rowNumbers } = source;
  const { item, section, subsection } = mapping;
  if (item === null || [item, section, subsection].some((index) => index != null && index >= columns.length)) {
    return fail(rejected('A chosen column is missing from the worksheet'));
  }
  const { items, skipped, omitted } = source.template
    ? prepareChecklistTemplate(rows, mapping) : prepareMappedColumns(source, item);
  const written = tableRowsAsWritten(columns, rows);
  const left = omitted.map((at) => ({ line: rowNumbers?.[at] ?? at + 2, text: written[at + 1] }));
  return ok({ items, left, omissions: left.map((row) => ({ ...row, included: false })), skipped });
}

function prepareMappedColumns(source: MappedSource, item: number) {
  const prepared = checklistItemsAsRead(true, source, source.mapping, null)!;
  const omitted = source.rows.flatMap((row, at) => checklistColumnItem(row, item) === null ? [at] : []);
  return { ...prepared, omitted };
}

function reviewItems(reading: z.infer<typeof ChecklistReviewReading>, bringIn: Set<number>) {
  if (!('reads' in reading)) return reviewColumns(reading.source, bringIn);

  const { source } = reading;
  const base = tieChecklistReading(reading);
  // `bringIn` names the lines the preview showed: a worksheet's rows, which are positions in the read
  const positions = new Map(base.left.map((position) => [shownChecklistLine(source, position), position]));
  if ([...bringIn].some((line) => !positions.has(line))) {
    return fail(rejected('A selected line is not an omitted source line'));
  }
  const chosen = new Set([...bringIn].map((line) => positions.get(line)!));
  const tied = bringIn.size ? tieChecklistReading(reading, chosen) : base;
  const { items } = checklistItemsAsRead(false, null, { item: null, section: null }, tied)!;
  const omissions = omittedChecklistLines(base, source).map((row) => ({ ...row, included: bringIn.has(row.line) }));
  return ok({ items, left: omittedChecklistLines(tied, source), omissions, skipped: 0 });
}

export const ReviewChecklistImport = defineAction({
  name: 'ReviewChecklistImport',
  description: 'Review a model-read or manually mapped checklist',
  confirms: false,
  stoppable: true,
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
    const { source } = input.reading;
    const withWording = 'template' in source && source.template
      ? keepChecklistTemplateWording(items, target.replaces?.items) : items;
    const plan = checklistReviewPlan(store.get().can, withWording, target, input);
    const result = await reviewChecklistPlan(store, plan);
    if (!result.ok) return result;
    const { review, checked, errors } = result.value;
    return ok({
      layer: target.layer, name: target.name, file: source.kind === 'paste' ? '' : source.file,
      left, omissions, skipped, target: checklistReviewTarget(target), review, errors,
      useReword: [...checked], revisions: checklistReviewRevisions(review, target),
    });
  },
});
