import { z } from 'zod';
import { fail, ok, rejected, type Result } from '../../domain/result';
import { qaLogPlace } from '../../domain/qaLogPath';
import { sameSheetName } from '../../domain/sheets';
import { bareDateColumns, type Mapping } from '../../domain/importExport';
import { logTakenBy } from '../qaLog';
import { prepareQaImport } from '../qaImport';
import { settled } from '../settled';
import { proposeLayout, readImportFile, settleDateColumns, type ImportTable } from '../transfer';
import { intakeSource } from '../intakeFile';
import { importSourceName, type ImportSource } from '../importFile';
import type { Store } from '../store';
import { ImportPath, isPosition } from './importParts';

const column = z.number().int().nonnegative();
const QaColumnChoices = z.record(z.string(), column.nullable())
  .describe('Table column indexes by import field, counted from zero, or null to leave a field out');

export const QaPath = {
  path: ImportPath,
  sheet: z.string().optional().describe('The worksheet name, ignoring case'),
  headerRow: z.number().int().positive().optional().describe('The exact worksheet row that holds the headings'),
  mapping: QaColumnChoices.optional(),
};

type QaPath = { path: string; sheet?: string; headerRow?: number; mapping?: Record<string, number | null> };

export function mappedQaColumns(
  table: Pick<ImportTable, 'columns' | 'mapping'>, chosen: Record<string, number | null>,
): Result<Mapping> {
  const valid = Object.entries(chosen).every(([field, index]) =>
    Object.hasOwn(table.mapping, field) && (index === null || isPosition(index, table.columns.length)));
  if (!valid) return fail(rejected('A selected column is not in the table'));
  const mapping = { ...table.mapping, ...chosen };
  return mapping.text === null ? fail(rejected('Choose the question column')) : ok(mapping);
}

export function qaPathRefusal(store: Store, dealId: string, path: ImportSource) {
  // #1739: Staged files have a display name and cannot claim a persistent log path.
  if (typeof path !== 'string') return undefined;
  if (!qaLogPlace(path)) return 'Give the full path of the import file';
  return logTakenBy(store, dealId, path);
}

/**
 * What the model settles when the person chose nothing: where the table is, when no question column is recognised, and
 * which date a column headed only "Date" holds. Either failing fails the preview with the service's own error.
 */
async function withModelLayout(store: Store, table: ImportTable): Promise<Result<ImportTable>> {
  let read = table;
  if (read.mapping.text === null) {
    const proposal = await settled(() => proposeLayout(store, read));
    if (!proposal.ok) return proposal;
    read = proposal.value;
  }
  if (!bareDateColumns(read.columns).length) return ok(read);
  return settled(() => settleDateColumns(store, read));
}

/** The path preview returns the exact read used to prepare its rows and associate the log later. */
export async function readQaPath(store: Store, dealId: string, input: QaPath) {
  const file = intakeSource(input);
  const taken = qaPathRefusal(store, dealId, file);
  if (taken) return fail(rejected(taken));
  const { sheet, headerRow, path, mapping } = input;
  const read = await readImportFile(store, file, { sheet, headerRow });
  if (!read.ok) return read;
  let table = read.value;
  const otherSheet = sheet !== undefined && !sameSheetName(sheet, table.sheet);
  if (otherSheet || (headerRow !== undefined && table.headerRow !== headerRow)) {
    return fail(rejected('The selected worksheet or heading row is not in the file'));
  }
  if (mapping === undefined && sheet === undefined && headerRow === undefined && store.get().can.layout) {
    const proposal = await withModelLayout(store, table);
    if (!proposal.ok) return proposal;
    table = proposal.value;
  }
  const chosen = mappedQaColumns(table, mapping ?? {});
  if (!chosen.ok) return chosen;
  const prepared = prepareQaImport(table, chosen.value);
  const source = {
    path, sheet: table.sheet, headerRow: table.headerRow, mapping: chosen.value,
    columns: table.columns, cols: table.cols, rows: table.rows,
  };
  const { rows: preparedRows, unread, skipped, skippedRows, badDates, unknownValues } = prepared;
  return ok({
    source, preparedRows, unread, skipped, skippedRows, badDates, unknownValues,
    file: importSourceName(file), sheets: table.sheets, proposedByAi: table.proposedByAi ?? false,
  });
}
