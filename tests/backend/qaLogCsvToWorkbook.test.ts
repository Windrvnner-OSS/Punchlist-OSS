// @vitest-environment node
// Updating a CSV Q&A log saves a new workbook beside it and never writes the CSV (real LibreOffice).
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { libreOfficeConverter, type Converter } from '../../src/backend/convert';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { sha256 } from '../../src/backend/qaLogFolder';
import { readZip, partText } from '../../src/backend/zipParts';
import { decodeCellText } from '../../src/domain/cellText';
import { CSV_SHEET, parseCsv } from '../../src/domain/sheets';
import { hasOffice, soffice } from './officePrerequisites';

vi.setConfig(processDeadlines('testTimeout'));

const folders: string[] = [];
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-csv-workbook-lo-'));
const converter: Converter = libreOfficeConverter({ soffice, profile });
afterAll(() => {
  for (const folder of [...folders, profile]) fs.rmSync(folder, { recursive: true, force: true });
});

function folderWith(file: string, bytes: Uint8Array | string): string {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-csv-workbook-'));
  folders.push(folder);
  fs.writeFileSync(path.join(folder, file), bytes);
  return folder;
}

const step = (row: number, col: number, value: string) => ({ kind: 'cell' as const, row, col, value });
const where = (folder: string, file: string) => ({ folder, file });
const readOptions = { sheet: CSV_SHEET, headerRow: 1 };
const names = (folder: string) => fs.readdirSync(folder).filter((name) => !name.startsWith('~')).sort();

async function stampOf(folder: string, file: string): Promise<string> {
  const read = await nodeQaLogs({ convert: converter }).read(where(folder, file), readOptions);
  if (!read.ok) throw new Error(read.error.message);
  return read.value.stamp;
}

describe.skipIf(!hasOffice)('a CSV log updated as a workbook', () => {
  it('keeps every cell exactly, adds the step, and leaves the CSV bytes alone', async () => {
    const text = [
      'No.,Question,Response',
      '007,Leading zeros kept?,=1+1',
      '008,"Say ""hi"", then go",+1',
      '009,Dash,-1',
      '010,At sign,@x',
      '011,"Two\nlines",',
      '',
      '012,Ragged',
      '013,Non-ASCII ünï 環 😀,Réponse,extra',
      '',
    ].join('\r\n');
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]);
    const folder = folderWith('Log.csv', bytes);
    const logs = nodeQaLogs({ convert: converter });
    const stamp = await stampOf(folder, 'Log.csv');
    const steps = [step(1, 2, 'Seen')];
    const saved = await logs.save({ ...where(folder, 'Log.csv'), sheet: CSV_SHEET, steps, stamp });
    expect(saved).toMatchObject({ ok: true, value: { status: 'written', archive: 'Log.csv', file: 'Log.xlsx' } });
    expect(fs.readFileSync(path.join(folder, 'Log.csv'))).toEqual(bytes);
    expect(names(folder)).toEqual(['Log.csv', 'Log.xlsx']);

    const original = parseCsv(text, undefined, { preserveLineBreaks: true });
    const sheets = await converter.sheets!(path.join(folder, 'Log.xlsx'), false, false, true);
    const grid = sheets[0].grid;
    const expected = original.map((row) => [...row]);
    expected[1][2] = 'Seen';
    expect(grid.slice(0, expected.length).map((row, index) => row.slice(0, expected[index].length))).toEqual(expected);
    for (const [r, row] of grid.entries()) {
      for (const [c, cell] of row.entries()) {
        if (r >= expected.length || c >= expected[r].length) expect(cell).toBe('');
      }
    }
    const read = await logs.read(where(folder, 'Log.xlsx'), { sheet: sheets[0].name, headerRow: 1 });
    expect(read.ok && read.value.rows[0].slice(0, 3)).toEqual(['007', 'Leading zeros kept?', 'Seen']);
  }, processTimeout);

  it('names the workbook (2) when the first name is taken and leaves that file as it is', async () => {
    const folder = folderWith('Log.csv', 'No.,Question\n1,Q?\n');
    const taken = Buffer.from('someone else’s workbook');
    fs.writeFileSync(path.join(folder, 'Log.xlsx'), taken);
    const stamp = sha256(fs.readFileSync(path.join(folder, 'Log.csv')));
    const saved = await nodeQaLogs({ convert: converter })
      .save({ ...where(folder, 'Log.csv'), sheet: CSV_SHEET, steps: [step(1, 1, 'x')], stamp });
    expect(saved).toMatchObject({ ok: true, value: { status: 'written', file: 'Log (2).xlsx' } });
    expect(fs.readFileSync(path.join(folder, 'Log.xlsx'))).toEqual(taken);
    expect(fs.readFileSync(path.join(folder, 'Log.csv'), 'utf8')).toBe('No.,Question\n1,Q?\n');
  }, processTimeout);

  it('answers later and publishes nothing when the CSV is saved while the workbook is being made', async () => {
    const folder = folderWith('Log.csv', 'No.,Question\n1,Q?\n');
    const csv = path.join(folder, 'Log.csv');
    const stamp = sha256(fs.readFileSync(csv));
    const editing: Converter = Object.assign(Object.create(converter) as Converter, {
      workbook: async (fods: string) => {
        fs.writeFileSync(csv, 'No.,Question\n1,Q? saved meanwhile\n');
        return converter.workbook!(fods);
      },
    });
    const saved = await nodeQaLogs({ convert: editing })
      .save({ ...where(folder, 'Log.csv'), sheet: CSV_SHEET, steps: [step(1, 1, 'x')], stamp });
    expect(saved).toEqual({ ok: true, value: { status: 'later', reason: 'conflict' } });
    expect(names(folder)).toEqual(['Log.csv']);
  }, processTimeout);

  it('answers later and writes nothing when the CSV changed since the stamp', async () => {
    const folder = folderWith('Log.csv', 'No.,Question\n1,Q?\n');
    const stamp = sha256(fs.readFileSync(path.join(folder, 'Log.csv')));
    fs.writeFileSync(path.join(folder, 'Log.csv'), 'No.,Question\n1,Q? edited\n');
    const saved = await nodeQaLogs({ convert: converter })
      .save({ ...where(folder, 'Log.csv'), sheet: CSV_SHEET, steps: [step(1, 1, 'x')], stamp });
    expect(saved).toEqual({ ok: true, value: { status: 'later', reason: 'conflict' } });
    expect(names(folder)).toEqual(['Log.csv']);
  }, processTimeout);

  it.each(['\u0001', '\u0000', '\u000b', '\r'])('keeps a cell with the control character %j exactly', async (ch) => {
    const text = `No.,Question\n1,"Bad ${ch} cell"\n`;
    const folder = folderWith('Log.csv', text);
    const stamp = sha256(fs.readFileSync(path.join(folder, 'Log.csv')));
    const saved = await nodeQaLogs({ convert: converter })
      .save({ ...where(folder, 'Log.csv'), sheet: CSV_SHEET, steps: [step(1, 0, 'ok')], stamp });
    expect(saved).toMatchObject({ ok: true, value: { status: 'written', file: 'Log.xlsx' } });
    const sheets = await converter.sheets!(path.join(folder, 'Log.xlsx'), false, false, true);
    expect(sheets[0].grid).toEqual([['No.', 'Question'], ['ok', `Bad ${ch} cell`]]);
    expect(fs.readFileSync(path.join(folder, 'Log.csv'), 'utf8')).toBe(text);
  }, processTimeout);

  it('keeps a CRLF line break in a cell as Office stores it, `_x000D_` before the line feed', async () => {
    const text = 'No.,Question\r\n1,"Two\r\nlines"\r\n';
    const folder = folderWith('Log.csv', text);
    const stamp = sha256(fs.readFileSync(path.join(folder, 'Log.csv')));
    const saved = await nodeQaLogs({ convert: converter })
      .save({ ...where(folder, 'Log.csv'), sheet: CSV_SHEET, steps: [step(1, 0, 'ok')], stamp });
    expect(saved).toMatchObject({ ok: true, value: { status: 'written', file: 'Log.xlsx' } });
    const sheetXml = partText(readZip(fs.readFileSync(path.join(folder, 'Log.xlsx'))), 'xl/worksheets/sheet1.xml')!;
    const stored = />(Two[^<]*lines)</.exec(sheetXml)?.[1];
    expect(stored).toBe('Two_x000D_\nlines');
    expect(decodeCellText(stored!)).toBe('Two\r\nlines');
    expect(fs.readFileSync(path.join(folder, 'Log.csv'), 'utf8')).toBe(text);
  }, processTimeout);

  it('holds a 3,000-row CSV as 3,000 rows with the step', async () => {
    const lines = Array.from({ length: 3000 }, (_, k) => `${k + 1},"Question ${k + 1}, ""quoted""",`);
    const text = ['No.,Question,Response', ...lines, ''].join('\r\n');
    const folder = folderWith('Big.csv', text);
    const logs = nodeQaLogs({ convert: converter });
    const stamp = await stampOf(folder, 'Big.csv');
    const saved = await logs.save({
      ...where(folder, 'Big.csv'), sheet: CSV_SHEET, steps: [step(2999, 2, 'last answer')], stamp,
    });
    expect(saved).toMatchObject({ ok: true, value: { status: 'written', file: 'Big.xlsx' } });
    const read = await logs.read(where(folder, 'Big.xlsx'), { sheet: CSV_SHEET, headerRow: 1 });
    if (!read.ok) throw new Error(read.error.message);
    expect(read.value.rows).toHaveLength(3000);
    expect(read.value.rows[2998]).toEqual(['2999', 'Question 2999, "quoted"', 'last answer']);
    expect(read.value.rows[0]).toEqual(['1', 'Question 1, "quoted"', '']);
    expect(fs.readFileSync(path.join(folder, 'Big.csv'), 'utf8')).toBe(text);
  }, processTimeout);
});

describe('a CSV log updated without a converter', () => {
  it('fails to build the workbook, leaves the CSV alone and makes no workbook', async () => {
    const bytes = Buffer.from('No.,Question\n1,Q?\n');
    const folder = folderWith('Log.csv', bytes);
    const saved = await nodeQaLogs({}).save({
      ...where(folder, 'Log.csv'), sheet: CSV_SHEET, steps: [step(1, 1, 'x')], stamp: sha256(bytes),
    });
    const message = expect.stringContaining('Couldn’t build the workbook');
    expect(saved).toMatchObject({ ok: false, error: { message } });
    expect(fs.readFileSync(path.join(folder, 'Log.csv'))).toEqual(bytes);
    expect(names(folder)).toEqual(['Log.csv']);
  });
});
