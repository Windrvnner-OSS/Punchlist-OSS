import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { libreOfficeConverter } from '../../src/backend/convert';
import { displayGridCells, joinDisplayText, readWorkbookSheet } from '../../src/backend/xlsxPreview';
import { hasOffice, soffice } from './officePrerequisites';

const fixture = (ext: string) => join(__dirname, 'fixtures', `SheetFormatting.${ext}`);

it('reads file styles and types independently of display text', () => {
  const bytes = readFileSync(fixture('xlsx'));
  const data = readWorkbookSheet(bytes, 'Quarter 1');
  const { layout } = data;
  expect(layout).toMatchObject({
    sheetNames: ['Quarter 1', 'Owner\'s "Notes"'],
    sheet: 'Quarter 1',
    rowCount: 7,
    columnCount: 8,
    defaultFont: { family: 'Calibri', size: 11 },
    defaultRowHeight: 16,
    defaultColumnWidth: 11,
    rowHeights: [{ first: 4, last: 4, size: 24 }],
    columnWidths: [{ first: 4, last: 4, size: 19 }],
    hiddenRows: [{ first: 4, last: 4 }],
    hiddenColumns: [{ first: 4, last: 4 }],
    merges: [{ rows: { first: 5, last: 6 }, columns: { first: 5, last: 6 } }],
  });
  const style = (row: number, column: number) => {
    const cell = data.cells.find((cell) => cell.row === row && cell.column === column);
    return layout.styles[cell!.style];
  };
  expect(style(3, 3)).toMatchObject({
    horizontal: 'right', vertical: 'top', indent: 2, wrap: true,
    font: { family: 'Arial', size: 13, bold: true, italic: true, underline: 'double', strike: true, color: '#8CB3D9' },
    fill: { pattern: 'solid', foreground: '#112233' },
    borders: {
      top: { style: 'thin', color: '#FF0000' }, right: { style: 'double', color: '#00FF00' },
      bottom: { style: 'medium', color: '#0000FF' }, left: { style: 'dotted', color: '#123456' },
    },
  });
  expect(style(3, 4).fill).toEqual({ pattern: 'darkGrid', foreground: '#FF0000' });
  expect(style(4, 2)).toEqual(style(3, 3));
  expect(style(5, 4)).toEqual(style(3, 4));
  expect(style(7, 4).fill).toEqual({ pattern: 'solid', foreground: '#ABCDEF' });
  expect(style(3, 8)).toMatchObject({ horizontal: 'center', font: { family: 'Arial' } });
  expect(data.cells.every((cell) => cell.text === '')).toBe(true);
  const grid = [[], [], ['', '', '123', '123', '2026-12-04', 'TRUE', '#DIV/0!', '2']];
  const { cells } = joinDisplayText(data, displayGridCells(grid));
  expect(cells.filter((cell) => cell.row === 3).map(({ type, text }) => [type, text])).toEqual([
    ['string', '123'], ['number', '123'], ['date', '2026-12-04'], ['boolean', 'TRUE'], ['error', '#DIV/0!'],
    ['number', '2'],
  ]);
  expect(cells).toContainEqual({
    row: 7, column: 4, type: 'blank', text: '', style: expect.any(Number), hidden: true,
  });
  expect(cells).toContainEqual(expect.objectContaining({ row: 4, column: 2, hidden: true }));
  const empty = readWorkbookSheet(bytes, 'Owner\'s "Notes"');
  expect(empty.cells).toEqual([]);
  expect(empty.layout).toMatchObject({ rowCount: 0, columnCount: 0 });
  expect(empty.layout).not.toHaveProperty('defaultRowHeight');
  expect(empty.layout).not.toHaveProperty('defaultColumnWidth');
});

it.skipIf(!hasOffice).each(['xls', 'ods', 'xlsb'])('re-exports legacy workbooks (.%s)', async (ext) => {
  const dir = mkdtempSync(join(tmpdir(), 'punchlist-preview-test-'));
  const converter = libreOfficeConverter({ soffice, profile: join(dir, 'profile') });
  try {
    const source = ext === 'xlsb' ? join(__dirname, '../fixtures/two-sheets.xlsb') : fixture(ext);
    const bytes = await converter.previewWorkbook!(source);
    const staged = join(dir, 'preview.xlsx');
    writeFileSync(staged, bytes);
    const sheet = ext === 'xlsb' ? 'Q&A log' : 'Zeta notes';
    const display = (await converter.sheets!(staged, true)).find((entry) => entry.name === sheet)!;
    const data = joinDisplayText(readWorkbookSheet(bytes, sheet), displayGridCells(display.grid));
    if (ext === 'xlsb') {
      expect(data.layout.sheetNames).toEqual(['Notes', 'Q&A log']);
      expect(data.cells).toContainEqual(expect.objectContaining({
        row: 2, column: 2, text: 'Line one\nline two, with a comma',
      }));
    } else {
      const first = data.cells.find((cell) => cell.row === 1 && cell.column === 1)!;
      expect(first).toMatchObject({ text: 'Note', type: 'string' });
      expect(data.layout.styles[first.style]).toMatchObject({
        font: { family: 'Arial', size: 10, bold: true },
      });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
