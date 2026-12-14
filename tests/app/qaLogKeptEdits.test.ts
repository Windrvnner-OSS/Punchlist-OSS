// More cases of an edit kept aside in a Q&A log's folder; the setup is shared with qaLogKept.test.ts.
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { hasOffice } from '../backend/officePrerequisites';
import { SetResponse } from '../../src/app/commands/questions';
import { updateQaLog } from '../../src/app/qaLog';
import { exportDocument } from '../../src/domain/sheets';
import { asideFixtureName, later } from '../backend/qaLogWorkingFiles';
import { fail } from '../../src/domain/result';
import {
  workbook, SHEET, FILE, CSV_FILE, columns, ARC, tableRows, setup, edited, rowsOf, kept, filed, expectFiledCopy,
  refuseFiledCopy, coarseClockAfter, Peer, raced, same, onThree
} from './qaLogKeptFixture';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;

describe.skipIf(!hasOffice)('an edit kept aside in the log\'s folder', { timeout: processTimeout }, () => {
  afterEach(() => vi.restoreAllMocks());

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
