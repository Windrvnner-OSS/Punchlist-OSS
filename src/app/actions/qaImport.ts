/** Preview and apply a Q&A import: the preview writes nothing, the apply reports what it did (#1627). */
import type { z } from 'zod';
import { defineAction } from '../action';
import { ImportQuestions, ImportQuestionsInput, NOTHING_TO_IMPORT } from '../commands/importQuestions';
import { previewImport } from '../transfer';
import { fail, ok, rejected } from '../../domain/result';
import type { Store } from '../store';
import { loadedDeal } from './loadedDeal';

/** The import command's own input; the defaulted fields may be left out, and the apply fills them. */
const ImportInput = ImportQuestionsInput.partial({ answerResponded: true, accepted: true });

type Input = z.infer<typeof ImportInput>;

/** What the import would do to the deal, from its records after they are loaded. */
async function previewOf(store: Store, input: Input) {
  // run() bypasses schema parsing, so the one-row minimum is checked here too
  if (!input.rows.length) return fail(rejected(NOTHING_TO_IMPORT));
  const loaded = await loadedDeal(store, input.dealId);
  if (!loaded.ok) return loaded;
  return previewImport(store, input.dealId, input.mode, input.rows, input.answerResponded, input.accepted);
}

export const PreviewQaImport = defineAction({
  name: 'PreviewQaImport',
  description: 'Say what importing the rows of a Q&A log would do to a deal, without changing it',
  confirms: false,
  input: ImportInput,
  run: previewOf,
});

export const ApplyQaImport = defineAction({
  name: 'ApplyQaImport',
  description: 'Import the rows of a Q&A log into a deal; say how many questions it added, updated and restored',
  confirms: false,
  input: ImportInput,
  async run(store, input) {
    const preview = await previewOf(store, input);
    if (!preview.ok) return preview;
    const { created, updated, restored } = preview.value;
    const done = await store.dispatch(ImportQuestions, {
      ...input, answerResponded: input.answerResponded ?? false, accepted: input.accepted ?? [],
    });
    if (!done.ok) return fail(done.error);
    // an import that writes nothing records no operation, so there is no opId to Undo
    if (done.value.unchanged) return ok({ opId: undefined as string | undefined, created: 0, updated: 0, restored: 0 });
    return ok({ opId: done.value.opId, created, updated, restored });
  },
});
