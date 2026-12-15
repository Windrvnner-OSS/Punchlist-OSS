// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import {
  cellsAsShown, citedCellPlace, isWritableLogName, readCsv, savesAsWorkbook, sheetPart, spreadsheetDocument, tableFrom,
} from '../../src/domain/sheets';
import { processDeadlines } from '../setup/processDeadlines';

vi.setConfig(processDeadlines('testTimeout'));

describe('cellsAsShown', () => {
  const plain = [{ name: 'Log', grid: [['1234.5', '2026-11-02', '2026-11-02 09:30:00', '0.15', '']] }];
  const shown = [{ name: 'Log', grid: [['1,234.50', '2-Nov-26', '2-Nov-26 9:30 AM', '15%', '']] }];

  it('takes a number as the file shows it and leaves a real date cell as plain', () => {
    expect(cellsAsShown(plain, shown)[0].grid).toEqual([['1,234.50', '2026-11-02', '2026-11-02 09:30:00', '15%', '']]);
  });

  it('uses display values when the tab spelling differs only in case', () => {
    const result = cellsAsShown(plain, [{ name: 'LOG', grid: [['1,234.50']] }]);
    expect(result[0]).toMatchObject({
      name: 'Log', grid: [['1,234.50', '2026-11-02', '2026-11-02 09:30:00', '0.15', '']],
    });
  });

  it('keeps the plain cell where the shown reading has no cell to match it', () => {
    expect(cellsAsShown(plain, [{ name: 'Other', grid: [] }])).toEqual(plain);
    expect(cellsAsShown(plain, [{ name: 'Log', grid: [['9']] }])[0].grid[0].slice(0, 2)).toEqual(['9', '2026-11-02']);
  });
});

describe('sheetPart', () => {
  const sheets = [
    { name: 'Summary', grid: [['Overview']] },
    { name: 'Capex', grid: [['Concrete']] },
    { name: 'Q1', grid: [['Budget', 'Concrete']] },
    { name: ' Capex ', grid: [['Padded', 'Distinct']] },
  ];

  it('opens the named tab before a note and still refuses an unknown tab', () => {
    expect(sheetPart(sheets, 'Capex · rows 3-9')?.rows[0].cells).toEqual(['Concrete']);
    expect(sheetPart(sheets, 'Unknown · rows 3-9')).toBeNull();
  });
  it('opens an existing tab named like an unqualified cell, but still reads other cell addresses', () => {
    const named = sheetPart(sheets, 'q1 · rows 3-9');
    expect(named?.rows[0].cells).toEqual(['Budget', 'Concrete']);
    expect(named?.cell).toBeUndefined();
    expect(sheetPart(sheets, 'B1')?.cell).toBe('B1');
    expect(sheetPart(sheets, 'Summary!Q1')?.cell).toBe('Q1');
    expect(sheetPart(sheets, 'Q1!B1')?.rows[0].cells).toEqual(['Budget', 'Concrete']);
  });

  it('ignores outside citation padding without trimming a quoted tab name', () => {
    expect(citedCellPlace(' Capex!B2 ')).toMatchObject({ sheet: 'Capex', cell: 'B2' });
    expect(citedCellPlace(" ' Capex '!B2 · rows 3-9 ")).toMatchObject({ sheet: ' Capex ', cell: 'B2' });
    expect(sheetPart(sheets, " ' Capex ' · rows 3-9 ")?.rows[0].cells).toEqual(['Padded', 'Distinct']);
  });

});

describe('worksheet selection for import', () => {
  const sheets = [
    { name: 'Cover', grid: [['Overview']] },
    { name: 'Q&A log', grid: [['Question'], ['What is the budget?']] },
    { name: 'Capex', grid: [['Work'], ['Concrete']] },
    { name: 'Empty', grid: [] },
  ];

  it('uses an explicit tab case-insensitively rather than discovering another tab', () => {
    expect(tableFrom(sheets, { sheet: 'CAPEX' })).toMatchObject({ sheet: 'Capex', rows: [['Concrete']] });
  });

  it.each(['Missing', 'Cápex', 'Capex ', 'Empty', ''])('does not fall back from an explicit tab %j', (sheet) => {
    expect(tableFrom(sheets, { sheet })).toBeNull();
  });

  it('discovers the question heading when the sheet is omitted', () => {
    expect(tableFrom(sheets)).toMatchObject({ sheet: 'Q&A log', rows: [['What is the budget?']] });
  });

  it('distinguishes a missing CSV tab from a CSV without rows', () => {
    const emptyCsv = new Uint8Array();
    expect(readCsv(emptyCsv, { sheet: 'Unknown' })).toMatchObject({
      ok: false, error: { kind: 'notFound', message: 'The requested sheet does not exist.' },
    });
    expect(readCsv(emptyCsv)).toMatchObject({ ok: false, error: { kind: 'invalid', message: 'The file has no rows' } });
  });
});

describe('what the layout model is shown of a sheet', () => {
  it('holds every row, column and cell in full: a header on row 300, 60 columns, a 500-character heading', () => {
    const wide = (row: number) => Array.from({ length: 60 }, (_, c) => `r${row}c${c}`);
    const grid = Array.from({ length: 5000 }, (_, r) => wide(r + 1));
    grid[299][59] = 'H'.repeat(500);
    const table = tableFrom([{ name: 'Log', grid }]);
    const [preview] = table!.previews;
    expect(preview.first).toBe(1);
    expect(preview.rows).toHaveLength(5000);
    expect(preview.rows[299]).toHaveLength(60);
    expect(preview.rows[299][59]).toBe('H'.repeat(500));
    expect(preview.rows[4999][59]).toBe('r5000c59');
  });
});

it('escapes a sheet name and cell paragraph without consuming literal entities', () => {
  const value = `Québec &amp; <draft> "A"'`;
  const escaped = "Québec &amp;amp; &lt;draft&gt; &quot;A&quot;'";
  const xml = spreadsheetDocument([{ name: value, rows: [[value]] }]);
  expect(xml).toContain(`table:name="${escaped}"`);
  expect(xml).toContain(`<text:p>${escaped}</text:p>`);
});

it('keeps the original decoder cause in an invalid CSV result', () => {
  const error = new Error('Decoder refused', { cause: new Error('invalid UTF-16 unit') });
  const decode = vi.spyOn(TextDecoder.prototype, 'decode').mockImplementationOnce(() => { throw error; });
  try {
    expect(readCsv(Uint8Array.of(0xff, 0xfe, 0x41))).toMatchObject({
      ok: false, error: { kind: 'invalid', message: expect.stringContaining('invalid UTF-16 unit') },
    });
  } finally {
    decode.mockRestore();
  }
});

it('reads a CSV whose first header starts with PK', () => {
  expect(readCsv(new TextEncoder().encode('PK,Question\n1,Hello\n'))).toMatchObject({
    ok: true, value: { columns: ['PK', 'Question'], rows: [['1', 'Hello']] },
  });
});

it('keeps spaces-only questions in the middle and at the end of a log', () => {
  const grid = [['Question'], ['   '], ['Terms?'], [' '], ['']];
  expect(tableFrom([{ name: 'Log', grid }], { preserveWhitespace: true })?.rows)
    .toEqual([['   '], ['Terms?'], [' ']]);
});

it('drops interior and trailing spaces-only rows from a checklist read', () => {
  const grid = [['Requirement'], ['Financials'], ['   '], ['Contracts'], [' ']];
  const read = tableFrom([{ name: 'Checklist', grid }], { headerRow: 1 });
  expect(read).toMatchObject({ rows: [['Financials'], ['Contracts']], lines: [2, 4], lastRow: 4 });
});

describe('which Q&A log files are saved as a new .xlsx', () => {
  it('saves a .csv, .xls or .xlsb log as a workbook and edits the other kinds in place', () => {
    for (const name of ['Log.csv', 'Log.xls', 'Log.XLSB']) expect(savesAsWorkbook(name)).toBe(true);
    for (const name of ['Log.xlsx', 'Log.xlsm', 'Log.ods', 'Log.txt']) expect(savesAsWorkbook(name)).toBe(false);
  });

  it('accepts an .xlsb as a log, since it is converted when updated', () => {
    expect(isWritableLogName('Log.xlsb')).toBe(true);
  });
});
