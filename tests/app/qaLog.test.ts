// The deal's Q&A log as the team's own file where it lives, read and updated there; the app keeps no copy.
import { expectOk } from '../expectOk';
import { chained } from '../../src/domain/errors';
import { describe, it, expect } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateQuestion, SetResponse, EditQuestionField, SetQuestionStatus } from '../../src/app/commands/questions';
import { KeepQaLog, MoveQaLogFile, MoveQaLogFolder, RestoreQaLogs } from '../../src/app/commands/qaLogs';
import { Undo } from '../../src/app/commands/undo';
import { dealQuestions, qaChanged } from '../../src/app/state';
import { entriesOf } from '../../src/app/commands/keptVersions';
import {
  keepImportedLog, updateQaLog, startLog, logName, logOf, logChoice, logTakenBy,
} from '../../src/app/qaLog';
import { readCsv } from '../../src/domain/sheets';
import { readImportFile } from '../../src/app/transfer';
import { suggestMapping } from '../../src/domain/importExport';
import { ok, fail } from '../../src/domain/result';
import {
  columns, files, headers, importedLog, LOG, makeLogStore as make, originalStamp, PATH,
} from './qaLogFixture';

describe('a deal\'s Q&A log', () => {
  it('is named after its file, keeping " - vCurrent"', () => {
    expect(logName('Lender A Q&A - vCurrent.xlsx')).toBe('Lender A Q&A - vCurrent');
    expect(logName('Lender A Q&A.v2.csv')).toBe('Lender A Q&A.v2');
  });
  it('is the first file the deal imports, by where that file is: nothing of it is copied', async () => {
    const { store, dealId } = await make(files().f);
    expect(store.get().deals[dealId].qaLogs).toEqual([{
      name: 'Lender A Q&A', file: 'Lender A Q&A.xlsx', folder: 'X:\\Deals\\Proseware\\Q&A',
      sheet: 'Log', headerRow: 1, mapping: suggestMapping(columns), headers,
      last: expect.objectContaining({ sent: expect.any(Object) }),
    }]);
  });
  it('stays the one log when another party\'s list is imported; the same file imported again keeps where its table is', async () => {
    const { store, dealId } = await make(files().f);
    await keepImportedLog(store, dealId, {
      path: 'C:\\Users\\a\\Downloads\\Bidder C questions.xlsx', sheet: 'Log', headerRow: 1, columns,
      mapping: suggestMapping(columns), make: true, rows: LOG,
    });
    expect(store.get().deals[dealId].qaLogs.map((l) => l.file)).toEqual(['Lender A Q&A.xlsx']);
    await keepImportedLog(store, dealId, { ...importedLog, path: PATH, sheet: 'Q&A', headerRow: 3 });
    expect(logOf(store, dealId)).toMatchObject({ file: 'Lender A Q&A.xlsx', sheet: 'Q&A', headerRow: 3 });
  });
  it('is never a file in one of the deal\'s document folders: that is a document, not the log', async () => {
    const { store, dealId } = await make(files().f, null);
    store.get().deals[dealId].folders.push({ path: 'X:\\Deals\\Proseware\\Data room', label: 'Data room', files: 1, size: '1 MB' } as never);
    await keepImportedLog(store, dealId, {
      path: 'X:\\Deals\\Proseware\\Data room\\Q&A\\Lender Q&A.xlsx', sheet: 'Log', headerRow: 1, columns,
      mapping: suggestMapping(columns), make: true, rows: LOG,
    });
    expect(store.get().deals[dealId].qaLogs).toEqual([]);
  });
  it('is a file only when the person leaves "Make this file the deal\'s Q&A log" checked at the import', async () => {
    const { store, dealId } = await make(files().f, null);
    expect(logChoice(store, dealId, PATH)).toBe('new');
    await keepImportedLog(store, dealId, { ...importedLog, path: PATH, make: false });
    expect(store.get().deals[dealId].qaLogs).toEqual([]);
  });
  it('is not offered again once the deal has one; its own file imported again is kept up to date without asking', async () => {
    const { store, dealId } = await make(files().f);
    expect([logChoice(store, dealId, PATH), logChoice(store, dealId, 'X:\\Other\\Bidder C.xlsx'), logChoice(store, dealId, null)]).toEqual(['same', null, null]);
    await keepImportedLog(store, dealId, { ...importedLog, path: PATH, sheet: 'Q&A', headerRow: 3, make: false });
    expect(logOf(store, dealId)).toMatchObject({ sheet: 'Q&A', headerRow: 3 });
  });
  it('is the same file when only the path\'s case or slashes differ, as Windows treats them', async () => {
    const { store, dealId } = await make(files().f);
    expect(logChoice(store, dealId, PATH.toLowerCase().replace(/\\/g, '/'))).toBe('same');
  });
  it('is not kept from a file whose place is not known', async () => {
    const { store, dealId } = await make(files().f, null);
    expect(store.get().deals[dealId].qaLogs).toEqual([]);
  });
  it('is updated where it is, from the file as it is now, and records what the app holds in it', async () => {
    const { f, saves, reads } = files(); const { store, dealId } = await make(f);
    const [q1, q2] = dealQuestions(store.get(), dealId);
    await store.dispatch(SetResponse, { dealId, questionId: q1.id, response: '1.20x' });
    expect(await updateQaLog(store, dealId)).toEqual({
      kind: 'updated', path: PATH, clashed: 0, unread: [],
      counts: { added: 0, answered: 1, updated: 0, changed: 0, unmerged: 0, unread: 0 },
    });
    expect(reads[0]).toEqual({ folder: 'X:\\Deals\\Proseware\\Q&A', file: 'Lender A Q&A.xlsx' });
    expect(saves[0]).toEqual({
      folder: 'X:\\Deals\\Proseware\\Q&A', file: 'Lender A Q&A.xlsx', sheet: 'Log', stamp: originalStamp,
      steps: [{ kind: 'cell', row: 1, col: 2, value: '1.20x' }],
    });
    expect(logOf(store, dealId)!.last).toMatchObject({
      archive: 'Lender A Q&A 2026-11-15 1001.xlsx',
      sent: { [q1.id]: { response: '1.20x', text: 'What is the DSCR?', n: '1' }, [q2.id]: { response: 'Fabrikam' } },
    });
  });
  it('writes nothing, and records nothing new, when the file is in use', async () => {
    const { f } = files({ save: async () => ok({ status: 'later' as const }) }); const { store, dealId } = await make(f);
    await store.dispatch(SetResponse, { dealId, questionId: dealQuestions(store.get(), dealId)[0].id, response: '1.20x' });
    const before = logOf(store, dealId)!.last;
    expect(await updateQaLog(store, dealId)).toEqual({ kind: 'retrying', by: undefined });
    expect(logOf(store, dealId)!.last).toEqual(before);
  });
  // An answer changed in the app to a question that came in with the log never reached it
  it('takes what the file held when it became the log as what the app wrote, so an answer changed in the app reaches it', async () => {
    const { f, saves } = files(); const { store, dealId } = await make(f);
    const q2 = dealQuestions(store.get(), dealId)[1];
    expect(logOf(store, dealId)!.last!.sent[q2.id]).toEqual({
      n: '2',
      text: 'Who is the EPC contractor?',
      response: 'Fabrikam',
    });
    await store.dispatch(SetResponse, { dealId, questionId: q2.id, response: 'Fabrikam Construction, fixed price' });
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { updated: 1 } });
    expect(saves[0].steps).toEqual([{ kind: 'cell', row: 2, col: 2, value: 'Fabrikam Construction, fixed price' }]);
  });
  it('clears a response erased in the app, when the file still holds what it took in (#39)', async () => {
    const { f, saves } = files();
    const { store, dealId } = await make(f);
    const q2 = dealQuestions(store.get(), dealId)[1];
    await store.dispatch(SetResponse, { dealId, questionId: q2.id, response: '' });
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { updated: 1 } });
    expect(saves[0].steps).toEqual([{ kind: 'cell', row: 2, col: 2, value: '' }]);
    expect(logOf(store, dealId)!.last!.sent[q2.id].response).toBe('');
  });
  it('takes the direct log edit and puts the competing app response under Deleted', async () => {
    const rows = [LOG[0], ['2', 'Who is the EPC contractor?', 'Contoso']];
    const { f, saves } = files({
      read: async () => ok({ columns, cols: [0, 1, 2], lines: [2, 3], lastRow: 3, rows, stamp: 's2' }),
    });
    const { store, dealId } = await make(f);
    const question = dealQuestions(store.get(), dealId)[1];
    await store.dispatch(SetResponse, { dealId, questionId: question.id, response: 'Fabrikam Construction' });

    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated' });
    expect(store.get().questions[question.id].response).toBe('Contoso');
    expect(entriesOf(store.get(), question.id)).toMatchObject([
      { snapshot: { response: 'Fabrikam Construction' }, edited: true, from: 'In the app' },
    ]);
    expect(saves).toEqual([]);
    const operation = Object.values(store.get().ops).find((op) => op.command === 'TakeFromQaLog');
    expect(operation).toBeDefined();
    expect(await store.dispatch(Undo, { opId: operation!.id })).toMatchObject({ ok: true });
    expect(store.get().questions[question.id].response).toBe('Fabrikam Construction');
    expect(entriesOf(store.get(), question.id)).toEqual([]);
  });
  it('takes in an answer only the log changed, as the latest, and marks the question Changed with what it held', async () => {
    const at = (r: string) => ({ columns, cols: [0, 1, 2], lines: [2, 3], lastRow: 3, rows: [['1', 'What is the DSCR?', ''], ['2', 'Who is the EPC contractor?', r]], stamp: r });
    const box = { file: at('Fabrikam') }; const { f, saves } = files({ read: async () => ok(box.file) });
    const { store, dealId } = await make(f); const q2 = dealQuestions(store.get(), dealId)[1];
    // changed in the file; the app's still says Fabrikam
    box.file = at('Fabrikam SA, signed November 14');
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { changed: 1 } });
    expect(saves).toEqual([]);
    const q = store.get().questions[q2.id];
    expect([
      q.response,
      qaChanged(store.get(), q),
      logOf(store, dealId)!.last!.changed[q2.id],
    ]).toEqual(['Fabrikam SA, signed November 14', ['response'], { response: 'Fabrikam' }]);
    // the next update finds nothing to write, and the question no longer counts as changed then
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { changed: 0, updated: 0 } });
    expect(saves).toEqual([]);
  });
  it('records a matching cell without a write so a later app edit is sent, not taken', async () => {
    const { f, saves } = files();
    const { store, dealId } = await make(f, PATH, [LOG[0], [LOG[1][0], LOG[1][1], 'Old response']]);
    const question = dealQuestions(store.get(), dealId)[1];
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { changed: 0 } });
    expect(saves).toHaveLength(0);
    await store.dispatch(SetResponse, { dealId, questionId: question.id, response: 'Later app edit' });
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { updated: 1, changed: 0 } });
    expect(saves).toHaveLength(1);
    expect(store.get().questions[question.id].response).toBe('Later app edit');
    expect(qaChanged(store.get(), store.get().questions[question.id])).toEqual([]);
  });

  it('refuses to undo a take after naming the question edited in the app', async () => {
    const { f } = files();
    const { store, dealId } = await make(f);
    const question = dealQuestions(store.get(), dealId)[1];
    await store.dispatch(SetResponse, { dealId, questionId: question.id, response: 'Before the take' });
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { updated: 1 } });
    await f.save({
      folder: logOf(store, dealId)!.folder, file: logOf(store, dealId)!.file, sheet: 'Log',
      stamp: logOf(store, dealId)!.last!.stamp!,
      steps: [{ kind: 'cell', row: 2, col: 2, value: 'Workbook edit' }],
    });
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { changed: 1 } });
    const take = Object.values(store.get().ops).find((op) => op.command === 'TakeFromQaLog')!;
    await store.dispatch(SetResponse, { dealId, questionId: question.id, response: 'Later app edit' });
    const undo = await store.dispatch(Undo, { opId: take.id });
    expect(store.get().questions[question.id].response).toBe('Later app edit');
    // #560: the refusal names the changed question by its number.
    expect(!undo.ok && undo.error.message).toBe(
      `Not undone: “Update Q&A log” still stands because “Q${question.n}” changed since.`,
    );
  });

  it('re-reads after a competing app edit during the workbook save', async () => {
    const rows = (r: string) => [['1', 'What is the DSCR?', ''], ['2', 'Who is the EPC contractor?', r]];
    const at = (r: string) => ({ columns, cols: [0, 1, 2], lines: [2, 3], lastRow: 3, rows: rows(r), stamp: r });
    const box = { file: at('Fabrikam'), reads: 0 };
    const { f, saves } = files({ read: async () => {
      box.reads++;
      return ok(box.file);
    } });
    const { store, dealId } = await make(f); const [q1, q2] = dealQuestions(store.get(), dealId);
    box.file = at('Fabrikam SA, signed November 14');                                     // changed in the file
    await store.dispatch(SetResponse, { dealId, questionId: q1.id, response: '1.20x' });  // so the update saves
    const save = store.services.qaLogs!.save;
    store.services.qaLogs!.save = async (req) => {
      const saved = await save(req);
      box.file.rows[0][2] = '1.20x';
      const response = 'Fabrikam Construction, app revision';
      const typed = await store.dispatch(SetResponse, { dealId, questionId: q2.id, response });
      expectOk(typed);
      return saved;
    };
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { changed: 1 } });
    expect(logOf(store, dealId)?.last).toMatchObject({
      archive: 'Lender A Q&A 2026-11-15 1001.xlsx',
      stamp: await f.stamp({ folder: logOf(store, dealId)!.folder, file: logOf(store, dealId)!.file })
        .then((result) => result.ok && result.value),
      wrote: { added: 0, answered: 1, updated: 0, changed: 1 },
    });
    expect(box.reads).toBe(2);
    expect(saves).toHaveLength(1);
    expect(store.get().questions[q2.id].response).toBe('Fabrikam SA, signed November 14');
    expect(entriesOf(store.get(), q2.id)).toMatchObject([
      { snapshot: { response: 'Fabrikam Construction, app revision' } },
    ]);
  });
  it('keeps a newer response when retrying a workbook take on another cell of the same question', async () => {
    const { f } = files();
    const { store, dealId } = await make(f);
    const [, question] = dealQuestions(store.get(), dealId);
    const { folder, file, sheet, headerRow } = logOf(store, dealId)!;
    const location = { folder, file, sheet };
    const logColumns = [...columns, 'Responded by'];
    const respondent = 'Original editor';
    expectOk(await store.dispatch(EditQuestionField, {
      dealId, questionId: question.id, field: 'respondedBy', value: respondent,
    }));
    expect(await f.save({
      ...location, stamp: originalStamp, steps: [
        { kind: 'cell', row: 0, col: 3, value: 'Responded by' },
        { kind: 'cell', row: 2, col: 3, value: respondent },
      ],
    })).toMatchObject({ ok: true, value: { status: 'written' } });
    expectOk(await keepImportedLog(store, dealId, {
      ...importedLog, path: PATH, columns: logColumns, mapping: suggestMapping(logColumns),
      rows: [LOG[0], [...LOG[1], respondent]],
    }));
    const stamp = await f.stamp(location);
    if (!stamp.ok) throw chained(stamp.error.message, stamp.error);
    await f.save({
      ...location, stamp: stamp.value, steps: [{ kind: 'cell', row: 2, col: 3, value: 'Workbook editor' }],
    });
    const respond = async (response: string) => {
      expectOk(await store.dispatch(SetResponse, { dealId, questionId: question.id, response }));
    };
    await respond('B');
    const save = f.save;
    f.save = async (request) => {
      f.save = save;
      const saved = await save(request);
      await respond('C');
      return saved;
    };

    const outcome = await updateQaLog(store, dealId);
    expect(store.get().questions[question.id]).toMatchObject({ response: 'C', respondedBy: 'Workbook editor' });
    expect(outcome).toMatchObject({ kind: 'updated', counts: { changed: 1 } });
    expect(await f.read(location, { sheet, headerRow })).toMatchObject({
      ok: true, value: { rows: [LOG[0], [LOG[1][0], LOG[1][1], 'C', 'Workbook editor']] },
    });
    expect(entriesOf(store.get(), question.id)).toEqual([]);
  });
  // a log that writes a status or a date its own way ("Outstanding", 11/20/2026) is read in the app's terms
  it('takes in a status or date only the log changed, written its own way, as Changed and not as two versions', async () => {
    const cols4 = ['No.', 'Question', 'Response', 'Status', 'Date responded'];
    const at = (st: string, dt: string) => ({
      columns: cols4,
      cols: [0, 1, 2, 3, 4],
      lines: [2, 3],
      lastRow: 3,
      rows: [
        ['1', 'What is the DSCR?', '', 'Open', ''],
        ['2', 'Who is the EPC contractor?', 'Fabrikam', st, dt],
      ],
      stamp: st + dt,
    });
    const box = { file: at('Answered', '2026-11-12') }; const { f, saves } = files({ read: async () => ok(box.file) });
    const { store, dealId } = await make(f, PATH, box.file.rows);
    const q2 = dealQuestions(store.get(), dealId)[1];
    await store.dispatch(SetQuestionStatus, { dealId, questionId: q2.id, status: 'answered' }); await store.dispatch(EditQuestionField, { dealId, questionId: q2.id, field: 'responded', value: '2026-11-12' });
    await keepImportedLog(store, dealId, {
      path: PATH, sheet: 'Log', headerRow: 1, columns: cols4,
      mapping: suggestMapping(cols4), make: true, rows: box.file.rows,
    });
    box.file = at('Outstanding', '11/20/2026');
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { changed: 1 } });
    expect(saves).toEqual([]);
    const q = store.get().questions[q2.id];
    expect([q.status, q.responded, qaChanged(store.get(), q).sort()])
      .toEqual(['open', '2026-11-20', ['responded', 'status']]);
  });
  it('takes the workbook response on the first update after adoption', async () => {
    const { f, saves } = files({
      read: async () =>
        ok({
          columns,
          cols: [0, 1, 2],
          lines: [2, 3],
          lastRow: 3,
          rows: [
            ['1', 'What is the DSCR?', ''],
            ['2', 'Who is the EPC contractor?', 'Contoso (in the file before import)'],
          ],
          stamp: 's',
        }),
    });
    const { store, dealId } = await make(f, PATH, [
      ['1', 'What is the DSCR?', ''],
      ['2', 'Who is the EPC contractor?', 'Contoso (in the file before import)'],
    ]);
    const question = dealQuestions(store.get(), dealId)[1];
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { changed: 1 } });
    expect(store.get().questions[question.id].response).toBe('Contoso (in the file before import)');
    expect(entriesOf(store.get(), question.id)).toMatchObject([{ snapshot: { response: 'Fabrikam' } }]);
    expect(saves).toEqual([]);
  });
  it('one file is one deal\'s log: another deal can\'t import it (#38)', async () => {
    const { store, dealId } = await make(files().f);                                      // its log is PATH
    await store.dispatch(CreateDeal, { name: 'Contoso', folders: [] });
    const other = Object.keys(store.get().deals).find((id) => id !== dealId)!; await store.loadDeal(other);
    const said = new RegExp('^Project Proseware already uses “Lender A Q&A\\.xlsx” in this folder as its Q&A log\\. '
      + 'Choose another file$');
    for (const path of [PATH, PATH.toLowerCase(), PATH.replace(/\\/g, '/')]) {
      expect(logTakenBy(store, other, path)).toMatch(said);
    }
    expect(logTakenBy(store, dealId, PATH)).toBeNull();                                  // its own log imports again
    const had = store.get().deals[dealId].qaLogs;
    const log = {
      name: 'Lender A Q&A', file: 'Lender A Q&A.xlsx', folder: 'X:/Deals/Proseware/Q&A/', sheet: 'Log', headerRow: 1,
      mapping: suggestMapping(columns), headers,
    };
    const r = await store.dispatch(KeepQaLog, { dealId: other, log });
    expect(!r.ok && r.error.message).toMatch(said);
    expect([store.get().deals[other].qaLogs, store.get().deals[dealId].qaLogs]).toEqual([[], had]);
  });
  it('of two deals with one name, each keeps its own file: one file is one deal\'s log, and a log the app starts says which deal it is', async () => {
    const { f, made } = files(); const { store, dealId } = await make(f);                // the first Proseware's log is X:\\Deals\\Proseware\\Q&A\\Lender A Q&A.xlsx
    await store.dispatch(CreateDeal, { name: 'Proseware', folders: [], counterparty: 'Tailwind' }); const twin = Object.keys(store.get().deals).find((id) => id !== dealId)!; await store.loadDeal(twin);
    expectOk(await keepImportedLog(store, twin, {
      path: 'X:\\Deals\\Proseware 2\\Lender A Q&A.xlsx', sheet: 'Log', headerRow: 1, columns,
      mapping: suggestMapping(columns), make: true, rows: LOG,
    }));
    const r = await store.dispatch(MoveQaLogFolder, {
      dealId: twin, name: 'Lender A Q&A', folder: 'x:\\deals\\proseware\\q&a\\',
    });
    expect(!r.ok && r.error.message).toBe('Project Proseware already uses “Lender A Q&A.xlsx” in this folder as its Q&A log. Choose another folder');
    // the first deal moves its log away, the twin takes the folder, and the first move's Undo is refused rather than share it
    expectOk(await store.dispatch(MoveQaLogFolder, {
      dealId, name: 'Lender A Q&A', folder: 'X:\\Elsewhere',
    }));
    expectOk(await store.dispatch(MoveQaLogFolder, {
      dealId: twin, name: 'Lender A Q&A', folder: 'X:\\Deals\\Proseware\\Q&A',
    }));
    const back = await store.dispatch(RestoreQaLogs, { dealId, logs: [{ ...store.get().deals[dealId].qaLogs[0], folder: 'X:\\Deals\\Proseware\\Q&A' }] });
    expect(!back.ok && back.error.message).toMatch(/already uses “Lender A Q&A.xlsx” in this folder/); expect(store.get().deals[dealId].qaLogs[0].folder).toBe('X:\\Elsewhere');
    // an undo that leaves the place as it is is never refused over it
    expectOk(await store.dispatch(RestoreQaLogs, { dealId: twin, logs: store.get().deals[twin].qaLogs }));
    // a deal with no log of its own: the one the app starts is named with what tells it apart
    await store.dispatch(CreateDeal, { name: 'Proseware', folders: [], counterparty: 'Northwind' }); const third = Object.keys(store.get().deals).find((id) => id !== dealId && id !== twin)!; await store.loadDeal(third);
    expectOk(await startLog(store, third, 'X:\\Typed'));
    expect(made.at(-1)!.file).toMatch(/^Project Proseware \(Northwind\) Q&A log\./);
  });
  it('leaves the file alone when it already holds everything', async () => {
    const { f, saves } = files(); const { store, dealId } = await make(f);
    expect(await updateQaLog(store, dealId)).toMatchObject({
      kind: 'updated', counts: { added: 0, answered: 0, updated: 0 },
    });
    expect(saves).toEqual([]);
  });
  it('says so when the file is not where it was, and can be found again in another folder', async () => {
    const gone = fail({ kind: 'notFound', message: 'The Q&A log isn’t at X:\\Deals\\Proseware\\Q&A\\Lender A Q&A.xlsx any more' });
    const { f } = files({ read: async () => gone }); const { store, dealId } = await make(f);
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'failed', error: { kind: 'notFound' } });
    await store.dispatch(MoveQaLogFolder, { dealId, name: 'Lender A Q&A', folder: 'X:\\Deals\\Proseware\\Q&A v2' });
    expect(logOf(store, dealId)).toMatchObject({ folder: 'X:\\Deals\\Proseware\\Q&A v2', file: 'Lender A Q&A.xlsx' });
  });
  it('carries every party\'s questions: it is the one log of the deal', async () => {
    const { f, saves } = files(); const { store, dealId } = await make(f);
    await store.dispatch(CreateQuestion, { dealId, text: 'Is there a tax equity investor?' });
    await store.dispatch(EditQuestionField, { dealId, questionId: dealQuestions(store.get(), dealId)[2].id, field: 'askedBy', value: 'Bidder C' });
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { added: 1 } });
    expect(saves[0].steps).toContainEqual({ kind: 'cell', row: 3, col: 1, value: 'Is there a tax equity investor?' });
  });
  it('is not made, and says why, when the workbook cannot be written', async () => {
    const { f: qaLogs, made } = files();
    const { store, dealId } = await make(qaLogs, null);
    store.services.sheets = { ...store.services.sheets, write: async () => { throw new Error('boom'); } };
    const result = await startLog(store, dealId, 'X:\\Typed');
    expect(result.ok ? '' : result.error.message).toBe('boom');
    expect(made).toEqual([]);
  });
  it('keeps the error behind a failed update as its cause', async () => {
    const { f } = files();
    const cause = new Error('log file locked');
    const { store, dealId } = await make({ ...f, read: async (): Promise<never> => { throw cause; } });
    const result = await updateQaLog(store, dealId);
    expect(result).toMatchObject({ kind: 'failed', error: { kind: 'failed', cause } });
  });
  it('returns the service error when log creation fails', async () => {
    const { f } = files();
    const created = { ...f, create: async (): Promise<never> => { throw new Error('create gone'); } };
    const { store, dealId } = await make(created, null);
    expect(await startLog(store, dealId, 'X:\\Typed')).toMatchObject({
      ok: false, error: { message: 'create gone' },
    });
  });
});

it('refuses to save an association for a binary Excel log', async () => {
  const { store, dealId } = await make(files().f, null);
  const file = 'Questions.XLSB';
  const result = await store.dispatch(KeepQaLog, {
    dealId,
    log: {
      name: 'Questions', file, folder: 'X:\\Logs', sheet: 'Log', headerRow: 1,
      mapping: suggestMapping(columns), headers,
    },
  });
  expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining(file) } });
  expect(logOf(store, dealId)).toBeUndefined();
});

it('keeps a binary Excel import ineligible for log adoption', async () => {
  const { store, dealId } = await make(files().f, null);
  const path = PATH.replace('.xlsx', '.xlsb');
  const contents = new TextEncoder().encode('No.,Question\n1,What is the DSCR?\n');
  const source = { name: 'Questions.xlsb', arrayBuffer: async () => contents.buffer };
  // The spreadsheet service stands in for the workbook converter.
  store.services.sheets = { ...store.services.sheets, read: async (bytes, _name, opts) => readCsv(bytes, opts) };
  await expect(readImportFile(store, source)).resolves.toMatchObject({
    ok: true, value: { rows: [['1', 'What is the DSCR?']] },
  });
  expect(logChoice(store, dealId, path)).toBeNull();
  await expect(keepImportedLog(store, dealId, { ...importedLog, path })).resolves.toMatchObject({ ok: true });
  expect(logOf(store, dealId)).toBeUndefined();
});

describe('MoveQaLogFile, the relink after a .csv log was saved as a workbook', () => {
  const move = (dealId: string, over: Record<string, unknown> = {}) => ({
    dealId, name: 'Lender A Q&A', from: 'Lender A Q&A.xlsx', folder: 'X:\\Deals\\Proseware\\Q&A',
    file: 'Lender A Q&A (2).xlsx', ...over,
  });
  it('points the log at the workbook and keeps its layout and history', async () => {
    const { f } = files();
    const { store, dealId } = await make(f);
    const had = store.get().deals[dealId].qaLogs[0];
    expectOk(await store.dispatch(MoveQaLogFile, move(dealId)));
    expect(store.get().deals[dealId].qaLogs[0]).toMatchObject({ ...had, file: 'Lender A Q&A (2).xlsx' });
  });
  it('is refused when the log was linked to another file meanwhile or has no such name', async () => {
    const { f } = files();
    const { store, dealId } = await make(f);
    const meanwhile = await store.dispatch(MoveQaLogFile, move(dealId, { from: 'Other.csv' }));
    expect(!meanwhile.ok && meanwhile.error.message).toBe('The linked Q&A log changed');
    const unknown = await store.dispatch(MoveQaLogFile, move(dealId, { name: 'No such log' }));
    expect(!unknown.ok && unknown.error.kind).toBe('notFound');
  });
  it('is refused when the log was moved to another folder meanwhile', async () => {
    const { f } = files();
    const { store, dealId } = await make(f);
    const folder = 'X:\\Deals\\Proseware\\Elsewhere';
    expectOk(await store.dispatch(MoveQaLogFolder, { dealId, name: 'Lender A Q&A', folder }));
    const stale = await store.dispatch(MoveQaLogFile, move(dealId));
    expect(!stale.ok && stale.error.message).toBe('The linked Q&A log changed');
  });
  it('is refused when another deal already uses the workbook', async () => {
    const { f } = files();
    const { store, dealId } = await make(f);
    await store.dispatch(CreateDeal, { name: 'Contoso', folders: [] });
    const other = Object.keys(store.get().deals).find((id) => id !== dealId)!;
    await store.loadDeal(other);
    expectOk(await keepImportedLog(store, other, {
      path: 'X:\\Deals\\Proseware\\Q&A\\Lender A Q&A (2).xlsx', sheet: 'Log', headerRow: 1, columns,
      mapping: suggestMapping(columns), make: true, rows: LOG,
    }));
    const taken = await store.dispatch(MoveQaLogFile, move(dealId));
    expect(!taken.ok && taken.error.message).toMatch(/already uses “Lender A Q&A \(2\).xlsx”/);
  });
});

describe('a .csv log with a retained edit still too young to read', () => {
  const CSV_PATH = 'X:\\Deals\\Proseware\\Q&A\\Lender A Q&A.csv';
  it('waits for the edit instead of saving the update as a workbook the edit could not be found beside', async () => {
    const { f, saves } = files();
    const young = { ...f, read: async (...args: Parameters<typeof f.read>) => {
      const read = await f.read(...args);
      return read.ok ? ok({ ...read.value, retainedRetryAfter: 60_000, retainedEditWaiting: true as const }) : read;
    } };
    const { store, dealId } = await make(young, CSV_PATH);
    const [first] = dealQuestions(store.get(), dealId);
    await store.dispatch(SetResponse, { dealId, questionId: first.id, response: 'An answer to write' });
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'retrying' });
    expect(saves).toEqual([]);
    expect(store.get().deals[dealId].qaLogs[0].file).toBe('Lender A Q&A.csv');
  });

  it('drops the update, without an error, when the log is linked elsewhere while the workbook is made', async () => {
    let relink = async () => {};
    const { f } = files({ save: async () => {
      await relink();
      return ok({ status: 'written' as const, archive: '', stamp: 's', file: 'Lender A Q&A.xlsx' });
    } });
    const { store, dealId } = await make(f, CSV_PATH);
    relink = async () => {
      const folder = 'X:\\Deals\\Proseware\\Elsewhere';
      expectOk(await store.dispatch(MoveQaLogFolder, { dealId, name: 'Lender A Q&A', folder }));
    };
    const [first] = dealQuestions(store.get(), dealId);
    await store.dispatch(SetResponse, { dealId, questionId: first.id, response: 'An answer to write' });
    const result = await updateQaLog(store, dealId);
    expect(result).toEqual({ kind: 'canceled', logChanged: true });
    const folder = 'X:\\Deals\\Proseware\\Elsewhere';
    expect(store.get().deals[dealId].qaLogs[0]).toMatchObject({ file: 'Lender A Q&A.csv', folder });
  });

  it('waits for a young retained edit even when a mature one was read with it', async () => {
    const { f, saves } = files();
    const both = { ...f, read: async (...args: Parameters<typeof f.read>) => {
      const read = await f.read(...args);
      return read.ok
        ? ok({ ...read.value, retainedRetryAfter: 60_000, retainedEditWaiting: true as const,
          kept: { ask: [], files: [], steps: [] } })
        : read;
    } };
    const { store, dealId } = await make(both as typeof f, CSV_PATH);
    const [first] = dealQuestions(store.get(), dealId);
    await store.dispatch(SetResponse, { dealId, questionId: first.id, response: 'An answer to write' });
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'retrying' });
    expect(saves).toEqual([]);
  });

  it('does not wait for a mature retained edit that is only read again later', async () => {
    const { f, saves } = files();
    const mature = { ...f, read: async (...args: Parameters<typeof f.read>) => {
      const read = await f.read(...args);
      return read.ok
        ? ok({ ...read.value, retainedRetryAfter: 60_000, kept: { ask: [], files: [], steps: [] } })
        : read;
    } };
    const { store, dealId } = await make(mature as typeof f, CSV_PATH);
    const [first] = dealQuestions(store.get(), dealId);
    await store.dispatch(SetResponse, { dealId, questionId: first.id, response: 'An answer to write' });
    await updateQaLog(store, dealId);
    expect(saves).not.toEqual([]);
  });

  it('waits for the person\'s row choice on a retained edit, not saving a workbook that hides the ask', async () => {
    const { f, saves } = files();
    const ask = { question: 'q', cells: [], rows: [], add: [] };
    const asking = { ...f, read: async (...args: Parameters<typeof f.read>) => {
      const read = await f.read(...args);
      return read.ok
        ? ok({ ...read.value, kept: { ask: [{ ...ask, file: 'aside.csv' }], files: [], steps: [] } })
        : read;
    } };
    const { store, dealId } = await make(asking as typeof f, CSV_PATH);
    const [first] = dealQuestions(store.get(), dealId);
    await store.dispatch(SetResponse, { dealId, questionId: first.id, response: 'An answer to write' });
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'retrying' });
    expect(saves).toEqual([]);
    expect(store.get().deals[dealId].qaLogs[0].file).toBe('Lender A Q&A.csv');
  });
});

