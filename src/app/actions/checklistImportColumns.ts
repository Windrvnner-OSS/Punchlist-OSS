import { z } from 'zod';
import { fail, ok, rejected } from '../../domain/result';
import type { Store } from '../store';
import { ChecklistFileInput, checklistWorksheet, worksheetSource } from './checklistRead';

const column = z.number().int().positive();
export const ChecklistColumns = z.strictObject({
  item: column.describe('The item column, counted from 1 on the worksheet'),
  section: column.optional().describe('The section column, counted from 1 on the worksheet'),
  subsection: column.optional().describe('The subsection column, counted from 1 on the worksheet'),
}).describe('Use these worksheet columns instead of a model read');

type ColumnInput = z.infer<typeof ChecklistFileInput> & { columns: z.infer<typeof ChecklistColumns> };

/** #1739: Keep intervening blank worksheet cells when an omitted row is shown as written. */
function restoreColumns(values: string[], columns: number[]) {
  const cells: string[] = Array.from({ length: (columns.at(-1) ?? -1) + 1 }, () => '');
  for (const [index, column] of columns.entries()) cells[column] = values[index] ?? '';
  return cells;
}

export async function checklistMappedReading(store: Store, input: ColumnInput) {
  const loaded = await checklistWorksheet(store, input, true);
  if (!loaded.ok) return loaded;
  const table = loaded.value;
  const cols = table.cols ?? table.columns.map((_, at) => at);
  const index = (number?: number) => number === undefined ? null : number - 1;
  const { item, section, subsection } = input.columns;
  const mapping = { item: index(item), section: index(section), subsection: index(subsection) };
  if (Object.values(mapping).some((column) => column !== null && !cols.includes(column))) {
    return fail(rejected('A chosen column is missing from the worksheet'));
  }
  const source = {
    ...worksheetSource(table), mapping, rowNumbers: table.lines,
    columns: restoreColumns(table.columns, cols),
    rows: table.rows.map((row) => restoreColumns(row, cols)),
  };
  return ok({ reading: { source } });
}
