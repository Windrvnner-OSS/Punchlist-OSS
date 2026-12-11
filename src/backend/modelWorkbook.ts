import { fail, ok, type Result } from '../domain/result';
import { citedCellPlace, type Sheet } from '../domain/sheets';
import type { SheetLayout, SheetPreviewOptions, SheetRectangle } from '../ports/sheetRead';
import { commentLine } from './commentLines';
import type { workbookComments } from './sheetComments';
import { sheetRectangle } from './sheetRead';
import { rankRecords } from './recordSearch';

type Comments = Awaited<ReturnType<typeof workbookComments>>;
type Workbook = { sheets: Sheet[]; comments: Comments };
type NamedRectangle = { sheet: string } & SheetRectangle;
/** `whole` asks for every row, for a read that has no range tools to ask again (#2248). */
export type WorkbookQuery = { words: Set<string>; remaining?: NamedRectangle[]; whole?: boolean };
export type WorkbookPage = {
  text: string; remaining: NamedRectangle[]; partial: boolean;
  /** Ranges sent by a partial one-shot projection, including earlier rounds when carried forward. */
  shown?: NamedRectangle[];
};

function commentPlace(cell: string) {
  const place = citedCellPlace(cell);
  if (!place) throw new Error(`Invalid workbook comment cell: ${cell}`);
  return { row: place.row + 1, column: place.column + 1 };
}

function dimensions(sheet: Sheet, comments: Comments) {
  // Calc can export a blank sheet as an empty CSV row. It has no evidence to put on the first page.
  if (!comments.length && !sheet.grid.some((row) => row.some((cell) => cell !== ''))) {
    return { rowCount: 0, columnCount: 0 };
  }
  let rowCount = sheet.grid.length;
  let columnCount = sheet.grid.reduce((width, row) => Math.max(width, row.length), 0);
  for (const comment of comments) {
    const { row, column } = commentPlace(comment.cell);
    rowCount = Math.max(rowCount, row);
    columnCount = Math.max(columnCount, column);
  }
  return { rowCount, columnCount };
}

const sheetTitle = (name: string) => `Sheet ${JSON.stringify(name)}`;

export function withWorkbookComments(grid: string, comments: Comments): string {
  if (!comments.length) return grid;
  const lines = comments.map((comment) => commentLine(`${comment.sheet}!${comment.cell}`, comment));
  return `${grid}\n\nComments\n${lines.join('\n')}`;
}

function describeSheets(workbook: Workbook) {
  const bySheet = new Map<string, Comments>();
  for (const comment of workbook.comments) {
    const comments = bySheet.get(comment.sheet) ?? [];
    comments.push(comment);
    bySheet.set(comment.sheet, comments);
  }
  return workbook.sheets.map((sheet) => {
    const comments = bySheet.get(sheet.name) ?? [];
    const extent = dimensions(sheet, comments);
    const { rowCount, columnCount } = extent;
    const first = sheet.grid[0]?.join('\t') ?? '';
    const outline = `${JSON.stringify(sheet.name)}: ${rowCount} rows x ${columnCount} columns, `
      + `${comments.length} comments; first row: ${first}`;
    return { ...sheet, extent, outline, comments };
  });
}

type DescribedSheet = ReturnType<typeof describeSheets>[number];

function wholeWorkbook(workbook: Workbook): string {
  const sheets = describeSheets(workbook);
  const grids = sheets.map(({ name, grid }) => {
    const rows = grid.map((row, index) => `${index + 1}: ${row.join('\t')}`);
    return [sheetTitle(name), ...rows].join('\n');
  });
  return withWorkbookComments(renderWorkbook(sheets, grids), workbook.comments);
}

function renderWorkbook(sheets: DescribedSheet[], grids: string[]): string {
  return [['Workbook outline', ...sheets.map(({ outline }) => outline)].join('\n'), ...grids].join('\n\n');
}

// #2248: the outline shows the first row of every sheet, even outside the selected ranges.
function outlineRectangles(sheets: DescribedSheet[]): NamedRectangle[] {
  return sheets.flatMap(({ name, grid: [firstRow] }) => firstRow?.length ? [{
    sheet: name, rows: { first: 1, last: 1 }, columns: { first: 1, last: firstRow.length },
  }] : []);
}

function rectangleFor(
  sheet: DescribedSheet, options: SheetPreviewOptions, layout: SheetLayout,
): Result<NamedRectangle | null> {
  // Native extents validate explicit addresses. The display grid and its notes define the default used area.
  const native = sheetRectangle({
    rowCount: Math.max(layout.rowCount, sheet.extent.rowCount),
    columnCount: Math.max(layout.columnCount, sheet.extent.columnCount),
  }, options);
  if (!native.ok) return native;
  const defaults = sheetRectangle(sheet.extent, {});
  if (!defaults.ok) return defaults;
  const used = defaults.value ?? native.value;
  if (!used) return ok(null);
  return ok({
    sheet: sheet.name, rows: options.rows ?? used.rows, columns: options.columns ?? used.columns,
  });
}

const span = ({ first, last }: SheetRectangle['rows']) => last - first + 1;

function firstPage(target: NamedRectangle, limit: number, allowNarrowRow: boolean) {
  const { rows, columns } = target;
  const rowCount = Math.floor(limit / span(columns));
  // For a row wider than the budget, the initial read gives the outline and asks for explicit column slices.
  // An explicit read may page across columns, but always includes the entire text of each selected cell.
  if (!rowCount && !allowNarrowRow) return { page: null, remaining: [target] };
  const page = {
    ...target,
    rows: { first: rows.first, last: Math.min(rows.last, rows.first + Math.max(1, rowCount) - 1) },
    columns: { first: columns.first, last: Math.min(columns.last, columns.first + limit - 1) },
  };
  const remaining: NamedRectangle[] = [];
  if (page.columns.last < columns.last) {
    remaining.push({ ...target, rows: page.rows, columns: { first: page.columns.last + 1, last: columns.last } });
  }
  if (page.rows.last < rows.last) {
    remaining.push({ ...target, rows: { first: page.rows.last + 1, last: rows.last } });
  }
  return { page, remaining };
}

function fullRectangles(sheets: DescribedSheet[]): NamedRectangle[] {
  return sheets.flatMap(({ name, extent: { rowCount, columnCount } }) => rowCount && columnCount ? [{
    sheet: name, rows: { first: 1, last: rowCount }, columns: { first: 1, last: columnCount },
  }] : []);
}

function renderRange(sheets: DescribedSheet[], page: NamedRectangle) {
  const { sheet, rows, columns } = page;
  const { grid, comments } = sheets.find(({ name }) => name === sheet)!;
  const lines = [
    `${sheetTitle(sheet)} (rows ${rows.first}–${rows.last}, columns ${columns.first}–${columns.last})`,
  ];
  for (let row = rows.first; row <= rows.last; row++) {
    const cells = Array.from({ length: span(columns) }, (_, index) => grid[row - 1]?.[columns.first + index - 1] ?? '');
    lines.push(`${row}: ${cells.join('\t')}`);
  }
  const notes = comments.filter(({ cell }) => {
    const { row, column } = commentPlace(cell);
    return row >= rows.first && row <= rows.last && column >= columns.first && column <= columns.last;
  });
  return { grid: lines.join('\n'), notes };
}

function renderRanges(sheets: DescribedSheet[], pages: NamedRectangle[]): string {
  const ranges = pages.map((page) => renderRange(sheets, page));
  return withWorkbookComments(renderWorkbook(sheets, ranges.map(({ grid }) => grid)),
    ranges.flatMap(({ notes }) => notes));
}

function fitsWorkbook(rectangles: NamedRectangle[], limit: number) {
  return rectangles.reduce((total, { rows, columns }) => total + span(rows) * span(columns), 0) <= limit;
}

export function pageWorkbook(
  workbook: Workbook, limit: number, selection?: { options: SheetPreviewOptions; layout: SheetLayout },
): Result<WorkbookPage> {
  const sheets = describeSheets(workbook);
  const [first, ...later] = fullRectangles(sheets);
  if (!selection && fitsWorkbook(first ? [first, ...later] : [], limit)) {
    return ok({ text: wholeWorkbook(workbook), remaining: [], partial: false });
  }
  let target: NamedRectangle | null = first;
  if (selection) {
    const { options, layout } = selection;
    const sheet = sheets.find(({ name }) => name === layout.sheet);
    if (!sheet) return fail({ kind: 'failed', message: `Could not read display text for ${layout.sheet}.` });
    const rectangle = rectangleFor(sheet, options, layout);
    if (!rectangle.ok) return rectangle;
    target = rectangle.value;
  }
  const { page, remaining } = target ? firstPage(target, limit, !!selection) : { page: null, remaining: [] };
  const pages = page ? [page] : [];
  return ok({
    text: !page && selection ? renderWorkbook(sheets, [sheetTitle(selection.layout.sheet)])
      : renderRanges(sheets, pages),
    remaining: selection ? remaining : [...remaining, ...later],
    partial: true,
    shown: [...outlineRectangles(sheets), ...pages],
  });
}

function rowsForRanking(sheets: DescribedSheet[], remaining: NamedRectangle[]) {
  return remaining.flatMap((range) => {
    const sheet = sheets.find(({ name }) => name === range.sheet)!;
    const notes = new Map<number, string[]>();
    for (const comment of sheet.comments) {
      const { row, column } = commentPlace(comment.cell);
      if (column < range.columns.first || column > range.columns.last) continue;
      const texts = notes.get(row) ?? [];
      texts.push(comment.text);
      notes.set(row, texts);
    }
    return Array.from({ length: span(range.rows) }, (_, index) => {
      const row = range.rows.first + index;
      const cells = sheet.grid[row - 1]?.slice(range.columns.first - 1, range.columns.last) ?? [];
      return { range, row, text: [...cells, ...(notes.get(row) ?? [])].join('\n') };
    });
  });
}

function selectRows(ranked: ReturnType<typeof rowsForRanking>, limit: number) {
  const selected = new Map<NamedRectangle, Set<number>>();
  for (const { range, row } of ranked) {
    const width = span(range.columns);
    if (width > limit) continue;
    const rows = selected.get(range) ?? new Set<number>();
    selected.set(range, rows);
    for (const neighbor of [row, row - 1, row + 1]) {
      if (neighbor < range.rows.first || neighbor > range.rows.last || rows.has(neighbor)) continue;
      if (width > limit) break;
      rows.add(neighbor);
      limit -= width;
    }
  }
  return selected;
}

function partitionRows(ranges: NamedRectangle[], selected: Map<NamedRectangle, Set<number>>) {
  const shown: NamedRectangle[] = [];
  const remaining: NamedRectangle[] = [];
  for (const range of ranges) {
    const rows = selected.get(range);
    if (!rows) {
      remaining.push(range);
      continue;
    }
    let first = range.rows.first;
    for (let row = first + 1; row <= range.rows.last + 1; row++) {
      if (row <= range.rows.last && rows.has(row) === rows.has(first)) continue;
      const target = rows.has(first) ? shown : remaining;
      target.push({ ...range, rows: { first, last: row - 1 } });
      first = row;
    }
  }
  return { shown, remaining };
}

/** Stage 3c: Rank only the rows that this one-shot read has yet to send. */
export function selectWorkbookRows(workbook: Workbook, limit: number, query: WorkbookQuery): WorkbookPage {
  const sheets = describeSheets(workbook);
  const ranges = query.remaining ?? fullRectangles(sheets);
  if (!query.remaining && (query.whole || fitsWorkbook(ranges, limit))) {
    return { text: wholeWorkbook(workbook), remaining: [], partial: false };
  }
  const ranked = rankRecords(rowsForRanking(sheets, ranges), query.words, ({ text }) => text);
  const selected = selectRows(ranked, limit);
  if (!selected.size) return firstFittingPage(sheets, ranges, limit);
  const { shown, remaining } = partitionRows(ranges, selected);
  return {
    text: renderRanges(sheets, shown), remaining, partial: true, shown: [...outlineRectangles(sheets), ...shown],
  };
}

/** The ranked read starts with the first range that can show at least one full row. */
function firstFittingPage(sheets: DescribedSheet[], ranges: NamedRectangle[], limit: number): WorkbookPage {
  const first = ranges.findIndex(({ columns }) => span(columns) <= limit);
  const outline = outlineRectangles(sheets);
  if (first < 0) return { text: renderRanges(sheets, []), remaining: ranges, partial: true, shown: outline };
  const { page, remaining } = firstPage(ranges[first], limit, false);
  const shown = page ? [page] : [];
  const unshown = [...ranges.slice(0, first), ...remaining, ...ranges.slice(first + 1)];
  return { text: renderRanges(sheets, shown), remaining: unshown, partial: true, shown: [...outline, ...shown] };
}

export function workbookRemainders(id: string, { remaining }: WorkbookPage): string[] {
  return remaining.map((range) => JSON.stringify({ docs: [id], ...range }));
}
