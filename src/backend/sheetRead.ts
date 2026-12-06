import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fail, failedWith, invalid, ok, unavailable, type Result } from '../domain/result';
import { cellPlace, parseCsv, type Sheet } from '../domain/sheets';
import { decodeText } from '../domain/textEncoding';
import type { SheetCell, SheetPreviewOptions, SheetRange, SheetReadResult, SheetRectangle } from '../ports/sheetRead';
import { shortExt, type Converter } from './convert';
import { convertedOnce } from './convertedOnce';
import { sameSheetName, sheetNames } from './xlsxParts';
import { displayGridCells, joinDisplayText, readWorkbookSheet, type WorkbookSheet } from './xlsxPreview';
import { readZip } from './zipParts';

const CSV_SHEET = 'Sheet1';

export function readCsvSheet(bytes: Uint8Array): WorkbookSheet {
  const grid = parseCsv(decodeText(bytes), undefined, { preserveLineBreaks: true });
  return {
    layout: {
      sheetNames: [CSV_SHEET], sheet: CSV_SHEET, rowCount: grid.length,
      columnCount: grid.reduce((width, row) => Math.max(width, row.length), 0),
      styles: [{}], rowStyles: [], columnStyles: [],
      rowHeights: [], columnWidths: [], hiddenRows: [], hiddenColumns: [], merges: [],
    },
    cells: displayGridCells(grid).map((cell) => ({ ...cell, type: 'string', style: 0 })),
  };
}

function citationPlace(loc: string) {
  const address = loc.split(' · ')[0].trim();
  const separator = address.lastIndexOf('!');
  const qualifier = address.slice(0, separator).trim();
  const cell = cellPlace(separator < 0 ? `Sheet!${address}` : address);
  if (!cell) return null;
  const quoted = qualifier.startsWith("'") && qualifier.endsWith("'");
  const sheet = separator < 0 ? undefined : quoted ? cell.sheet.replaceAll("''", "'") : cell.sheet;
  return { sheet, row: cell.row + 1, column: cell.column + 1 };
}

function canonicalSheet(names: string[], name: string): string | undefined {
  return names.find((candidate) => candidate === name) ?? names.find((candidate) => sameSheetName(candidate, name));
}

function selectSheetName(names: string[], options: SheetPreviewOptions): Result<string> {
  const place = options.loc === undefined ? undefined : citationPlace(options.loc);
  if (place === null) return fail(invalid('The citation must name one spreadsheet cell.'));
  const requested = options.sheet ?? place?.sheet;
  const sheet = requested === undefined ? names[0] : canonicalSheet(names, requested);
  if (sheet === undefined) return fail(invalid('The requested sheet does not exist.'));
  if (place?.sheet !== undefined && canonicalSheet(names, place.sheet) !== sheet) {
    return fail(invalid('The citation must name a cell on the selected sheet.'));
  }
  return ok(sheet);
}

const contains = (range: SheetRange, coordinate: number) => range.first <= coordinate && coordinate <= range.last;
const intersects = (range: SheetRange, other: SheetRange) =>
  range.first <= other.last && other.first <= range.last;

function inRectangle(rectangle: SheetRectangle, row: number, column: number): boolean {
  return contains(rectangle.rows, row) && contains(rectangle.columns, column);
}

function validRange(range: SheetRange, extent: number): boolean {
  return Number.isInteger(range.first) && Number.isInteger(range.last)
    && range.first >= 1 && range.first <= range.last && range.last <= extent;
}

function defaultStyleAt(layout: WorkbookSheet['layout'], row: number, column: number): number {
  return layout.rowStyles.find((track) => contains(track, row))?.style
    ?? layout.columnStyles.find((track) => contains(track, column))?.style
    ?? 0;
}

function cellAt(layout: WorkbookSheet['layout'], row: number, column: number, found?: SheetCell): SheetCell {
  const hidden = layout.hiddenRows.some((range) => contains(range, row))
    || layout.hiddenColumns.some((range) => contains(range, column));
  const cell: SheetCell = found ?? {
    row, column, type: 'blank', text: '', style: defaultStyleAt(layout, row, column),
  };
  return hidden ? { ...cell, hidden: true } : cell;
}

function readCitation(data: WorkbookSheet, options: SheetPreviewOptions): Result<SheetCell | undefined> {
  if (options.loc === undefined) return ok(undefined);
  const place = citationPlace(options.loc);
  if (place === null) return fail(invalid('The citation must name one spreadsheet cell.'));
  const { sheet, sheetNames } = data.layout;
  if ([options.sheet, place.sheet].some((name) => name !== undefined && canonicalSheet(sheetNames, name) !== sheet)) {
    return fail(invalid('The citation must name a cell on the selected sheet.'));
  }
  const { row, column } = place;
  if (row < 1 || row > data.layout.rowCount || column < 1 || column > data.layout.columnCount) {
    return fail(invalid('The cited cell lies outside the sheet.'));
  }
  const found = data.cells.find((cell) => cell.row === row && cell.column === column);
  return ok(cellAt(data.layout, row, column, found));
}

function outsideMergeAnchors(data: WorkbookSheet, merges: SheetRectangle[], rectangle: SheetRectangle): SheetCell[] {
  const outside = merges.filter(({ rows, columns }) => !inRectangle(rectangle, rows.first, columns.first));
  if (outside.length === 0) return [];
  const coordinate = (row: number, column: number) => `${row}:${column}`;
  const anchors = new Map<string, SheetCell | undefined>();
  for (const { rows, columns } of outside) anchors.set(coordinate(rows.first, columns.first), undefined);
  for (const cell of data.cells) {
    const key = coordinate(cell.row, cell.column);
    if (anchors.has(key)) anchors.set(key, cell);
  }
  return outside.map(({ rows, columns }) => {
    const found = anchors.get(coordinate(rows.first, columns.first));
    return cellAt(data.layout, rows.first, columns.first, found);
  });
}

export function selectSheetRectangle(data: WorkbookSheet, options: SheetPreviewOptions): Result<SheetReadResult> {
  const { layout } = data;
  const { rowCount, columnCount } = layout;
  if (options.rows && !validRange(options.rows, rowCount)) return fail(invalid('Invalid sheet row range.'));
  if (options.columns && !validRange(options.columns, columnCount)) {
    return fail(invalid('Invalid sheet column range.'));
  }
  const cited = readCitation(data, options);
  if (!cited.ok) return cited;
  if (!rowCount || !columnCount) return ok({ ...layout, rectangle: null, cells: [], mergeAnchors: [] });
  const rectangle = {
    rows: options.rows ?? { first: 1, last: rowCount },
    columns: options.columns ?? { first: 1, last: columnCount },
  };
  const cells = data.cells.filter(({ row, column }) => inRectangle(rectangle, row, column));
  const merges = layout.merges.filter(({ rows, columns }) =>
    intersects(rows, rectangle.rows) && intersects(columns, rectangle.columns));
  const mergeAnchors = outsideMergeAnchors(data, merges, rectangle);
  return ok({ ...layout, rectangle, cells, merges, mergeAnchors, ...(cited.value && { cited: cited.value }) });
}

export async function openSheet(
  bytes: Uint8Array, name: string, options: SheetPreviewOptions, converter?: Converter,
): Promise<Result<WorkbookSheet>> {
  const ext = shortExt(name);
  if (ext === '.csv') {
    try {
      const data = readCsvSheet(bytes);
      const sheet = selectSheetName(data.layout.sheetNames, options);
      return sheet.ok ? ok(data) : sheet;
    } catch (error) {
      return failedWith(`Could not read ${name}`, error);
    }
  }
  const legacy = ['.xls', '.xlsb', '.ods'].includes(ext);
  if (!legacy && ext !== '.xlsx' && ext !== '.xlsm') return fail(invalid('The document is not a spreadsheet.'));
  if (!converter?.sheets || (legacy && !converter.previewWorkbook)) {
    return unavailable('Spreadsheet display conversion is unavailable.');
  }
  try {
    return await openWorkbook(bytes, ext, options, legacy, converter);
  } catch (error) {
    return failedWith(`Could not read ${name}`, error);
  }
}

/** The display text of a workbook is converted once for the rectangles read from it, per converter (#1739). */
const displayConversions = new WeakMap<Converter, ReturnType<typeof convertedOnce<Sheet[]>>>();
function displayOnce(converter: Converter) {
  if (!displayConversions.has(converter)) displayConversions.set(converter, convertedOnce<Sheet[]>(2));
  return displayConversions.get(converter)!;
}

async function openWorkbook(
  bytes: Uint8Array, ext: string, options: SheetPreviewOptions, legacy: boolean, converter: Converter,
): Promise<Result<WorkbookSheet>> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'punchlist-sheet-read-'));
  try {
    let staged = path.join(directory, `source${ext}`);
    await fs.writeFile(staged, bytes);
    if (legacy) {
      bytes = await converter.previewWorkbook!(staged);
      staged = path.join(directory, 'preview.xlsx');
      await fs.writeFile(staged, bytes);
    }
    const sheet = selectSheetName(sheetNames(readZip(bytes)), options);
    if (!sheet.ok) return sheet;
    const data = readWorkbookSheet(bytes, sheet.value);
    if (data.cells.length === 0) return ok(data);
    const display = await displayOnce(converter)(bytes, 'display', () => converter.sheets!(staged, true));
    const exported = display.find(({ name }) => name === sheet.value);
    if (!exported) return fail({ kind: 'failed', message: `Could not read display text for ${sheet.value}.` });
    return ok(joinDisplayText(data, displayGridCells(exported.grid)));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}
