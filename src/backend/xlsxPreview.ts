import { SPREADSHEET } from './ooxmlNames';
import { xmlChild, xmlChildren, type XmlNode } from './xmlStream';
import { worksheetLayoutXml } from './xlsxLayoutXml';
import { findSheet } from '../domain/sheets';
import type {
  DisplayCell, SheetCell, SheetCellType, SheetLayout, SheetRange, SheetRectangle,
} from '../ports/sheetRead';
import {
  nodeAttribute as attr, colOf, enabled, numberAttr, sheetNames, workbookSheetPart,
} from './xlsxParts';
import { readWorkbookStyles, type WorkbookStyles } from './xlsxPreviewStyles';
import { partText, readZip } from './zipParts';

export type WorkbookSheet = { layout: SheetLayout; cells: SheetCell[] };
type Track = { range: SheetRange; size?: number; hidden: boolean; style?: number };

function track(tag: XmlNode, range: SheetRange, sizeAttribute: string, style?: number, hiddenByDefault = false): Track {
  const hidden = attr(tag, 'hidden') === undefined ? hiddenByDefault : enabled(attr(tag, 'hidden'));
  return { range, size: numberAttr(tag, sizeAttribute), hidden, style };
}

function rowTracks(xml: XmlNode | undefined, hiddenByDefault: boolean) {
  let previous = 0;
  return xmlChildren(xml, SPREADSHEET, 'row').map((tag) => {
    const row = numberAttr(tag, 'r') ?? previous + 1;
    previous = row;
    const style = enabled(attr(tag, 'customFormat')) ? numberAttr(tag, 's') : undefined;
    return { tag, track: track(tag, { first: row, last: row }, 'ht', style, hiddenByDefault) };
  });
}

function columnTracks(xml: XmlNode | undefined) {
  return xmlChildren(xml, SPREADSHEET, 'col').map((tag) => {
    const range = { first: Number(attr(tag, 'min')), last: Number(attr(tag, 'max')) };
    return track(tag, range, 'width', numberAttr(tag, 'style'));
  });
}

function rectangle(ref: string): SheetRectangle {
  const [first, last = first] = ref.split(':');
  const row = (cell: string) => Number(/\d+$/.exec(cell)?.[0]);
  return {
    rows: { first: row(first), last: row(last) },
    columns: { first: colOf(first) + 1, last: colOf(last) + 1 },
  };
}

function cellType(tag: XmlNode, style: number, formats: WorkbookStyles): SheetCellType {
  if (!tag.children.length) return 'blank';
  switch (attr(tag, 't')) {
    case 's':
    case 'inlineStr':
    case 'str':
      return 'string';
    case 'b':
      return 'boolean';
    case 'e':
      return 'error';
    case 'd':
      return 'date';
    default:
      return formats.isDate(style) ? 'date' : 'number';
  }
}

function rowCells(row: ReturnType<typeof rowTracks>[number], columns: Track[], formats: WorkbookStyles): SheetCell[] {
  let previous = 0;
  return xmlChildren(row.tag, SPREADSHEET, 'c').map((tag) => {
    const ref = attr(tag, 'r');
    const column = ref ? colOf(ref) + 1 : previous + 1;
    previous = column;
    const columnTrack = columns.find(({ range }) => range.first <= column && column <= range.last);
    const style = numberAttr(tag, 's') ?? row.track.style ?? columnTrack?.style ?? 0;
    const hidden = row.track.hidden || columnTrack?.hidden;
    return {
      row: row.track.range.first,
      column,
      style,
      text: '',
      type: cellType(tag, style, formats),
      ...(hidden ? { hidden: true } : {}),
    };
  });
}

const styledTracks = (tracks: Track[]) =>
  tracks.flatMap(({ range, style }) => style === undefined ? [] : [{ ...range, style }]);

const hiddenTracks = (tracks: Track[]) => tracks.filter(({ hidden }) => hidden).map(({ range }) => range);

/** Hidden rows when a sheet sets zeroHeight: every row up to rowCount that is not explicitly visible (#1763). */
function hiddenRowsByDefault(rows: Track[], rowCount: number): SheetRange[] {
  const visible = rows.filter(({ hidden }) => !hidden).map(({ range }) => range.first).sort((a, b) => a - b);
  const hidden: SheetRange[] = [];
  let next = 1;
  for (const row of [...visible, rowCount + 1]) {
    if (row > next) hidden.push({ first: next, last: row - 1 });
    next = row + 1;
  }
  return hidden;
}

const sizedTracks = (tracks: Track[], defaultSize?: number) =>
  tracks.flatMap(({ range, size }) => size === undefined || size === defaultSize ? [] : [{ ...range, size }]);

function extent(positions: Iterable<number>, tracks: Track[], merges: SheetRange[]): number {
  let last = 0;
  for (const position of positions) last = Math.max(last, position);
  for (const track of tracks) {
    if (track.style !== undefined || track.size !== undefined || track.hidden) {
      last = Math.max(last, track.range.last);
    }
  }
  for (const merge of merges) last = Math.max(last, merge.last);
  return last;
}

export function readWorkbookSheet(bytes: Uint8Array, sheet: string): WorkbookSheet {
  const zip = readZip(bytes);
  const names = sheetNames(zip);
  const canonical = findSheet(names, sheet, (name) => name) ?? sheet;
  const xml = partText(zip, workbookSheetPart(zip, canonical));
  if (xml === null) throw new Error('the sheet is missing');
  const formats = readWorkbookStyles(zip);
  const root = worksheetLayoutXml(xml);
  const defaults = xmlChild(root, SPREADSHEET, 'sheetFormatPr');
  const zeroHeight = enabled(attr(defaults, 'zeroHeight'));
  const rows = rowTracks(xmlChild(root, SPREADSHEET, 'sheetData'), zeroHeight);
  const columns = columnTracks(xmlChild(root, SPREADSHEET, 'cols'));
  const cells = rows.flatMap((row) => rowCells(row, columns, formats));
  const rowLayout = rows.map(({ track }) => track);
  const merges = xmlChildren(xmlChild(root, SPREADSHEET, 'mergeCells'), SPREADSHEET, 'mergeCell')
    .map((tag) => rectangle(attr(tag, 'ref')!));
  const defaultRowHeight = numberAttr(defaults, 'defaultRowHeight');
  const defaultColumnWidth = numberAttr(defaults, 'defaultColWidth');
  const rowCount = extent(cells.map((cell) => cell.row), rowLayout, merges.map((merge) => merge.rows));
  const layout: SheetLayout = {
    sheetNames: names,
    sheet: canonical,
    rowCount,
    columnCount: extent(cells.map((cell) => cell.column), columns, merges.map((merge) => merge.columns)),
    styles: formats.styles,
    ...(formats.defaultFont && { defaultFont: formats.defaultFont }),
    ...(defaultRowHeight !== undefined && { defaultRowHeight }),
    ...(defaultColumnWidth !== undefined && { defaultColumnWidth }),
    rowStyles: styledTracks(rowLayout),
    columnStyles: styledTracks(columns),
    rowHeights: sizedTracks(rowLayout, defaultRowHeight),
    columnWidths: sizedTracks(columns, defaultColumnWidth),
    hiddenRows: zeroHeight ? hiddenRowsByDefault(rowLayout, rowCount) : hiddenTracks(rowLayout),
    hiddenColumns: hiddenTracks(columns),
    merges,
  };
  return { layout, cells };
}

/** CSV grid offsets are absolute, including the leading blank rows and cells. */
export function displayGridCells(grid: string[][]): DisplayCell[] {
  return grid.flatMap((line, row) => line.flatMap((text, column) =>
    text === '' ? [] : [{ row: row + 1, column: column + 1, text }],
  ));
}

export function joinDisplayText(workbook: WorkbookSheet, display: DisplayCell[]): WorkbookSheet {
  const coordinate = (cell: DisplayCell) => `${cell.row}:${cell.column}`;
  const text = new Map(display.map((cell) => [coordinate(cell), cell.text]));
  return { layout: workbook.layout, cells: workbook.cells.map((cell) => ({
    ...cell,
    text: text.get(coordinate(cell)) ?? '',
  })) };
}
