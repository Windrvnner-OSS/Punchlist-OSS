// A reader that fails for a moment (a timeout, LibreOffice not starting) never sets a good kept edit aside as damaged:
// only a failure typed `refused`, which the file itself causes again, files it as it is. 2,000 questions.
import { processDeadlines } from '../setup/processDeadlines';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { chained } from '../../src/domain/errors';
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { libreOfficeConverter, type Converter } from '../../src/backend/convert';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { sha256 } from '../../src/backend/qaLogFolder';
import { refusal } from '../../src/backend/refusal';
import { editXlsx } from '../../src/backend/xlsxEdit';
import { exportDocument } from '../../src/domain/sheets';
import { hasOffice as has, soffice } from './officePrerequisites';
import { cachedWorkbook } from './workbookCache';
import { asideFixtureName, later } from './qaLogWorkingFiles';
import { processTimeout } from '../deadlines';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-transient-lo-'));
const lo = libreOfficeConverter({ soffice, profile });
const N = 2000; const FILE = 'Proseware Q&A log.xlsx'; const SHEET = 'Q&A log';
const OPTIONS = { sheet: SHEET, headerRow: 1, kept: { text: 1 } };
const q = (i: number) => `Question ${i}: please confirm item ${i}.`;
const archivedAt = (folder: string) => path.join(folder, '01. Archive', 'Proseware Q&A log 2026-11-17 1000.xlsx');
const busy = Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
const workbook = cachedWorkbook(lo);

/** the real converter, except that reading a kept edit's copy (`kept0.xlsx`…) fails with the next of `errors` */
function failingOnKept(...errors: Error[]): Converter {
  let reads = 0;
  const sheets = (file: string, ...rest: [boolean?, boolean?]) => (path.basename(file).startsWith('kept')
    ? Promise.reject(errors[reads++ % errors.length])
    : lo.sheets!(file, ...rest));
  return Object.assign((...args: Parameters<Converter>) => lo(...args), { id: lo.id, sheets });
}

/** a folder with the log, an archived copy it came from, and an edit kept aside beside it */
async function keptFolder(copies = 1): Promise<{ folder: string; keptName: string; keptNames: string[] }> {
  const rows: (string | number)[][] = [['No.', 'Question', 'Response', 'Notes'],
    ...Array.from({ length: N }, (_, k) => [k + 1, q(k + 1), '', ''])];
  const base = await workbook(exportDocument(SHEET, rows));
  const theirs = editXlsx(base, SHEET, [{ kind: 'cell', row: 7, col: 2, value: 'their answer on 7' }]);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-transient-'));
  fs.mkdirSync(path.join(folder, '01. Archive'));
  fs.writeFileSync(archivedAt(folder), base);
  const attempt = (i: number) => `0a1b${String(i).padStart(4, '0')}`;
  const keptNames = Array.from({ length: copies }, (_, i) => asideFixtureName(FILE, { base, attempt: attempt(i) }));
  for (const name of keptNames) fs.writeFileSync(path.join(folder, name), theirs);
  const keptName = keptNames[0];
  fs.writeFileSync(path.join(folder, FILE), base);
  later();
  return { folder, keptName, keptNames };
}

describe.skipIf(!has)('a kept edit whose reader fails', () => {
  afterEach(() => vi.restoreAllMocks());
  const passing: [string, Error][] = [
    ['LibreOffice taking too long', new Error('it took too long')],
    ['LibreOffice stopping', new Error('exit 1')],
    ['LibreOffice not starting', new Error('LibreOffice did not start')],
    ['LibreOffice reporting nothing', new Error('nothing was reported')],
    ['a file held for a moment', busy],
    ['a failure with any other words', new Error('boom')],
  ];
  it.each(passing)('is left for the next update after %s', async (_name, error) => {
    const { folder, keptName } = await keptFolder();
    const r = await nodeQaLogs({ convert: failingOnKept(error) }).read({ folder, file: FILE }, OPTIONS);
    if (!r.ok) throw chained(r.error.message, r.error);
    expect(r.value.kept!.files.map((f) => f.name)).not.toContain(keptName);
    expect(fs.existsSync(path.join(folder, keptName))).toBe(true);
  }, processTimeout);

  it('is filed as it is when the file itself refuses to be read', async () => {
    const { folder, keptName } = await keptFolder();
    const error = refusal(new Error('it could not be read as a spreadsheet'));
    const r = await nodeQaLogs({ convert: failingOnKept(error) }).read({ folder, file: FILE }, OPTIONS);
    if (!r.ok) throw chained(r.error.message, r.error);
    expect(r.value.kept!.files.map((f) => f.name)).toEqual([keptName]);
  }, processTimeout);

  it('among 100 kept edits, only those refused are filed as they are', async () => {
    const { folder, keptNames } = await keptFolder(100);
    const converter = failingOnKept(refusal(new Error('damaged')), new Error('it took too long'), new Error('boom'));
    const r = await nodeQaLogs({ convert: converter }).read({ folder, file: FILE }, OPTIONS);
    if (!r.ok) throw chained(r.error.message, r.error);
    expect(r.value.kept!.files).toHaveLength(34);                                   // reads 0, 3, 6 … 99 were refused
    expect(r.value.kept!.files.every((f) => keptNames.includes(f.name))).toBe(true);
  }, processTimeout);

  it('is filed as it is when the archive copy it was made from has gone', async () => {
    const { folder, keptName } = await keptFolder();
    fs.rmSync(archivedAt(folder));
    const r = await nodeQaLogs({ convert: lo }).read({ folder, file: FILE }, OPTIONS);
    if (!r.ok) throw chained(r.error.message, r.error);
    expect(r.value.kept!.files.map((f) => f.name)).toEqual([keptName]);
  }, processTimeout);

  it('is filed as it is when the archive copy no longer matches', async () => {
    const { folder, keptName } = await keptFolder();
    const archived = archivedAt(folder);
    fs.writeFileSync(archived, Buffer.concat([fs.readFileSync(archived), Buffer.from('x')]));
    const r = await nodeQaLogs({ convert: lo }).read({ folder, file: FILE }, OPTIONS);
    if (!r.ok) throw chained(r.error.message, r.error);
    expect(r.value.kept!.files.map((f) => f.name)).toEqual([keptName]);
  }, processTimeout);
});

describe('a save whose edit fails', () => {
  const log = (ext: string) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-transient-save-'));
    const bytes = new Uint8Array(Buffer.from('not read by the stand-in'));
    fs.writeFileSync(path.join(folder, `log${ext}`), bytes);
    return { folder, file: `log${ext}`, stamp: sha256(bytes) };
  };
  const steps = [{ kind: 'cell' as const, row: 1, col: 1, value: 'x' }];
  const editing = (error: Error): Converter => Object.assign(
    () => Promise.reject(error), { id: 'stand-in', edit: () => Promise.reject(error) });
  it.each([
    ['LibreOffice not starting', new Error('LibreOffice did not start'), 'failed'],
    ['LibreOffice taking too long', new Error('it took too long'), 'failed'],
    ['the workbook saying no', refusal(new Error('the sheet is protected')), 'rejected'],
  ])('is %s: %s', async (_name, error, kind) => {
    const { folder, file, stamp } = log('.ods');
    const r = await nodeQaLogs({ convert: editing(error) }).save({ folder, file, sheet: SHEET, steps, stamp });
    expect(!r.ok && r.error.kind).toBe(kind);
  });
  it('keeps the nested cause when a workbook edit fails', async () => {
    const { folder, file, stamp } = log('.ods');
    try {
      const converter = editing(new Error('Converter failed', { cause: new Error('profile could not be opened') }));
      const outcome = await nodeQaLogs({ convert: converter }).save({ folder, file, sheet: SHEET, steps, stamp });
      expect(outcome).toMatchObject({
        ok: false, error: { kind: 'failed', message: expect.stringContaining('profile could not be opened') },
      });
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
  it('is failed, not rejected, when a workbook LibreOffice must edit hits a passing failure', async () => {
    const { folder, file, stamp } = log('.xlsx');                       // not a zip, so LibreOffice edits it
    const converter = editing(new Error('LibreOffice did not start'));
    const r = await nodeQaLogs({ convert: converter }).save({ folder, file, sheet: SHEET, steps, stamp });
    expect(!r.ok && r.error.kind).toBe('failed');
  });
  it('is rejected when a CSV log\'s own text is not valid', async () => {
    const { folder, file } = log('.csv');
    const bad = new Uint8Array([0xff, 0xfe, 0x41]);
    fs.writeFileSync(path.join(folder, file), bad);
    const r = await nodeQaLogs({}).save({ folder, file, sheet: SHEET, steps, stamp: sha256(bad) });
    expect(!r.ok && r.error.kind).toBe('rejected');
  });
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;

it('notes the queued filename and the original transient read failure without settling the edit', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-queued-note-'));
  const file = FILE.replace('.xlsx', '.xls');
  const archive = archivedAt(folder).replace('.xlsx', '.xls');
  const base = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  const keptName = asideFixtureName(file, { base });
  const cause = new Error('Workbook read failed', { cause: new Error('edit is locked by another process') });
  const read = vi.fn(async (file: string) => {
    if (path.basename(file).startsWith('kept')) throw cause;
    return [{ name: SHEET, grid: [['No.', 'Question'], ['1', 'A question?']] }];
  });
  const convert: Converter = Object.assign(async () => '', { id: 'stand-in', sheets: read });
  const note = vi.fn();
  installErrorNotes(note);
  try {
    fs.mkdirSync(path.dirname(archive));
    fs.writeFileSync(archive, base);
    fs.writeFileSync(path.join(folder, file), base);
    fs.writeFileSync(path.join(folder, keptName), Buffer.concat([base, Buffer.from('kept edit')]));
    later();
    const result = await nodeQaLogs({ convert }).read({ folder, file }, OPTIONS);
    expect(result).toMatchObject({ ok: true, value: { kept: { files: [] } } });
    expect(note).toHaveBeenCalledWith({
      what: expect.stringContaining(keptName),
      text: expect.stringContaining('edit is locked by another process'),
    });
  } finally {
    vi.restoreAllMocks();
    installErrorNotes(undefined);
    fs.rmSync(folder, { recursive: true, force: true });
  }
}, processTimeout);
