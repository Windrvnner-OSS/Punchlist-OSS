/** Preview and apply an issues list import: the preview writes no operation, the apply reports what it did (#1627). */
import { z } from 'zod';
import { defineAction } from '../action';
import { ImportIssuesListInput, NOTHING_TO_IMPORT, RevertIssuesList } from '../commands/issuesList';
import { importIssuesList, readPastedIssuesList, reviewIssuesList } from '../issuesList';
import { fail, ok, rejected } from '../../domain/result';
import type { Store } from '../store';
import { recordedUndo } from './importParts';
import { loadedDeal } from './loadedDeal';

const { dealId, points } = ImportIssuesListInput.shape;

/** One point as the model read it: the command's own fields, and the finding or earlier point it repeats. */
const IssuePointInput = points.element.pick({ n: true, text: true, title: true, workstream: true }).extend({
  same: z.union([
    z.object({ finding: z.string().describe('The id of the existing finding the point repeats') }),
    z.object({ point: z.number().int().nonnegative().describe('The position of the earlier point it repeats') }),
  ]).optional().describe('The finding or the earlier point this point repeats'),
});

/** The list's file, as the documents service names it. */
const DocumentRefInput = z.object({
  doc: z.string().describe('The name the documents service gave the attached file'),
  docId: z.string().describe('The id the documents service gave the attached file'),
});

/** A paste of no words says nothing, as an import of no points is refused. */
const hasWords = (text: string) => text.trim() !== '';

const PreviewInput = z.object({
  dealId,
  text: z.string().refine(hasWords, NOTHING_TO_IMPORT).describe('The issues list, pasted as text'),
});

const ApplyInput = z.object({
  dealId,
  doc: DocumentRefInput.describe('The list\'s file, as the preview returned it'),
  points: z.array(IssuePointInput).min(1, NOTHING_TO_IMPORT)
    .describe('The list\'s points, as the preview returned them'),
  separate: z.array(z.number().int().nonnegative()).optional()
    .describe('The positions of points to keep as findings of their own, whatever they repeat'),
});

/**
 * What the import wrote, from the operation it recorded: the findings it made are those its Undo removes, and every
 * other point went on a finding already there, so the counts hold even when the records moved since the review.
 */
function writtenCounts(store: Store, opId: string, points: number) {
  const inverse = recordedUndo(store, opId, RevertIssuesList);
  return { created: inverse.created.length, joined: points - inverse.created.length };
}

export const PreviewIssuesList = defineAction({
  name: 'PreviewIssuesList',
  description: 'Read a pasted issues list and say which points join a finding and which make one, without importing',
  confirms: false,
  input: PreviewInput,
  async run(store, input) {
    // run() bypasses schema parsing, so the paste is checked here too
    if (!hasWords(input.text)) return fail(rejected(NOTHING_TO_IMPORT));
    const loaded = await loadedDeal(store, input.dealId);
    if (!loaded.ok) return loaded;
    // like the window, reading the list attaches it to the deal as a file of its own
    const read = await readPastedIssuesList(store, input.dealId, input.text);
    if (!read) return fail(rejected('The issues list was not read'));
    if (!read.ok) return read;
    const { raised, fresh } = reviewIssuesList(store.get(), input.dealId, read.value, new Set());
    return ok({ ...read.value, raised, fresh });
  },
});

export const ApplyIssuesList = defineAction({
  name: 'ApplyIssuesList',
  description: 'Import the points of a previewed issues list into a deal; say how many findings it made and joined',
  confirms: false,
  input: ApplyInput,
  async run(store, input) {
    const loaded = await loadedDeal(store, input.dealId);
    if (!loaded.ok) return loaded;
    const list = { doc: input.doc, points: input.points };
    const review = reviewIssuesList(store.get(), input.dealId, list, new Set(input.separate));
    const done = await importIssuesList(store, { dealId: input.dealId, list, points: review.input });
    if (!done.ok) return fail(done.error);
    // an import that finds everything on its finding writes nothing: no counts and no operation, as the window has it
    if (done.value.unchanged) return ok({ opId: undefined as string | undefined, created: 0, joined: 0 });
    return ok({ opId: done.value.opId, ...writtenCounts(store, done.value.opId, input.points.length) });
  },
});
