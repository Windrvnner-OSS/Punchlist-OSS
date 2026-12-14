// Shared setup for the tests of an edit kept aside in a Q&A log's folder (qaLogKept*.test.ts).
import { diligenceQuestions } from '../backend/dealList';
import { expectOk } from '../expectOk';
import { expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trackPaths } from '../backend/openedPaths';
import { soffice } from '../backend/officePrerequisites';
import { cachedWorkbook } from '../backend/workbookCache';
import { Store } from '../../src/app/store';
import { memRepo, disk } from '../adapters/memRepo';
import { MemoryLocal } from '../adapters/local';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { CreateDeal } from '../../src/app/commands/deals';
import { SetResponse } from '../../src/app/commands/questions';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { dealQuestions, FIRM } from '../../src/app/state';
import { keepImportedLog, updateQaLog } from '../../src/app/qaLog';
import { prepareImport, suggestMapping } from '../../src/domain/importExport';
import { exportDocument, type SheetEdit } from '../../src/domain/sheets';
import { chained } from '../../src/domain/errors';
import { sha256 } from '../../src/backend/qaLogFolder';
import { libreOfficeConverter } from '../../src/backend/convert';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import { editXlsx } from '../../src/backend/xlsxEdit';

export let t = 0;
export const clock = { now: () => new Date(Date.UTC(2026, 10, 17, 10, 0, 0, t++)).toISOString() };
export let seq = 0;
export const ids = { next: (p: string) => `${p}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };

export const lo = libreOfficeConverter({
  soffice, profile: fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-kept-app-lo-')),
});
export const logs = nodeQaLogs({ convert: lo });
export const workbook = cachedWorkbook(lo);
export const N = 2000;
export const SHEET = 'Sheet1';
export const FILE = 'Proseware Q&A log.xlsx';
export const CSV_FILE = 'Proseware Q&A log.csv';
export const columns = ['No.', 'Question', 'Response', 'Team notes'];
// The CSV fixture is written raw, so use requests that do not need CSV quoting.
export const wording = diligenceQuestions().filter((text) => !/[",]/.test(text));
export const text = (number: number) => wording[number - 1];
export const ARC = '01. Archive';
export let answers = 0;
export const tableRows = Array.from({ length: N }, (_, k) => [k + 1, text(k + 1), '', '']);
export const baseBook = () => workbook(exportDocument(SHEET, [columns, ...tableRows]));

export async function setup(logFile = FILE) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-qalog-kept-'));
  const rows = tableRows.map((row) => row.map(String));
  if (logFile === FILE) {
    fs.writeFileSync(path.join(folder, FILE), await baseBook());
  } else {
    fs.writeFileSync(path.join(folder, logFile), csvText([columns, ...rows]));
  }
  const opts = { latency: [0, 0] as [number, number] };
  const repo = memRepo(clock.now, disk());
  const store = new Store({
    repo,
    ai: mockAi(opts, repo),
    docs: mockDocuments(opts),
    fs: {},
    sheets: libreOfficeSheets(lo),
    session: mockSession(opts),
    local: new MemoryLocal(),
    qaLogs: logs,
    clock,
    ids,
  });
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.keys(store.get().deals)[0];
  await store.loadDeal(dealId);
  // Only the complete log is setup; every save and race below still uses the real files.
  const imported = prepareImport(rows, suggestMapping(columns)).rows.map((row) => ({ ...row, askedBy: FIRM }));
  const seeded = await store.dispatch(ImportQuestions, { dealId, rows: imported }, { quiet: true });
  expectOk(seeded);
  expectOk(await keepImportedLog(store, dealId, {
    path: path.join(folder, logFile), sheet: SHEET, headerRow: 1, columns, mapping: suggestMapping(columns),
    make: true, rows,
  }));
  const q = (i: number) => dealQuestions(store.get(), dealId).find((x) => x.text === text(i))!;
  return { folder, store, dealId, q };
}
export const csvText = (grid: string[][]) => grid.map((row) => row.join(',')).join('\r\n') + '\r\n';
/** a version of the workbook with some cells set (row, col, value; the heading row is row 0) and rows added below */
export const edited = (
  bytes: Uint8Array, cells: [number, number, string | number][], add: (string | number)[][] = [],
) => {
  const steps: SheetEdit[] = [];
  if (add.length) steps.push({ kind: 'rows', after: N, count: add.length });
  for (const [at, row] of add.entries()) {
    for (const [col, value] of row.entries()) steps.push({ kind: 'cell', row: N + 1 + at, col, value });
  }
  for (const [row, col, value] of cells) steps.push({ kind: 'cell', row, col, value });
  return editXlsx(bytes, SHEET, steps);
};
/** the log's rows below the headings, read as the app reads them */
export async function rowsOf(folder: string, file: string) {
  const read = await logs.read({ folder, file }, { sheet: SHEET, headerRow: 1 });
  if (!read.ok) throw chained(read.error.message, read.error);
  return read.value.rows;
}
export const kept = (folder: string) => fs.readdirSync(folder).filter((name) => {
  if (!/^~qa-log-.*\.(old|kept|left)$/.test(name)) return false;
  const hash = name.split('.').at(-2);
  return hash !== sha256(fs.readFileSync(path.join(folder, name)));
});
export const archive = (folder: string) => fs.readdirSync(path.join(folder, ARC), { withFileTypes: true })
  .filter((entry) => entry.isFile()).map((entry) => entry.name).sort()
  .map((n) => ({ n, bytes: fs.readFileSync(path.join(folder, ARC, n)) }));
export const filed = (folder: string) => archive(folder).filter((a) => a.n.includes('saved meanwhile'));
export function expectFiledCopy(folder: string, count = 1): void {
  const remaining = kept(folder);
  expect(remaining).toHaveLength(count);
  const archived = archive(folder).map(({ bytes }) => bytes);
  for (const name of remaining) {
    const bytes = fs.readFileSync(path.join(folder, name));
    expect(archived.some((copy) => copy.equals(bytes))).toBe(true);
  }
}
/** the archive refuses the "saved meanwhile" copy (EACCES) until the spy is restored */
export function refuseFiledCopy(): void {
  const write = fs.writeFileSync;
  const where = trackPaths();
  const refusing: typeof fs.writeFileSync = (p, data, o) => {
    if (where(p).includes('saved meanwhile')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return write(p, data, o);
  };
  vi.spyOn(fs, 'writeFileSync').mockImplementation(refusing);
}
/** a coarse clock: every file made so far reads as made at `at`, and the files made after it as two minutes later */
export function coarseClockAfter(at: number): void {
  const stat = fs.statSync;
  const spy = vi.spyOn(fs, 'statSync');
  const coarse = (f: fs.PathLike, o?: never) => {
    const s = stat(f, o) as fs.Stats;
    return s && s.ctimeMs <= at ? Object.assign(Object.create(Object.getPrototypeOf(s)), s, { ctimeMs: at }) : s;
  };
  spy.mockImplementation(coarse as never);
  const wait = Date.now() + 20;
  while (Date.now() < wait) { /* the next files are later */ }
  spy.mockImplementation(((f: fs.PathLike, o?: never) => {
    const s = coarse(f, o) as fs.Stats;
    return s && s.ctimeMs > at
      ? Object.assign(Object.create(Object.getPrototypeOf(s)), s, { ctimeMs: s.ctimeMs + 2 * 60_000 })
      : s;
  }) as never);
}

export type Peer = (bytes: Uint8Array) => Uint8Array;
/**
 * An update whose save is raced: as it moves the log aside, sroe's save lands on the file moved (`sroe`, from the
 * log as it was) and someone makes a new file at the log's name (`lroe`, from the same version); the archive refuses
 * sroe's "saved meanwhile" copy (EACCES). Their edit is then only in the folder, under the save's working name.
 */
export async function raced(folder: string, store: Store, dealId: string, sroe: Peer, lroe: Peer) {
  // the app has something to write, so the update saves: an answer to the last question
  const last = dealQuestions(store.get(), dealId).find((x) => x.text === text(N))!;
  await store.dispatch(SetResponse, { dealId, questionId: last.id, response: `App answer ${++answers}` });
  const log = path.join(folder, FILE);
  const real = fs.renameSync;
  let n = 0;
  vi.spyOn(fs, 'renameSync').mockImplementation(((a: fs.PathLike, b: fs.PathLike) => {
    const was = String(a) === log && ++n === 1 ? fs.readFileSync(log) : null;
    real(a, b);
    if (was !== null) {
      fs.writeFileSync(b, sroe(was));
      fs.writeFileSync(log, lroe(was));
    }
  }) as typeof fs.renameSync);
  refuseFiledCopy();
  const previous = new Set(kept(folder));
  const result = await updateQaLog(store, dealId);
  vi.restoreAllMocks();
  expect(result).toMatchObject({ kind: 'retrying' });
  expect(kept(folder).filter((name) => !previous.has(name))).toHaveLength(1);
}
export const same: Peer = (bytes) => bytes;
export const onThree: Peer = (bytes) => edited(bytes, [[3, 2, 'sroe on 3']]);
