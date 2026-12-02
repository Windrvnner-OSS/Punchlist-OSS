/** Preview and apply a Q&A import: the preview writes nothing, the apply reports what it did (#1627). */
import type { z } from 'zod';
import { defineAction } from '../action';
import {
  ImportQuestions, ImportQuestionsInput, NOTHING_TO_IMPORT, RevertImport,
} from '../commands/importQuestions';
import { duplicatesFor, previewImport } from '../transfer';
import { fail, ok, rejected } from '../../domain/result';
import type { Store } from '../store';
import { recordedUndo } from './importParts';
import { loadedDeal } from './loadedDeal';

/** The import command's own input, but for the check the apply adds itself; the defaulted fields may be left out. */
const ImportInput = ImportQuestionsInput.omit({ leftOut: true }).partial({ answerResponded: true, accepted: true });

type Input = z.infer<typeof ImportInput>;

/** The deal's records, loaded for an import of at least one row. */
async function importable(store: Store, input: Input) {
  const loaded = await loadedDeal(store, input.dealId);
  if (!loaded.ok) return loaded;
  // run() bypasses schema parsing, so the one-row minimum is checked here too
  return input.rows.length ? loaded : fail(rejected(NOTHING_TO_IMPORT));
}

/** What the import would do to the deal, from its records after they are loaded. */
async function previewOf(store: Store, input: Input) {
  const ready = await importable(store, input);
  if (!ready.ok) return ready;
  return previewImport(store, input.dealId, input.mode, input.rows, input.answerResponded, input.accepted);
}

export const PreviewQaImport = defineAction({
  name: 'PreviewQaImport',
  description: 'Say what importing the rows of a Q&A log would do to a deal, without changing it',
  confirms: false,
  input: ImportInput,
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
  input: ImportInput,
  async run(store, input) {
    const ready = await importable(store, input);
    if (!ready.ok) return ready;
    const leftOut = leftOutOf(store, input);
    const done = await store.dispatch(ImportQuestions, {
      ...input, answerResponded: input.answerResponded ?? false, accepted: input.accepted ?? [],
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
