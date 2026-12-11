// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { openSheet, readCsvSheet, selectSheetRectangle } from '../../src/backend/sheetRead';
import type { WorkbookSheet } from '../../src/backend/xlsxPreview';
import { resultValue } from '../../src/domain/result';
import { processTimeout } from '../deadlines';
import { observeImmediateTurns } from './immediateTurns';

const whole = { rows: { first: 1, last: 1048576 }, columns: { first: 1, last: 16384 } };
const first = { row: 1, column: 1, style: 0, text: 'anchor', type: 'string' } as const;
const last = { row: 1048576, column: 16384, style: 0, text: 'hidden', type: 'string', hidden: true } as const;
const merge = { rows: { first: 1, last: 2 }, columns: { first: 1, last: 2 } };
const workbook: WorkbookSheet = {
  layout: {
    sheet: "Owner's Notes", sheetNames: ["Owner's Notes", 'Other'], rowCount: 1048576, columnCount: 16384,
    styles: [{}], rowStyles: [], columnStyles: [],
    rowHeights: [], columnWidths: [],
    hiddenRows: [{ first: 1048576, last: 1048576 }],
    hiddenColumns: [], merges: [merge],
  },
  cells: [first, last],
};

it('returns the exact rectangle or the whole sparse sheet', async () => {
  const select = (options: Parameters<typeof selectSheetRectangle>[1]) => selectSheetRectangle(workbook, options);
  expect(resultValue(select({}))).toMatchObject({ rectangle: whole, cells: [first, last] });
  const edge = { rows: { first: last.row, last: last.row }, columns: { first: last.column, last: last.column } };
  expect(resultValue(select({ rows: edge.rows }))).toMatchObject({
    rectangle: { rows: edge.rows, columns: whole.columns }, cells: [last],
  });
  expect(resultValue(select({ columns: edge.columns }))).toMatchObject({
    rectangle: { rows: whole.rows, columns: edge.columns }, cells: [last],
  });
  const covered = { rows: { first: 2, last: 2 }, columns: { first: 2, last: 2 } };
  expect(resultValue(select(covered))).toMatchObject({
    rectangle: covered, cells: [], merges: [merge], mergeAnchors: [first],
  });
  const empty = await readCsvSheet(new Uint8Array());
  expect(resultValue(selectSheetRectangle(empty, {}))).toMatchObject({ rectangle: null, cells: [] });
  expect(select({ rows: { first: 2, last: 1 } })).toMatchObject({ error: { kind: 'invalid' } });
  expect(select({ columns: { first: 1, last: 16385 } })).toMatchObject({ error: { kind: 'invalid' } });
  expect(select({ rows: { first: 1.5, last: 2 } })).toMatchObject({ error: { kind: 'invalid' } });
});

it('validates cell citations independently of the rectangle', () => {
  const select = (loc: string, sheet?: string) => selectSheetRectangle(workbook, {
    loc, sheet, rows: { first: 1, last: 1 },
  });
  expect(resultValue(select("'owner''s notes'!$XFD$1048576 · source", "Owner's Notes")).cited).toEqual(last);
  expect(resultValue(select('B1048576')).cited).toEqual({
    row: 1048576, column: 2, style: 0, text: '', type: 'blank', hidden: true,
  });
  expect(select('A1', 'Other')).toMatchObject({ error: { kind: 'invalid' } });
  for (const loc of ["Owner's Notes", 'A1:B2', 'A0', 'A1048577', 'XFE1', 'Other!A1']) {
    expect(select(loc, "Owner's Notes"), loc).toMatchObject({ error: { kind: 'invalid' } });
  }
});

it.each([
  { row: 2, style: 1 },
  { row: 3, style: 3 },
])('resolves default style $style for missing cells on row $row', ({ row, style }) => {
  const styled: WorkbookSheet = {
    ...workbook,
    layout: {
      ...workbook.layout,
      styles: [{}, {}, {}, {}],
      rowStyles: [{ first: 2, last: 2, style: 1 }],
      columnStyles: [{ first: 3, last: 3, style: 3 }],
      merges: [{ rows: { first: row, last: row }, columns: { first: 3, last: 4 } }],
    },
  };
  const result = resultValue(selectSheetRectangle(styled, {
    loc: `C${row}`, columns: { first: 4, last: 4 },
  }));
  const blank = { row, column: 3, style, text: '', type: 'blank' };
  expect(result.cited).toEqual(blank);
  expect(result.mergeAnchors).toEqual([blank]);
});

it('preserves CSV display text', async () => {
  const workbook = await readCsvSheet(new TextEncoder().encode('\uFEFF0012," two\r\nlines "\r\n'));
  expect(workbook.layout).not.toHaveProperty('defaultRowHeight');
  expect(workbook.layout).not.toHaveProperty('defaultColumnWidth');
  expect(workbook.cells).toEqual([
    { row: 1, column: 1, style: 0, text: '0012', type: 'string' },
    { row: 1, column: 2, style: 0, text: ' two\r\nlines ', type: 'string' },
  ]);
});

it('lets unrelated operations run while opening a large CSV citation (#444)', async () => {
  const ledger = Array.from({ length: 85_000 }, (_, row) =>
    Array.from({ length: 20 }, (_, column) => {
      if (row === 69999 && column === 2) return '';
      return `entry-${row + 1}-${column + 1}`;
    }).join(','),
  ).join('\r\n');
  const bytes = new TextEncoder().encode(ledger);
  const options = { loc: 'D70000', rows: { first: 69992, last: 70008 } };

  const turns = observeImmediateTurns(10);
  const data = resultValue(await openSheet(bytes, 'ledger.csv', options));
  const turnsBeforeOpen = turns.count();
  await turns.done;

  expect(turnsBeforeOpen).toBeGreaterThanOrEqual(10);
  const result = resultValue(selectSheetRectangle(data, options));
  expect(result).toMatchObject({
    rowCount: 85_000,
    columnCount: 20,
    cited: { row: 70000, column: 4, text: 'entry-70000-4', type: 'string', style: 0 },
    rectangle: { rows: options.rows, columns: { first: 1, last: 20 } },
  });
  expect(result.cells).toHaveLength(17 * 20 - 1);
  expect(result.cells.some(({ row, column }) => row === 70000 && column === 3)).toBe(false);
  expect(result.cells[0]).toMatchObject({ row: 69992, column: 1, text: 'entry-69992-1' });
  expect(result.cells.at(-1)).toMatchObject({ row: 70008, column: 20, text: 'entry-70008-20' });
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
