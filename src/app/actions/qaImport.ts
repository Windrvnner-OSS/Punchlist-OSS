/** Preview and apply a Q&A import: the preview writes nothing, the apply reports what it did (#1627). */
import { z } from 'zod';
import { defineAction } from '../action';
import {
  ImportQuestions, ImportQuestionsInput, NOTHING_TO_IMPORT, RevertImport,
} from '../commands/importQuestions';
import { duplicatesFor, previewImport, type ImportPreview } from '../transfer';
import { fail, ok, rejected, type Result } from '../../domain/result';
import type { Store } from '../store';
import { ImportPath, recordedUndo } from './importParts';
import { loadedDeal } from './loadedDeal';
import { QaPath, qaPathRefusal, readQaPath } from './qaImportPath';

/** The import command's own input, but for the check the apply adds itself; the defaulted fields may be left out. */
const ImportInput = ImportQuestionsInput.omit({ leftOut: true }).extend({
  dealId: z.string().min(1).describe('The id of a deal'),
  rows: z.array(ImportQuestionsInput.shape.rows.element).describe('The rows of the log'),
}).partial({ answerResponded: true, accepted: true });

const PathInput = ImportInput.omit({ rows: true }).extend(QaPath);
const PreviewInput = z.union([PathInput, ImportInput]);
const ApplyInput = ImportInput.extend({ path: ImportPath.optional() });

type Input = z.infer<typeof ApplyInput>;
type PathRead = Extract<Awaited<ReturnType<typeof readQaPath>>, { ok: true }>['value'];
type QaPreview = ImportPreview & Partial<PathRead>;

/** The deal's records, loaded for an import of at least one row. */
async function importable(store: Store, input: Input) {
  const loaded = await loadedDeal(store, input.dealId);
  if (!loaded.ok) return loaded;
  const taken = input.path === undefined ? null : qaPathRefusal(store, input.dealId, input.path);
  if (taken) return fail(rejected(taken));
  return input.rows.length ? loaded : fail(rejected(NOTHING_TO_IMPORT));
}

/** What the import would do to the deal, from its records after they are loaded. */
async function previewOf(store: Store, input: z.infer<typeof PreviewInput>): Promise<Result<QaPreview>> {
  if ('rows' in input) {
    const ready = await importable(store, input);
    if (!ready.ok) return ready;
    return previewImport(store, input.dealId, input.mode, input.rows, input.answerResponded, input.accepted);
  }
  const { dealId, mode, answerResponded, accepted } = input;
  const ready = await loadedDeal(store, dealId);
  if (!ready.ok) return ready;
  const read = await readQaPath(store, dealId, input);
  if (!read.ok) return read;
  const { rows } = read.value;
  if (!rows.length && !read.value.unread.length) return fail(rejected(NOTHING_TO_IMPORT));
  const preview = previewImport(store, dealId, mode, rows, answerResponded, accepted);
  return preview.ok ? ok({ ...preview.value, ...read.value }) : preview;
}

export const PreviewQaImport = defineAction({
  name: 'PreviewQaImport',
  description: 'Preview the rows of a Q&A log or read them from a file path, without changing the deal',
  confirms: false,
  input: PreviewInput,
  run: previewOf,
});

/** A row an append left out as a repeat of a question (#1676), as the apply reports it. */
type LeftOut = { line: number; text: string; n: number };

/** The rows the apply will leave out; the import refuses if they differ when it plans, so the list is exact. */
function leftOutOf(store: Store, input: Input): LeftOut[] {
  return duplicatesFor(store.get(), input.dealId, input.mode, input.rows, input.accepted ?? [])
    .map(({ line, text, n }) => ({ line, text, n }));
}

/**
 * Applied again, a merge finds every row on its question: it writes nothing and reports no operation. An append leaves
 * out each row that repeats a question (same text and sender) and lists it in `leftOut`; a caller adds one by passing
 * an `accepted` entry for its line and text, as the preview's `duplicates` give it.
 */
export const ApplyQaImport = defineAction({
  name: 'ApplyQaImport',
  description: 'Import the rows of a Q&A log into a deal; say how many questions it added, updated and left out',
  confirms: false,
  input: ApplyInput,
  async run(store, input) {
    const ready = await importable(store, input);
    if (!ready.ok) return ready;
    const leftOut = leftOutOf(store, input);
    const { path: _path, ...reviewed } = input;
    const done = await store.dispatch(ImportQuestions, {
      ...reviewed, answerResponded: input.answerResponded ?? false, accepted: input.accepted ?? [],
      leftOut: leftOut.map((row) => row.line),
    });
    if (!done.ok) return fail(done.error);
    // an import that writes nothing records no operation, so there is no opId to Undo
    if (done.value.unchanged) {
      return ok({ opId: undefined as string | undefined, created: 0, updated: 0, restored: 0, leftOut });
    }
    const { created, restore, buried } = recordedUndo(store, done.value.opId, RevertImport);
    return ok({
      opId: done.value.opId, created: created.length, updated: restore.length, restored: buried.length, leftOut,
    });
  },
});
