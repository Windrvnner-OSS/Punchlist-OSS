// A .csv Q&A log saved as a workbook beside it (the relink, and the waits for retained edits found by the CSV's name).
import { expectOk } from '../expectOk';
import { describe, it, expect } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { SetResponse } from '../../src/app/commands/questions';
import { MoveQaLogFile, MoveQaLogFolder } from '../../src/app/commands/qaLogs';
import { dealQuestions } from '../../src/app/state';
import { keepImportedLog, updateQaLog } from '../../src/app/qaLog';
import { ok } from '../../src/domain/result';
import { suggestMapping } from '../../src/domain/importExport';
import { columns, files, LOG, makeLogStore as make } from './qaLogFixture';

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


describe.each(['xls', 'xlsb'])('a .%s log saved as a workbook beside it', (ext) => {
  const LEGACY_PATH = `X:\\Deals\\Proseware\\Q&A\\Lender A Q&A.${ext}`;
  it('becomes the deal\'s log, so the next update reads and writes the workbook', async () => {
    const { f } = files({ save: async () => ok({
      status: 'written' as const, archive: `Lender A Q&A.${ext}`, stamp: 's', file: 'Lender A Q&A.xlsx',
    }) });
    const { store, dealId } = await make(f, LEGACY_PATH);
    const [first] = dealQuestions(store.get(), dealId);
    await store.dispatch(SetResponse, { dealId, questionId: first.id, response: 'An answer to write' });
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated' });
    expect(store.get().deals[dealId].qaLogs[0]).toMatchObject({ file: 'Lender A Q&A.xlsx' });
  });

  it('waits for a young retained edit instead of saving a workbook the edit could not be found beside', async () => {
    const { f, saves } = files();
    const young = { ...f, read: async (...args: Parameters<typeof f.read>) => {
      const read = await f.read(...args);
      return read.ok ? ok({ ...read.value, retainedRetryAfter: 60_000, retainedEditWaiting: true as const }) : read;
    } };
    const { store, dealId } = await make(young, LEGACY_PATH);
    const [first] = dealQuestions(store.get(), dealId);
    await store.dispatch(SetResponse, { dealId, questionId: first.id, response: 'An answer to write' });
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'retrying' });
    expect(saves).toEqual([]);
    expect(store.get().deals[dealId].qaLogs[0].file).toBe(`Lender A Q&A.${ext}`);
  });
});
