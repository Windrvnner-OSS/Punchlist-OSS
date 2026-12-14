// An edit saved over the Q&A log just before an update moved it aside, kept in the log's folder because a new file
// took the log's name and the archive refused a copy of it, comes back at the next update: cell by cell, against the
// archive copy it was made from. The app's Store on the real log files code and real LibreOffice, an .xlsx log of
// 2,000 questions in a temporary folder; the other people's saves and the archive's refusal are stand-ins.
// A .csv log is never rewritten: the first test has the update save it as a new workbook beside it, with the
// retained edit merged into that workbook, and the CSV left as it was.
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { hasOffice } from '../backend/officePrerequisites';
import { Store } from '../../src/app/store';
import { SetResponse } from '../../src/app/commands/questions';
import { RecordQaLogExport } from '../../src/app/commands/qaLogs';
import { dealQuestions } from '../../src/app/state';
import { updateQaLog } from '../../src/app/qaLog';
import type { KeptAsk } from '../../src/domain/keptMerge';
import { asideFixtureName, later } from '../backend/qaLogWorkingFiles';
import { fail } from '../../src/domain/result';
import {
  N, FILE, CSV_FILE, columns, text, ARC, tableRows, setup, csvText, edited, rowsOf, kept, archive, filed,
  expectFiledCopy, refuseFiledCopy, Peer, raced, same, onThree
} from './qaLogKeptFixture';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;

describe.skipIf(!hasOffice)('an edit kept aside in the log\'s folder', { timeout: processTimeout }, () => {
  afterEach(() => vi.restoreAllMocks());

  /** A CSV log with a peer's copy kept aside by an earlier save, the archive copy it was made from, and an answer. */
  async function csvWithKeptEdit() {
    const { folder, store, dealId, q } = await setup(CSV_FILE);
    const csv = path.join(folder, CSV_FILE);
    const csvBytes = fs.readFileSync(csv);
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
    return { folder, store, dealId, q, csv, csvBytes };
  }

  it('a .csv log is saved as a new workbook beside it, the CSV left as it was, ' +
    'and the kept edit goes into the workbook', async () => {
      const { folder, store, dealId, q, csv, csvBytes } = await csvWithKeptEdit();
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

  it('a .csv log whose kept edit is held for a moment waits for it before becoming a workbook', async () => {
    const { folder, store, dealId, csv, csvBytes } = await csvWithKeptEdit();
    const copy = fs.copyFileSync;
    let once = true;
    vi.spyOn(fs, 'copyFileSync').mockImplementation(((a: fs.PathLike, b: fs.PathLike, m?: number) => {
      if (once && String(a).endsWith('.old')) {
        once = false;
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
      return copy(a, b, m);
    }) as typeof fs.copyFileSync);
    expect((await updateQaLog(store, dealId)).kind).toBe('retrying');
    expect(store.get().deals[dealId].qaLogs[0].file).toBe(CSV_FILE);
    expect(fs.existsSync(path.join(folder, FILE))).toBe(false);
    expect(fs.readFileSync(csv)).toEqual(csvBytes);
    expect((await updateQaLog(store, dealId)).kind).toBe('updated');
    expect(store.get().deals[dealId].qaLogs[0].file).toBe(FILE);
    expect((await rowsOf(folder, FILE))[6][2]).toBe('sroe: answered by phone');
  });

  it('a .csv log whose folder cannot be listed for a moment waits before becoming a workbook', async () => {
    const { folder, store, dealId, csv, csvBytes } = await csvWithKeptEdit();
    const list = fs.readdirSync;
    let refusing = true;
    vi.spyOn(fs, 'readdirSync').mockImplementation(((dir: fs.PathLike, ...rest: unknown[]) => {
      if (refusing && String(dir) === folder && new Error().stack?.includes('keptEdits')) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return (list as (...args: unknown[]) => unknown)(dir, ...rest);
    }) as typeof fs.readdirSync);
    expect((await updateQaLog(store, dealId)).kind).toBe('retrying');
    expect(store.get().deals[dealId].qaLogs[0].file).toBe(CSV_FILE);
    expect(fs.readFileSync(csv)).toEqual(csvBytes);
    refusing = false;
    expect((await updateQaLog(store, dealId)).kind).toBe('updated');
    expect((await rowsOf(folder, FILE))[6][2]).toBe('sroe: answered by phone');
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
});
