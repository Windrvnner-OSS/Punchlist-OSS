/**
 * Preview and apply a checklist import (#1627): the preview reads a file or pasted list and writes
 * nothing; the apply brings the previewed items in, to the firm's list and then to each deal that uses it.
 */
import { z } from 'zod';
import { defineAction } from '../action';
import { ListReviewRevisions } from '../commands/checklist';
import { bringInReviewed, checklistSelection } from '../checklistImport';
import { initialChoices } from '../checklistChoices';
import { handleOperations, importHandle, undoChecklistImport } from '../checklistImportUndo';
import { checklistDestination, checklistDestinationRefusal } from '../checklistReview';
import type { ChecklistReviewReading } from '../checklistReadingData';
import type { Store } from '../store';
import { settled } from '../settled';
import { validChecklistParts } from '../../domain/checklistImport';
import { FirmLayerList, ListItem } from '../../domain/checklist';
import { fail, ok, rejected } from '../../domain/result';
import { isPosition, NOT_IN_PREVIEW } from './importParts';
import { ChecklistFileInput, ChecklistPasteInput, ReadChecklistImport } from './checklistRead';
import { BringInLines, ChecklistDestinationInput, ReviewChecklistImport } from './checklistReview';
import { checklistMappedReading, ChecklistColumns, checklistTemplateOrModelReading } from './checklistImportColumns';
import { isImportTableFile } from '../transfer';
import { withIntake } from '../intakeFile';
import { pageField } from './reads';

const { layer, name, file } = FirmLayerList.shape;
const options = {
  ...ChecklistDestinationInput.shape,
  bringIn: BringInLines,
  askSame: z.boolean().optional().describe('Check for repeats. Pass --ask-same false to skip.'),
  askReword: z.boolean().optional().describe('Offer suggested wording. Pass --ask-reword false to skip.'),
  page: pageField,
};
const PreviewInput = z.union([
  ChecklistFileInput.extend({ ...options, columns: ChecklistColumns.optional() }),
  ChecklistPasteInput.extend(options),
]);

const rewordingPosition = {
  at: z.number().int().nonnegative().describe('The position of the item the rewording is for'),
  earlier: z.boolean().optional().describe('True when a person took this wording when the list was last brought in'),
};
const RewordingInput = z.union([
  z.strictObject({ ...rewordingPosition, text: z.string().describe('The suggested wording') }),
  z.strictObject({
    ...rewordingPosition,
    parts: z.array(z.string().refine((part) => !!part.trim())).min(2).describe('The suggested split in source order'),
  }),
]);

const positions = (what: string) => z.array(z.number()).optional().describe(what);

const ApplyInput = z.object({
  layer,
  name: name.optional(),
  items: z.array(ListItem).describe('The list\'s items, as the preview returned them'),
  file,
  rewords: z.array(RewordingInput).optional().describe('The suggested rewordings, as the preview returned them'),
  remove: positions('The positions of items to leave out, such as those that repeat another'),
  useReword: positions('The positions of items to bring in with their suggested rewording or split'),
  revisions: ListReviewRevisions
    .describe('The revisions the preview was made against, as it returned them; refused if they changed since'),
});

/** Whether every chosen position is one the preview returned: an item to remove, an item reworded to take. */
function inPreview(input: z.infer<typeof ApplyInput>) {
  const isItem = (at: number) => isPosition(at, input.items.length);
  const rewords = input.rewords ?? [];
  if (!rewords.every((wording) => isItem(wording.at) &&
    (!('parts' in wording) || validChecklistParts(wording.parts, input.items[wording.at].text)))) return false;
  const reworded = new Set(rewords.map(({ at }) => at));
  const isReworded = (at: number) => isItem(at) && reworded.has(at);
  return (input.remove ?? []).every(isItem) && (input.useReword ?? []).every(isReworded);
}

async function previewReading(store: Store, input: z.infer<typeof PreviewInput>) {
  if ('text' in input) return ReadChecklistImport.run(store, { text: input.text });
  const { path, sheet, headerRow, columns } = input;
  // the staged file an outside caller sent rides on the input object, so the nested read gets it too
  if (columns) return checklistMappedReading(store, withIntake(input, { path, sheet, headerRow, columns }));
  const file = withIntake(input, { path, sheet, headerRow });
  if (sheet === undefined && headerRow === undefined && isImportTableFile(path)) {
    return checklistTemplateOrModelReading(store, file);
  }
  return ReadChecklistImport.runParsed(store, file);
}

async function previewReview(store: Store, input: z.infer<typeof PreviewInput>) {
  const refused = checklistDestinationRefusal(checklistDestination(store, input));
  if (refused) return fail(rejected(refused));
  const read = await previewReading(store, input);
  if (!read.ok) return read;
  const reading: z.infer<typeof ChecklistReviewReading> = read.value.reading;
  const { layer, name, bringIn } = input;
  const choices = initialChoices(input, store.get().can.reword);
  return ReviewChecklistImport.run(store, { layer, name, reading, bringIn, ...choices });
}

export const PreviewChecklistImport = defineAction({
  name: 'PreviewChecklistImport',
  description: 'Preview checklist items, left-out lines, repeats and rewordings. Example: import items -f '
    + 'C:\\Diligence\\Checklist.txt --layer broad --preview',
  confirms: false,
  stoppable: true,
  input: PreviewInput,
  async run(store, input) {
    const result = await previewReview(store, input);
    if (!result.ok) return result;
    const { review, ...source } = result.value;
    return ok({
      ...source, items: review.items,
      duplicates: review.pairs, generalTexts: review.generalTexts, rewords: review.rewords, asked: review.asked,
      missed: review.sameMissed?.at ?? [],
    });
  },
});

/** A hosted apply uses the retained review, and admission is checked when its list write leaves the queue. */
export function applyChecklist(store: Store, input: z.infer<typeof ApplyInput>, live?: () => boolean) {
  if (!inPreview(input)) {
    return Promise.resolve(fail({ kind: 'rejected', reason: 'notInPreview', message: NOT_IN_PREVIEW }));
  }
  const review = { items: input.items, rewords: input.rewords ?? [] };
  const { items } = checklistSelection(review, new Set(input.remove), new Set(input.useReword));
  const target = { layer: input.layer, name: input.name ?? '' };
  return settled(() => bringInReviewed(store, target, items, input.file, input.revisions, live));
}

export const ApplyChecklistImport = defineAction({
  name: 'ApplyChecklistImport',
  description: 'Bring in a previewed checklist. Example: import items --preview-handle <preview>',
  confirms: false,
  input: ApplyInput,
  async run(store, input) {
    const applied = await applyChecklist(store, input);
    if (!applied.ok) return applied;
    const { opIds, ...counts } = applied.value;
    return ok({ ...counts, handle: importHandle(opIds) });
  },
});

export const UndoChecklistImport = defineAction({
  name: 'UndoChecklistImport',
  description: 'Take back a checklist import and report what was reverted. Example: undo imports --checklist <handle>',
  confirms: false,
  input: z.object({
    handle: z.string().describe('The undo handle the checklist import returned, for the list and every deal'),
  }),
  async run(store, input) {
    const operations = handleOperations(input.handle);
    return operations.ok ? await undoChecklistImport(store, operations.value) : operations;
  },
});
