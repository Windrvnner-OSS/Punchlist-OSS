// An edit saved over the Q&A log just before an update moved it aside, kept in the log's folder because a new file
// took the log's name and the archive refused a copy of it, comes back at the next update: cell by cell, against the
// archive copy it was made from. The app's Store on the real log files code and real LibreOffice, an .xlsx log of
// 2,000 questions in a temporary folder; the other people's saves and the archive's refusal are stand-ins.
// A .csv log is never rewritten: the first test has the update save it as a new workbook beside it, with the
// retained edit merged into that workbook, and the CSV left as it was.
import { diligenceQuestions } from '../backend/dealList';
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import { expectOk } from '../expectOk';
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trackPaths } from '../backend/openedPaths';
import { hasOffice, soffice } from '../backend/officePrerequisites';
import { cachedWorkbook } from '../backend/workbookCache';
import { Store } from '../../src/app/store';
import { memRepo, disk } from '../adapters/memRepo';
import { MemoryLocal } from '../adapters/local';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { CreateDeal } from '../../src/app/commands/deals';
import { SetResponse } from '../../src/app/commands/questions';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { RecordQaLogExport } from '../../src/app/commands/qaLogs';
import { dealQuestions, FIRM } from '../../src/app/state';
import { keepImportedLog, updateQaLog } from '../../src/app/qaLog';
import type { KeptAsk } from '../../src/domain/keptMerge';
import { prepareImport, suggestMapping } from '../../src/domain/importExport';
import { exportDocument, type SheetEdit } from '../../src/domain/sheets';
import { chained } from '../../src/domain/errors';
import { sha256 } from '../../src/backend/qaLogFolder';
import { libreOfficeConverter } from '../../src/backend/convert';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import { editXlsx } from '../../src/backend/xlsxEdit';
import { asideFixtureName, later } from '../backend/qaLogWorkingFiles';
import { fail } from '../../src/domain/result';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;

let t = 0;
const clock = { now: () => new Date(Date.UTC(2026, 10, 17, 10, 0, 0, t++)).toISOString() };
let seq = 0;
const ids = { next: (p: string) => `${p}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };

const lo = libreOfficeConverter({ soffice, profile: fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-kept-app-lo-')) });
const logs = nodeQaLogs({ convert: lo });
const workbook = cachedWorkbook(lo);
const N = 2000;
const SHEET = 'Sheet1';
const FILE = 'Proseware Q&A log.xlsx';
const CSV_FILE = 'Proseware Q&A log.csv';
const columns = ['No.', 'Question', 'Response', 'Team notes'];
// The CSV fixture is written raw, so use requests that do not need CSV quoting.
const wording = diligenceQuestions().filter((text) => !/[",]/.test(text));
const text = (number: number) => wording[number - 1];
const ARC = '01. Archive';
let answers = 0;
const tableRows = Array.from({ length: N }, (_, k) => [k + 1, text(k + 1), '', '']);
const baseBook = () => workbook(exportDocument(SHEET, [columns, ...tableRows]));

async function setup(logFile = FILE) {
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
const csvText = (grid: string[][]) => grid.map((row) => row.join(',')).join('\r\n') + '\r\n';
/** a version of the workbook with some cells set (row, col, value; the heading row is row 0) and rows added below */
const edited = (bytes: Uint8Array, cells: [number, number, string | number][], add: (string | number)[][] = []) => {
  const steps: SheetEdit[] = [];
  if (add.length) steps.push({ kind: 'rows', after: N, count: add.length });
  for (const [at, row] of add.entries()) {
    for (const [col, value] of row.entries()) steps.push({ kind: 'cell', row: N + 1 + at, col, value });
  }
  for (const [row, col, value] of cells) steps.push({ kind: 'cell', row, col, value });
  return editXlsx(bytes, SHEET, steps);
};
/** the log's rows below the headings, read as the app reads them */
async function rowsOf(folder: string, file: string) {
  const read = await logs.read({ folder, file }, { sheet: SHEET, headerRow: 1 });
  if (!read.ok) throw chained(read.error.message, read.error);
  return read.value.rows;
}
const kept = (folder: string) => fs.readdirSync(folder).filter((name) => {
  if (!/^~qa-log-.*\.(old|kept|left)$/.test(name)) return false;
  const hash = name.split('.').at(-2);
  return hash !== sha256(fs.readFileSync(path.join(folder, name)));
});
const archive = (folder: string) => fs.readdirSync(path.join(folder, ARC), { withFileTypes: true })
  .filter((entry) => entry.isFile()).map((entry) => entry.name).sort()
  .map((n) => ({ n, bytes: fs.readFileSync(path.join(folder, ARC, n)) }));
const filed = (folder: string) => archive(folder).filter((a) => a.n.includes('saved meanwhile'));
function expectFiledCopy(folder: string, count = 1): void {
  const remaining = kept(folder);
  expect(remaining).toHaveLength(count);
  const archived = archive(folder).map(({ bytes }) => bytes);
  for (const name of remaining) {
    const bytes = fs.readFileSync(path.join(folder, name));
    expect(archived.some((copy) => copy.equals(bytes))).toBe(true);
  }
}
/** the archive refuses the "saved meanwhile" copy (EACCES) until the spy is restored */
function refuseFiledCopy(): void {
  const write = fs.writeFileSync;
  const where = trackPaths();
  const refusing: typeof fs.writeFileSync = (p, data, o) => {
    if (where(p).includes('saved meanwhile')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return write(p, data, o);
  };
  vi.spyOn(fs, 'writeFileSync').mockImplementation(refusing);
}
/** a coarse clock: every file made so far reads as made at `at`, and the files made after it as two minutes later */
function coarseClockAfter(at: number): void {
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

type Peer = (bytes: Uint8Array) => Uint8Array;
/**
 * An update whose save is raced: as it moves the log aside, sroe's save lands on the file moved (`sroe`, from the
 * log as it was) and someone makes a new file at the log's name (`lroe`, from the same version); the archive refuses
 * sroe's "saved meanwhile" copy (EACCES). Their edit is then only in the folder, under the save's working name.
 */
async function raced(folder: string, store: Store, dealId: string, sroe: Peer, lroe: Peer) {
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
const same: Peer = (bytes) => bytes;
const onThree: Peer = (bytes) => edited(bytes, [[3, 2, 'sroe on 3']]);

describe.skipIf(!hasOffice)('an edit kept aside in the log\'s folder', { timeout: processTimeout }, () => {
  afterEach(() => vi.restoreAllMocks());

  it('a .csv log is saved as a new workbook beside it, the CSV left as it was, ' +
    'and the kept edit goes into the workbook', async () => {
      const { folder, store, dealId, q } = await setup(CSV_FILE);
      const csv = path.join(folder, CSV_FILE);
      const csvBytes = fs.readFileSync(csv);
      // a peer's copy of the CSV, kept aside by an earlier save, and the archive copy it was made from
      const rows = tableRows.map((row) => row.map(String));
      const peerRows = rows.map((row) => [...row]);
      peerRows[6][2] = 'sroe: answered by phone';
      peerRows[1499][3] = 'sroe: chase';
      fs.mkdirSync(path.join(folder, ARC));
      fs.writeFileSync(path.join(folder, ARC, 'Proseware Q&A log 2026-11-17 1000.csv'), csvBytes);
      const aside = path.join(folder, asideFixtureName(CSV_FILE, { base: csvBytes }));
      fs.writeFileSync(aside, csvText([columns, ...peerRows]));
      later();
      await store.dispatch(SetResponse, { dealId, questionId: q(5).id, response: 'Answer from the app' });

      const first = await updateQaLog(store, dealId);
      expect(first).toMatchObject({ kind: 'updated', counts: { unmerged: 0 } });
      const workbookFile = path.join(folder, FILE);
      expect(store.get().deals[dealId].qaLogs[0].file).toBe(FILE);
      expect(fs.readFileSync(csv)).toEqual(csvBytes);
      const written = await rowsOf(folder, FILE);
      expect([written[4][2], written[6][2], written[1499][3]])
        .toEqual(['Answer from the app', 'sroe: answered by phone', 'sroe: chase']);
      expectFiledCopy(folder);
      expect(filed(folder)).toHaveLength(1);

      vi.restoreAllMocks();   // the folder's clock is set once
      await store.dispatch(SetResponse, { dealId, questionId: q(8).id, response: 'Second answer' });
      const second = await updateQaLog(store, dealId);
      expect(second).toMatchObject({ kind: 'updated' });
      expect(fs.readdirSync(folder).filter((name) => /\.(xlsx|csv)$/.test(name)).sort()).toEqual([CSV_FILE, FILE]);
      expect(fs.existsSync(workbookFile)).toBe(true);
      const again = await rowsOf(folder, FILE);
      expect([again[4][2], again[6][2], again[7][2]])
        .toEqual(['Answer from the app', 'sroe: answered by phone', 'Second answer']);
      expect(fs.readFileSync(csv)).toEqual(csvBytes);
    });

  it('comes back at the next update: their cells and rows go in, a cell both changed keeps the log\'s and is ' +
    'reported, and their version goes to the archive', async () => {
    const { folder, store, dealId, q } = await setup();
    await store.dispatch(SetResponse, { dealId, questionId: q(5).id, response: 'Answer from the app' });
    const sroe: Peer = (bytes) => edited(
      bytes,
      [[7, 2, 'sroe: answered by phone'], [9, 2, 'sroe on 9'], [1500, 3, 'sroe: chase']],
      [[2001, 'sroe\'s own question: any liens?', '', '']],
    );
    const lroe: Peer = (bytes) => edited(bytes, [[9, 2, 'ldoe on 9'], [11, 2, 'ldoe on 11']]);
    await raced(folder, store, dealId, sroe, lroe);
    const samsBytes = fs.readFileSync(path.join(folder, kept(folder)[0]));

    later();
    const r = await updateQaLog(store, dealId);
    expect(r).toMatchObject({ kind: 'updated', counts: { answered: 2, unmerged: 0 }, clashed: 1 });
    expect(store.get().questions[q(9).id].response).toBe('ldoe on 9');
    const rows = await rowsOf(folder, FILE);
    expect([rows[4][2], rows[6][2], rows[8][2], rows[10][2], rows[1499][3]])
      .toEqual(['Answer from the app', 'sroe: answered by phone', 'ldoe on 9', 'ldoe on 11', 'sroe: chase']);
    // once, below the last row
    expect(rows.filter((row) => row[1] === 'sroe\'s own question: any liens?')).toHaveLength(1);
    expect(rows[N][1]).toBe('sroe\'s own question: any liens?');
    expectFiledCopy(folder);
    // all of sroe's version, sroe on 9 too
    expect(filed(folder).map((a) => a.bytes)).toEqual([samsBytes]);
  });

  it.each(['rejected', 'failed result'])('reports a %s archive write and keeps the staged edit', async (mode) => {
    const { folder, store, dealId } = await setup();
    try {
      await raced(folder, store, dealId, (file) => edited(file, [[3, 2, 'From counsel']]), same);
      later();
      const message = 'The archive is unavailable';
      const settle = vi.spyOn(store.services.qaLogs!, 'settle');
      if (mode === 'rejected') settle.mockRejectedValue(new Error(message));
      else settle.mockResolvedValue(fail({ kind: 'failed', message }));
      await expect(updateQaLog(store, dealId)).resolves.toMatchObject({ kind: 'failed', error: { message } });
      expect(kept(folder)).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it('leaves the workbook untouched when reopening the deal questions fails', async () => {
    const { folder, store, dealId } = await setup();
    const reopened = new Store(store.services);
    const file = path.join(folder, FILE);
    try {
      const bytes = fs.readFileSync(file);
      await reopened.boot();
      const list = reopened.services.repo.list.bind(reopened.services.repo);
      vi.spyOn(reopened.services.repo, 'list').mockImplementation((kind, id) => kind === 'question'
        ? Promise.resolve(fail({ kind: 'failed', message: 'Saved questions are unreadable' })) : list(kind, id));
      const write = vi.spyOn(reopened.services.qaLogs!, 'save');
      await expect(updateQaLog(reopened, dealId)).resolves.toMatchObject({ kind: 'failed' });
      expect(write).not.toHaveBeenCalled();
      expect(fs.readFileSync(file)).toEqual(bytes);
    } finally {
      reopened.closing();
      store.closing();
      vi.restoreAllMocks();
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it('a cell the log already has as they wrote it, or a row it already has, is not written twice', async () => {
    const { folder, store, dealId } = await setup();
    const sroe: Peer = (bytes) => edited(bytes, [[3, 2, 'sroe on 3']], [[2001, 'sroe\'s own question', '', '']]);
    await raced(folder, store, dealId, sroe, sroe);   // the new file is sroe's again (saved twice)
    later();
    const r = await updateQaLog(store, dealId);
    expect(r).toMatchObject({ kind: 'updated' });
    const rows = await rowsOf(folder, FILE);
    expect(rows[2][2]).toBe('sroe on 3');
    expect(rows.filter((row) => row[1] === 'sroe\'s own question')).toHaveLength(1);
    expectFiledCopy(folder);
  });

  it('is left alone while under a minute old by the folder\'s clock: another PC may be saving it this moment',
    async () => {
      const { folder, store, dealId, q } = await setup();
      await raced(folder, store, dealId, onThree, (bytes) => edited(bytes, [], [['x', 'y', '', '']]));
      await store.dispatch(SetResponse, { dealId, questionId: q(4).id, response: 'Answer 4' });
      const r = await updateQaLog(store, dealId);
      expect(r).toMatchObject({ kind: 'updated' });
      expect((await rowsOf(folder, FILE))[2][2]).toBe('');
      expect(kept(folder)).toHaveLength(1);
    });

  it('with no archive copy it was made from, goes to the archive as it is, and nothing of it is written into the log',
    async () => {
      const { folder, store, dealId } = await setup();
      await raced(folder, store, dealId, onThree, same);
      for (const a of archive(folder)) fs.rmSync(path.join(folder, ARC, a.n));   // someone tidied the archive
      const samsBytes = fs.readFileSync(path.join(folder, kept(folder)[0]));
      later();
      const r = await updateQaLog(store, dealId);
      expect(r).toMatchObject({ kind: 'updated', counts: { unmerged: 1 } });   // the notice says so
      expect((await rowsOf(folder, FILE))[2][2]).toBe('');
      expectFiledCopy(folder);
      expect(filed(folder).map((a) => a.bytes)).toEqual([samsBytes]);
    });

  const CAP = 'Provide the cap table.';
  /** two rows that read alike, asked twice by nobody named, the second with a draft answer */
  const twinRows = (folder: string) => {
    const log = path.join(folder, FILE);
    fs.writeFileSync(log, edited(
      fs.readFileSync(log),
      [[100, 0, ''], [100, 1, CAP], [900, 0, ''], [900, 1, CAP], [900, 2, 'Draft from the data room']],
    ));
    return log;
  };
  const finalAnswer: Peer = (bytes) => edited(bytes, [[900, 0, ''], [900, 1, CAP], [900, 2, 'Final answer from sroe']]);

  it('an edit to one of two rows that read alike goes where the person says, ' +
    'and closing the ask leaves the update for later', async () => {
    const { folder, store, dealId } = await setup();
    const log = twinRows(folder);
    await raced(folder, store, dealId, finalAnswer, same);
    const before = fs.readFileSync(log);
    later();
    let asked: KeptAsk[] = [];
    let r = await updateQaLog(store, dealId, { place: async (ask) => {
      asked = ask;
      return null;
    } });
    // nothing saved, nothing filed: asked again
    expect(r).toEqual({ kind: 'canceled' });
    expect(fs.readFileSync(log)).toEqual(before);
    expect(kept(folder)).toHaveLength(1);
    expect(asked.map((a) => a.rows.map((x) => x.line))).toEqual([[101, 901]]);   // sheet lines, counted from 1
    r = await updateQaLog(store, dealId, {
      place: async (ask) => ask.map((edit) => edit.rows.findIndex((row) => row.line === 901)),
    });
    expect(r).toMatchObject({ kind: 'updated', counts: { unmerged: 0 } });
    const rows = await rowsOf(folder, FILE);
    expect([rows[99][1], rows[99][2], rows[899][1], rows[899][2]]).toEqual([CAP, '', CAP, 'Final answer from sroe']);
    expectFiledCopy(folder);
  });

  it('an edit to one of two rows that read alike, left out by the person, is filed and said so', async () => {
    const { folder, store, dealId } = await setup();
    twinRows(folder);
    await raced(folder, store, dealId, finalAnswer, same);
    later();
    const r = await updateQaLog(store, dealId, { place: async (ask) => ask.map(() => -2) });
    expect(r).toMatchObject({ kind: 'updated', counts: { unmerged: 1 } });          // the notice says not fully merged
    const rows = await rowsOf(folder, FILE);
    expect([rows[99][2], rows[899][2]]).toEqual(['', 'Draft from the data room']);
    expectFiledCopy(folder);
    expect(filed(folder)).toHaveLength(1);
  });

  it('filed unmerged when the update then can\'t be recorded, is still counted for the notice', async () => {
    const { folder, store, dealId } = await setup();
    await raced(folder, store, dealId, onThree, same);
    for (const a of archive(folder)) fs.rmSync(path.join(folder, ARC, a.n));   // no copy to merge against: filed as is
    const last = dealQuestions(store.get(), dealId).find((x) => x.text === text(N))!;
    await store.dispatch(SetResponse, { dealId, questionId: last.id, response: 'App answer again' });   // to write
    later();
    const real = store.dispatch.bind(store);
    const refused = Promise.resolve({ ok: false, error: { kind: 'failed', message: 'disk full' } });
    vi.spyOn(store, 'dispatch').mockImplementation(((c: unknown, ...a: unknown[]) => (
      c === RecordQaLogExport ? refused : (real as (...x: unknown[]) => unknown)(c, ...a)
    )) as never);
    const r = await updateQaLog(store, dealId);
    expect(r).toMatchObject({ kind: 'failed', error: { message: 'disk full' }, unmerged: 1 });
    expectFiledCopy(folder);                                                   // filed in the archive all the same
  });

  it('while the archive refuses it, stays in the folder but is never merged again: ' +
    'a cell someone changes back stays as they set it', async () => {
    const { folder, store, dealId, q } = await setup();
    await raced(folder, store, dealId, onThree, same);
    later();
    refuseFiledCopy();
    const r = await updateQaLog(store, dealId);
    expect(r).toMatchObject({ kind: 'updated', counts: { unmerged: 0 } });
    const log = path.join(folder, FILE);
    expect((await rowsOf(folder, FILE))[2][2]).toBe('sroe on 3');
    expect(kept(folder).map((name) => path.extname(name)).sort()).toEqual(['.kept', '.old']);
    expect(q(3).response).toBe('sroe on 3');
    fs.writeFileSync(log, edited(fs.readFileSync(log), [[3, 2, '']]));   // ldoe clears sroe's answer in Excel
    await store.dispatch(SetResponse, { dealId, questionId: q(4).id, response: 'Answer 4' });
    const again = await updateQaLog(store, dealId);
    expect(again).toMatchObject({ kind: 'updated' });
    expect((await rowsOf(folder, FILE))[2][2]).toBe('');
    expect(kept(folder)).toHaveLength(2);
    expect(q(3).response).toBe('');
    vi.mocked(fs.writeFileSync).mockRestore();                                         // the archive takes it now
    const third = await updateQaLog(store, dealId);
    expect(third).toMatchObject({ kind: 'updated', counts: { unmerged: 0 } });   // it was merged in full
    expect((await rowsOf(folder, FILE))[2][2]).toBe('');
    expectFiledCopy(folder, 2);
    const copies = filed(folder);
    expect(copies).toHaveLength(1);
    expect((await rowsOf(path.join(folder, ARC), copies[0].n))[2][2]).toBe('sroe on 3');
  });

  it('a change to a row the log took out is filed in the archive and the notice says so, ' +
    'at the update that files it', async () => {
    const { folder, store, dealId } = await setup();
    const sroe: Peer = (bytes) => edited(bytes, [[3, 2, 'sroe on 3'], [20, 2, 'sroe on 20']]);
    // ldoe took row 20 out
    const withoutRow20 = await workbook(exportDocument(SHEET, [columns, ...tableRows.filter((_, i) => i !== 19)]));
    await raced(folder, store, dealId, sroe, () => withoutRow20);
    later();
    refuseFiledCopy();
    const r = await updateQaLog(store, dealId);
    // Not filed yet: it is still in the folder.
    expect(r).toMatchObject({ kind: 'updated', counts: { unmerged: 0 } });
    expect((await rowsOf(folder, FILE))[2][2]).toBe('sroe on 3');
    expect(kept(folder).map((name) => path.extname(name)).sort()).toEqual(['.left', '.old']);
    vi.mocked(fs.writeFileSync).mockRestore();                                         // the archive takes it now
    const again = await updateQaLog(store, dealId);
    expect(again).toMatchObject({ kind: 'updated', counts: { unmerged: 1 } });
    expectFiledCopy(folder, 2);
    const copies = filed(folder);
    expect(copies).toHaveLength(1);
    expect((await rowsOf(path.join(folder, ARC), copies[0].n))[19][2]).toBe('sroe on 20');
    expect((await rowsOf(folder, FILE)).some((row) => row.includes('sroe on 20'))).toBe(false);
  });

  it('is merged against the archive copy made before the move, not one another PC made a moment after it', async () => {
    const { folder, store, dealId } = await setup();
    let lroe: Uint8Array = new Uint8Array();
    await raced(folder, store, dealId, onThree, (bytes) => (lroe = edited(bytes, [[11, 2, 'ldoe on 11']])));
    const wait = Date.now() + 30;
    // a moment after: a copy made in the same tick of the file system's clock can't be told apart
    while (Date.now() < wait) { /* wait */ }
    fs.writeFileSync(path.join(folder, ARC, 'Proseware Q&A log 2026-11-17 1001.xlsx'), lroe);   // another PC's update
    later();
    const r = await updateQaLog(store, dealId);
    expect(r).toMatchObject({ kind: 'updated' });
    const rows = await rowsOf(folder, FILE);
    expect([rows[2][2], rows[10][2]]).toEqual(['sroe on 3', 'ldoe on 11']);
  });

  it.each([
    ['uses the verified archive when copies of different bytes have the same timestamp', 'Proseware Q&A log'],
    ['a copy of another log that shares the archive, made in the same tick, is never taken for the version they edited',
      'Proseware Q&A log v2'],
  ])('%s', async (_name, stem) => {
    const { folder, store, dealId } = await setup();
    let lroe: Uint8Array = new Uint8Array();
    await raced(folder, store, dealId, onThree, (bytes) => (lroe = edited(bytes, [[11, 2, 'ldoe on 11']])));
    const copy = path.join(folder, ARC, `${stem} 2026-11-17 1001.xlsx`);
    fs.writeFileSync(copy, lroe);   // another PC's update, archiving ldoe's file
    coarseClockAfter(fs.statSync(copy).ctimeMs);
    const r = await updateQaLog(store, dealId);
    expect(r).toMatchObject({ kind: 'updated', counts: { unmerged: 0 } });
    const rows = await rowsOf(folder, FILE);
    expect([rows[2][2], rows[10][2]]).toEqual(['sroe on 3', 'ldoe on 11']);
    expectFiledCopy(folder);
  });

  it('never holds the update up when the log refuses its steps: ' +
    'the update is made without them, and it goes to the archive as it is', async () => {
    const { folder, store, dealId, q } = await setup();
    await raced(folder, store, dealId, onThree, same);
    later();
    await store.dispatch(SetResponse, { dealId, questionId: q(4).id, response: 'Answer 4' });
    const files = store.services.qaLogs!;
    const save = files.save.bind(files);
    let saves = 0;
    vi.spyOn(files, 'save').mockImplementation(async (req) => {
      saves++;
      const refused = req.steps.some((s) => s.kind === 'cell' && s.value === 'sroe on 3');
      return (refused ? fail({ kind: 'rejected', message: 'the table ends in a totals row' }) : save(req)) as never;
    });
    const r = await updateQaLog(store, dealId);
    expect(r).toMatchObject({ kind: 'updated', counts: { answered: 2, unmerged: 1 } });
    const rows = await rowsOf(folder, FILE);
    expect([rows[2][2], rows[3][2]]).toEqual(['', 'Answer 4']);
    expectFiledCopy(folder);
    const copies = filed(folder);
    expect(copies).toHaveLength(1);
    expect((await rowsOf(path.join(folder, ARC), copies[0].n))[2][2]).toBe('sroe on 3');
    await store.dispatch(SetResponse, { dealId, questionId: q(6).id, response: 'Answer 6' });
    saves = 0;
    expect((await updateQaLog(store, dealId)).kind).toBe('updated');
    expect(saves).toBe(1);   // not tried again at every update
  });

  it('when the update can\'t be saved at all, touches nothing: it comes in at the next', async () => {
    const { folder, store, dealId } = await setup();
    await raced(folder, store, dealId, onThree, same);
    later();
    const files = store.services.qaLogs!;
    const save = files.save.bind(files);
    let down = true;
    vi.spyOn(files, 'save').mockImplementation(async (req) => (
      down ? fail({ kind: 'failed', message: 'the share is gone' }) : save(req)
    ) as never);
    expect((await updateQaLog(store, dealId)).kind).toBe('failed');
    expect(kept(folder)).toEqual([expect.stringMatching(/\.old$/)]);
    down = false;
    const r = await updateQaLog(store, dealId);
    expect(r.kind).toBe('updated');
    expect((await rowsOf(folder, FILE))[2][2]).toBe('sroe on 3');
    expectFiledCopy(folder);
  });

  it('a row they added and saved again with a change is not added twice: the log\'s stays', async () => {
    const { folder, store, dealId } = await setup();
    const added = (notes: string): Peer => (bytes) => (
      edited(bytes, [], [[2001, 'sroe new question: any liens?', '', notes]])
    );
    await raced(folder, store, dealId, added('Open'), added('Chased Nov 17'));
    later();
    const r = await updateQaLog(store, dealId);
    expect(r.kind).toBe('updated');
    const rows = await rowsOf(folder, FILE);
    expect(rows.filter((row) => row[1] === 'sroe new question: any liens?').map((row) => row[3]))
      .toEqual(['Chased Nov 17']);
  });

  it('an edit of another log of the same name (a .csv beside this .xlsx) is left alone', async () => {
    const { folder, store, dealId, q } = await setup();
    const other = path.join(folder, asideFixtureName(CSV_FILE));
    fs.writeFileSync(other, 'No.,Question\r\n1,Anything\r\n');
    later();
    await store.dispatch(SetResponse, { dealId, questionId: q(4).id, response: 'Answer 4' });
    const r = await updateQaLog(store, dealId);
    expect(r.kind).toBe('updated');
    expect(fs.existsSync(other)).toBe(true);
    expect(filed(folder)).toEqual([]);
  });

  it('held for a moment as it is read (a sync client, say), is left for the next update', async () => {
    const { folder, store, dealId, q } = await setup();
    await raced(folder, store, dealId, onThree, same);
    later();
    const copy = fs.copyFileSync;
    let once = true;
    vi.spyOn(fs, 'copyFileSync').mockImplementation(((a: fs.PathLike, b: fs.PathLike, m?: number) => {
      if (once && String(a).endsWith('.old')) {
        once = false;
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
      return copy(a, b, m);
    }) as typeof fs.copyFileSync);
    await store.dispatch(SetResponse, { dealId, questionId: q(4).id, response: 'Answer 4' });
    expect((await updateQaLog(store, dealId)).kind).toBe('updated');
    expect(kept(folder)).toHaveLength(1);
    const r = await updateQaLog(store, dealId);
    expect(r.kind).toBe('updated');
    expect((await rowsOf(folder, FILE))[2][2]).toBe('sroe on 3');
    expectFiledCopy(folder);
  });

  it('reports a clash on an unmatched log row without assigning it a question number', async () => {
    const { folder, store, dealId } = await setup();
    try {
      const log = path.join(folder, FILE);
      const question = 'Workbook-only question';
      fs.writeFileSync(log, edited(fs.readFileSync(log), [[9, 0, ''], [9, 1, question]]));
      const answer = (value: string): Peer => (bytes) => edited(bytes, [[9, 2, value]]);
      await raced(folder, store, dealId, answer('First saved answer'), answer('Current saved answer'));
      later();
      const result = await updateQaLog(store, dealId);
      expect(result).toMatchObject({ kind: 'updated', clashed: 1, counts: { unmerged: 0 } });
      const row = (await rowsOf(folder, FILE))[8];
      expect([row[0], row[1], row[2]]).toEqual(['', question, 'Current saved answer']);
      const copies = filed(folder);
      expect(copies).toHaveLength(1);
      expect((await rowsOf(path.join(folder, ARC), copies[0].n))[8][2]).toBe('First saved answer');
    } finally {
      store.closing();
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
});
