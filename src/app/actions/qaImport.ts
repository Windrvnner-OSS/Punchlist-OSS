/** Preview and apply a Q&A import: the preview writes nothing, the apply reports what it did (#1627). */
import { z } from 'zod';
import { sha256Hex } from '../../domain/checklist';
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
import { importLists, qaImportApplyOutput, qaImportPreviewOutput } from './qaImportOutput';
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

// #1739: Bind apply to the prepared rows and choices, independent of the page the caller read.
function previewIdOf(input: Input) {
  return sha256Hex(JSON.stringify([
    input.dealId, input.path, input.rows, input.skippedRows ?? [], input.answerResponded ?? false, input.accepted ?? [],
  ]));
}

function reviewedRows(input: Input, read?: PathRead) {
  if (input.previewId !== undefined && input.previewId !== previewIdOf(input)) {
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
  const ready = await loadedDeal(store, dealId);
  if (!ready.ok) return ready;
  const read = await readQaPath(store, dealId, input);
  if (!read.ok) return read;
  const { preparedRows: rows } = read.value;
  if (!rows.length && !read.value.unread.length) return fail(rejected(NOTHING_TO_IMPORT));
  const preview = previewImport(store, dealId, rows, answerResponded, accepted);
  const { path } = input;
  const previewId = previewIdOf({ dealId, rows, path, answerResponded, accepted, skippedRows: read.value.skippedRows });
  return preview.ok ? ok({ ...preview.value, ...read.value, previewId }) : preview;
}

function pagedPreview(
  preview: QaPreview, list: NonNullable<z.output<typeof previewList>>, page?: number, hosted = false,
) {
  const { rows, changes, suggestions, created, updated, restored, skippedRows = [], ...rest } = preview;
  const { cellChanges = [], ...file } = rest;
  const { preparedRows, skipped, badDates, unknownValues, unread = [], previewId, waiting } = file;
  // #1772: A hosted path page carries only the input rows belonging to its displayed outcomes.
  const outcomes = hosted && preparedRows ? rows.map((row, index) => ({ ...row, input: preparedRows[index] })) : rows;
  const fieldChanges = hosted && list === 'changes' ? importFieldChanges(rows, true) : changes;
  // #1779: the retained log cells a question's update replaces are listed with its field changes
  const fieldsChanged = [...fieldChanges, ...cellChanges].sort((first, second) => first.n - second.n);
  // #1772: The unread dates and values and skipped rows are read a page at a time.
  const lists = { rows: outcomes, changes: fieldsChanged, suggestions, unread, skipped: skippedRows };
  const { sheets, proposedByAi } = file;
  const fields: Partial<PathRead> = hosted ? { skipped, badDates, unknownValues, sheets, proposedByAi } : file;
  return {
    ...fields, previewId, waiting, created, updated, restored, list,
    ...paged<(typeof lists)[keyof typeof lists][number]>(lists[list], page),
  };
}

export const PreviewQaImport = defineAction({
  name: 'PreviewQaImport',
  description: 'Preview a Q&A import without writing, for example import questions --preview -f "C:/Deal/QA.xlsx"',
  confirms: false,
  input: PreviewInput,
  output: qaImportPreviewOutput,
  async run(store, input, transport) {
    const preview = await previewOf(store, input);
    return preview.ok ? ok(pagedPreview(preview.value, input.list ?? 'rows', input.page, transport === 'hosted'))
      : preview;
  },
});

export const ApplyQaImport = defineAction({
  name: 'ApplyQaImport',
  description: 'Import questions from a Q&A log, for example import questions -f "C:/Deal/QA.xlsx"',
  // #1773: CLI and MCP requests use the hosted approval before dispatching the command.
  confirms: true,
  input: ApplyInput,
  output: qaImportApplyOutput,
  async run(store, request) {
    const given = await withRows(store, request);
    if (!given.ok) return given;
    const { input } = given.value;
    const ready = await importable(store, input);
    if (!ready.ok) return ready;
    const done = await store.dispatch(ImportQuestions, commandInput(input));
    return done.ok ? ok(importedCounts(store, done.value, input)) : done;
  },
});

function commandInput({ path: _path, previewId: _previewId, ...input }: Input) {
  return {
    ...input, answerResponded: input.answerResponded ?? false, accepted: input.accepted ?? [],
  };
}

function importedCounts(store: Store, done: { opId: string; unchanged?: boolean }, input: Input) {
  const skippedRows = input.skippedRows ?? [];
  if (done.unchanged) {
    return { opId: undefined, created: 0, updated: 0, restored: 0, skippedRows, undo: undefined };
  }
  const { created, restore, buried } = recordedUndo(store, done.opId, RevertImport);
  const count = created.length + restore.length + buried.length;
  return {
    opId: done.opId, created: created.length, updated: restore.length, restored: buried.length, skippedRows,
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

export async function prepareHostedQaImport(store: Store, request: ApplyRequest, submissionId?: string) {
  const given = await withRows(store, request);
  if (!given.ok) return given;
  const { input, read } = given.value;
  const ready = await importable(store, input);
  if (!ready.ok) return ready;
  const { dealId } = input;
  const notes = await store.services.repo.list('tombstone', dealId);
  if (!notes.ok) return notes;
  const state = store.get();
  const canonical = commandInput(input);
  const pending = prepareGuardedCommand(store, {
    command: ImportQuestions, input: canonical, submissionId, hostedRequest: input,
    observe(state) {
      const taken = input.path && qaPathRefusal(store, dealId, input.path);
      return taken ? fail(rejected(taken)) : observeImport(state, dealId, notes.value);
    },
    shouldConfirm: () => true,
    affected: (_observation, plan) => plan.upserts.filter(({ kind }) => kind === 'question')
      .map(({ record, expectedRev }) => ({
        kind: 'question' as const, id: record.id, label: String(record.text),
        rev: expectedRev === 'any' ? null : expectedRev,
      })),
    // #1772: A path import's approval reports what its read left out, as its preview does.
    impact: (plan) => pagedPreview(
      { ...importPreviewOf(state, canonical, plan as ImportPlan), ...read, previewId: previewIdOf(input) },
      'rows', undefined, read !== undefined,
    ),
  });
  if (!pending.ok) return pending;
  return ok({
    ...pending.value,
    async run() {
      const applied = await pending.value.run();
      if (!applied.ok || applied.value.kind !== 'command') return applied;
      return ok({ kind: 'action' as const, data: importedCounts(store, applied.value, input) });
    },
  });
}
