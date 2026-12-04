/**
 * Reading a list in with the model, every line accounted for, with accuracy over cost. The standard model reads the
 * whole list in one call; when its reading leaves lines unplaced (not named, or a table row whose named cell is blank),
 * the thorough model reads the whole list once more and fills those lines. What is still unplaced is left out,
 * where a person sees it and can bring it in (domain/listRead). A list the service refuses as too long, or answers
 * with a reply cut off, is read in halves by the backend (backend/listReadAi.ts). The calls are retried as every AI
 * call is (backend/retry.ts).
 */
import { decodeText } from '../domain/textEncoding';
import type { AiService } from '../ports';
import {
  cellText, fillUnplaced, unplaced, textLines, tableLines, tableRowsAsWritten, tieOut, readingOf, type ListReading,
  type TiedOut,
} from '../domain/listRead';
import { prepareChecklist, suggestChecklistColumns, type ChecklistMapping } from '../domain/checklistImport';
import { keptImport, keepImport } from './keptImports';
import { readImportBytes, type ImportTable } from './transfer';
import type { Store } from './store';
import { settled } from './settled';
import { importSourceName, openImportFile, type ImportSource } from './importFile';
import { ok, fail, type Result } from '../domain/result';

/** The sheet picker is offered only for a workbook with more than one sheet (#1410). */
export const offersSheetPicker = <T extends { sheets: string[] }>(table: T | null | undefined): table is T =>
  !!table && table.sheets.length > 1;

/** `cellRows`: the numbers of the lines built from cells, the only lines read as cell rows (domain/listRead) */
export async function readList(
  ai: AiService, lines: string[], cellRows: ReadonlySet<number> = new Set(),
): Promise<Result<ListReading>> {
  if (!ai.readList) return fail({ kind: 'rejected', message: 'The backend does not offer this' });
  const first = await settled(() => ai.readList!({ lines }));
  // the first reading failing fails the read: the person sees why, with Retry, and the text stays as it is
  if (!first.ok) return first;
  const reading = readingOf(first.value, cellRows);
  if (!unplaced(lines, reading).length) return ok(reading);
  const again = await settled(() => ai.readList!({ lines, thorough: true }));
  if (!again.ok) return again;
  return ok(fillUnplaced(lines, reading, readingOf(again.value, cellRows)));
}

export function readChecklistSource(store: Store, lines: string[], cellRows: ReadonlySet<number>) {
  return settled(() => readList(store.services.ai, lines, cellRows));
}

/** The files a list can be brought in from: documents and plain text. */
const FILE_EXTENSIONS = ['.docx', '.docm', '.doc', '.odt', '.rtf', '.txt', '.text', '.md'];
export const LIST_ACCEPT = FILE_EXTENSIONS.join(',');
const PLAIN = /\.(txt|text|md)$/;

/**
 * A pasted line's cells when a tab splits it: one per tab and one more, each with its own spaces, empty cells at its
 * edges included, so a column keeps the number it has in the spreadsheet. A line with no tab, or with only blank cells,
 * is text (#1227).
 */
function pastedCells(line: string): string[] | null {
  const cells = line.split('\t');
  return cells.length > 1 && cells.some((cell) => cell.trim()) ? cells : null;
}

/**
 * Pasted text as lines. Text copied from a spreadsheet comes with its cells split by tabs: those are written " | ", as
 * a table's rows are given to the model, so a paste from Excel reads as the table it is. A line with no tab stays as
 * written.
 */
export const pastedLines = (text: string): string[] =>
  textLines(text).map((line) => pastedCells(line)?.map(cellText).join(' | ') ?? line);

/** the numbers (from 1) of the pasted lines built from cells */
const pastedCellRows = (text: string): number[] =>
  textLines(text).flatMap((line, i) => (pastedCells(line) ? [i + 1] : []));

/** The lines of a chosen document or text file, for the model. */
export async function loadChecklistSource(store: Store, file: ImportSource): Promise<Result<ChecklistText>> {
  const name = importSourceName(file).toLowerCase();
  if (!FILE_EXTENSIONS.some((extension) => name.endsWith(extension))) {
    const message = 'Choose a Word document, OpenDocument text document, RTF, or text file';
    return fail({ kind: 'invalid', message });
  }
  const opened = await openImportFile(store, file, 'The file could not be opened');
  if (!opened.ok) return opened;
  const read = await checklistText(store, opened.value);
  if (!read.ok) return read;
  const raw = read.value.replace(/^\uFEFF/, '');
  const lines = textLines(raw);
  return lines.some((line) => line.trim())
    ? ok({ name: opened.value.name, lines, raw })
    : fail({ kind: 'invalid', message: 'The file has no text' });
}

async function checklistText(store: Store, file: { name: string; bytes: Uint8Array }): Promise<Result<string>> {
  // by byte-order mark, else UTF-8, else Windows-1252, as a CSV is read (#382)
  if (PLAIN.test(file.name.toLowerCase())) {
    try { return ok(decodeText(file.bytes)); }
    catch (error) { return fail({ kind: 'invalid', message: (error as Error).message }); }
  }
  const sheets = store.services.sheets;
  if (!sheets.text) return fail({ kind: 'invalid', message: 'Only text files can be read here' });
  return settled(() => sheets.text!(file.bytes, file.name));
}

export async function readListFile(store: Store, file: ImportSource): Promise<Result<{ lines: string[] }>> {
  const read = await loadChecklistSource(store, file);
  return read.ok ? ok({ lines: read.value.lines }) : read;
}

/**
 * `written`: a paste as pasted, line for line with `lines` (which the model reads), for a line brought in (#1061).
 * `cellRows`: the numbers of the lines built from cells, the only lines read as cell rows (#1227).
 */
export interface ChecklistText {
  name: string;
  raw: string;
  lines: string[];
  written?: string[];
  cellRows?: number[];
}
interface MappedChecklistTable { table: ImportTable; mapping: ChecklistMapping }

function mappedTable(table: ImportTable): MappedChecklistTable {
  return { table, mapping: suggestChecklistColumns(table.columns) };
}

/** When reading with the model, keep rows above any heading so they can be tied out too. */
export async function readChecklistColumns(
  store: Store, table: ImportTable, options: { sheet?: string; headerRow?: number }, byColumns: boolean,
) {
  const layout = byColumns ? options : { ...options, headerRow: 1 };
  const read = await readImportBytes(store, table.name, table.bytes, layout);
  return read.ok ? ok(mappedTable(read.value)) : read;
}

/** A successfully replaced source starts without the previous table's heading draft (#380). */
export function clearChecklistHeading(key: string) {
  keepImport(key, { headingDraft: null });
}

export function checklistPaste(paste: string): ChecklistText | null {
  if (!paste.trim()) return null;
  return { name: '', raw: paste, lines: pastedLines(paste), written: textLines(paste),
    cellRows: pastedCellRows(paste) };
}

/** The lines in a paste box, as the paste step counts them: none while it holds only spaces */
export const pastedLineCount = (paste: string) => checklistPaste(paste)?.lines.length ?? 0;

// #1739: Review keeps compact reading positions while the worksheet displays physical row numbers.
export function checklistOmissions(tied: TiedOut | null, table: ImportTable | null) {
  return tied?.left.map((position, index) => ({
    position,
    line: (position === 1 ? table?.headerRow : table?.lines?.[position - 2]) ?? position,
    text: tied.leftText[index],
  })) ?? [];
}

export function checklistSourceLines(text: ChecklistText | null, table: ImportTable | null) {
  return text?.lines ?? (table ? tableLines(table.columns, table.rows) : null);
}

/** The lines as the source writes them, line for line with `checklistSourceLines`, for a line brought in (#1061) */
export function checklistWrittenLines(text: ChecklistText | null, table: ImportTable | null) {
  if (text) return text.written ?? text.lines;
  return table ? tableRowsAsWritten(table.columns, table.rows) : null;
}

/**
 * The numbers of the lines built from cells: a table of several columns has every row so, a table of one column none,
 * and a text its pasted lines that had tabs between cells (#1227).
 */
export function checklistCellRows(
  text: ChecklistText | null, table: Pick<ImportTable, 'rows' | 'columns'> | null,
): ReadonlySet<number> {
  if (text) return new Set(text.cellRows ?? []);
  const rows = table && table.columns.length > 1 ? table.rows.length + 1 : 0;
  return new Set(Array.from({ length: rows }, (_, k) => k + 1));
}

/** Later work (a file read, a model call, or leaving) takes the place of an earlier reply. */
export function checklistRequests() {
  let generation = 0;
  // worksheet reads still running: kept apart from the tokens, so a later request does not hide one (#821)
  const tableReads = new Set<number>();
  const newToken = () => ++generation;
  const isLatest = (token: number) => token === generation;
  const startTableRead = () => {
    const token = newToken();
    tableReads.add(token);
    return token;
  };
  // pending clears here only; whether the read is still the latest says whether its result is used
  const finishTableRead = (token: number) => {
    tableReads.delete(token);
    return isLatest(token);
  };
  const tableReadPending = () => tableReads.size > 0;
  // a read that never settles must not hold the review once the person has dropped it (Change, Back)
  const dropTableReads = () => tableReads.clear();
  return { newToken, isLatest, startTableRead, finishTableRead, tableReadPending, dropTableReads };
}

interface ChecklistTableReadEvents {
  started(): void;
  finished(read: Result<MappedChecklistTable>): void;
}

/** An older model reply cannot release the selected worksheet's read (#821). */
export async function rereadChecklistTable(
  store: Store, requests: ReturnType<typeof checklistRequests>, table: ImportTable,
  options: { sheet?: string; headerRow?: number }, byColumns: boolean, events: ChecklistTableReadEvents,
) {
  const token = requests.startTableRead();
  events.started();
  const read = await settled(() => readChecklistColumns(store, table, options, byColumns));
  if (requests.finishTableRead(token)) events.finished(read);
}

interface ReadSource {
  lines: string[] | null;
  byColumns: boolean;
  cellRows: ReadonlySet<number>;
}

interface KeptReading {
  reads?: ListReading | null;
  readFailed?: string;
}

interface ReadingEvents {
  started(): void;
  finished(reply: Result<ListReading>): void;
}

/** Resume an unfinished read, and ask again only when its source changes or the person chooses Retry. */
export function checklistReading(store: Store, requests: ReturnType<typeof checklistRequests>, kept?: KeptReading) {
  let source: ReadSource | undefined;
  const alreadyRead = !!kept?.reads || !!kept?.readFailed;
  const sameSource = (lines: string[] | null, byColumns: boolean) =>
    source?.lines === lines && source.byColumns === byColumns;

  async function read(events: ReadingEvents) {
    const current = source;
    if (!current?.lines || current.byColumns || requests.tableReadPending()) return;
    const ticket = requests.newToken();
    events.started();
    const { lines, cellRows } = current;
    const reply = await readChecklistSource(store, lines, cellRows);
    if (source !== current || !requests.isLatest(ticket)) return;
    events.finished(reply);
    return reply;
  }

  async function sourceChanged(
    lines: string[] | null, byColumns: boolean, events: ReadingEvents, cellRows: ReadonlySet<number> = new Set(),
  ) {
    if (sameSource(lines, byColumns)) return;
    const first = !source;
    source = { lines, byColumns, cellRows };
    if (first && alreadyRead) return;
    return read(events);
  }

  function retry(
    lines: string[] | null, byColumns: boolean, events: ReadingEvents, cellRows: ReadonlySet<number> = new Set(),
  ) {
    if (!sameSource(lines, byColumns)) source = { lines, byColumns, cellRows };
    return read(events);
  }

  return { sourceChanged, retry };
}

export function tieChecklistLines(
  lines: string[] | null, reading: ListReading | null, bringIn?: Set<number>, written?: string[] | null,
) {
  return lines && reading ? tieOut(lines, reading, bringIn, written ?? lines) : null;
}

export function checklistItemsAsRead(
  byColumns: boolean, table: Pick<ImportTable, 'rows'> | null, mapping: ChecklistMapping, tied: TiedOut | null,
) {
  if (byColumns) {
    if (!table) return null;
    const result = prepareChecklist(table.rows, mapping);
    return { ...result, count: result.items.length };
  }
  if (!tied) return null;
  return { items: tied.items.map(({ lines: _, ...item }) => item), skipped: 0, count: tied.count.items };
}

/** A source's reading tied to its lines, as it writes them, and the items it makes (#1061). */
export function checklistAsWritten(source: {
  text: ChecklistText | null; table: ImportTable | null; lines: string[] | null; reads: ListReading | null;
  bringIn: Set<number>; mapping: ChecklistMapping; byColumns: boolean;
}) {
  const written = checklistWrittenLines(source.text, source.table);
  const tied = tieChecklistLines(source.lines, source.reads, source.bringIn, written);
  return { tied, prepared: checklistItemsAsRead(source.byColumns, source.table, source.mapping, tied) };
}

export function checklistReadCounts(table: ImportTable | null, lines: string[] | null, paste: ChecklistText | null) {
  return { rows: table?.rows.length ?? 0, lines: lines?.length ?? 0, pasted: paste?.lines.length ?? 0 };
}

export type Heading = Pick<ImportTable, 'sheet' | 'headerRow' | 'lastRow'>;
export type ReadRow = (row: number, accept: (heading: Heading) => void) => Promise<void>;
// The numeric forms a native number input accepts, including integral decimals and exponents.
const NUMBER_TEXT = /^-?(?:(\d+)(?:\.(\d+))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

/** The heading row a number input's text names, or null when it is not a whole row on the sheet. */
export function headingRow(text: string, lastRow: number): number | null {
  const number = NUMBER_TEXT.exec(text);
  if (!number) return null;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value > lastRow) return null;
  // A decimal near an integer can round to that integer as a Number. Check the original digits.
  const [, whole = '', fraction, fractionOnly = '', exponent = '0'] = number;
  const afterDot = fraction ?? fractionOnly;
  const decimalPlaces = afterDot.length - Number(exponent);
  return decimalPlaces > 0 && /[1-9]/.test((whole + afterDot).slice(-decimalPlaces)) ? null : value;
}

type HeadingDraft = Pick<Heading, 'sheet' | 'headerRow'> & { text: string };

export function keptHeadingDraft(key: string, { sheet, headerRow }: Heading) {
  const draft = keptImport(key)?.headingDraft as Partial<HeadingDraft> | null | undefined;
  return draft?.sheet === sheet && draft.headerRow === headerRow && typeof draft.text === 'string'
    ? draft.text : String(headerRow);
}

export function keepHeadingDraft(key: string, { sheet, headerRow }: Heading, text: string) {
  const headingDraft: HeadingDraft | null = text === String(headerRow) ? null : { sheet, headerRow, text };
  keepImport(key, { headingDraft });
}

/** A typed heading follows the accepted preview; bounds come from its sheet only (#380). */
export class HeadingRowDraft {
  private text: string;
  private sheet: string;
  private queuedSheet?: string;
  private pending?: { sheet: string; row: number };

  constructor(private key: string, private table: Heading, private changed: () => void) {
    this.sheet = table.sheet;
    this.text = keptHeadingDraft(key, table);
  }

  get view() {
    const { headerRow, lastRow } = this.table;
    const max = this.sheet === this.table.sheet ? lastRow : undefined;
    const row = headingRow(this.text, max ?? Number.POSITIVE_INFINITY);
    const unused = !this.pending && max !== undefined && row !== headerRow;
    const reason = row === null ? 'range' : unused ? 'preview' : undefined;
    return { text: this.text, max, headerRow, reason };
  }

  dispose() {
    this.pending = undefined;
    this.queuedSheet = undefined;
  }

  async pick(text: string, read: ReadRow) {
    this.text = text;
    keepHeadingDraft(this.key, this.table, text);
    if (this.sheet !== this.table.sheet) {
      this.queuedSheet = this.sheet;
      this.changed();
      return;
    }
    const row = headingRow(text, this.table.lastRow);
    if (row === null || row === (this.pending?.row ?? this.table.headerRow)) {
      this.changed();
      return;
    }
    const request = { sheet: this.sheet, row };
    this.pending = request;
    this.changed();
    try {
      await read(row, (accepted) => {
        if (this.pending !== request) return;
        this.table = accepted;
        keepHeadingDraft(this.key, accepted, this.text);
      });
    } finally {
      if (this.pending === request) {
        this.pending = undefined;
        this.changed();
      }
    }
  }

  update(table: Heading, sheet: string, read: ReadRow, onEdit?: () => void) {
    const before = this.table;
    const previousSheet = this.sheet;
    this.sheet = sheet;
    this.table = table;
    if (this.pending?.sheet !== sheet) this.pending = undefined;
    if (this.queuedSheet !== sheet) this.queuedSheet = undefined;
    if (before.sheet !== table.sheet || before.headerRow !== table.headerRow) {
      if (this.queuedSheet === table.sheet) {
        this.queuedSheet = undefined;
        // The queued row is read now, which is an edit like its typing (in Q&A it drops a proposed layout).
        onEdit?.();
        void this.pick(this.text, read);
        return;
      }
      this.text = String(table.headerRow);
      keepHeadingDraft(this.key, table, this.text);
    } else if (previousSheet === sheet && before.lastRow === table.lastRow) {
      return;
    }
    this.changed();
  }
}
