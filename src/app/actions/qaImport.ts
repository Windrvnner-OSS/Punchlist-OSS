/** Preview and apply a Q&A import: the preview writes nothing, the apply reports what it did (#1627). */
import type { z } from 'zod';
import { defineAction } from '../action';
import {
  ImportQuestions, ImportQuestionsInput, NOTHING_TO_IMPORT, RevertImport,
} from '../commands/importQuestions';
import { previewImport } from '../transfer';
import { fail, ok, rejected } from '../../domain/result';
import type { Store } from '../store';
import { recordedUndo } from './importParts';
import { loadedDeal } from './loadedDeal';

/** The import command's own input; the defaulted fields may be left out, and the apply fills them. */
const ImportInput = ImportQuestionsInput.partial({ answerResponded: true, accepted: true });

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

/**
 * Applied again, a merge finds every row on its question: it writes nothing and reports no operation. An append adds
 * every row as a new question each time, as the command's append does.
 */
export const ApplyQaImport = defineAction({
  name: 'ApplyQaImport',
  description: 'Import the rows of a Q&A log into a deal; say how many questions it added, updated and restored',
  confirms: false,
  input: ImportInput,
  async run(store, input) {
    const ready = await importable(store, input);
    if (!ready.ok) return ready;
    const done = await store.dispatch(ImportQuestions, {
      ...input, answerResponded: input.answerResponded ?? false, accepted: input.accepted ?? [],
    });
    if (!done.ok) return fail(done.error);
    // an import that writes nothing records no operation, so there is no opId to Undo
    if (done.value.unchanged) return ok({ opId: undefined as string | undefined, created: 0, updated: 0, restored: 0 });
    const written = recordedUndo(store, done.value.opId, RevertImport);
    const counts = { created: written.created.length, updated: written.restore.length, restored: written.buried.length };
    return ok({ opId: done.value.opId, ...counts });
  },
});
