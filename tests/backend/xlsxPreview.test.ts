import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { processDeadlines } from '../setup/processDeadlines';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { libreOfficeConverter } from '../../src/backend/convert';
import type { Converter } from '../../src/backend/convert';
import { openSheet, selectSheetRectangle } from '../../src/backend/sheetRead';
import { partText, readZip, setPart, writeZip } from '../../src/backend/zipParts';
import { displayGridCells, joinDisplayText, readWorkbookSheet } from '../../src/backend/xlsxPreview';
import { hasOffice, soffice } from './officePrerequisites';
import { processTimeout } from '../deadlines';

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

it('joins display text when the exported tab name differs only in case', async () => {
  const sheets = async () => [{ name: 'QUARTER 1', grid: [[], [], ['', '', '123.00']] }];
  const convert: Converter = Object.assign(async () => '', { id: 'stand-in', sheets });
  const bytes = readFileSync(fixture('xlsx'));
  const result = await openSheet(bytes, 'SheetFormatting.xlsx', { sheet: 'quarter 1' }, convert);
  expect(result).toMatchObject({
    ok: true, value: { layout: { sheet: 'Quarter 1' }, cells: expect.arrayContaining([
      expect.objectContaining({ row: 3, column: 3, text: '123.00' }),
    ]) },
  });
});

it('returns sparse default styles for rows and columns without stored cells', () => {
  const zip = readZip(readFileSync(fixture('xlsx')));
  setPart(zip, 'xl/worksheets/sheet1.xml', [
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '<cols><col min="3" max="3" style="3"/><col min="8" max="9" style="1"/></cols>',
    '<sheetData><row r="2" s="3" customFormat="1"><c r="C2" s="2"><v>1</v></c></row>',
    '<row r="3"><c r="C3"><v>45000</v></c></row><row r="5" s="3" customFormat="1"/></sheetData>',
    '</worksheet>',
  ].join(''));
  const data = readWorkbookSheet(writeZip(zip), 'Quarter 1');
  const result = selectSheetRectangle(data, {
    rows: { first: 2, last: 5 },
    columns: { first: 3, last: 9 },
  });
  expect(result).toMatchObject({
    ok: true,
    value: {
      rowCount: 5, columnCount: 9,
      rowStyles: [{ first: 2, last: 2, style: 3 }, { first: 5, last: 5, style: 3 }],
      columnStyles: [{ first: 3, last: 3, style: 3 }, { first: 8, last: 9, style: 1 }],
      cells: [
        { row: 2, column: 3, style: 2, type: 'number' },
        { row: 3, column: 3, style: 3, type: 'date' },
      ],
    },
  });
  expect(data.layout.styles[1].fill).toMatchObject({ pattern: 'darkGrid', foreground: '#FF0000' });
  expect(data.layout.styles[3]).toMatchObject({ font: { family: 'Calibri' } });
});

it('returns both colors of a pattern fill', () => {
  const zip = readZip(readFileSync(fixture('xlsx')));
  const part = 'xl/styles.xml';
  const styles = partText(zip, part)!;
  setPart(zip, part, styles.replace('<fgColor indexed="10"/>', '<fgColor indexed="10"/><bgColor rgb="FF123456"/>'));
  const { cells, layout } = readWorkbookSheet(writeZip(zip), 'Quarter 1');
  const cell = cells.find(({ row, column }) => row === 3 && column === 4)!;
  expect(layout.styles[cell.style].fill).toEqual({
    pattern: 'darkGrid', foreground: '#FF0000', background: '#123456',
  });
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
}, processTimeout);

it('hides rows by default when the sheet sets zeroHeight, except rows marked visible', () => {
  const zip = readZip(readFileSync(fixture('xlsx')));
  setPart(zip, 'xl/worksheets/sheet1.xml', [
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '<sheetFormatPr defaultRowHeight="15" zeroHeight="1"/>',
    '<sheetData><row r="1"><c r="A1"><v>1</v></c></row>',
    '<row r="2" hidden="0"><c r="A2"><v>2</v></c></row>',
    '<row r="4"><c r="A4"><v>4</v></c></row></sheetData>',
    '</worksheet>',
  ].join(''));
  const { cells, layout } = readWorkbookSheet(writeZip(zip), 'Quarter 1');
  expect(layout.hiddenRows).toEqual([{ first: 1, last: 1 }, { first: 3, last: 4 }]);
  expect(cells.filter((cell) => cell.hidden).map((cell) => cell.row)).toEqual([1, 4]);
});

it('does not treat a style or cell in a foreign namespace as spreadsheet data', () => {
  const zip = readZip(readFileSync(fixture('xlsx')));
  setPart(zip, 'xl/worksheets/sheet1.xml', [
    '<sheet:worksheet xmlns:sheet="http://schemas.openxmlformats.org/spreadsheetml/2006/main"',
    ' xmlns:foreign="urn:unrelated">',
    '<sheet:sheetFormatPr defaultRowHeight="14"/>',
    '<sheet:sheetData><sheet:row r="1"><foreign:c r="A1"><foreign:v>1</foreign:v></foreign:c>',
    '<sheet:c r="B1"><sheet:v>2</sheet:v></sheet:c></sheet:row></sheet:sheetData>',
    '</sheet:worksheet>',
  ].join(''));
  const { cells, layout } = readWorkbookSheet(writeZip(zip), 'Quarter 1');
  expect(cells.map(({ column }) => column)).toEqual([2]);
  expect(layout.defaultRowHeight).toBe(14);
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
