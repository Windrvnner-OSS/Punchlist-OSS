/**
 * Preview and apply a checklist list import (#1627): the preview reads a pasted list as the window does and writes
 * nothing; the apply brings the previewed items in, to the firm's list and then to each deal that uses it.
 */
import { z } from 'zod';
import { defineAction } from '../action';
import { LIST_HAS_NO_ITEMS, ListReviewRevisions } from '../commands/checklist';
import {
  bringInReviewed, checklistReviewPlan, checklistSelection, listTarget, makeReview, requestChecklistReview,
  undoBringIn,
} from '../checklistImport';
import { initialChoices, whyNoNext } from '../checklistImportSession';
import { reviewedListRevisions } from '../checklistReview';
import {
  checklistAsWritten, checklistCellRows, checklistPaste, loadChecklistSource, readList, type ChecklistText,
} from '../listRead';
import { settled } from '../settled';
import type { Store } from '../store';
import { firmOf, FirmLayerList, ListItem, type Layer } from '../../domain/checklist';
import { fail, ok, rejected } from '../../domain/result';
import { hasWords, ImportPath, isPosition, NOT_IN_PREVIEW } from './importParts';

const { layer, name, file } = FirmLayerList.shape;

const PreviewTarget = z.object({ layer, name: name.optional() });
const PreviewInput = z.union([
  PreviewTarget.extend({ path: ImportPath }),
  PreviewTarget.extend({
    text: z.string().refine(hasWords, LIST_HAS_NO_ITEMS).describe('The checklist, pasted as text'),
  }),
]);

const RewordingInput = z.object({
  at: z.number().int().nonnegative().describe('The position of the item the rewording is for'),
  text: z.string().describe('The suggested wording'),
  earlier: z.boolean().optional().describe('True when a person took this wording when the list was last brought in'),
});

const positions = (what: string) => z.array(z.number().int().nonnegative()).optional().describe(what);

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

/** The list the import lands in, refused before any model call when it is unnamed or in two versions. */
function destination(store: Store, input: { layer: Layer; name?: string }) {
  const state = store.get();
  const target = listTarget(state, firmOf(state.firmList), input.layer, input.name ?? '');
  const choices = initialChoices(input, state.can.reword);
  return { target, choices, refused: whyNoNext(target, choices) };
}

/** The items and every line left out, as written. */
async function readSource(store: Store, source: ChecklistText) {
  const cells = checklistCellRows(source, null);
  const read = await settled(() => readList(store.services.ai, source.lines, cells));
  if (!read.ok) return read;
  const mapping = { item: null, section: null };
  const asWritten = {
    text: source, table: null, lines: source.lines, reads: read.value, bringIn: new Set<number>(),
  };
  // a reading of the lines always ties out, so neither part gives null
  const { tied, prepared } = checklistAsWritten({ ...asWritten, mapping, byColumns: false });
  const left = tied!.left.map((line, at) => ({ line, text: tied!.leftText[at] }));
  return ok({ items: prepared!.items, left });
}

async function checklistSource(store: Store, input: z.infer<typeof PreviewInput>) {
  if ('path' in input) return loadChecklistSource(store, input.path);
  const source = checklistPaste(input.text);
  return source ? ok(source) : fail(rejected(LIST_HAS_NO_ITEMS));
}

export const PreviewChecklistImport = defineAction({
  name: 'PreviewChecklistImport',
  description: 'Preview the items, left-out lines, repeats and rewordings in a checklist file or paste',
  confirms: false,
  input: PreviewInput,
  async run(store, input) {
    // run() bypasses schema parsing, so the paste is checked here too
    const source = await checklistSource(store, input);
    if (!source.ok) return source;
    const { target, choices, refused } = destination(store, input);
    if (refused) return fail(rejected(refused));
    const read = await readSource(store, source.value);
    if (!read.ok) return read;
    const plan = checklistReviewPlan(store.get().can, read.value.items, target, choices, null, '');
    const replies = plan.needsCall
      ? await settled(async () => ok(await requestChecklistReview(store, plan.texts, choices, target.generalTexts)))
      : ok([null, null] as const);
    if (!replies.ok) return replies;
    const [rewordReply, sameReply] = replies.value;
    const { review, checked } = makeReview({ ...plan, ...choices, rewordReply, sameReply });
    // a removal of a row the general list repeats relies on the general list as reviewed, so its revision is kept;
    // the review was made against this same target, so the revisions are never refused here
    const againstGeneral = new Set(review.pairs.filter((pair) => pair.inAgainst).map((pair) => pair.a));
    return ok({
      layer: target.layer, name: target.name, file: source.value.name, ...read.value,
      target: { id: target.id, replaces: target.replaces?.items.length ?? null },
      duplicates: review.pairs, generalTexts: review.generalTexts, rewords: review.rewords, asked: review.asked,
      missed: review.sameMissed?.at ?? [],
      useReword: [...checked], revisions: reviewedListRevisions(review, target, againstGeneral)!,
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
  async run(store, input) {
    // run() bypasses schema parsing, and a position out of the preview would be ignored or bring in no wording
    if (!inPreview(input)) return fail(rejected(NOT_IN_PREVIEW));
    const review = { items: input.items, rewords: input.rewords ?? [] };
    const { items } = checklistSelection(review, new Set(input.remove), new Set(input.useReword));
    const target = { layer: input.layer, name: input.name ?? '' };
    return bringInReviewed(store, target, items, input.file, input.revisions);
  },
});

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
