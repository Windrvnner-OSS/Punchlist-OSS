import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { control } from '../control';
import { fail, failedWith, invalid, ok, unavailable, type Result } from '../domain/result';
import { citedCellPlace, CSV_SHEET, findSheet, parseCsvPaced, type Sheet } from '../domain/sheets';
import { decodeText } from '../domain/textEncoding';
import type { SheetCell, SheetPreviewOptions, SheetRange, SheetReadResult, SheetRectangle } from '../ports/sheetRead';
import { shortExt, type Converter } from './convert';
import { CSV_TEXT_SLICE, nextTurn } from './csvPacing';
import { convertedOnce } from './convertedOnce';
import { sheetNames } from './xlsxParts';
import { displayGridCells, joinDisplayText, readWorkbookSheet, type WorkbookSheet } from './xlsxPreview';
import { readZip } from './zipParts';
import { makeStagingFolder } from './temporaryFile.mjs';

// A scheduling unit, not a read limit (#444).
const CSV_ROW_SLICE = 1024;

async function csvDisplayCells(grid: string[][]): Promise<SheetCell[]> {
  const cells: SheetCell[] = [];
  for (let offset = 0; offset < grid.length; offset += CSV_ROW_SLICE) {
    if (offset > 0) await nextTurn();
    const slice = grid.slice(offset, offset + CSV_ROW_SLICE);
    for (const cell of displayGridCells(slice)) {
      cells.push({ ...cell, row: cell.row + offset, type: 'string', style: 0 });
    }
  }
  return cells;
}

export async function readCsvSheet(bytes: Uint8Array): Promise<WorkbookSheet> {
  const grid = await parseCsvPaced(decodeText(bytes), CSV_TEXT_SLICE, nextTurn, undefined, {
    preserveLineBreaks: true,
  });
  return {
    layout: {
      sheetNames: [CSV_SHEET], sheet: CSV_SHEET, rowCount: grid.length,
      columnCount: grid.reduce((width, row) => Math.max(width, row.length), 0),
      styles: [{}], rowStyles: [], columnStyles: [],
      rowHeights: [], columnWidths: [], hiddenRows: [], hiddenColumns: [], merges: [],
    },
    cells: await csvDisplayCells(grid),
  };
}

function selectSheetName(names: string[], options: SheetPreviewOptions): Result<string> {
  const place = options.loc === undefined ? undefined : citedCellPlace(options.loc);
  if (place === null) return fail(invalid('The citation must name one spreadsheet cell.'));
  const requested = options.sheet ?? place?.sheet;
  const sheet = requested === undefined ? names[0] : findSheet(names, requested, (name) => name);
  if (sheet === undefined) return fail(invalid('The requested sheet does not exist.'));
  if (place?.sheet !== undefined && findSheet(names, place.sheet, (name) => name) !== sheet) {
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
  return !!range && Number.isInteger(range.first) && Number.isInteger(range.last)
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
  const place = citedCellPlace(options.loc);
  if (place === null) return fail(invalid('The citation must name one spreadsheet cell.'));
  const { sheet, sheetNames } = data.layout;
  const onAnotherSheet = [options.sheet, place.sheet].some((name) =>
    name !== undefined && findSheet(sheetNames, name, (candidate) => candidate) !== sheet);
  if (onAnotherSheet) {
    return fail(invalid('The citation must name a cell on the selected sheet.'));
  }
  const row = place.row + 1;
  const column = place.column + 1;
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

export function sheetRectangle(
  { rowCount, columnCount }: Pick<WorkbookSheet['layout'], 'rowCount' | 'columnCount'>,
  options: SheetPreviewOptions,
): Result<SheetRectangle | null> {
  if (options.rows !== undefined && !validRange(options.rows, rowCount)) {
    return fail(invalid('Invalid sheet row range.'));
  }
  if (options.columns !== undefined && !validRange(options.columns, columnCount)) {
    return fail(invalid('Invalid sheet column range.'));
  }
  if (!rowCount || !columnCount) return ok(null);
  return ok({
    rows: options.rows ?? { first: 1, last: rowCount },
    columns: options.columns ?? { first: 1, last: columnCount },
  });
}

export function selectSheetRectangle(data: WorkbookSheet, options: SheetPreviewOptions): Result<SheetReadResult> {
  const { layout } = data;
  const selected = sheetRectangle(layout, options);
  if (!selected.ok) return selected;
  const cited = readCitation(data, options);
  if (!cited.ok) return cited;
  const rectangle = selected.value;
  if (!rectangle) return ok({ ...layout, rectangle: null, cells: [], mergeAnchors: [] });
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
      const data = await readCsvSheet(bytes);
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
  if (!displayConversions.has(converter)) {
    displayConversions.set(converter, convertedOnce<Sheet[]>(control.limits.convertedWorkbooksKept));
  }
  return displayConversions.get(converter)!;
}

/** Select and open the native worksheet before joining its display values. */
export function openWorkbookSheet(bytes: Uint8Array, options: SheetPreviewOptions): Result<WorkbookSheet> {
  const sheet = selectSheetName(sheetNames(readZip(bytes)), options);
  return sheet.ok ? ok(readWorkbookSheet(bytes, sheet.value)) : sheet;
}

async function openWorkbook(
  bytes: Uint8Array, ext: string, options: SheetPreviewOptions, legacy: boolean, converter: Converter,
): Promise<Result<WorkbookSheet>> {
  const directory = makeStagingFolder(os.tmpdir());
  try {
    let staged = path.join(directory, `source${ext}`);
    await fs.writeFile(staged, bytes);
    if (legacy) {
      bytes = await converter.previewWorkbook!(staged);
      staged = path.join(directory, 'preview.xlsx');
      await fs.writeFile(staged, bytes);
    }
    const opened = openWorkbookSheet(bytes, options);
    if (!opened.ok) return opened;
    const data = opened.value;
    const sheet = data.layout.sheet;
    if (data.cells.length === 0) return ok(data);
    const display = await displayOnce(converter)(bytes, 'display', () => converter.sheets!(staged, true));
    const exported = display.find(({ name }) => name === sheet);
    if (!exported) return fail({ kind: 'failed', message: `Could not read display text for ${sheet}.` });
    return ok(joinDisplayText(data, displayGridCells(exported.grid)));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}
