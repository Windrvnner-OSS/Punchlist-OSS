/** Preview and apply a Q&A import: the preview writes nothing, the apply reports what it did (#1627). */
import { z } from 'zod';
import { defineAction } from '../action';
import { ImportQuestions, ImportRowSchema } from '../commands/importQuestions';
import { previewImport } from '../transfer';
import { AcceptedMatch } from '../../domain/qaMatch';
import { fail, ok, rejected } from '../../domain/result';
import type { Store } from '../store';
import { loadedDeal } from './loadedDeal';

/** The text `ImportQuestions` refuses an empty log with. */
const NOTHING = 'Nothing to import';

const ImportInput = z.object({
  dealId: z.string().min(1).describe('The deal whose Q&A log the rows join'),
  mode: z.enum(['merge', 'append']).describe('Merge matches rows to existing questions; append adds every row as new'),
  rows: z.array(ImportRowSchema).min(1, NOTHING).describe('The rows of the log'),
  answerResponded: z.boolean().optional().describe('True to mark the questions that have a response as answered'),
  accepted: z.array(AcceptedMatch).optional()
    .describe('Rows that matched no question, which the person chose to match'),
});

type Input = z.infer<typeof ImportInput>;

/** What the import would do to the deal, from its records after they are loaded. */
async function previewOf(store: Store, input: Input) {
  if (!input.rows.length) return fail(rejected(NOTHING));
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
    return ok({ opId: done.value.opId, created, updated, restored });
  },
});
