// @vitest-environment node
// Keeping an imported log and updating the log are actions: they return how they ended as data (#1628).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CATALOG } from '../../src/app/catalog';
import { KeepImportedQaLog } from '../../src/app/actions/keepImportedQaLog';
import { UpdateQaLog } from '../../src/app/actions/updateQaLog';
import { logOf } from '../../src/app/qaLog';
import { dealQuestions } from '../../src/app/state';
import { suggestMapping } from '../../src/domain/importExport';
import { ok } from '../../src/domain/result';
import type { QaLogFiles } from '../../src/ports';
import { emptyDeal, largeDeal, make, QUESTIONS, refusal } from './dealKit';
import { columns, files, PATH } from './qaLogFixture';

const FOLDER = 'X:\\Deals\\Proseware\\Q&A';
const LOGGED_QUESTIONS = 2;
const BUSY = ok({ status: 'later' as const, by: 'lender.team' });

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const keepInput = (dealId: string, rows: string[][], make = true) => ({
  dealId, path: PATH, sheet: 'Log', headerRow: 1, columns, mapping: suggestMapping(columns), make, rows,
});

/** A deal with the stand-in log files, and the folder picker answering `picked`. */
function logApp(over: Partial<QaLogFiles> = {}, picked: string[] | null = null) {
  const stand = files(over);
  const pickFolders = picked ? async () => ok(picked) : null;
  const made = make({ fs: { pickFolders } });
  made.store.services.qaLogs = stand.f;
  return { ...made, ...stand };
}

/** The first questions of a large deal, as the log on the drive holds them. */
function loggedRows(app: ReturnType<typeof logApp>, dealId: string) {
  return dealQuestions(app.store.get(), dealId).slice(0, LOGGED_QUESTIONS)
    .map((question) => [String(question.n), question.text, '']);
}

/** A large deal whose log holds only its first two questions, kept through the action. */
async function loggedDeal(over: Partial<QaLogFiles> = {}) {
  const app = logApp(over);
  const dealId = await largeDeal(app);
  const rows = loggedRows(app, dealId);
  const table = { columns, cols: [0, 1, 2], lines: [2, 3], lastRow: 3, rows, stamp: 's1' };
  const read: QaLogFiles['read'] = async () => ok(table);
  app.store.services.qaLogs = { ...app.f, read, ...over };
  const kept = await KeepImportedQaLog.run(app.store, keepInput(dealId, rows));
  expect(kept.ok).toBe(true);
  return { ...app, dealId };
}

describe('the Q&A log actions', () => {
  it('are in the catalog', () => {
    expect(CATALOG.find((entry) => entry.name === 'KeepImportedQaLog')).toBe(KeepImportedQaLog);
    expect(CATALOG.find((entry) => entry.name === 'UpdateQaLog')).toBe(UpdateQaLog);
  });

  it('refuse a deal that is not there', async () => {
    const { store } = logApp();
    const kept = await KeepImportedQaLog.run(store, keepInput('missing', []));
    expect(refusal(kept)).toMatchObject({ kind: 'notFound', message: 'Deal not found' });
    expect(refusal(await UpdateQaLog.run(store, { dealId: 'missing' }))).toMatchObject({ message: 'Deal not found' });
  });
});

describe('KeepImportedQaLog', () => {
  it('keeps a first import as the deal\'s log and returns its name, file and folder', async () => {
    const app = logApp();
    const dealId = await emptyDeal(app);
    const result = await KeepImportedQaLog.run(app.store, keepInput(dealId, []));
    const expected = { name: 'Lender A Q&A', file: 'Lender A Q&A.xlsx', folder: FOLDER };
    expect(result).toEqual(ok({ log: expected }));
    expect(logOf(app.store, dealId)).toMatchObject(expected);
  });

  it('keeps nothing from a file that is not yet the log when it is not made one', async () => {
    const app = logApp();
    const dealId = await emptyDeal(app);
    expect(await KeepImportedQaLog.run(app.store, keepInput(dealId, [], false))).toEqual(ok({ log: null }));
    expect(logOf(app.store, dealId)).toBeUndefined();
  });

  it.each([
    { what: 'another file made the log', input: { path: 'X:\\Deals\\Other\\Bidder C.xlsx', make: true } },
    { what: 'another file not made the log', input: { path: 'X:\\Deals\\Other\\Bidder C.xlsx', make: false } },
    { what: 'no path', input: { path: '', make: true } },
  ])('returns no log when $what, and the deal\'s log stays as it was', async ({ input }) => {
    const app = logApp();
    const dealId = await emptyDeal(app);
    await KeepImportedQaLog.run(app.store, keepInput(dealId, []));
    const before = logOf(app.store, dealId);
    const result = await KeepImportedQaLog.run(app.store, { ...keepInput(dealId, []), ...input });
    expect(result).toEqual(ok({ log: null }));
    expect(logOf(app.store, dealId)).toEqual(before);
  });
});

describe('UpdateQaLog', () => {
  it('writes what the log lacks in one save and counts it', async () => {
    const { store, dealId, saves } = await loggedDeal();
    const result = await UpdateQaLog.run(store, { dealId });
    expect(result.ok && result.value).toEqual({
      kind: 'updated',
      counts: { unmerged: 0, changed: 0, added: QUESTIONS - LOGGED_QUESTIONS, answered: 0, updated: 0 },
      versions: 0,
      clashed: 0,
    });
    expect(saves).toHaveLength(1);
  });

  it('makes a log in the folder a person picks when the deal has none', async () => {
    const app = logApp({}, ['X:\\Deals\\Proseware\\Q&A v2']);
    const dealId = await largeDeal(app);
    const result = await UpdateQaLog.run(app.store, { dealId });
    expect(result).toEqual(ok({ kind: 'created', unmerged: 0 }));
    expect(app.made.map((file) => file.folder)).toEqual(['X:\\Deals\\Proseware\\Q&A v2']);
  });

  it('reports a busy file as retrying, and the retry fires, as data with no function', async () => {
    const written = ok({ status: 'written' as const, archive: 'archive.xlsx' });
    const save = vi.fn<QaLogFiles['save']>().mockResolvedValueOnce(BUSY).mockResolvedValue(written);
    const { store, dealId } = await loggedDeal({ save });
    vi.useFakeTimers();
    const result = await UpdateQaLog.run(store, { dealId });
    expect(result).toEqual(ok({ kind: 'retrying', by: 'lender.team' }));
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(save).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(save).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    vi.clearAllTimers();
  });

  it('returns the service\'s own text when a save rejects, as data', async () => {
    const save = async (): Promise<never> => {
      throw new Error('share gone');
    };
    const { store, dealId } = await loggedDeal({ save });
    const result = await UpdateQaLog.run(store, { dealId });
    expect(result.ok && result.value).toMatchObject({ kind: 'failed', error: { message: 'share gone' }, unmerged: 0 });
  });

  it('returns a failure as data when there is no log service', async () => {
    const app = logApp();
    const dealId = await emptyDeal(app);
    app.store.services.qaLogs = undefined;
    const result = await UpdateQaLog.run(app.store, { dealId });
    expect(result.ok && result.value).toMatchObject({
      kind: 'failed', error: { message: 'Q&A logs are updated from the desktop app' },
    });
  });

  it('returns a failure as data when a deal with no log has no folder picker', async () => {
    const app = logApp();
    const dealId = await emptyDeal(app);
    const result = await UpdateQaLog.run(app.store, { dealId });
    expect(result.ok && result.value).toMatchObject({
      kind: 'failed', error: { message: 'Folders can only be chosen in the desktop app' },
    });
  });

  it('cancels, writing and making nothing, when a kept edit needs placing', async () => {
    const { store, dealId, saves, made } = await loggedDeal();
    const table = { columns, cols: [0, 1, 2], lines: [2], lastRow: 2, rows: [['1', 'Q', '']], stamp: 's1' };
    const kept = { files: [{ name: 'aside.xlsx', hash: 'h' }], steps: [], clashes: [], ask: [{ file: 'aside.xlsx' }] };
    store.services.qaLogs = { ...store.services.qaLogs!, read: async () => ok({ ...table, kept } as never) };
    const result = await UpdateQaLog.run(store, { dealId });
    expect(result).toEqual(ok({ kind: 'canceled' }));
    expect(saves).toEqual([]);
    expect(made).toEqual([]);
  });
});
