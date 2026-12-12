import { fail, ok, type Result } from '../domain/result';
import { citedCellPlace, type Sheet } from '../domain/sheets';
import type { SheetLayout, SheetPreviewOptions, SheetRectangle } from '../ports/sheetRead';
import { commentLine } from './commentLines';
import type { workbookComments } from './sheetComments';
import { sheetRectangle } from './sheetRead';

type Comments = Awaited<ReturnType<typeof workbookComments>>;
type Workbook = { sheets: Sheet[]; comments: Comments };
export type NamedRectangle = { sheet: string } & SheetRectangle;
export type WorkbookPage = {
  text: string; remaining: NamedRectangle[]; partial: boolean;
  /** The grid rectangle in this paged attachment. */
  range?: NamedRectangle;
  /** Citable ranges, including the used area of each sheet for a whole read. */
  shown?: NamedRectangle[];
  whole?: true;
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

export function wholeWorkbook(workbook: Workbook): string {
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
  return sheets.flatMap(({ name, grid: [firstRow], extent }) => extent.rowCount && firstRow?.length ? [{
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

// #2248: A native selection may include formatting beyond the used area in the outline.
function usedPage(page: NamedRectangle, sheets: DescribedSheet[]): NamedRectangle[] {
  const { extent } = sheets.find(({ name }) => name === page.sheet)!;
  const rows = { first: page.rows.first, last: Math.min(page.rows.last, extent.rowCount) };
  const columns = { first: page.columns.first, last: Math.min(page.columns.last, extent.columnCount) };
  return rows.first <= rows.last && columns.first <= columns.last ? [{ sheet: page.sheet, rows, columns }] : [];
}

function renderRange(sheets: DescribedSheet[], page: NamedRectangle) {
  const { sheet, rows, columns } = page;
  const { grid } = sheets.find(({ name }) => name === sheet)!;
  const lines = [
    `${sheetTitle(sheet)} (rows ${rows.first}–${rows.last}, columns ${columns.first}–${columns.last})`,
  ];
  for (let row = rows.first; row <= rows.last; row++) {
    const cells = Array.from({ length: span(columns) }, (_, index) => grid[row - 1]?.[columns.first + index - 1] ?? '');
    lines.push(`${row}: ${cells.join('\t')}`);
  }
  return lines.join('\n');
}

function shownComments(sheets: DescribedSheet[], shown: NamedRectangle[]): Comments {
  return sheets.flatMap(({ name, comments }) => {
    const ranges = shown.filter(({ sheet }) => sheet === name);
    return comments.filter(({ cell }) => {
      const { row, column } = commentPlace(cell);
      return ranges.some(({ rows, columns }) =>
        row >= rows.first && row <= rows.last && column >= columns.first && column <= columns.last);
    });
  });
}

export function wholeWorkbookPage(text = '', shown?: NamedRectangle[]): WorkbookPage {
  return { text, remaining: [], partial: false, whole: true, shown };
}

function fitsWorkbook(rectangles: NamedRectangle[], limit: number) {
  return rectangles.reduce((total, { rows, columns }) => total + span(rows) * span(columns), 0) <= limit;
}

export function pageWorkbook(
  workbook: Workbook, limit: number, selection?: { options: SheetPreviewOptions; layout: SheetLayout },
): Result<WorkbookPage> {
  const sheets = describeSheets(workbook);
  const rectangles = fullRectangles(sheets);
  if (!selection && fitsWorkbook(rectangles, limit)) {
    return ok(wholeWorkbookPage(wholeWorkbook(workbook), rectangles));
  }
  const [first, ...later] = rectangles;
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
  const shown = [...outlineRectangles(sheets), ...pages.flatMap((box) => usedPage(box, sheets))];
  const grids = !page && selection
    ? [sheetTitle(selection.layout.sheet)] : pages.map((box) => renderRange(sheets, box));
  return ok({
    text: withWorkbookComments(renderWorkbook(sheets, grids), shownComments(sheets, shown)),
    remaining: selection ? remaining : [...remaining, ...later],
    partial: true,
    ...(page && { range: page }),
    shown,
  });
}

export function workbookRemainders(id: string, { remaining }: WorkbookPage): string[] {
  return remaining.map((range) => JSON.stringify({ docs: [id], ...range }));
}
