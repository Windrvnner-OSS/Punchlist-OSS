/**
 * Where a file in the model service's store came from, so it can be uploaded again from there when the service no
 * longer holds it (#411). A record names a place and a recipe, never bytes: the bytes are read again when needed.
 * `file` is a copy kept only while one call runs (an issues-list preview).
 */
import type { SheetRange } from '../ports/sheetRead';
import type { PageRange } from './pdfSections';

export interface SourceRecord {
  from: { dealId: string } | { file: string; name: string };
  docId: string;
  /** a section of a PDF that is its own stored file */
  section?: PageRange;
  /** a workbook's text: the range read (none for a whole workbook) and the hash that text must still have */
  workbook?: { sheet?: string; rows?: SheetRange; columns?: SheetRange; textHash: string };
}

const sameSource = (a: SourceRecord, b: SourceRecord) => JSON.stringify(a) === JSON.stringify(b);

/** `records` with `added` on the end, unless it is there already */
export function withSource(records: readonly SourceRecord[], added: SourceRecord): SourceRecord[] {
  return records.some((record) => sameSource(record, added)) ? [...records] : [...records, added];
}
