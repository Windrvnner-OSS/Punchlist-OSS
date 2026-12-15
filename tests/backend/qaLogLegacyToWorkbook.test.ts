// @vitest-environment node
// Updating an .xls or .xlsb Q&A log saves a new .xlsx beside it and never writes the original (real LibreOffice).
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { libreOfficeConverter, type Converter } from '../../src/backend/convert';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { sha256 } from '../../src/backend/qaLogFolder';
import { runSyncOutput } from '../processChild';
import { partText, readZip, setPart, writeZip } from '../../src/backend/zipParts';
import { hasOffice, soffice } from './officePrerequisites';

vi.setConfig(processDeadlines('testTimeout'));

const folders: string[] = [];
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-legacy-workbook-lo-'));
const converter: Converter = libreOfficeConverter({ soffice, profile });
afterAll(() => {
  for (const folder of [...folders, profile]) fs.rmSync(folder, { recursive: true, force: true });
});

const step = (row: number, col: number, value: string) => ({ kind: 'cell' as const, row, col, value });
const where = (folder: string, file: string) => ({ folder, file });
const names = (folder: string) => fs.readdirSync(folder).filter((name) => !name.startsWith('~')).sort();
const bytesOf = (folder: string, file: string) => fs.readFileSync(path.join(folder, file));
const stampOf = (folder: string, file: string) => sha256(bytesOf(folder, file));

function newFolder(): string {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-legacy-workbook-'));
  folders.push(folder);
  return folder;
}

/** A flat OpenDocument workbook of two tabs: the log and a Notes tab. */
function flatWorkbook(rows: number): string {
  const text = (value: string) =>
    `<table:table-cell office:value-type="string"><text:p>${value}</text:p></table:table-cell>`;
  const row = (cells: string) => `<table:table-row>${cells}</table:table-row>`;
  const logRows = Array.from({ length: rows }, (_, k) => row(
    `<table:table-cell office:value-type="float" office:value="${k + 1}"/>${text(`Question ${k + 1}`)}${text('')}` +
    text('')));
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
    'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" ' +
    'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ' +
    'office:mimetype="application/vnd.oasis.opendocument.spreadsheet" office:version="1.2"><office:body>' +
    '<office:spreadsheet><table:table table:name="Q&amp;A log">' +
    row(`${text('No.')}${text('Question')}${text('Response')}${text('Check')}`) + logRows.join('') +
    `</table:table><table:table table:name="Notes">${row(text('Kept note'))}</table:table>` +
    '</office:spreadsheet></office:body></office:document>';
}

/** The workbook above with a formula in D2, as the log tab stores it. */
async function workbookWithFormula(rows: number): Promise<Uint8Array> {
  const zip = readZip(await converter.workbook!(flatWorkbook(rows)));
  const xml = partText(zip, 'xl/worksheets/sheet1.xml')!;
  const withoutD2 = xml.replace(/<c r="D2"[^>]*?(\/>|>[\s\S]*?<\/c>)/, '');
  const formula = '<c r="D2"><f>A2+1</f><v>2</v></c>';
  setPart(zip, 'xl/worksheets/sheet1.xml', withoutD2.replace(/(<row r="2"[^>]*>[\s\S]*?)(<\/row>)/, `$1${formula}$2`));
  return writeZip(zip);
}

/** The workbook above as a real .xls, made by LibreOffice. */
async function xlsLog(rows = 2): Promise<{ folder: string; file: string }> {
  const folder = newFolder();
  const xlsx = path.join(folder, 'Source.xlsx');
  fs.writeFileSync(xlsx, await workbookWithFormula(rows));
  runSyncOutput(soffice, [
    `-env:UserInstallation=file://${folder}/conversion`, '--headless', '--convert-to', 'xls', '--outdir', folder, xlsx,
  ], { stdio: 'ignore', timeout: processTimeout });
  fs.rmSync(xlsx);
  fs.rmSync(path.join(folder, 'conversion'), { recursive: true, force: true });
  fs.renameSync(path.join(folder, 'Source.xls'), path.join(folder, 'Log.xls'));
  return { folder, file: 'Log.xls' };
}

function xlsbLog(): { folder: string; file: string } {
  const folder = newFolder();
  fs.copyFileSync(path.join(__dirname, '../fixtures/two-sheets.xlsb'), path.join(folder, 'Log.xlsb'));
  return { folder, file: 'Log.xlsb' };
}

describe.skipIf(!hasOffice)('an .xls log updated as a workbook', () => {
  it('saves Log.xlsx with the step, keeps the formula and the other tab, and leaves the .xls bytes alone', async () => {
    const { folder, file } = await xlsLog();
    const before = bytesOf(folder, file);
    const saved = await nodeQaLogs({ convert: converter })
      .save({ ...where(folder, file), sheet: 'Q&A log', steps: [step(1, 2, 'Seen')], stamp: stampOf(folder, file) });
    expect(saved).toMatchObject({ ok: true, value: { status: 'written', archive: 'Log.xls', file: 'Log.xlsx' } });
    expect(bytesOf(folder, file)).toEqual(before);
    expect(names(folder)).toEqual(['Log.xls', 'Log.xlsx']);
    const sheets = await converter.sheets!(path.join(folder, 'Log.xlsx'), false, true);
    expect(sheets.map((sheet) => sheet.name)).toEqual(['Q&A log', 'Notes']);
    expect(sheets[0].grid[1]).toEqual(['1', 'Question 1', 'Seen', '=A2+1']);
    expect(sheets[1].grid).toEqual([['Kept note']]);
  }, processTimeout);

  it('names the workbook (2) when Log.xlsx is taken and leaves that file as it is', async () => {
    const { folder, file } = await xlsLog();
    const taken = Buffer.from('someone else’s workbook');
    fs.writeFileSync(path.join(folder, 'Log.xlsx'), taken);
    const saved = await nodeQaLogs({ convert: converter })
      .save({ ...where(folder, file), sheet: 'Q&A log', steps: [step(1, 2, 'x')], stamp: stampOf(folder, file) });
    expect(saved).toMatchObject({ ok: true, value: { status: 'written', file: 'Log (2).xlsx' } });
    expect(bytesOf(folder, 'Log.xlsx')).toEqual(taken);
  }, processTimeout);

  it('refuses to write over a formula cell and makes no workbook', async () => {
    const { folder, file } = await xlsLog();
    const saved = await nodeQaLogs({ convert: converter })
      .save({ ...where(folder, file), sheet: 'Q&A log', steps: [step(1, 3, 'x')], stamp: stampOf(folder, file) });
    expect(saved).toMatchObject({ ok: false, error: { kind: 'rejected' } });
    expect(names(folder)).toEqual(['Log.xls']);
  }, processTimeout);

  it('answers later and writes nothing while the .xls is open in Excel', async () => {
    const { folder, file } = await xlsLog();
    fs.writeFileSync(path.join(folder, `~$${file}`), '');
    const saved = await nodeQaLogs({ convert: converter })
      .save({ ...where(folder, file), sheet: 'Q&A log', steps: [step(1, 2, 'x')], stamp: stampOf(folder, file) });
    expect(saved).toEqual({ ok: true, value: { status: 'later', reason: 'busy' } });
    expect(names(folder)).toEqual([file]);
  }, processTimeout);

  it('answers later and publishes nothing when the .xls is opened while the workbook is being made', async () => {
    const { folder, file } = await xlsLog();
    const stamp = stampOf(folder, file);
    const opening: Converter = Object.assign(Object.create(converter) as Converter, {
      previewWorkbook: async (at: string) => {
        fs.writeFileSync(path.join(folder, `~$${file}`), '');
        return converter.previewWorkbook!(at);
      },
    });
    const saved = await nodeQaLogs({ convert: opening })
      .save({ ...where(folder, file), sheet: 'Q&A log', steps: [step(1, 2, 'x')], stamp });
    expect(saved).toEqual({ ok: true, value: { status: 'later', reason: 'busy' } });
    expect(names(folder)).toEqual([file]);
  }, processTimeout);

  it('answers later and writes nothing when the .xls changed since the stamp', async () => {
    const { folder, file } = await xlsLog();
    const stamp = stampOf(folder, file);
    fs.appendFileSync(path.join(folder, file), 'x');
    const saved = await nodeQaLogs({ convert: converter })
      .save({ ...where(folder, file), sheet: 'Q&A log', steps: [step(1, 2, 'x')], stamp });
    expect(saved).toEqual({ ok: true, value: { status: 'later', reason: 'conflict' } });
    expect(names(folder)).toEqual(['Log.xls']);
  }, processTimeout);

  it('answers later and publishes nothing when the .xls is saved while the workbook is being made', async () => {
    const { folder, file } = await xlsLog();
    const stamp = stampOf(folder, file);
    const editing: Converter = Object.assign(Object.create(converter) as Converter, {
      previewWorkbook: async (at: string) => {
        const made = await converter.previewWorkbook!(at);
        fs.appendFileSync(path.join(folder, file), 'x');
        return made;
      },
    });
    const saved = await nodeQaLogs({ convert: editing })
      .save({ ...where(folder, file), sheet: 'Q&A log', steps: [step(1, 2, 'x')], stamp });
    expect(saved).toEqual({ ok: true, value: { status: 'later', reason: 'conflict' } });
    expect(names(folder)).toEqual(['Log.xls']);
  }, processTimeout);

  it('fails with a plain error and no workbook when the converter cannot re-export workbooks', async () => {
    const { folder, file } = await xlsLog();
    const without = Object.assign(Object.create(converter) as Converter, { previewWorkbook: undefined });
    const saved = await nodeQaLogs({ convert: without })
      .save({ ...where(folder, file), sheet: 'Q&A log', steps: [step(1, 2, 'x')], stamp: stampOf(folder, file) });
    expect(saved).toMatchObject({ ok: false, error: { kind: 'failed' } });
    expect(names(folder)).toEqual(['Log.xls']);
  }, processTimeout);

  it('holds a 2,500-row .xls as 2,500 rows with the step', async () => {
    const { folder, file } = await xlsLog(2500);
    const logs = nodeQaLogs({ convert: converter });
    const saved = await logs.save({
      ...where(folder, file), sheet: 'Q&A log', steps: [step(2499, 2, 'last answer')], stamp: stampOf(folder, file),
    });
    expect(saved).toMatchObject({ ok: true, value: { status: 'written', file: 'Log.xlsx' } });
    const read = await logs.read(where(folder, 'Log.xlsx'), { sheet: 'Q&A log', headerRow: 1 });
    if (!read.ok) throw new Error(read.error.message);
    expect(read.value.rows).toHaveLength(2500);
    expect(read.value.rows[2498].slice(0, 3)).toEqual(['2499', 'Question 2499', 'last answer']);
  }, processTimeout);
});

describe.skipIf(!hasOffice)('an .xlsb log updated as a workbook', () => {
  it('saves Log.xlsx with the step, keeps the other tab, and leaves the .xlsb bytes alone', async () => {
    const { folder, file } = xlsbLog();
    const before = bytesOf(folder, file);
    const saved = await nodeQaLogs({ convert: converter })
      .save({ ...where(folder, file), sheet: 'Q&A log', steps: [step(1, 1, 'Edited')], stamp: stampOf(folder, file) });
    expect(saved).toMatchObject({ ok: true, value: { status: 'written', archive: 'Log.xlsb', file: 'Log.xlsx' } });
    expect(bytesOf(folder, file)).toEqual(before);
    const sheets = await converter.sheets!(path.join(folder, 'Log.xlsx'));
    expect(sheets.map((sheet) => sheet.name)).toEqual(['Notes', 'Q&A log']);
    expect(sheets[1].grid[1]).toEqual(['1', 'Edited']);
  }, processTimeout);
});

describe.skipIf(!hasOffice)('an .xls log holding a line break in a cell', () => {
  it('keeps the line break exactly in the workbook', async () => {
    const folder = newFolder();
    const csv = path.join(folder, 'S.csv');
    fs.writeFileSync(csv, 'No.,Question\r\n1,"Two\r\nlines"\r\n2,B\r\n');
    runSyncOutput(soffice, [
      `-env:UserInstallation=file://${folder}/p`, '--headless', '--convert-to', 'xls', '--outdir', folder, csv,
    ], { stdio: 'ignore', timeout: processTimeout });
    const xls = path.join(folder, 'S.xls');
    const saved = await nodeQaLogs({ convert: converter })
      .save({ ...where(folder, 'S.xls'), sheet: 'S', steps: [step(2, 1, 'x')], stamp: stampOf(folder, 'S.xls') });
    expect(saved).toMatchObject({ ok: true, value: { status: 'written', file: 'S.xlsx' } });
    const sheets = await converter.sheets!(path.join(folder, 'S.xlsx'), false, false, true);
    expect(sheets[0].grid).toEqual([['No.', 'Question'], ['1', 'Two\nlines'], ['2', 'x']]);
    expect(fs.existsSync(xls)).toBe(true);
  }, processTimeout);
});
