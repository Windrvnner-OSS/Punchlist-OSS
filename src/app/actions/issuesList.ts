/** Preview and apply an issues list import: the preview writes no operation, the apply reports what it did (#1627). */
import { z } from 'zod';
import { previewReads } from './previewReads';
import { defineAction } from '../action';
import { NOTHING_TO_IMPORT } from '../commands/importQuestions';
import { ImportIssuesListInput, noChangeMessage, RevertIssuesList } from '../commands/issuesList';
import {
  importIssuesList, issuePointWaits, numberedIssuesLists, pastedIssuesSource, previewIssuesSource,
  readIssuesList, readPastedIssuesList, reviewIssuesList, type ReadIssuesList,
} from '../issuesList';
import { fail, ok, rejected } from '../../domain/result';
import { intakeSource, selectedIntake } from '../intakeFile';
import { settled } from '../settled';
import { waitUnlessStopped } from '../../backend/stopped';
import { dealFindings } from '../state';
import type { Store } from '../store';
import { joinable, waitOnSharedRead } from '../sharedRead';
import { hasWords, ImportPath, isPosition, NOT_IN_PREVIEW, recordedUndo } from './importParts';
import { loadedDeal } from './loadedDeal';
import { pageField, paged } from './reads';

const { points } = ImportIssuesListInput.shape;
const dealId = z.string().min(1).describe('The id of a deal');

/** One point as the model read it: the command's own fields, and the finding or earlier point it repeats. */
const IssuePointInput = points.element.pick({ n: true, text: true, title: true, workstream: true }).extend({
  same: z.union([
    z.object({ finding: z.string().describe('The id of the existing finding the point repeats') }),
    z.object({ point: z.number().describe('The position of the earlier point it repeats') }),
  ]).optional().describe('The finding or the earlier point this point repeats'),
});

type IssuePoint = z.infer<typeof IssuePointInput>;

/** The list's file, as the documents service names it. */
const DocumentRefInput = z.object({
  doc: z.string().describe('The name the documents service gave the attached file'),
  docId: z.string().describe('The id the documents service gave the attached file'),
});

const sourceInputs = [
  z.object({ dealId, path: ImportPath, page: pageField }).strict(),
  z.object({
    dealId, page: pageField,
    text: z.string().refine(hasWords, NOTHING_TO_IMPORT).describe('The issues list, pasted as text'),
  }).strict(),
] as const;

const ApplyInput = z.object({
  dealId,
  doc: DocumentRefInput.describe('The list\'s file, as the preview returned it'),
  points: z.array(IssuePointInput)
    .describe('The list\'s points, as the preview returned them'),
  separate: z.array(z.number()).optional()
    .describe('The positions of points to keep as findings of their own, whatever they repeat'),
});

/**
 * Whether every position names what the preview could return: points kept separate within the list, and a repeat of
 * an earlier point. A repeated finding is not checked. A finding deleted since the earlier import is treated as new.
 */
function inPreview(input: z.infer<typeof ApplyInput>) {
  const isPoint = (at: number) => isPosition(at, input.points.length);
  const repeatsEarlier = ({ same }: IssuePoint, at: number) => !same || 'finding' in same
    || (isPoint(same.point) && same.point < at);
  return (input.separate ?? []).every(isPoint) && input.points.every(repeatsEarlier);
}

/**
 * What the import wrote, from the operation it recorded: the findings it made are those its Undo removes; a point
 * joined a finding when the import wrote its mark there, on a finding already raised (the marks its Undo takes off)
 * or on one it made for an earlier point (that finding's marks of this list past its own). A point already on its
 * finding wrote nothing and is not counted.
 */
function writtenCounts(store: Store, opId: string, docId: string) {
  const { created, marked } = recordedUndo(store, opId, RevertIssuesList);
  const onRaised = marked.reduce((sum, finding) => sum + finding.marks.length, 0);
  // a finding another change removed since the write has no marks left to count
  const marksOf = (findingId: string) =>
    (store.get().findings[findingId]?.onLists ?? []).filter(({ doc }) => doc === docId);
  const onMade = created.reduce((sum, findingId) => sum + Math.max(0, marksOf(findingId).length - 1), 0);
  return { created: created.length, joined: onRaised + onMade };
}

const previewOutput = z.object({
  doc: DocumentRefInput,
  list: z.number(),
  total: z.number(), page: z.number(), pages: z.number(), waiting: z.number(),
  items: z.array(IssuePointInput.extend({
    destination: z.object({ findingId: z.string().optional(), title: z.string(), point: z.string().optional() }),
    waiting: z.boolean(),
  })),
});

function previewSnapshot(store: Store, dealId: string, list: ReadIssuesList) {
  const state = store.get();
  const review = reviewIssuesList(state, dealId, list, new Set());
  const items = list.points.map((point, at) => {
    const target = review.goes[at];
    const destination = target && typeof target !== 'number'
      ? { findingId: target.id, title: target.title }
      : newFindingDestination(list, typeof target === 'number' ? target : at);
    return { ...point, destination, waiting: issuePointWaits(state, destination.findingId) };
  });
  const number = numberedIssuesLists(dealFindings(state, dealId), list.doc)
    .find(({ doc }) => doc === list.doc.docId)!.number;
  return { doc: list.doc, items, list: number, waiting: items.filter((row) => row.waiting).length };
}

function newFindingDestination(list: ReadIssuesList, at: number) {
  const { n, title } = list.points[at];
  return { point: n, title, findingId: undefined };
}

type Source = z.output<(typeof sourceInputs)[number]>;

async function readPreview(store: Store, input: Source) {
  const { dealId } = input;
  const loaded = await loadedDeal(store, dealId);
  if (!loaded.ok) return loaded;
  const source = 'path' in input ? intakeSource(input) : pastedIssuesSource(input.text);
  const read = await previewIssuesSource(store, dealId, source);
  return read.ok ? ok({ ...previewSnapshot(store, dealId, read.value), file: read.value.file }) : read;
}

type IssuesPreview = Extract<Awaited<ReturnType<typeof readPreview>>, { ok: true }>['value'];
const previews = previewReads<IssuesPreview, { attachment: ReturnType<Store['services']['docs']['attach']> }>();

// #1739: Later pages use the same model read and destinations. Page 1 starts a fresh review.
function readPreviewPage(store: Store, input: Source) {
  const { dealId, page = 1 } = input;
  const key = JSON.stringify('path' in input ? ['path', input.path] : ['text', input.text]);
  return previews.read(store, dealId, key, page > 1 && !selectedIntake(input), () => readPreview(store, input));
}

export const PreviewIssuesList = defineAction({
  name: 'PreviewIssuesList',
  description: 'Preview without attaching the file, for example import issues --preview -f "C:/Deal/Issues.pdf"',
  confirms: false,
  stoppable: true,
  input: z.union(sourceInputs),
  output: previewOutput,
  async run(store, input) {
    const read = await readPreviewPage(store, input);
    if (!read.ok) return read;
    const { doc, items, list, waiting } = read.value;
    return ok({ doc, list, waiting, ...paged(items, input.page) });
  },
});

const applyOutput = z.object({
  opId: z.string().optional(), created: z.number(), joined: z.number(), waiting: z.number(), message: z.string(),
  undo: z.object({ handle: z.string() }).optional(),
});

async function applyList(store: Store, dealId: string, list: ReadIssuesList, separate?: number[]) {
  if (!list.points.length) return fail(rejected(NOTHING_TO_IMPORT));
  const review = reviewIssuesList(store.get(), dealId, list, new Set(separate));
  const done = await importIssuesList(store, { dealId, list, points: review.input });
  if (!done.ok) return done;
  previews.clear(store, dealId);
  const waiting = review.goes.filter((target) => target && typeof target !== 'number'
    && issuePointWaits(store.get(), target.id)).length;
  if (done.value.unchanged) return ok({
    opId: undefined, created: 0, joined: 0, waiting, message: noChangeMessage(waiting), undo: undefined,
  });
  const { opId } = done.value;
  return ok({
    opId, ...writtenCounts(store, opId, list.doc.docId), waiting, undo: { handle: opId },
    message: waiting ? noChangeMessage(waiting) : 'Issues list imported',
  });
}

/**
 * #2009: The attachment is shared with the next apply, so it never takes the stop of the caller that started it, only
 * the host's. A failed attachment is dropped here, whichever caller is still waiting, so the next apply attaches again.
 * The Store tracks it through that cleanup, so the host's drain waits for the write.
 */
type Retained = NonNullable<ReturnType<typeof previews.get>>;

function sharedAttachment(store: Store, dealId: string, preview: Retained, file: IssuesPreview['file']) {
  if (preview.extra.attachment) return preview.extra.attachment;
  const attachment: ReturnType<Store['services']['docs']['attach']> = store.track(store.shared(
    () => settled(() => store.services.docs.attach(dealId, file)),
  ).then((result) => {
    if (!result.ok && preview.extra.attachment === attachment) preview.extra.attachment = undefined;
    return result;
  }));
  preview.extra.attachment = attachment;
  return attachment;
}

/** #1739: Reuse the exact file the preview read, including a consumed file grant. */
async function attachPreview(store: Store, dealId: string, doc: ReadIssuesList['doc']) {
  const preview = previews.get(store, dealId);
  const read = preview && joinable(preview.read) ? await waitOnSharedRead(store, preview.read) : undefined;
  if (preview && read?.ok && read.value.doc.docId === doc.docId && read.value.doc.doc === doc.doc) {
    return waitUnlessStopped(sharedAttachment(store, dealId, preview, read.value.file));
  }
  const places = await settled(() => store.services.docs.places(dealId, doc.docId));
  return places.ok && places.value.some((place) => !place.gone) ? ok(doc)
    : fail(rejected('Preview the issues list again before importing.'));
}

/** Apply reads a typed file itself, or takes the points and choices from a preview. */
export const ApplyIssuesList = defineAction({
  name: 'ApplyIssuesList',
  description: 'Import an issues list, for example import issues -f "C:/Deal/Issues.pdf"',
  confirms: false,
  stoppable: true,
  input: z.union([...sourceInputs, ApplyInput.strict()]),
  output: applyOutput,
  async run(store, input) {
    const { dealId } = input;
    const loaded = await loadedDeal(store, dealId);
    if (!loaded.ok) return loaded;
    const refused = store.commandAdmission('ImportIssuesList');
    if (refused) return refused;
    if ('points' in input) {
      if (!inPreview(input)) return fail(rejected(NOT_IN_PREVIEW));
      if (!input.points.length) return fail(rejected(NOTHING_TO_IMPORT));
      const attached = await attachPreview(store, dealId, input.doc);
      if (!attached.ok) return attached;
      return applyList(store, dealId, { ...input, doc: attached.value }, input.separate);
    }
    const read = 'path' in input
      ? await readIssuesList(store, dealId, intakeSource(input))
      : await readPastedIssuesList(store, dealId, input.text);
    if (!read.ok) return read;
    return applyList(store, dealId, read.value);
  },
});
