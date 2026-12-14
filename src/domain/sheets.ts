/**
 * Spreadsheets as the app sees them: each sheet a grid of text, cell A1 at [0][0]. LibreOffice turns any spreadsheet
 * (.xlsx, .xlsm, .xls, .xlsb, .ods) into one CSV per sheet, values as the file shows them; a .csv is read as it is.
 * Everything here is pure: which sheet and heading row an import uses, and the workbook an export is written as.
 */
import { excelEscapedCharacters } from './cellText';
import { codePointLabel, visibleControls } from './xmlCharacters';
import { escapeXmlTextAndQuotes as esc } from './xmlEscape';
import { CsvCells } from './csvCells';
import { findHeaderRow, suggestMapping } from './importExport';
import type { SheetPreview } from '../ports';
import { errorText, fail, invalid, notFound, ok, type Result } from './result';
import { decodeText, encodingOf } from './textEncoding';

export interface Sheet { name: string; grid: string[][] }

/** a real date cell as LibreOffice's plain reading gives it: YYYY-MM-DD, with its time if it has one */
const PLAIN_DATE = /^\d{4}-\d{2}-\d{2}( \d.*)?$/;

/**
 * A workbook's cells as the file shows them ("1,234.50", "15%", "007"), except a real date cell, which stays in the
 * plain reading's YYYY-MM-DD: the import settles a date from that, never from a display format that may be day or month
 * first. `plain` and `shown` are the same workbook read both ways, so their sheets and cells line up.
 */
export function cellsAsShown(plain: Sheet[], shown: Sheet[]): Sheet[] {
  return plain.map((sheet, index) => {
    const display = shown[index];
    const grid = display && sameSheetName(display.name, sheet.name) ? display.grid : undefined;
    return {
      name: sheet.name,
      grid: sheet.grid.map((row, r) => row.map((cell, c) => {
        const seen = grid?.[r]?.[c];
        return seen === undefined || PLAIN_DATE.test(cell) ? cell : seen;
      })),
    };
  });
}

type CsvParseOptions = { preserveLineBreaks?: boolean };

function collectCsvRows(bare?: (field: string) => string, options?: CsvParseOptions) {
  // LibreOffice quotes text cells, so `bare` rewrites only unquoted values such as numbers and dates.
  const rows: string[][] = [];
  let row: string[] = [];
  const cells = new CsvCells(
    (cell, quoted) => row.push(bare && !quoted ? bare(cell) : cell),
    () => {
      rows.push(row);
      row = [];
    },
    options?.preserveLineBreaks,
  );
  return { cells, rows };
}

/** CSV as written by Excel and LibreOffice, with quoted fields and doubled quotes. */
export function parseCsv(text: string, bare?: (field: string) => string, options?: CsvParseOptions): string[][] {
  const { cells, rows } = collectCsvRows(bare, options);
  cells.push(text);
  cells.end();
  return rows;
}

/** Yield between text slices without resetting the CSV splitter (#444). */
export async function parseCsvPaced(
  text: string, sliceSize: number, pause: () => Promise<void>, bare?: (field: string) => string,
  options?: CsvParseOptions,
): Promise<string[][]> {
  const { cells, rows } = collectCsvRows(bare, options);
  for (let offset = 0; offset < text.length; offset += sliceSize) {
    if (offset > 0) await pause();
    cells.push(text.slice(offset, offset + sliceSize));
  }
  cells.end();
  return rows;
}

/** a sheet's used rows, and the sheet row number of the first of them (rows above are blank) */
function used(grid: string[][], hasValue: (value: string) => boolean) {
  let a = 0, b = grid.length;
  while (a < b && grid[a].every((x) => !x.trim())) a++;
  while (b > a && !grid[b - 1].some(hasValue)) b--;
  return a < b ? { table: grid.slice(a, b), first: a + 1 } : null;
}

/** What the layout model is shown of a sheet: every row, column and cell as the file holds it, from its first row. */
const sheetPreview = (name: string, grid: { table: string[][]; first: number }): SheetPreview =>
  ({ name, first: grid.first, rows: grid.table });

/** Source column positions before dropping columns with neither a heading nor a value. */
export type ReadTable = {
  columns: string[]; cols: number[]; rows: string[][]; lines: number[];
  sheets: string[]; sheet: string; headerRow: number; lastRow: number; previews: SheetPreview[];
};
export type SheetReadOptions = { sheet?: string; headerRow?: number; preserveWhitespace?: boolean };
/**
 * One step of an edit to a spreadsheet, in order. Rows and columns count from 0 on the sheet. `rows` inserts `count`
 * empty rows below `after`, each formatted like it; `cell` sets one cell, a number as a number and anything else as text.
 */
/** `date`: the value is a date, YYYY-MM-DD; a writer that can goes on to write it as a date in the column's own date format, else as that text */
export type SheetEdit = { kind: 'rows'; after: number; count: number } | { kind: 'cell'; row: number; col: number; value: string | number; date?: true };

/** Use when a caller only needs to know whether a table exists. */
export function tableFrom(all: Sheet[], opts?: SheetReadOptions): ReadTable | null {
  const result = readSheetTable(all, opts);
  return result.ok ? result.value : null;
}

/**
 * The table an import reads from a file's sheets. Which sheet: the one asked for; otherwise the first that has a question
 * heading; otherwise the first with anything in it. Which row holds the headings: the one asked for, otherwise found
 * (findHeaderRow). Rows above it are titles and padding; columns with neither a heading nor a value are left out. Blank
 * rows are dropped, and each kept row remembers its row number in the sheet, so an error can point at it.
 */
export function readSheetTable(all: Sheet[], opts?: SheetReadOptions): Result<ReadTable> {
  const requested = opts?.sheet;
  const selected = requested === undefined ? undefined : findSheet(all, requested, ({ name }) => name);
  if (requested !== undefined && selected === undefined) return fail(notFound('The requested sheet does not exist.'));
  const hasValue = (value: string) => opts?.preserveWhitespace ? value !== '' : value.trim() !== '';
  const grids = new Map(all.map((sheet) => [sheet.name, used(sheet.grid, hasValue)] as const));
  const sheets = all.map(({ name }) => name).filter((name) => grids.get(name));
  const sheet = selected?.name ?? sheets.find((name) => {
    const { table } = grids.get(name)!;
    return suggestMapping(table[findHeaderRow(table)]).text != null;
  }) ?? sheets[0];
  const grid = grids.get(sheet);
  if (!grid) return fail(invalid('The file has no rows'));
  const { table, first } = grid;
  const width = Math.max(...table.map((row) => row.length));
  const square = table.map((row) => [...row, ...Array(width - row.length).fill('')]);
  const h = opts?.headerRow != null ? Math.max(0, Math.min(square.length - 1, Math.round(opts.headerRow) - first)) : findHeaderRow(square);
  const header = square[h];
  // #2260: A row can contain just a question made of spaces.
  const kept = square.slice(h + 1).map((r, i) => ({ r, line: first + h + 1 + i }))
    .filter(({ r }) => r.some(hasValue));
  const keep = header.map((label, column) => !!label.trim() || kept.some(({ r }) => hasValue(r[column])));
  const cut = (r: string[]) => r.filter((_, ci) => keep[ci]);
  return ok({
    columns: cut(header), cols: header.map((_, ci) => ci).filter((ci) => keep[ci]), rows: kept.map((x) => cut(x.r)), lines: kept.map((x) => x.line), sheets, sheet, headerRow: first + h, lastRow: first + table.length - 1,
    previews: sheets.map((name) => sheetPreview(name, grids.get(name)!)),
  });
}

/** column letters for a 0-based index: 0 → A, 26 → AA */
export const colName = (i: number): string => (i < 26 ? String.fromCharCode(65 + i) : colName(Math.floor(i / 26) - 1) + String.fromCharCode(65 + (i % 26)));

/** A workbook tab uses its written name, ignoring case only (#1889). */
export const sameSheetName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export function findSheet<T>(all: readonly T[], name: string, nameOf: (item: T) => string): T | undefined {
  return all.find((item) => nameOf(item) === name) ?? all.find((item) => sameSheetName(nameOf(item), name));
}

const unquoteSheet = (name: string) => name.replace(/^'(.*)'$/, (_, sheet: string) => sheet.replaceAll("''", "'"));

const UNQUOTED_CELL = /^(?:(.+)!)?\$?([A-Za-z]{1,3})\$?(\d+)$/;
const QUOTED_CELL = /^('(?:[^']|'')*')!\$?([A-Za-z]{1,3})\$?(\d+)$/;

type SheetCellPlace = { sheet?: string; row: number; column: number; cell: string };

/** A citation's note starts after its first place, outside an Excel-quoted tab name (#1889). */
export function firstCitationPlace(loc: string): string {
  const quotedTab = /^'(?:[^']|'')*'/.exec(loc);
  const note = loc.indexOf(' · ', quotedTab?.[0].length ?? 0);
  return note === -1 ? loc : loc.slice(0, note);
}

/** Trim citation padding, not spaces inside a quoted tab name (#1889). */
const sheetCitationPlace = (loc: string): string => firstCitationPlace(loc.trim()).trim();

/** The written worksheet (if present) and the coordinates for the cell before any citation note. */
export function citedCellPlace(loc: string): SheetCellPlace | null {
  return cellAtPlace(sheetCitationPlace(loc));
}

function cellAtPlace(place: string): SheetCellPlace | null {
  const match = (place.startsWith("'") ? QUOTED_CELL : UNQUOTED_CELL).exec(place);
  if (!match) return null;
  const [, sheet, letters, number] = match;
  const columnName = letters.toUpperCase();
  const column = [...columnName].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
  return { sheet: sheet === undefined ? undefined : unquoteSheet(sheet), row: +number - 1, column,
    cell: columnName + number };
}

/** Cell evidence must name a worksheet, even though a preview can open an unqualified address. */
export function cellPlace(loc: string): { sheet: string; row: number; column: number } | null {
  const place = citedCellPlace(loc);
  return place?.sheet === undefined ? null : { sheet: place.sheet, row: place.row, column: place.column };
}

/** The text of the one cell a citation names; null when the sheet or cell is missing. */
export function cellText(all: Sheet[], loc: string): string | null {
  const place = cellPlace(loc);
  if (!place) return null;
  const sheet = findSheet(all, place.sheet, (item) => item.name);
  return sheet?.grid[place.row]?.[place.column] ?? null;
}

type SheetPart = { cols: string[]; rows: { r: number; cells: string[] }[]; cell?: string };

function sheetPreviewPlace(all: Sheet[], place: string): { sheet: Sheet | undefined; at: SheetCellPlace | null } {
  const at = cellAtPlace(place);
  if (at?.sheet !== undefined) return { sheet: findSheet(all, at.sheet, (item) => item.name), at };
  // A known tab wins over an unqualified cell-shaped place such as Q1 (#1889).
  const named = place ? findSheet(all, unquoteSheet(place), (item) => item.name) : undefined;
  if (named) return { sheet: named, at: null };
  return { sheet: at || !place ? all[0] : undefined, at };
}

/** Show the cited row with eight on either side, or the top of the sheet. */
export function sheetPart(all: Sheet[], loc: string): SheetPart | null {
  const { sheet, at } = sheetPreviewPlace(all, sheetCitationPlace(loc));
  if (!sheet) return null;
  const { grid } = sheet;
  const wide = 12;
  let lastCol = at?.column ?? 0;
  for (const row of grid) lastCol = Math.max(lastCol, row.length - 1);
  const c0 = at && at.column >= wide ? at.column - wide + 4 : 0;
  const c1 = Math.min(lastCol, c0 + wide - 1);
  const r0 = at ? Math.max(0, at.row - 8) : 0;
  const r1 = at ? at.row + 8 : Math.min(grid.length - 1, 39);
  const cols: string[] = [];
  for (let c = c0; c <= c1; c++) cols.push(colName(c));
  const rows: SheetPart['rows'] = [];
  for (let r = r0; r <= r1; r++) rows.push({ r: r + 1, cells: cols.map((_, i) => grid[r]?.[c0 + i] ?? '') });
  return { cols, rows, ...(at && { cell: at.cell }) };
}

// characters a spreadsheet file can't hold
const clean = (v: string) => v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, ' ');

/**
 * A spreadsheet LibreOffice turns into .xlsx (OpenDocument's one-file form). On every sheet: the first row in bold, every
 * cell wrapped and aligned to the top, each column as wide as its text needs (between 0.6 and 4.5 inches). Numbers stay numbers; line breaks in a text stay line breaks. An export is one sheet.
 */
export const exportDocument = (sheetName: string, rows: (string | number)[][]): string => spreadsheetDocument([{ name: sheetName, rows }]);

export const exportSheetName = (name: string): string => clean(name).slice(0, 31).replace(/[\\/?*[\]:]/g, ' ');

export function spreadsheetDocument(sheets: { name: string; rows: (string | number)[][] }[]): string {
  const name = (n: string) => esc(exportSheetName(n));
  const cell = (v: string | number | undefined, style: string) => typeof v === 'number'
    ? `<table:table-cell table:style-name="${style}" office:value-type="float" office:value="${v}"><text:p>${v}</text:p></table:table-cell>`
    // one paragraph per line, whichever way the line breaks are stored: a CR left inside a paragraph reads back as a second break
    : `<table:table-cell table:style-name="${style}" office:value-type="string">${clean(String(v ?? '')).split(/\r\n|\r|\n/).map((l) => `<text:p>${esc(l)}</text:p>`).join('')}</table:table-cell>`;
  // about 0.075 inch per character of a column's longest line, judged on its first 200 rows
  const widths = sheets.map(({ rows }) => Array.from({ length: Math.max(1, ...rows.map((r) => r.length)) }, (_, c) => { const longest = Math.max(4, ...rows.slice(0, 200).map((r) => Math.max(...String(r[c] ?? '').split('\n').map((l) => l.length)))); return Math.min(4.5, Math.max(0.6, longest * 0.075)); }));
  return `<?xml version="1.0" encoding="UTF-8"?>
<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.spreadsheet">
<office:automatic-styles>
${widths.map((ws, t) => ws.map((w, c) => `<style:style style:name="w${t}_${c}" style:family="table-column"><style:table-column-properties style:column-width="${w.toFixed(2)}in"/></style:style>`).join('\n')).join('\n')}
<style:style style:name="h" style:family="table-cell"><style:table-cell-properties fo:wrap-option="wrap" style:vertical-align="top"/><style:text-properties fo:font-weight="bold"/></style:style>
<style:style style:name="c" style:family="table-cell"><style:table-cell-properties fo:wrap-option="wrap" style:vertical-align="top"/></style:style>
</office:automatic-styles>
<office:body><office:spreadsheet>
${sheets.map((sh, t) => `<table:table table:name="${name(sh.name)}">${widths[t].map((_, c) => `<table:table-column table:style-name="w${t}_${c}"/>`).join('')}
${sh.rows.map((r, i) => `<table:table-row>${widths[t].map((_, c) => cell(r[c], i === 0 ? 'h' : 'c')).join('')}</table:table-row>`).join('\n')}
</table:table>`).join('\n')}
</office:spreadsheet></office:body></office:document>
`;
}

/** `all` as it reads once `steps` are made in `sheet` (a copy; null when there is no such sheet) */
export function withSteps(all: Sheet[], sheet: string, steps: SheetEdit[]): Sheet[] | null {
  const want = all.map((s) => ({ name: s.name, grid: s.grid.map((r) => [...r]) }));
  const target = findSheet(want, sheet, (entry) => entry.name);
  if (!target) return null;
  for (const step of steps) {
    if (step.kind === 'rows') {
      target.grid.splice(step.after + 1, 0, ...Array.from({ length: step.count }, () => [] as string[]));
    } else {
      while (target.grid.length <= step.row) target.grid.push([]);
      const row = target.grid[step.row];
      while (row.length <= step.col) row.push('');
      row[step.col] = String(step.value);
    }
  }
  return want;
}

/**
 * The read-back check of a written log: `after`, read from the new file, must be `before` with `steps` made and
 * nothing else changed, on every sheet. Returns what differs, or null. Blank cells and rows at the edges don't count,
 * since a file may keep or drop them.
 */
export function writtenAsMeant(before: Sheet[], after: Sheet[], sheet: string, steps: SheetEdit[]): string | null {
  const want = withSteps(before, sheet, steps);
  if (!want) return `there is no sheet named ${sheet}`;
  if (after.map((entry) => entry.name).join('\n') !== want.map((entry) => entry.name).join('\n')) {
    return 'the sheets are not the same';
  }
  for (const [index, expected] of want.entries()) {
    const mismatch = compareWrittenGrid(expected.name, after[index].grid, expected.grid);
    if (mismatch) return mismatch;
  }
  return null;
}

function trimGridEdges(grid: string[][]): string[][] {
  const rows = grid.map((row) => {
    const cells = [...row];
    while (cells.length && !cells[cells.length - 1]) cells.pop();
    return cells;
  });
  while (rows.length && !rows[rows.length - 1].length) rows.pop();
  return rows;
}

function compareWrittenGrid(sheet: string, readGrid: string[][], expectedGrid: string[][]): string | null {
  const read = trimGridEdges(readGrid);
  const expected = trimGridEdges(expectedGrid);
  for (let row = 0; row < Math.max(read.length, expected.length); row++) {
    const readRow = read[row] ?? [];
    const expectedRow = expected[row] ?? [];
    for (let col = 0; col < Math.max(readRow.length, expectedRow.length); col++) {
      const found = readRow[col] ?? '';
      const value = expectedRow[col] ?? '';
      if (found !== value) return wrongCell(sheet, row, col, found, value);
    }
  }
  return null;
}

/** A legacy-format loss names the cell and the character that failed read-back (#1151). */
function wrongCell(sheet: string, row: number, col: number, found: string, value: string): string {
  const where = `${visibleControls(sheet)}!${colName(col)}${row + 1}`;
  const counts = new Map<string, number>();
  for (const character of excelEscapedCharacters(found)) counts.set(character, (counts.get(character) ?? 0) + 1);
  const lost = new Set<string>();
  for (const character of excelEscapedCharacters(value)) {
    const remaining = counts.get(character) ?? 0;
    if (remaining > 0) counts.set(character, remaining - 1);
    else lost.add(codePointLabel(character));
  }
  const detail = lost.size ? ` did not preserve ${[...lost].join(', ')} and` : '';
  return `${where}${detail} reads "${visibleControls(found)}", not "${visibleControls(value)}"`;
}

/** a path or file name as Windows compares it: case and slash direction don't matter, nor a separator at the end */
export const windowsPath = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLocaleLowerCase('en-US');

/** the characters Windows-1252 puts at 0x80–0x9F; the rest of its range is the same as Unicode */
const CP1252 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008DŽ\u008F\u0090‘’“”•–—˜™š›œ\u009DžŸ';

/** `text` as UTF-16 code units, two bytes each, big- or little-endian */
function utf16Bytes(text: string, bigEndian: boolean): number[] {
  return [...Array(text.length).keys()].flatMap((i) => {
    const code = text.charCodeAt(i);
    return bigEndian ? [code >> 8, code & 255] : [code & 255, code >> 8];
  });
}

/** `text` in the encoding `like` is in, byte-order mark included; throws when a character has no place in it */
export function encodeLike(text: string, like: Uint8Array): Uint8Array {
  switch (encodingOf(like)) {
    case 'utf-8-bom': return new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]);
    case 'utf-8': return new TextEncoder().encode(text);
    case 'utf-16le-bom': return new Uint8Array([0xff, 0xfe, ...utf16Bytes(text, false)]);
    case 'utf-16be-bom': return new Uint8Array([0xfe, 0xff, ...utf16Bytes(text, true)]);
    default: return new Uint8Array(cp1252(text));
  }
}

/** `text` as Windows-1252 bytes */
function cp1252(text: string): number[] {
  return [...text].map((ch) => {
    const code = ch.codePointAt(0)!;
    const high = CP1252.indexOf(ch);
    if (high >= 0) return 0x80 + high;
    if (code < 0x80 || (code >= 0xa0 && code <= 0xff)) return code;
    throw new Error(`“${ch}” can’t be written in this CSV log’s encoding (Windows-1252)`);
  });
}

const ZIP_HEADER = [0x50, 0x4b, 0x03, 0x04];
const COMPOUND_HEADER = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

export const hasZipHeader = (bytes: Uint8Array): boolean =>
  ZIP_HEADER.every((byte, index) => bytes[index] === byte);

export const hasCompoundHeader = (bytes: Uint8Array): boolean =>
  COMPOUND_HEADER.every((byte, index) => bytes[index] === byte);

/** A workbook is a ZIP or a compound file, whatever it is called. */
export const isWorkbook = (bytes: Uint8Array): boolean => hasZipHeader(bytes) || hasCompoundHeader(bytes);

export const CSV_SHEET = 'Sheet1';
const spreadsheetFormats = {
  xlsx: { workbook: true, writable: true },
  xlsm: { workbook: true, writable: true },
  xls: { workbook: true, writable: true },
  ods: { workbook: true, writable: true },
  csv: { workbook: false, writable: true },
  xlsb: { workbook: true, writable: false },
} as const;

function sheetFormat(name: string) {
  const extension = name.match(/\.([^./\\]+)$/)?.[1].toLowerCase();
  if (!extension || !Object.hasOwn(spreadsheetFormats, extension)) return undefined;
  return spreadsheetFormats[extension as keyof typeof spreadsheetFormats];
}

export const isSheetName = (name: string): boolean => sheetFormat(name) !== undefined;
/** A .csv is plain text with one sheet, named `CSV_SHEET`. */
export const isCsvName = (name: string): boolean => sheetFormat(name)?.workbook === false;
export const isWorkbookName = (name: string): boolean => sheetFormat(name)?.workbook === true;
export const isWritableLogName = (name: string): boolean => sheetFormat(name)?.writable === true;
export const writableLogFormats = Object.entries(spreadsheetFormats)
  .filter(([, format]) => format.writable).map(([extension]) => `.${extension}`);

/** A .csv read as text: raw strings, no number or date guessing. One sheet. */
export function readCsv(bytes: Uint8Array, opts?: SheetReadOptions) {
  if (isWorkbook(bytes)) {
    const message = 'That file is a workbook saved with a .csv name. Rename it to .xlsx and try again';
    return fail({ kind: 'invalid' as const, message });
  }
  let text: string;
  try {
    text = decodeText(bytes);
  } catch (e) {
    return fail({ kind: 'invalid' as const, message: errorText(e) });
  }
  return readSheetTable([{ name: CSV_SHEET, grid: parseCsv(text) }], opts);
}
