/**
 * Preview and apply a checklist list import (#1627): the preview reads a pasted list as the window does and writes
 * nothing; the apply brings the previewed items in, to the firm's list and then to each deal that uses it.
 */
import { z } from 'zod';
import { actionParseFailure, defineAction } from '../action';
import { ListReviewRevisions } from '../commands/checklist';
import {
  bringInReviewed, checklistReviewPlan, checklistSelection, reviewChecklistPlan, undoBringIn,
} from '../checklistImport';
import { initialChoices } from '../checklistKept';
import {
  checklistDestination, checklistDestinationRefusal, checklistReviewRevisions, checklistReviewTarget,
} from '../checklistReview';
import { omittedChecklistLines } from '../checklistReadingData';
import { checklistAsWritten, checklistCellRows, readChecklistSource, type ChecklistText } from '../listRead';
import type { Store } from '../store';
import { FirmLayerList, ListItem } from '../../domain/checklist';
import { fail, ok, rejected } from '../../domain/result';
import { isPosition, NOT_IN_PREVIEW } from './importParts';
import { ChecklistTextInput, checklistSource } from './checklistRead';

const { layer, name, file } = FirmLayerList.shape;
export const ChecklistDestinationInput = z.object({ layer, name: name.optional() });
const [PathInput, TextInput] = ChecklistTextInput.options;
const PreviewInput = z.union([
  ChecklistDestinationInput.extend(PathInput.shape),
  ChecklistDestinationInput.extend(TextInput.shape),
]);

const RewordingInput = z.object({
  at: z.number().int().nonnegative().describe('The position of the item the rewording is for'),
  text: z.string().describe('The suggested wording'),
  earlier: z.boolean().optional().describe('True when a person took this wording when the list was last brought in'),
});

const positions = (what: string) => z.array(z.number()).optional().describe(what);

const ApplyInput = z.object({
  layer,
  name: name.optional(),
  items: z.array(ListItem).describe('The list\'s items, as the preview returned them'),
  file,
  rewords: z.array(RewordingInput).optional().describe('The suggested rewordings, as the preview returned them'),
  remove: positions('The positions of items to leave out, such as those that repeat another'),
  useReword: positions('The positions of items to bring in with their suggested rewording'),
  revisions: ListReviewRevisions
    .describe('The revisions the preview was made against, as it returned them; refused if they changed since'),
});

/** Whether every chosen position is one the preview returned: an item to remove, an item reworded to take. */
function inPreview(input: z.infer<typeof ApplyInput>) {
  const isItem = (at: number) => isPosition(at, input.items.length);
  const reworded = new Set((input.rewords ?? []).map((rewording) => rewording.at));
  const isReworded = (at: number) => isItem(at) && reworded.has(at);
  return (input.remove ?? []).every(isItem) && (input.useReword ?? []).every(isReworded);
}

/** The items and every line left out, as written. */
async function readSource(store: Store, source: ChecklistText) {
  const cells = checklistCellRows(source, null);
  const read = await readChecklistSource(store, source.lines, cells);
  if (!read.ok) return read;
  const mapping = { item: null, section: null };
  const asWritten = {
    text: source, table: null, lines: source.lines, reads: read.value, bringIn: new Set<number>(),
  };
  // a reading of the lines always ties out, so neither part gives null
  const { tied, prepared } = checklistAsWritten({ ...asWritten, mapping, byColumns: false });
  const left = omittedChecklistLines(tied!);
  return ok({ items: prepared!.items, left });
}

export const PreviewChecklistImport = defineAction({
  name: 'PreviewChecklistImport',
  description: 'Preview the items, left-out lines, repeats and rewordings in a checklist file or paste',
  confirms: false,
  input: PreviewInput,
  async run(store, input) {
    const source = await checklistSource(store, input);
    if (!source.ok) return source;
    const target = checklistDestination(store, input);
    const refused = checklistDestinationRefusal(target);
    if (refused) return fail(rejected(refused));
    const read = await readSource(store, source.value);
    if (!read.ok) return read;
    const { can } = store.get();
    const plan = checklistReviewPlan(can, read.value.items, target, initialChoices(input, can.reword), null, '');
    const result = await reviewChecklistPlan(store, plan);
    if (!result.ok) return result;
    const { review, checked } = result.value;
    return ok({
      layer: target.layer, name: target.name, file: source.value.name, ...read.value,
      target: checklistReviewTarget(target),
      duplicates: review.pairs, generalTexts: review.generalTexts, rewords: review.rewords, asked: review.asked,
      missed: review.sameMissed?.at ?? [],
      useReword: [...checked], revisions: checklistReviewRevisions(review, target),
    });
  },
});

/**
 * Applied again, the list's revision has moved since the preview, so the repeat is refused; a fresh preview of the
 * same list applied writes nothing.
 */
export const ApplyChecklistImport = defineAction({
  name: 'ApplyChecklistImport',
  description: 'Bring in the items of a previewed checklist, to the firm\'s list and each deal that uses it',
  confirms: false,
  input: ApplyInput,
  run: (store, input) => applyReviewedChecklist(store, input),
});

export function applyChecklist(store: Store, input: z.infer<typeof ApplyInput>, live: () => boolean) {
  const parsed = ApplyInput.safeParse(input);
  if (!parsed.success) return Promise.resolve(actionParseFailure(parsed.error));
  return applyReviewedChecklist(store, parsed.data, live);
}

async function applyReviewedChecklist(
  store: Store, input: z.infer<typeof ApplyInput>, live?: () => boolean,
) {
  if (!inPreview(input)) return fail(rejected(NOT_IN_PREVIEW));
  const review = { items: input.items, rewords: input.rewords ?? [] };
  const { items } = checklistSelection(review, new Set(input.remove), new Set(input.useReword));
  const target = { layer: input.layer, name: input.name ?? '' };
  return bringInReviewed(store, target, items, input.file, input.revisions, live);
}

/** The window's Undo all of a bring-in: the list first, then each deal's operations; what changed since is named. */
export const UndoChecklistImport = defineAction({
  name: 'UndoChecklistImport',
  description: 'Take back a checklist import: the list and each deal\'s items, as the apply returned their operations',
  confirms: false,
  input: z.object({
    opIds: z.array(z.string()).describe('The ids of the operations the checklist import apply returned'),
  }),
  run: (store, input) => undoBringIn(store, input.opIds),
});
