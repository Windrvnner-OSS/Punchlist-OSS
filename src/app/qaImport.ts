import { prepareImport, type Mapping } from '../domain/importExport';
import type { ImportTable } from './transfer';

/** Prepare the worksheet with its exact source headings and column positions (#1739). */
export function prepareQaImport(table: ImportTable, mapping: Mapping) {
  return prepareImport(table.rows, mapping, table.lines, {
    headings: table.columns,
    columnPositions: table.cols,
  });
}
