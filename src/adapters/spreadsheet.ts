/**
 * Spreadsheets in the browser stand-in, which has no LibreOffice: it reads and writes CSV only. The app itself reads and
 * writes every spreadsheet through LibreOffice (backend/spreadsheets).
 */
import { citedCellPlace, readCsv } from '../domain/sheets';
import type { SpreadsheetCodec } from '../ports';
import { ok, fail } from '../domain/result';

const quote = (v: string | number) => { const s = String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

export const csvCodec: SpreadsheetCodec = {
  async read(bytes, name, opts) {
    if (!/\.csv$/i.test(name)) return fail({ kind: 'invalid', message: 'The stand-in reads .csv files only; the app reads every spreadsheet through LibreOffice' });
    return readCsv(bytes, opts);
  },
  // with a byte-order mark, so Excel opens it as UTF-8
  async write(_sheet, rows) { return ok({ bytes: new TextEncoder().encode('﻿' + rows.map((r) => r.map(quote).join(',')).join('\r\n') + '\r\n'), ext: 'csv' as const }); },
};

/** The demo shows sample rows around the cited cell, or its default reference line (#1889). */
export function mockSheetPage(name: string, loc: string) {
  const place = citedCellPlace(loc);
  const cell = place?.cell;
  const at = place ? place.row + 1 : 12;
  const otherCols = ['B', 'C', 'D', 'E', 'F'];
  const rows: { r: number; cells: string[] }[] = [];
  for (let row = Math.max(1, at - 8); row <= at + 8; row++) {
    const label = row === at ? 'Referenced line' : `Line ${row}`;
    const cells = [label, ...otherCols.map((col) => col + row === cell ? '140.0' : '')];
    rows.push({ r: row, cells });
  }
  return { kind: 'sheet' as const, name, cols: ['A', ...otherCols], rows, cell };
}
