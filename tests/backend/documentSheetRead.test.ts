// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { libreOfficeConverter, type Converter } from '../../src/backend/convert';
import { hashBytes } from '../../src/backend/documents';
import { resultValue } from '../../src/domain/result';
import type { SheetPreviewOptions, SheetReadResult, SheetRectangle } from '../../src/ports/sheetRead';
import { idOf, keepLines, pc, put, tmp } from './docsKit';
import { pagingWorkbook } from './fixtures/sheetDisplayWorkbook';
import { hasOffice, soffice } from './officePrerequisites';

function indexedSheet(name: string, bytes: Uint8Array, root = tmp(), convert: Converter | null = null) {
  const vdr = path.join(root, 'vdr');
  const file = path.join(vdr, name);
  put(vdr, name, bytes);
  const docId = idOf(bytes);
  keepLines(root, [{
    v: 1, pc: 'office', at: '2026-11-01T00:00:00.000Z', docId, hash: hashBytes(bytes),
    name, folder: vdr, rel: name, size: bytes.length,
  }]);
  const { docs } = pc(root, 'office', undefined, { convert });
  return { file, read: (options: SheetPreviewOptions = {}) => docs.readSheet('d1', { doc: name, docId }, options) };
}

function expectPage(page: SheetReadResult, whole: SheetReadResult, range: SheetRectangle) {
  expect(page.rectangle).toEqual(range);
  const { rows, columns } = range;
  expect(page.cells).toEqual(whole.cells.filter(({ row, column }) =>
    row >= rows.first && row <= rows.last && column >= columns.first && column <= columns.last));
}

it('reads complete CSV sheets and caller-selected ranges at deal scale', async () => {
  const rows = Array.from({ length: 85000 }, (_, index) => {
    if (index === 69999) return ',,,0070000' + ','.repeat(16);
    if (index === 84999) return ','.repeat(19) + '  Final value  ';
    return 'Revenue reconciling item,' + ','.repeat(18);
  });
  const { read } = indexedSheet('Large.csv', Buffer.from(rows.join('\r\n')));
  const ranges = [
    { rows: { first: 1, last: 70000 }, columns: { first: 1, last: 10 } },
    { rows: { first: 1, last: 70000 }, columns: { first: 11, last: 20 } },
    { rows: { first: 70001, last: 85000 }, columns: { first: 1, last: 10 } },
    { rows: { first: 70001, last: 85000 }, columns: { first: 11, last: 20 } },
  ];
  const readTimed = async (options: SheetPreviewOptions = {}) => {
    const start = performance.now();
    const result = resultValue(await read(options));
    console.info({ range: result.rectangle, elapsedMs: Math.round(performance.now() - start) });
    return result;
  };
  console.info({
    command: 'npx vitest run tests/backend/documentSheetRead.test.ts -t "at deal scale" --reporter=verbose',
    source: 'CSV', rows: 85000, columns: 20, node: process.version,
    machine: { platform: os.platform(), release: os.release(), architecture: os.arch(), cpu: os.cpus()[0]?.model },
  });
  const whole = await readTimed();
  expect(whole).toMatchObject({ sheet: 'Sheet1', rowCount: 85000, columnCount: 20 });
  expect(whole.cells).toHaveLength(85000);
  expect(whole.cells[69999]).toEqual({ row: 70000, column: 4, style: 0, text: '0070000', type: 'string' });
  expect(whole.cells.at(-1)).toEqual({ row: 85000, column: 20, style: 0, text: '  Final value  ', type: 'string' });
  let covered = 0;
  for (const range of ranges) {
    const page = await readTimed(range);
    expectPage(page, whole, range);
    covered += page.cells.length;
  }
  expect(covered).toBe(whole.cells.length);
});

it('refuses changed bytes even when the locator still resolves the indexed revision', async () => {
  const { file, read } = indexedSheet('Revision.csv', Buffer.from('first'));
  const time = new Date('2026-11-01T00:00:00Z');
  fs.utimesSync(file, time, time);
  expect(resultValue(await read()).cells[0].text).toBe('first');
  // Leave the locator's size/mtime fingerprint unchanged across both rewrites.
  fs.writeFileSync(file, 'other');
  fs.utimesSync(file, time, time);
  expect(await read()).toMatchObject({ ok: false, error: { kind: 'conflict' } });
  fs.writeFileSync(file, 'first');
  fs.utimesSync(file, time, time);
  expect(resultValue(await read()).cells[0].text).toBe('first');
});

it.skipIf(!hasOffice)('reads complete workbooks and caller-selected ranges with LibreOffice', async () => {
  const root = tmp();
  const convert = libreOfficeConverter({ soffice, profile: path.join(root, 'profile') });
  const { read } = indexedSheet('Large.xlsx', pagingWorkbook(2048, 27), root, convert);
  const whole = resultValue(await read());
  expect(whole).toMatchObject({ sheet: 'Display', rowCount: 2048, columnCount: 27 });
  expect(whole.cells).toHaveLength(2048 * 27);
  expect(whole.cells.at(-1)).toMatchObject({ row: 2048, column: 27, text: 'Entry AA2048' });
  let covered = 0;
  for (const rows of [{ first: 1, last: 1024 }, { first: 1025, last: 2048 }]) {
    for (const columns of [{ first: 1, last: 13 }, { first: 14, last: 27 }]) {
      const rectangle = { rows, columns };
      const page = resultValue(await read(rectangle));
      expectPage(page, whole, rectangle);
      covered += page.cells.length;
    }
  }
  expect(covered).toBe(whole.cells.length);
}, 60_000);

it.skipIf(!hasOffice)('converts a workbook for its display text once, however many rectangles read it', async () => {
  const root = tmp();
  const real = libreOfficeConverter({ soffice, profile: path.join(root, 'profile') });
  let conversions = 0;
  const counting = (...args: Parameters<NonNullable<Converter['sheets']>>) => {
    conversions += 1;
    return real.sheets!(...args);
  };
  const run = (...args: Parameters<Converter>) => real(...args);
  const convert: Converter = Object.assign(run, real, { sheets: counting });
  const { read } = indexedSheet('Large.xlsx', pagingWorkbook(64, 4), root, convert);
  const columns = { first: 1, last: 4 };
  const rectangles = [{ first: 1, last: 32 }, { first: 33, last: 64 }].map((rows) => ({ rows, columns }));
  for (const rectangle of rectangles) resultValue(await read(rectangle));
  expect(conversions).toBe(1);
}, 60_000);

it.skipIf(!hasOffice)('opens sheets by file order, exact name and citation with LibreOffice', async () => {
  const root = tmp();
  const convert = libreOfficeConverter({ soffice, profile: path.join(root, 'profile') });
  const bytes = fs.readFileSync(path.join(__dirname, 'fixtures', 'SheetFormatting.xlsx'));
  const { read } = indexedSheet('Formatting.xlsx', bytes, root, convert);
  const whole = resultValue(await read());
  expect(whole.sheetNames).toEqual(['Quarter 1', "Owner's \"Notes\""]);
  expect(whole.sheet).toBe('Quarter 1');
  expect(resultValue(await read({ sheet: "Owner's \"Notes\"" }))).toMatchObject({ rectangle: null, cells: [] });
  const cited = resultValue(await read({ loc: "'Quarter 1'!$D$3" }));
  expect(cited.cited).toMatchObject({ row: 3, column: 4, text: '123', hidden: true });
  expect(await read({ sheet: 'Missing' })).toMatchObject({ error: { kind: 'invalid' } });
}, 60_000);

it.skipIf(!hasOffice)('uses the cited sheet of a legacy workbook after re-export with LibreOffice', async () => {
  const root = tmp();
  const convert = libreOfficeConverter({ soffice, profile: path.join(root, 'profile') });
  const bytes = fs.readFileSync(path.join(__dirname, '../fixtures/two-sheets.xlsb'));
  const { read } = indexedSheet('Two sheets.xlsb', bytes, root, convert);
  expect(resultValue(await read()).sheet).toBe('Notes');
  const selected = resultValue(await read({ loc: "'Q&A log'!$B$2 · source" }));
  expect(selected.sheet).toBe('Q&A log');
  expect(selected.cited).toMatchObject({ row: 2, column: 2, text: 'Line one\nline two, with a comma' });
}, 60_000);
