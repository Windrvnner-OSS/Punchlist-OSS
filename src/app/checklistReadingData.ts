/** The accepted checklist source and the model's classifications, for replay without another read (#1657). */
import { z } from 'zod';
import { readingOf, textLines, type ListReading } from '../domain/listRead';
import {
  checklistCellRows, checklistPaste, checklistSourceLines, checklistWrittenLines, tieChecklistLines,
} from './listRead';

const positive = z.number().int().positive();
const text = z.string().describe('The original pasted or extracted text');
const worksheetSource = z.object({
  kind: z.literal('file').describe('Worksheet source'),
  file: z.string().describe('The file name'),
  columns: z.array(z.string()).describe('The worksheet column headers'),
  rows: z.array(z.array(z.string())).describe('The worksheet rows as written'),
});
const modelWorksheetSource = worksheetSource.extend({
  rowNumbers: z.array(positive).describe('The original worksheet row numbers, one for each row'),
  headerRow: positive.describe('The original worksheet row that holds the column headers'),
});
const source = z.union([
  z.object({ kind: z.literal('paste').describe('Pasted source'), text }),
  z.object({ kind: z.literal('file').describe('File source'), file: z.string().describe('The file name'), text }),
  modelWorksheetSource,
]).describe('The accepted checklist source');
const cells = z.object({
  item: positive.describe('The item column'),
  section: positive.optional().describe('The section column'),
  subsection: positive.optional().describe('The subsection column'),
  heading: positive.optional().describe('The heading column'),
  subheading: positive.optional().describe('The subheading column'),
}).describe('The one-based columns named by the model');

const ChecklistReadingData = z.object({
  source,
  reads: z.array(z.object({
    n: positive.describe('The one-based source line'),
    k: z.enum(['section', 'subsection', 'item', 'more', 'columns', 'left']).describe('The line classification'),
  })).describe('The model classifications by source line'),
  cells: cells.optional(),
}).superRefine(({ source, reads }, context) => {
  const length = sourceLength(source);
  const seen = new Set<number>();
  for (const { n } of reads) {
    if (n > length || seen.has(n)) {
      context.addIssue({ code: 'custom', message: 'A classification repeats or names a line outside the source' });
    }
    seen.add(n);
  }
  if (!worksheetRowsAgree(source)) {
    context.addIssue({ code: 'custom', message: 'The worksheet row numbers do not match its rows' });
  }
}).describe('The reading returned by ReadChecklistImport');

/** One row number for each row, each after the one before it and the first after the heading row (#1739). */
function worksheetRowsAgree(source: Source) {
  if (!('rows' in source)) return true;
  const { rowNumbers, rows, headerRow } = source;
  const ascending = rowNumbers.every((row, at) => row > (at ? rowNumbers[at - 1] : headerRow));
  return rowNumbers.length === rows.length && ascending;
}

const columnIndex = z.number().int().nonnegative().nullable();

export const ChecklistReviewReading = z.union([
  ChecklistReadingData,
  z.strictObject({
    source: worksheetSource.extend({
      rowNumbers: z.array(positive).optional().describe('The original worksheet row numbers'),
      template: z.literal(true).optional().describe('Read the exact checklist template without carrying headings down'),
      mapping: z.object({
        item: columnIndex.describe('The item column'),
        section: columnIndex.describe('The section column'),
        subsection: columnIndex.optional().describe('The subsection column'),
      }).describe('The chosen zero-based worksheet columns'),
    }).describe('The manually mapped worksheet'),
  }),
]).describe('A captured model reading or a manually mapped worksheet');

type ChecklistReadingData = z.infer<typeof ChecklistReadingData>;

type Source = ChecklistReadingData['source'];

function sourceLength(source: Source) {
  return 'rows' in source ? source.rows.length + 1 : textLines(source.text).length;
}

export function checklistReadingData(source: Source, reading: ListReading): ChecklistReadingData {
  const length = sourceLength(source);
  const reads = [...reading.reads].flatMap(([n, value]) => Number.isInteger(n) && n > 0 && n <= length
    ? [{ n, k: value.k }] : []);
  return { source, reads, ...(reading.cells ? { cells: reading.cells } : {}) };
}

function sourceProjection(source: Source) {
  if ('rows' in source) {
    return {
      lines: checklistSourceLines(null, source)!,
      written: checklistWrittenLines(null, source)!,
      cellRows: checklistCellRows(null, source),
    };
  }
  const paste = source.kind === 'paste' ? checklistPaste(source.text) : null;
  return {
    lines: paste?.lines ?? textLines(source.text),
    written: paste?.written,
    cellRows: checklistCellRows(paste, null),
  };
}

export function tieChecklistReading(data: ChecklistReadingData, bringIn?: Set<number>) {
  const { source, reads, cells } = data;
  const { lines, written, cellRows } = sourceProjection(source);
  return tieChecklistLines(lines, readingOf({ lines: reads, cells }, cellRows), bringIn, written)!;
}

/**
 * The line a person is shown for a position in a model read (#1739): a worksheet's own row number, where position 1 is
 * its heading row and the rest follow `rowNumbers`; a pasted or extracted text shows the position itself.
 */
export function shownChecklistLine(source: Source, position: number) {
  if (!('rows' in source)) return position;
  return position === 1 ? source.headerRow : source.rowNumbers[position - 2];
}

export const omittedChecklistLines = (tied: ReturnType<typeof tieChecklistReading>, source: Source) =>
  tied.left.map((position, index) => ({ line: shownChecklistLine(source, position), text: tied.leftText[index] }));
