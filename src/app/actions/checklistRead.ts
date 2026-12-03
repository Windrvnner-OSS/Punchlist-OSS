import { z } from 'zod';
import { defineAction } from '../action';
import { checklistReadingData, omittedChecklistLines, tieChecklistReading } from '../checklistReadingData';
import { LIST_HAS_NO_ITEMS } from '../commands/checklist';
import { checklistCellRows, checklistPaste, loadChecklistSource, readChecklistSource } from '../listRead';
import type { Store } from '../store';
import { fail, ok, rejected } from '../../domain/result';
import { ImportPath } from './importParts';

export const ChecklistTextInput = z.union([
  z.object({ path: ImportPath }),
  z.object({ text: z.string().describe('The checklist, pasted as text') }),
]);

export async function checklistSource(store: Store, input: z.infer<typeof ChecklistTextInput>) {
  if ('path' in input) return loadChecklistSource(store, input.path);
  const source = checklistPaste(input.text);
  return source ? ok(source) : fail(rejected(LIST_HAS_NO_ITEMS));
}

export const ReadChecklistImport = defineAction({
  name: 'ReadChecklistImport',
  description: 'Read a checklist file or paste and list the source lines the model left out',
  confirms: false,
  input: ChecklistTextInput,
  async run(store, input) {
    const loaded = await checklistSource(store, input);
    if (!loaded.ok) return loaded;
    const source = loaded.value;
    const read = await readChecklistSource(store, source.lines, checklistCellRows(source, null));
    if (!read.ok) return read;
    const captured = 'path' in input
      ? { kind: 'file' as const, file: source.name, text: source.raw }
      : { kind: 'paste' as const, text: input.text };
    const reading = checklistReadingData(captured, read.value);
    return ok({ reading, left: omittedChecklistLines(tieChecklistReading(reading)) });
  },
});
