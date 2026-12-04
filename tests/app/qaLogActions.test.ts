// @vitest-environment node
// Keeping an imported log and updating the log are actions: they return how they ended as data (#1628).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CATALOG } from '../../src/app/catalog';
import { windowCatalog, retireWindowCatalog } from '../../src/app/windowCatalog';
import { resultValue } from '../../src/domain/result';
import type { KeptAsk } from '../../src/domain/keptMerge';
import { UpdateQaLog } from '../../src/app/actions/updateQaLog';
import { keepImportedLog } from '../../src/app/qaLog';
import { dealQuestions } from '../../src/app/state';
import { suggestMapping } from '../../src/domain/importExport';
import { ok } from '../../src/domain/result';
import type { QaLogFiles } from '../../src/ports';
import { emptyDeal, largeDeal, make, QUESTIONS, refusal } from './dealKit';
import { columns, files, PATH } from './qaLogFixture';

const LOGGED_QUESTIONS = 2;
const BUSY = ok({ status: 'later' as const, by: 'lender.team' });

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const keepInput = (rows: string[][]) => ({
  path: PATH, sheet: 'Log', headerRow: 1, columns, mapping: suggestMapping(columns), make: true, rows,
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
  const kept = await keepImportedLog(app.store, dealId, keepInput(rows));
  expect(kept.ok).toBe(true);
  return { ...app, dealId };
}

describe('the Q&A log actions', () => {
  it('is in the catalog', () => {
    expect(CATALOG.find((entry) => entry.name === 'UpdateQaLog')).toBe(UpdateQaLog);
  });

  it('says in its description that a busy file is retried and that canceled can mean a kept edit to place', () => {
    expect(UpdateQaLog.description).toMatch(/retried in the background/);
    expect(UpdateQaLog.description).toMatch(/kept edit needs a person to place it/);
  });

  it('refuses a deal that is not there', async () => {
    const { store } = logApp();
    expect(refusal(await UpdateQaLog.run(store, { dealId: 'missing' }))).toMatchObject({ message: 'Deal not found' });
  });
});

describe('UpdateQaLog', () => {
  it('writes what the log lacks in one save and counts it', async () => {
    const { store, dealId, saves } = await loggedDeal();
    const result = await UpdateQaLog.run(store, { dealId });
    expect(result.ok && result.value).toEqual({
      kind: 'updated',
      path: PATH,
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
    expect(result).toEqual(ok({
      kind: 'created', unmerged: 0, path: 'X:\\Deals\\Proseware\\Q&A v2\\Project Proseware Q&A log.csv',
    }));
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

it('settles Retry Now and the scheduled attempt with one successful window write (#1739)', async () => {
  const written = ok({ status: 'written' as const, archive: 'archive.xlsx' });
  const save = vi.fn<QaLogFiles['save']>().mockResolvedValueOnce(BUSY).mockResolvedValue(written);
  const { store, dealId } = await loggedDeal({ save });
  const catalog = windowCatalog(store);
  vi.useFakeTimers();
  const first = await catalog.dispatch({ name: 'UpdateQaLog', input: { dealId } });
  expect(first).toEqual(ok({ kind: 'action', data: { kind: 'retrying', by: 'lender.team' } }));
  const notice = store.get().ui.toasts.at(-1)?.action;
  expect(notice).toMatchObject({ label: 'Retry Now' });
  const manual = catalog.dispatch({ name: 'RunNotice', input: { intentId: notice?.intentId } });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await manual).toMatchObject({ ok: true, value: { kind: 'action', data: { kind: 'updated' } } });
  expect(save).toHaveBeenCalledTimes(2);
});

it.each(['cancel', 'dispose', 'place'] as const)('settles a kept-row receipt by %s (#1739)', async (finish) => {
  const { store, dealId, saves } = await loggedDeal();
  const files = store.services.qaLogs!;
  const read = files.read.bind(files);
  const settle = vi.fn(async () => ok({ gone: ['aside.xlsx'] }));
  files.settle = settle;
  const ask: KeptAsk & { file: string } = {
    file: 'aside.xlsx', question: 'Ambiguous question', cells: [], add: [],
    rows: [{ row: 0, line: 2, steps: [], clash: false }],
  };
  files.read = async (...args) => {
    const table = resultValue(await read(...args));
    return ok({ ...table, kept: { files: [{ name: ask.file, hash: 'h' }], steps: [], clashes: [], ask: [ask] } });
  };
  const catalog = windowCatalog(store);
  const opened = new Promise<string>((resolve) => {
    const stop = store.subscribe(() => {
      const dialog = store.get().ui.dialog;
      if (dialog?.kind !== 'placeKept') return;
      stop();
      expect(dialog.asks).toEqual([{ question: ask.question, cells: [], rows: [{ row: 0, line: 2 }] }]);
      resolve(dialog.receipt);
    });
  });
  const updating = catalog.dispatch({ name: 'UpdateQaLog', input: { dealId } });
  const receipt = await Promise.race([opened, updating.then(() => '')]);
  expect(receipt).toBeTruthy();
  expect(await catalog.confirm(receipt, { kind: 'placeKept', choices: [1] })).toMatchObject({ ok: false });
  if (finish === 'dispose') retireWindowCatalog(store);
  else if (finish === 'cancel') resultValue(await catalog.confirm(receipt, { kind: 'cancel' }));
  else resultValue(await catalog.confirm(receipt, { kind: 'placeKept', choices: [0] }));
  expect(await catalog.confirm(receipt, { kind: 'placeKept', choices: [0] })).toMatchObject({ ok: false });
  expect(await updating).toMatchObject({
    ok: true, value: { kind: 'action', data: { kind: finish === 'place' ? 'updated' : 'canceled' } },
  });
  expect(saves).toHaveLength(finish === 'place' ? 1 : 0);
  expect(settle).toHaveBeenCalledTimes(finish === 'place' ? 1 : 0);
});

it.each(['relink', 'dispose'] as const)('retires a pending new-log folder choice on %s (#1739)', async (change) => {
  const app = logApp();
  const { store, made } = app;
  const dealId = await emptyDeal(app);
  let opened!: () => void;
  const pickerOpened = new Promise<void>((resolve) => { opened = resolve; });
  let select!: () => void;
  store.services.fs.pickFolders = () => new Promise((resolve) => {
    select = () => resolve(ok(['X:\\New Log']));
    opened();
  });
  const catalog = windowCatalog(store);
  const updating = catalog.dispatch({ name: 'UpdateQaLog', input: { dealId } });
  await pickerOpened;
  if (change === 'dispose') retireWindowCatalog(store);
  else resultValue(await keepImportedLog(store, dealId, keepInput([])));
  select();
  expect(await updating).toMatchObject({ ok: true, value: { kind: 'action', data: { kind: 'canceled' } } });
  expect(made).toEqual([]);
});

it('shows a window notice when the deal cannot be loaded for an update (#1739)', async () => {
  const { store } = logApp();
  await windowCatalog(store).dispatch({ name: 'UpdateQaLog', input: { dealId: 'missing' } });
  expect(store.get().ui.toasts.at(-1)).toMatchObject({ text: 'Q&A log not updated: Deal not found' });
});
