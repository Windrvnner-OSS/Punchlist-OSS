import { z } from 'zod';
import { defineAction } from '../action';
import { checklistReadingData, omittedChecklistLines, tieChecklistReading } from '../checklistReadingData';
import { LIST_HAS_NO_ITEMS } from '../commands/checklist';
import {
  checklistCellRows, checklistPaste, checklistSourceLines, loadChecklistSource, readChecklistSource,
} from '../listRead';
import { isImportTableFile, readImportFile, type ImportTable } from '../transfer';
import type { Store } from '../store';
import { fail, ok, rejected } from '../../domain/result';
import { sameSheetName } from '../../domain/sheets';
import { intakeSource } from '../intakeFile';
import { ImportPath } from './importParts';

export const ChecklistFileInput = z.strictObject({
  path: ImportPath,
  sheet: z.string().min(1).optional().describe('The worksheet name, ignoring case'),
  headerRow: z.number().int().positive().optional().describe('The worksheet heading row, from 1'),
});
export const ChecklistPasteInput = z.strictObject({ text: z.string().describe('The checklist, pasted as text') });
const ReadInput = z.union([ChecklistFileInput, ChecklistPasteInput]);

async function checklistSource(store: Store, input: z.infer<typeof ReadInput>) {
  if ('path' in input) return loadChecklistSource(store, intakeSource(input));
  const source = checklistPaste(input.text);
  return source ? ok(source) : fail(rejected(LIST_HAS_NO_ITEMS));
}

export async function checklistWorksheet(store: Store, input: z.infer<typeof ChecklistFileInput>, byColumns = false) {
  const { sheet, headerRow } = input;
  const options = { sheet, headerRow: headerRow ?? (byColumns ? undefined : 1) };
  const result = await readImportFile(store, intakeSource(input), options);
  if (!result.ok) return result;
  const table = result.value;
  const otherSheet = sheet !== undefined && !sameSheetName(sheet, table.sheet);
  if (otherSheet || (headerRow !== undefined && headerRow !== table.headerRow)) {
    return fail(rejected('The selected worksheet or heading row is not in the file'));
  }
  return result;
}

export const worksheetSource = ({ name, columns, rows, lines, headerRow }: ImportTable) => ({
  kind: 'file' as const, file: name, columns, rows, rowNumbers: lines, headerRow,
});

async function readWorksheet(store: Store, input: z.infer<typeof ChecklistFileInput>) {
  // #1227: Model reads account for the text above the heading too, unless a heading row was chosen explicitly.
  const loaded = await checklistWorksheet(store, input);
  if (!loaded.ok) return loaded;
  return readChecklistWorksheet(store, loaded.value);
}

export async function readChecklistWorksheet(store: Store, table: ImportTable) {
  const lines = checklistSourceLines(null, table)!;
  const read = await readChecklistSource(store, lines, checklistCellRows(null, table));
  return read.ok ? ok(checklistReadingData(worksheetSource(table), read.value)) : read;
}

async function readChecklist(store: Store, input: z.infer<typeof ReadInput>) {
  if ('path' in input && (
    isImportTableFile(input.path) || input.sheet !== undefined || input.headerRow !== undefined
  )) {
    return readWorksheet(store, input);
  }
  const loaded = await checklistSource(store, input);
  if (!loaded.ok) return loaded;
  const source = loaded.value;
  const read = await readChecklistSource(store, source.lines, checklistCellRows(source, null));
  if (!read.ok) return read;
  const captured = 'path' in input
    ? { kind: 'file' as const, file: source.name, text: source.raw }
    : { kind: 'paste' as const, text: input.text };
  return ok(checklistReadingData(captured, read.value));
}

export const ReadChecklistImport = defineAction({
  name: 'ReadChecklistImport',
  description: 'Read a checklist file or paste and list the source lines the model left out',
  confirms: false,
  stoppable: true,
  input: ReadInput,
  async run(store, input) {
    const read = await readChecklist(store, input);
    if (!read.ok) return read;
    const reading = read.value;
    return ok({ reading, left: omittedChecklistLines(tieChecklistReading(reading), reading.source) });
  },
});
