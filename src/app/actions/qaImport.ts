/** Preview and apply a Q&A import: the preview writes nothing, the apply reports what it did (#1627). */
import { z } from 'zod';
import { sortUnreadImportCells } from '../../domain/importExport';
import { sha256 } from '../../domain/sha256';
import { defineAction } from '../action';
import { prepareGuardedCommand } from '../actionConfirmation';
import { sameConfirmationValue } from '../confirmationValues';
import {
  ImportQuestions, ImportQuestionsInput, NOTHING_TO_IMPORT, RevertImport, type ImportPlan,
} from '../commands/importQuestions';
import { importFieldChanges, importPreviewOf, previewImport, type ImportPreview } from '../transfer';
import { fail, ok, rejected, type Result } from '../../domain/result';
import type { Store } from '../store';
import { dealQuestions, type State } from '../state';
import type { Tombstone } from '../../domain/model';
import { ImportPath, recordedUndo } from './importParts';
import { loadedDeal } from './loadedDeal';
import { pageField, paged } from './reads';
import { appliedRows, importLists, qaImportApplyOutput, qaImportPreviewOutput } from './qaImportOutput';
import { selectedIntake } from '../intakeFile';
import { previewReads } from './previewReads';
import { QaPath, qaPathRefusal, readQaPath } from './qaImportPath';

/** The import command's input, with deal name lookup and optional choices. */
const ImportInput = ImportQuestionsInput.extend({
  dealId: z.string().min(1).describe('The id of a deal'),
  rows: z.array(ImportQuestionsInput.shape.rows.element).describe('The rows of the log'),
}).partial({ answerResponded: true, accepted: true });

const previewList = z.enum(importLists).optional()
  .describe('The import outcomes, individual field changes, suggested matches, unread values, or skipped rows');
const previewPaging = { list: previewList, page: pageField };
const PathInput = ImportInput.omit({ rows: true }).extend({ ...QaPath, ...previewPaging }).strict();
const PreviewInput = z.union([PathInput, ImportInput.extend(previewPaging).strict()]);
const previewIdentity = { previewId: z.string().optional().describe('The identity from import questions --preview') };
const ApplyRows = ImportInput.extend({ path: ImportPath.optional(), ...previewIdentity });
/** A typed path: the app reads its rows itself, as the preview does, so a caller never re-sends them. */
const ApplyPath = ImportInput.omit({ rows: true }).extend({ ...QaPath, ...previewIdentity }).strict();
const HostedQaApplyRows = ImportInput.extend(previewIdentity).strict();
/** An outside caller applies a staged file instead of re-sending the rows: the host reads them itself. */
export const HostedQaApplyInput = z.union([HostedQaApplyRows, ApplyPath.omit({ path: true })]);
export const HostedQaPreviewInput = z.union([
  PathInput.omit({ path: true }), ImportInput.extend(previewPaging).strict(),
]);
const ApplyInput = z.union([ApplyRows, ApplyPath]);

type Input = z.infer<typeof ApplyRows>;
type ApplyRequest = z.infer<typeof ApplyInput>;
type PathRead = Extract<Awaited<ReturnType<typeof readQaPath>>, { ok: true }>['value'];
type QaPreview = ImportPreview & Partial<PathRead> & { previewId: string };

/** The deal's records, loaded for an import of at least one row. */
async function importable(store: Store, input: Input) {
  const loaded = await loadedDeal(store, input.dealId);
  if (!loaded.ok) return loaded;
  const taken = input.path === undefined ? null : qaPathRefusal(store, input.dealId, input.path);
  if (taken) return fail(rejected(taken));
  return input.rows.length ? loaded : fail(rejected(NOTHING_TO_IMPORT));
}

/** The rows an apply imports: the ones sent, or the ones read from the path, with what the read reports. */
async function withRows(store: Store, input: ApplyRequest): Promise<Result<{ input: Input; read?: PathRead }>> {
  if ('rows' in input) return reviewedRows(input);
  const loaded = await loadedDeal(store, input.dealId);
  if (!loaded.ok) return loaded;
  const read = await readQaPath(store, input.dealId, input);
  if (!read.ok) return read;
  const { dealId, answerResponded, accepted, path, previewId } = input;
  const { preparedRows: rows, skippedRows } = read.value;
  const kept = skippedRows.length ? { skippedRows } : {};
  return reviewedRows({ dealId, answerResponded, accepted, path, rows, previewId, ...kept }, read.value);
}

// The reviewed content as the apply input reads it, so rows prepared in the app and rows sent back agree on key order.
const reviewedContent = ImportQuestionsInput
  .pick({ rows: true, skippedRows: true, answerResponded: true, accepted: true }).partial();

// #1739: Bind apply to the prepared rows and choices, independent of the page the caller read and of the path.
function previewIdOf(input: Pick<Input, 'dealId' | 'rows' | 'skippedRows' | 'answerResponded' | 'accepted'>) {
  const { dealId, rows: sent, skippedRows: kept, answerResponded: answer, accepted: chosen } = input;
  // only the reviewed content is bound: a path or the preview's own identity riding on the input is not part of it
  const content = { rows: sent, skippedRows: kept, answerResponded: answer, accepted: chosen };
  const parsed = reviewedContent.safeParse(content);
  const { rows, skippedRows = [], answerResponded = false, accepted = [] } = parsed.success ? parsed.data : content;
  return sha256(JSON.stringify([dealId, rows, skippedRows, answerResponded, accepted]));
}

function reviewedRows(input: Input, read?: PathRead) {
  if ((input.accepted?.length || input.previewId !== undefined) && input.previewId !== previewIdOf(input)) {
    return fail(rejected('The import source or choices changed. Preview it again'));
  }
  return ok({ input, read });
}

/** What the import would do to the deal, from its records after they are loaded. */
async function previewOf(store: Store, input: z.infer<typeof PreviewInput>): Promise<Result<QaPreview>> {
  if ('rows' in input) {
    const ready = await importable(store, input);
    if (!ready.ok) return ready;
    const preview = previewImport(store, input.dealId, input.rows, input.answerResponded, input.accepted);
    return preview.ok ? ok({ ...preview.value, previewId: previewIdOf(input), skippedRows: input.skippedRows })
      : preview;
  }
  const { dealId, answerResponded, accepted } = input;
  const read = await readQaPath(store, dealId, input);
  if (!read.ok) return read;
  const { preparedRows: rows } = read.value;
  if (!rows.length && !read.value.unread.length) return fail(rejected(NOTHING_TO_IMPORT));
  const preview = previewImport(store, dealId, rows, answerResponded, accepted);
  const previewId = previewIdOf({ dealId, rows, answerResponded, accepted, skippedRows: read.value.skippedRows });
  return preview.ok ? ok({ ...preview.value, ...read.value, previewId }) : preview;
}

const filePreviews = previewReads<QaPreview>();

/** #1931: Page the same prepared workbook and plan while the file and import choices stay the same. */
async function previewPageOf(store: Store, input: z.infer<typeof PreviewInput>) {
  if ('rows' in input) return previewOf(store, input);
  const { dealId, path, sheet, headerRow, mapping, accepted = [], answerResponded = false, page = 1 } = input;
  const ready = await loadedDeal(store, dealId);
  if (!ready.ok) return ready;
  const staged = selectedIntake(input);
  const refusal = qaPathRefusal(store, dealId, staged ?? path);
  if (refusal) return fail(rejected(refusal));
  const columns = mapping && Object.entries(mapping).sort(([left], [right]) => left.localeCompare(right));
  const key = JSON.stringify([path, staged?.contentHash, sheet, headerRow, columns, accepted, answerResponded]);
  const reuse = page > 1 && (!staged || staged.contentHash !== undefined);
  return filePreviews.read(store, dealId, key, reuse, () => previewOf(store, input));
}

function qaPreviewPage(
  preview: QaPreview, list: NonNullable<z.output<typeof previewList>>, page?: number, hosted = false,
) {
  const {
    rows, changes, suggestions, created, updated, restored, skippedRows = [], unreadStatus = [], ...rest
  } = preview;
  const { cellChanges = [], ...file } = rest;
  const { preparedRows, skipped, badDates, unread: readUnread = [], previewId, waiting } = file;
  const unread = combinedUnread(readUnread, unreadStatus);
  const unknownValues = unreadStatus.length ? (file.unknownValues ?? 0) + unreadStatus.length : file.unknownValues;
  // #1779: The retained cells a question's update replaces are listed with its field changes.
  const fieldChanges = hosted && list === 'changes' ? importFieldChanges(rows, true) : changes;
  const fieldsChanged = list === 'changes' && cellChanges.length
    ? [...fieldChanges, ...cellChanges].sort((first, second) => first.n - second.n) : fieldChanges;
  // #1772: A hosted path page carries only the input rows belonging to its displayed outcomes.
  const outcomes = list === 'rows' && hosted && preparedRows
    ? rows.map((row, index) => ({ ...row, input: preparedRows[index] })) : rows;
  const lists = { rows: outcomes, changes: fieldsChanged, suggestions, unread, skipped: skippedRows };
  const { file: fileName, sheets, proposedByAi } = file;
  // A hosted caller sends the skipped rows' cells back with the apply, so no cell of the file is lost.
  const kept = skippedRows.length ? { skippedRows } : {};
  const named = { skipped, badDates, unknownValues, file: fileName, sheets, proposedByAi };
  const fields: Partial<PathRead> = hosted ? { ...named, ...kept }
    : { ...file, unknownValues, ...(unread.length ? { unread } : {}) };
  return {
    ...fields, previewId, waiting, created, updated, restored, list,
    ...paged<(typeof lists)[keyof typeof lists][number]>(lists[list], page),
  };
}

function combinedUnread(read: string[], status: string[]) {
  return status.length ? sortUnreadImportCells([...read, ...status]) : read;
}

export const PreviewQaImport = defineAction({
  name: 'PreviewQaImport',
  description: 'Preview a Q&A import without writing, for example import questions --preview -f "C:/Deal/QA.xlsx"',
  confirms: false,
  stoppable: true,
  input: PreviewInput,
  output: qaImportPreviewOutput,
  async run(store, input, transport) {
    const preview = await previewPageOf(store, input);
    return preview.ok ? ok(qaPreviewPage(preview.value, input.list ?? 'rows', input.page, transport === 'hosted'))
      : preview;
  },
});

export const ApplyQaImport = defineAction({
  name: 'ApplyQaImport',
  description: 'Import questions from a Q&A log, for example import questions -f "C:/Deal/QA.xlsx"',
  // #1773: CLI and MCP requests use the hosted approval before dispatching the command.
  confirms: true,
  stoppable: true,
  input: ApplyInput,
  output: qaImportApplyOutput,
  async run(store, request) {
    const given = await withRows(store, request);
    if (!given.ok) return given;
    const { input } = given.value;
    const ready = await importable(store, input);
    if (!ready.ok) return ready;
    const capture = captureImportPlan();
    const done = await store.dispatch(capture.command, commandInput(input));
    if (!done.ok) return done;
    filePreviews.clear(store, input.dealId);
    return ok(importedResult(store, done.value, input, capture.committedPlan(), given.value.read?.unread ?? []));
  },
});

function commandInput({ path: _path, previewId: _previewId, ...input }: Input) {
  return {
    ...input, answerResponded: input.answerResponded ?? false, accepted: input.accepted ?? [],
  };
}

// Capture the plan that runs inside the Store queue, including the replan after hosted approval.
function captureImportPlan() {
  let committedPlan: { state: State; plan: ImportPlan };
  const command: typeof ImportQuestions = {
    ...ImportQuestions,
    plan(state, input, ctx) {
      const result = ImportQuestions.plan(state, input, ctx);
      if (result.ok) committedPlan = { state, plan: result.value as ImportPlan };
      return result;
    },
  };
  return { command, committedPlan: () => committedPlan };
}

function importedResult(
  store: Store, done: { opId: string; unchanged?: boolean }, input: Input,
  { state, plan }: { state: State; plan: ImportPlan }, unreadCells: string[],
) {
  const unread = combinedUnread(unreadCells, plan.unreadStatus);
  const rows = appliedRows(state, input, plan, store.get().ops[done.opId]?.results);
  const notes = { rows, skippedRows: input.skippedRows ?? [], ...(unread.length ? { unread } : {}) };
  if (done.unchanged) {
    return { opId: undefined, created: 0, updated: 0, restored: 0, ...notes, undo: undefined };
  }
  const { created, restore, buried } = recordedUndo(store, done.opId, RevertImport);
  const count = created.length + restore.length + buried.length;
  return {
    opId: done.opId, created: created.length, updated: restore.length, restored: buried.length, ...notes,
    undo: { command: 'undo imports' as const, handle: done.opId, count },
  };
}

// #1773: Membership and revisions protect the numbering and matching read set at repository commit.
function observeImport(
  state: State, dealId: string, durable: { id: string; rev: number; envelope: { data: unknown } }[],
) {
  const live = dealQuestions(state, dealId);
  const notes = Object.values(state.tombstones).filter((note) => note.dealId === dealId && note.kind === 'question');
  const notesById = new Map(notes.map((note) => [note.id, note]));
  const deleted = durable.filter(({ envelope }) =>
    (envelope.data as Partial<Tombstone> | undefined)?.kind === 'question');
  const revisions = new Map(deleted.map(({ id, rev }) => [id, rev]));
  if (notes.length !== deleted.length || deleted.some(({ id, envelope }) =>
    !sameConfirmationValue(notesById.get(id)?.snapshot, (envelope.data as Tombstone).snapshot))) {
    return fail({ kind: 'conflict', message: 'Deleted questions changed since the deal was loaded' });
  }
  return ok({
    affected: [],
    expects: [
      ...live.map(({ id, rev }) => ({ kind: 'question' as const, id, rev })),
      ...deleted.map(({ id, rev }) => ({ kind: 'tombstone' as const, id, rev })),
    ],
    expectsMembers: [
      { dealId, kind: 'question' as const, ids: live.map(({ id }) => id) },
      { dealId, kind: 'tombstone' as const, ids: durable.map(({ id }) => id) },
    ],
    tombstoneRevisions: revisions,
  });
}

export async function prepareHostedQaImport(
  store: Store, request: z.infer<typeof HostedQaApplyInput>, submissionId?: string,
) {
  const given = await withRows(store, request as ApplyRequest);
  if (!given.ok) return given;
  // a staged file's name is no path: the rows it gave are the import, as a caller that sent rows would send them
  const { path: _staged, ...input } = given.value.input;
  const ready = await importable(store, input);
  if (!ready.ok) return ready;
  const { dealId } = input;
  const notes = await store.services.repo.list('tombstone', dealId);
  if (!notes.ok) return notes;
  const state = store.get();
  const canonical = commandInput(input);
  const capture = captureImportPlan();
  const pending = prepareGuardedCommand(store, {
    command: capture.command, input: canonical, submissionId, hostedRequest: input,
    observe: (state) => observeImport(state, dealId, notes.value),
    shouldConfirm: () => true,
    affected: (_observation, plan) => plan.upserts.filter(({ kind }) => kind === 'question')
      .map(({ record, expectedRev }) => ({
        kind: 'question' as const, id: record.id, label: String(record.text),
        rev: expectedRev === 'any' ? null : expectedRev,
      })),
    impact: (plan) => {
      const preview = importPreviewOf(state, canonical, plan as ImportPlan);
      const unread = combinedUnread(given.value.read?.unread ?? [], preview.unreadStatus ?? []);
      const page = qaPreviewPage({ ...preview, previewId: previewIdOf(input) }, 'rows');
      return unread.length ? { ...page, unread } : page;
    },
  });
  if (!pending.ok) return pending;
  return ok({
    ...pending.value,
    async run() {
      const applied = await pending.value.run();
      if (!applied.ok || applied.value.kind !== 'command') return applied;
      filePreviews.clear(store, dealId);
      const data = importedResult(store, applied.value, input, capture.committedPlan(), given.value.read?.unread ?? []);
      return ok({ kind: 'action' as const, data });
    },
  });
}
