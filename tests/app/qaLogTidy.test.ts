// A Q&A log update whose working files are held by another program as it tidies up (a sync client uploading the new
// version, say) is still a save: it says so, records what it wrote, and a later update leaves those files alone.
// The app's Store on the real log files code and LibreOffice, a workbook log of 2,000 questions in a temporary
// folder; the lock is a stand-in.
import { isRetainedStagingFolder } from '../../src/backend/temporaryFile.mjs';
import { diligenceQuestions } from '../backend/dealList';
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { expectOk } from '../expectOk';
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { Store } from '../../src/app/store';
import { memRepo, disk } from '../adapters/memRepo';
import { MemoryLocal } from '../adapters/local';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { CreateDeal } from '../../src/app/commands/deals';
import { entriesOf } from '../../src/app/commands/keptVersions';
import { SetResponse } from '../../src/app/commands/questions';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { dealQuestions, FIRM } from '../../src/app/state';
import { keepImportedLog, updateQaLog, logOf } from '../../src/app/qaLog';
import { prepareImport, suggestMapping } from '../../src/domain/importExport';
import { libreOfficeConverter } from '../../src/backend/convert';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import { editXlsx } from '../../src/backend/xlsxEdit';
import { exportDocument } from '../../src/domain/sheets';
import { hasOffice, soffice } from '../backend/officePrerequisites';
import { cachedWorkbook } from '../backend/workbookCache';
import { datedWorkbookNames, temporaryFixtureName } from '../backend/qaLogWorkingFiles';

let t = 0; const clock = { now: () => new Date(Date.UTC(2026, 10, 17, 10, 0, 0, t++)).toISOString() };
let seq = 0; const ids = { next: (p: string) => `${p}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };

const lo = libreOfficeConverter({ soffice, profile: fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-tidy-lo-')) });
const workbook = cachedWorkbook(lo);
const codec = libreOfficeSheets(lo);
const SHEET = 'Sheet1';
const N = 2000; const FILE = 'Proseware Q&A log.xlsx'; const columns = ['No.', 'Question', 'Response'];
const wording = diligenceQuestions();
const text = (number: number) => wording[number - 1];
const busy = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });

async function setup() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-qalog-tidy-'));
  const rows = Array.from({ length: N }, (_, k) => [String(k + 1), text(k + 1), '']);
  fs.writeFileSync(path.join(folder, FILE), await workbook(exportDocument(SHEET, [columns, ...rows])));
  const opts = { latency: [0, 0] as [number, number] }; const repo = memRepo(clock.now, disk());
  const store = new Store({
    repo,
    ai: mockAi(opts, repo),
    docs: mockDocuments(opts),
    fs: {},
    sheets: codec,
    session: mockSession(opts),
    local: new MemoryLocal(),
    qaLogs: nodeQaLogs({ convert: lo }),
    clock,
    ids,
  });
  await store.boot(); await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }); const dealId = Object.keys(store.get().deals)[0]; await store.loadDeal(dealId);
  // Only the complete log is setup; every save and race below still uses the real files.
  const imported = prepareImport(rows, suggestMapping(columns)).rows.map((row) => ({ ...row, askedBy: FIRM }));
  const seeded = await store.dispatch(ImportQuestions, { dealId, rows: imported }, { quiet: true });
  expectOk(seeded);
  expectOk(await keepImportedLog(store, dealId, {
    path: path.join(folder, FILE), sheet: 'Sheet1', headerRow: 1, columns, mapping: suggestMapping(columns),
    make: true, rows,
  }));
  const q5 = dealQuestions(store.get(), dealId).find((q) => q.text === text(5))!;
  return { folder, store, dealId, q5 };
}
/** the log's row for question `i`, as it is in the file */
async function row(folder: string, i: number): Promise<string[]> {
  const bytes = new Uint8Array(fs.readFileSync(path.join(folder, FILE)));
  const read = await codec.read(bytes, FILE, { sheet: SHEET, preserveWhitespace: true });
  expectOk(read);
  return read.ok ? read.value.rows[i - 1] : [];
}
/** the folder's clock moves on two minutes: every file made from now on reads as made then, so the ones before are old */
const later = () => {
  const wait = Date.now() + 30; while (Date.now() < wait) { /* so the files before are 20 ms older at least */ }
  const t0 = Date.now() - 10; const st = fs.statSync;   // 10 ms: a file system's clock may lag a little behind
  vi.spyOn(fs, 'statSync').mockImplementation(((f: fs.PathLike, o?: never) => { const s = st(f, o) as fs.Stats; return s && s.ctimeMs >= t0 ? Object.assign(Object.create(Object.getPrototypeOf(s)), s, { ctimeMs: s.ctimeMs + 2 * 60_000 }) : s; }) as never);
};
const isWorkingFile = (name: string) => /^~qa-log-.*\.(tmp|old)$/.test(name);
const leftovers = (folder: string) => fs.readdirSync(folder).flatMap((name) => {
  if (isWorkingFile(name)) return [name];
  if (!isRetainedStagingFolder(name)) return [];
  return fs.readdirSync(path.join(folder, name)).map((file) => path.join(name, file));
});

describe.skipIf(!hasOffice)('a Q&A log update whose working files are busy as it tidies up', () => {
  afterEach(() => vi.restoreAllMocks());

  it('records the save and a later correction while leaving earlier busy working files alone', async () => {
    const { folder, store, dealId, q5 } = await setup();
    await store.dispatch(SetResponse, { dealId, questionId: q5.id, response: 'Answer v1' });
    // the working file and the version moved aside are each held once, as the save tries to remove them
    const rm = fs.rmSync;
    vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
      if (isWorkingFile(path.basename(String(file)))) throw busy();
      return rm(file, options);
    });
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith('.old')) throw busy();
      rename(from, to);
    });
    const first = await updateQaLog(store, dealId);
    expect(first.kind).toBe('updated');
    expect(await row(folder, 5)).toEqual(['5', text(5), 'Answer v1']);
    expect(logOf(store, dealId)!.last!.sent![q5.id]).toMatchObject({ response: 'Answer v1' });   // what was written is recorded
    const held = leftovers(folder);
    expect(held.map((n) => n.slice(-4)).sort()).toEqual(['.old', '.tmp']);
    vi.restoreAllMocks();

    // After a minute the correction reaches the log, and the earlier files remain.
    await store.dispatch(SetResponse, { dealId, questionId: q5.id, response: 'Answer v2 (corrected)' });
    later();
    const second = await updateQaLog(store, dealId);
    expect(second).toMatchObject({ kind: 'updated', counts: { updated: 1 } });
    expect(await row(folder, 5)).toEqual(['5', text(5), 'Answer v2 (corrected)']);
    expect(leftovers(folder)).toEqual(expect.arrayContaining(held));
    expect(datedWorkbookNames(path.join(folder, '01. Archive'))).toHaveLength(2);
  }, processTimeout);

  it('says it saved, and records what it wrote, when this PC\'s own scratch folder for the update can\'t be removed', async () => {
    const { folder, store, dealId, q5 } = await setup();
    await store.dispatch(SetResponse, { dealId, questionId: q5.id, response: 'Answer v1' });
    const rm = fs.rmSync;
    vi.spyOn(fs, 'rmSync').mockImplementation(((f: fs.PathLike, o?: fs.RmOptions) => {
      // the update's own scratch folder holds its copy of the log; the converter's scratch folders do not
      const scratch = path.basename(String(f)).startsWith('punchlist-staging-') && !String(f).startsWith(folder);
      if (scratch && fs.existsSync(path.join(String(f), 'base.xlsx'))) throw busy();
      return rm(f, o);
    }) as typeof fs.rmSync);
    const r = await updateQaLog(store, dealId);
    expect(r.kind).toBe('updated');
    expect(await row(folder, 5)).toEqual(['5', text(5), 'Answer v1']);
    expect(logOf(store, dealId)!.last!.sent![q5.id]).toMatchObject({ response: 'Answer v1' });
  }, processTimeout);

  it('never takes away another PC\'s new version not yet in place, another log\'s file, or a team file named alike', async () => {
    const { folder, store, dealId, q5 } = await setup();
    const fresh = path.join(folder, temporaryFixtureName(FILE, '0a1b2c3d'));
    fs.writeFileSync(fresh, 'another PC, saving this moment');
    await store.dispatch(SetResponse, { dealId, questionId: q5.id, response: 'Answer v1' });
    const r = await updateQaLog(store, dealId);
    expect(r.kind).toBe('updated');
    expect(fs.existsSync(fresh)).toBe(true);
    // however old: another PC's new version is in no version of the log; nor is another log's file or a team file named alike
    const other = path.join(folder, temporaryFixtureName('Other log.xlsx', '0a1b2c3d'));
    const theirs = path.join(folder, '~Proseware Q&A log notes.old');
    const dated = path.join(folder, '~Proseware Q&A log 20261117.tmp');
    const workbook = path.join(folder, temporaryFixtureName(FILE.replace(/\.xlsx$/, '.ods'), '0a1b2c3e'));
    for (const f of [other, theirs, dated, workbook]) fs.writeFileSync(f, 'not ours');
    await store.dispatch(SetResponse, { dealId, questionId: q5.id, response: 'Answer v2' });
    later();
    const again = await updateQaLog(store, dealId);
    expect(again.kind).toBe('updated');
    expect([fresh, other, theirs, dated, workbook].map((f) => fs.existsSync(f)))
      .toEqual([true, true, true, true, true]);
  }, processTimeout);
});

describe.skipIf(!hasOffice)('a Q&A log update while responses are typed in the app (#40)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('takes 100 direct edits and keeps 10 competing app edits under Deleted', async () => {
    const { folder, store, dealId } = await setup();
    const byN = new Map(dealQuestions(store.get(), dealId).map((q) => [q.n, q]));
    const answer = (n: number, response: string) =>
      store.dispatch(SetResponse, { dealId, questionId: byN.get(n)!.id, response });
    for (let i = 1; i <= 100; i++) await answer(i, `Answer ${i}`);
    expect((await updateQaLog(store, dealId)).kind).toBe('updated');
    // the lender revises rows 1-100 in the file
    const revisions = Array.from({ length: 100 }, (_, k) => ({
      kind: 'cell' as const, row: k + 1, col: 2, value: `Answer ${k + 1} revised by the lender`,
    }));
    const current = new Uint8Array(fs.readFileSync(path.join(folder, FILE)));
    fs.writeFileSync(path.join(folder, FILE), editXlsx(current, SHEET, revisions));
    later();
    await answer(500, 'Answer 500');                                                     // so it saves
    const save = store.services.qaLogs!.save;
    store.services.qaLogs!.save = async (req) => {
      const saved = await save(req);
      for (let i = 1; i <= 10; i++) {
        const typed = await answer(i, `App answer ${i}`);
        expectOk(typed);
      }
      return saved;
    };
    const r = await updateQaLog(store, dealId);
    expect(r).toMatchObject({ kind: 'updated', counts: { changed: 100 } });
    for (let i = 1; i <= 10; i++) {
      expect(entriesOf(store.get(), byN.get(i)!.id)).toMatchObject([{ snapshot: { response: `App answer ${i}` } }]);
    }
    const response = (i: number) => store.get().questions[byN.get(i)!.id].response;
    expect([response(1), response(10), response(11), response(100)]).toEqual([
      'Answer 1 revised by the lender', 'Answer 10 revised by the lender',
      'Answer 11 revised by the lender', 'Answer 100 revised by the lender',
    ]);
    expect([await row(folder, 1), await row(folder, 10)]).toEqual([
      ['1', text(1), 'Answer 1 revised by the lender'], ['10', text(10), 'Answer 10 revised by the lender'],
    ]);
  }, processTimeout);
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
