// @vitest-environment node
import { entriesOf } from '../../src/app/commands/keptVersions';
import { afterEach, expect, it, vi, type Mock } from 'vitest';
import { RecordIndexingProgress } from '../../src/app/commands/deals';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { RecordQaLogExport, SetQaLogFolder } from '../../src/app/commands/qaLogs';
import { DeleteQuestion, SetResponse } from '../../src/app/commands/questions';
import {
  exportQaLog, keepImportedLog, keptRowTaken, logOf, markQaLogSeen, updateQaLog, type QaLogUpdateOutcome,
} from '../../src/app/qaLog';
import { initializeKeptText } from '../../src/app/keptText';
import { dealQuestions, qaChanged } from '../../src/app/state';
import { prepareImport, suggestMapping } from '../../src/domain/importExport';
import { cell, type KeptAsk } from '../../src/domain/keptMerge';
import { ok } from '../../src/domain/result';
import type { QaLogFiles } from '../../src/ports';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { recoveryApp, recoveryDeal, type RecoveryApp } from './recoveryKit';

const setting = vi.hoisted(() => ({ logRetries: 40, logRetryEvery: 30_000 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get logRetries() { return setting.logRetries; } };
  const timings = { ...actual.control.timings, get logRetryEvery() { return setting.logRetryEvery; } };
  return { ...actual, control: { ...actual.control, limits, timings } };
});

const NAME = 'Portfolio lender requests.csv';
const COLUMNS = ['Number', 'Question', 'Response', 'Submitted by'];
const MAPPING = suggestMapping(COLUMNS);
const QUESTIONS = portfolioQuestions();
const WRITTEN = ok({ status: 'written' as const, archive: 'Portfolio lender requests 2026-11-19.csv' });
const BUSY = ok({ status: 'later' as const, by: 'lender.team' });
const apps: RecoveryApp[] = [];

async function fixture(size = 216, linked = true, baselineResponses = 0) {
  const app = recoveryApp();
  apps.push(app);
  const dealId = await recoveryDeal(app);
  const { store } = app;
  const rows = QUESTIONS.slice(0, size).map((question, index) => [
    String(index + 1),
    question,
    index > 0 && index <= baselineResponses ? 'Original response' : '',
    'Lender A',
  ]);
  const table = { columns: COLUMNS, cols: [0, 1, 2, 3], lines: rows.map((_, index) => index + 2),
    lastRow: rows.length + 1, rows, stamp: 'first-read', ...(!linked ? { mapping: MAPPING } : {}) };
  const read = vi.fn<QaLogFiles['read']>().mockResolvedValue(ok(table));
  const save = vi.fn<QaLogFiles['save']>().mockResolvedValue(WRITTEN);
  store.services.qaLogs = { ...store.services.qaLogs!, read, save };
  const imported = prepareImport(rows, MAPPING);
  expect(await store.dispatch(ImportQuestions, { dealId, rows: imported.rows }, { quiet: true }))
    .toMatchObject({ ok: true });
  if (linked) expect(await keepImportedLog(store, dealId, {
    path: `X:\\Deals\\Portfolio\\${NAME}`, sheet: 'Log', headerRow: 1, columns: COLUMNS,
    mapping: MAPPING, make: true, rows,
  })).toMatchObject({ ok: true });
  const questions = dealQuestions(store.get(), dealId);
  expect(questions).toHaveLength(size);
  const response = 'The executed EPC contract is in the Construction folder.';
  expect(await store.dispatch(SetResponse, { dealId, questionId: questions[0].id, response }, { quiet: true }))
    .toMatchObject({ ok: true });
  return { store, dealId, read, save, table, questions, response };
}

afterEach(async () => {
  if (vi.isFakeTimers()) vi.clearAllTimers();
  vi.useRealTimers();
  for (const { store, repo } of apps.splice(0)) {
    store.closing();
    await repo.close();
  }
});

function trackNotices() {
  const dismiss = vi.fn();
  const announce = vi.fn((outcome: QaLogUpdateOutcome) => outcome.kind === 'retrying' ? dismiss : undefined);
  return { announce, dismiss };
}

function holdSave(save: Mock<QaLogFiles['save']>, result: Awaited<ReturnType<QaLogFiles['save']>>) {
  let enter!: () => void;
  let finish!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const paused = new Promise<void>((resolve) => { finish = resolve; });
  save.mockImplementationOnce(async () => {
    enter();
    await paused;
    return result;
  });
  return { entered, finish };
}

it('writes the change and records what the log holds for a full portfolio', async () => {
  const { store, dealId, save, questions, response } = await fixture(QUESTIONS.length);
  const outcome = await updateQaLog(store, dealId);
  expect(outcome).toMatchObject({ kind: 'updated', counts: { answered: 1, added: 0, changed: 0 }, versions: 0 });
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ file: NAME, steps: [cell(1, 2, response)] }));
  expect(logOf(store, dealId)?.last).toMatchObject({ sent: { [questions[0].id]: { response } } });
});

it('takes 150 direct edits and saves the competing app versions in one operation across 2,000 questions', async () => {
  const count = 150;
  const { store, dealId, table, questions } = await fixture(2_000, true, count);
  const edits = table.rows.slice(1, count + 1)
    .map(([number, text, , sender]) => [number, text, 'App revision', sender]);
  expect(await store.dispatch(ImportQuestions, { dealId, rows: prepareImport(edits, MAPPING).rows }, { quiet: true }))
    .toMatchObject({ ok: true });

  for (let row = 1; row <= count; row++) table.rows[row][2] = 'Workbook revision';
  expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { changed: count } });
  const state = store.get();
  expect(Object.values(state.ops).filter((op) => op.command === 'TakeFromQaLog')).toHaveLength(1);
  expect(Object.keys(state.tombstones)).toHaveLength(count);
  for (const { id } of questions.slice(1, count + 1)) {
    expect(state.questions[id].response).toBe('Workbook revision');
    expect(entriesOf(state, id)).toMatchObject([{ snapshot: { response: 'App revision' } }]);
  }
}, 30_000);

it('finishes an update when a first log response arrives for a question deleted during the save', async () => {
  const { store, dealId, save, table, questions, response } = await fixture(2);
  const deleted = questions[1];
  table.rows[1][2] = 'The signed covenant is in the financing package.';

  const held = holdSave(save, WRITTEN);
  const update = updateQaLog(store, dealId);
  await held.entered;
  try {
    expect((await store.dispatch(DeleteQuestion, { dealId, questionId: deleted.id })).ok).toBe(true);
  } finally {
    held.finish();
  }

  expect(await update).toMatchObject({ kind: 'updated', counts: { answered: 1, changed: 0 }, versions: 0 });
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ steps: [cell(1, 2, response)] }));
  expect(store.get().questions[deleted.id]).toBeUndefined();
  expect(store.get().tombstones[deleted.id]?.snapshot).toMatchObject({ response: '' });
  expect(logOf(store, dealId)?.last?.sent[deleted.id].response).toBeUndefined();
});

it('keeps the competing app response under Deleted when the log withdraws its first response', async () => {
  const { store, dealId, save, table, questions, response } = await fixture(2);
  const question = questions[1];
  const firstResponse = 'See the financing package, section 3.2.';
  table.rows[1][2] = firstResponse;
  expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { answered: 1, changed: 1 } });
  expect(store.get().questions[question.id].response).toBe(firstResponse);

  table.rows[0][2] = response; // what the first update wrote to the mock file
  table.rows[1][2] = '';
  save.mockClear();
  const revised = 'See the executed agreement, section 4.1.';
  expect((await store.dispatch(SetResponse, { dealId, questionId: question.id, response: revised })).ok).toBe(true);
  expect(await updateQaLog(store, dealId)).toMatchObject({
    kind: 'updated', counts: { changed: 1 }, versions: 0,
  });
  const state = store.get();
  expect(state.questions[question.id].response).toBe('');
  expect(entriesOf(state, question.id)).toMatchObject([{ snapshot: { response: revised } }]);
  expect(logOf(store, dealId)?.last?.sent[question.id].response).toBe('');
  expect(save).not.toHaveBeenCalled();
});

it('takes a first log response containing only spaces and a tab exactly as written', async () => {
  const { store, dealId, save, table, questions, response } = await fixture(1);
  const logResponse = ' \t ';
  table.rows[0][2] = logResponse;
  expect(await updateQaLog(store, dealId)).toMatchObject({
    kind: 'updated', counts: { changed: 1 }, versions: 0,
  });
  const state = store.get();
  const question = state.questions[questions[0].id];
  expect(question.response).toBe(logResponse);
  expect(entriesOf(state, question.id)).toMatchObject([{ snapshot: { response } }]);
  expect(save).not.toHaveBeenCalled();
});

it.each(['', 'The executed agreement is in Financing.'])(
  'recognizes withdrawal of a control-only response with app response %j', async (edit) => {
  const { store, dealId, save, table, questions, response } = await fixture(2);
  const questionId = questions[1].id;
  const firstResponse = '\u000b';
  table.rows[1][2] = firstResponse;
  expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { changed: 1 } });
  expect(store.get().questions[questionId].response).toBe(firstResponse);

  table.rows[0][2] = response;
  table.rows[1][2] = '';
  save.mockClear();
  if (edit) expect((await store.dispatch(SetResponse, { dealId, questionId, response: edit })).ok).toBe(true);
  expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { changed: 1 }, versions: 0 });
  const state = store.get();
  expect(state.questions[questionId].response).toBe('');
  expect(entriesOf(state, questionId)).toMatchObject(edit ? [{ snapshot: { response: edit } }] : []);
  expect(logOf(store, dealId)?.last?.sent[questionId].response).toBe('');
  expect(save).not.toHaveBeenCalled();
});

it('retries at 30-second intervals and reports that the third attempt saved', async () => {
  const { store, dealId, save } = await fixture();
  const { announce, dismiss } = trackNotices();
  save.mockResolvedValueOnce(BUSY).mockResolvedValueOnce(ok({ status: 'later' }));
  vi.useFakeTimers();
  expect(await updateQaLog(store, dealId, { announce })).toMatchObject({ kind: 'retrying', by: 'lender.team' });
  await vi.advanceTimersByTimeAsync(29_999);
  expect(save).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(save).toHaveBeenCalledTimes(2);
  expect(announce).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'retrying', by: undefined }));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(save).toHaveBeenCalledTimes(3);
  expect(dismiss).toHaveBeenCalledTimes(2);
  expect(announce).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'updated' }));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(save).toHaveBeenCalledTimes(3);
});

it('retries a busy log after indexing records progress on the deal', async () => {
  const { store, dealId, save } = await fixture();
  const { announce } = trackNotices();
  save.mockResolvedValueOnce(BUSY);
  vi.useFakeTimers();
  expect(await updateQaLog(store, dealId, { announce })).toMatchObject({ kind: 'retrying' });
  const { folders } = store.get().deals[dealId];
  expect(await store.dispatch(RecordIndexingProgress, { dealId, folders, log: ['Indexed'], done: true }))
    .toMatchObject({ ok: true });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(save).toHaveBeenCalledTimes(2);
  expect(announce).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'updated' }));
});

it('allows Retry Now after an export records a fresh baseline for the same log', async () => {
  const { store, dealId, save, questions, response } = await fixture(2);
  save.mockResolvedValueOnce(BUSY);
  vi.useFakeTimers();
  const waiting = await updateQaLog(store, dealId);
  if (waiting.kind !== 'retrying') throw new Error('Expected a retry for the busy log');
  const { name, last } = logOf(store, dealId)!;
  expect(await store.dispatch(RecordQaLogExport, { dealId, name, last: {
    ...last!, sent: { ...last!.sent, [questions[0].id]: { ...last!.sent[questions[0].id], response } },
  } })).toMatchObject({ ok: true });

  expect(await waiting.retry()).toMatchObject({ kind: 'updated', counts: { changed: 1 } });
  expect(store.get().questions[questions[0].id].response).toBe('');
  expect(save).toHaveBeenCalledOnce();
});

it('rejects a stale export revision during planning', async () => {
  const { store, dealId } = await fixture(2);
  const { folders, rev, qaLogs: [log] } = store.get().deals[dealId];
  expect(await store.dispatch(RecordIndexingProgress, { dealId, folders, log: ['Indexed'], done: true }))
    .toMatchObject({ ok: true });
  const ctx = {
    at: store.services.clock.now(), actor: store.get().user!.name, firm: '', opId: 'export',
    ids: { next: () => { throw new Error('Export planning does not allocate IDs'); } },
    commands: new Map(),
  };
  const input = RecordQaLogExport.input.parse({ dealId, name: log.name, last: log.last, dealRev: rev });
  expect(RecordQaLogExport.plan(store.get(), input, ctx)).toEqual({
    ok: false, error: { kind: 'rejected', message: 'The linked Q&A log changed' },
  });
});

it('stops after 40 retries and offers a fresh manual attempt', async () => {
  const { store, dealId, save } = await fixture(2_000);
  const announce = vi.fn((_outcome: QaLogUpdateOutcome) => undefined);
  save.mockResolvedValue(BUSY);
  vi.useFakeTimers();
  await updateQaLog(store, dealId, { announce });
  await vi.advanceTimersByTimeAsync(20 * 60_000 - 1);
  expect(save).toHaveBeenCalledTimes(40);
  expect(announce.mock.lastCall?.[0].kind).toBe('retrying');
  await vi.advanceTimersByTimeAsync(1);
  expect(save).toHaveBeenCalledTimes(41);
  const stopped = announce.mock.lastCall?.[0];
  expect(stopped).toMatchObject({ kind: 'retryLimit', minutes: 20 });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(save).toHaveBeenCalledTimes(41);
  save.mockResolvedValueOnce(WRITTEN);
  if (stopped?.kind !== 'retryLimit') throw new Error('Expected a manual retry after the automatic limit');
  expect(await stopped.retry()).toMatchObject({ kind: 'updated' });
  expect(save).toHaveBeenCalledTimes(42);
});

it('retries a busy log as often and as many times as the control file says', async () => {
  setting.logRetries = 3;
  setting.logRetryEvery = 10_000;
  const { store, dealId, save } = await fixture(2_000);
  const announce = vi.fn((_outcome: QaLogUpdateOutcome) => undefined);
  save.mockResolvedValue(BUSY);
  vi.useFakeTimers();
  await updateQaLog(store, dealId, { announce });
  await vi.advanceTimersByTimeAsync(30_000 - 1);
  expect(save).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(save).toHaveBeenCalledTimes(4);
  expect(announce.mock.lastCall?.[0]).toMatchObject({ kind: 'retryLimit', minutes: 1 });
  setting.logRetries = 40;
  setting.logRetryEvery = 30_000;
});

it('replaces a waiting timer when Retry Now succeeds', async () => {
  const { store, dealId, save } = await fixture();
  save.mockResolvedValueOnce(BUSY);
  vi.useFakeTimers();
  const waiting = await updateQaLog(store, dealId);
  if (waiting.kind !== 'retrying') throw new Error('Expected a retry for the busy log');
  expect(await waiting.retry()).toMatchObject({ kind: 'updated' });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(save).toHaveBeenCalledTimes(2);
});

it('keeps the scheduled retry and its notice when a direct export also finds the log in use', async () => {
  const { store, dealId, save } = await fixture();
  const { announce, dismiss } = trackNotices();
  save.mockResolvedValueOnce(BUSY).mockResolvedValueOnce(BUSY);
  vi.useFakeTimers();
  expect(await updateQaLog(store, dealId, { announce })).toMatchObject({ kind: 'retrying' });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await exportQaLog(store, dealId)).toEqual(BUSY);
  expect(announce).toHaveBeenCalledTimes(1);
  expect(dismiss).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(19_999);
  expect(save).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(save).toHaveBeenCalledTimes(3);
  expect(announce).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'updated' }));
  expect(dismiss).toHaveBeenCalledTimes(1);
});

it('waits for a pending direct export before making the due automatic retry', async () => {
  const { store, dealId, read, save } = await fixture();
  const { announce, dismiss } = trackNotices();
  save.mockResolvedValueOnce(BUSY);
  vi.useFakeTimers();
  await updateQaLog(store, dealId, { announce });
  const held = holdSave(save, BUSY);
  const direct = exportQaLog(store, dealId);
  await held.entered;
  try {
    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(dismiss).not.toHaveBeenCalled();
  } finally {
    held.finish();
    await direct;
  }
  expect(await direct).toEqual(BUSY);
  await vi.advanceTimersByTimeAsync(0);
  expect(save).toHaveBeenCalledTimes(3);
  expect(announce).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'updated' }));
  expect(dismiss).toHaveBeenCalledTimes(1);
});

it('refuses a second update for the same deal while the file save is pending', async () => {
  const { store, dealId, read, save } = await fixture();
  const held = holdSave(save, WRITTEN);
  const first = updateQaLog(store, dealId);
  await held.entered;
  try {
    expect(await updateQaLog(store, dealId)).toEqual({ kind: 'busy' });
    expect(await exportQaLog(store, dealId)).toMatchObject({ ok: false, error: { kind: 'rejected' } });
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    held.finish();
  }
  expect(await first).toMatchObject({ kind: 'updated' });
  expect(save).toHaveBeenCalledTimes(1);
});

it('retains current seen marks and prunes older and missing ones when a change is seen', async () => {
  const { store, dealId, questions } = await fixture(QUESTIONS.length);
  const [first, current, stale, unopened] = questions;
  const log = logOf(store, dealId)!;
  const last = log.last!;
  const at = store.services.clock.now();
  const changed: Record<string, Record<string, string>> = {
    [first.id]: { response: '' }, [unopened.id]: { status: 'Open' },
  };
  expect(await store.dispatch(RecordQaLogExport, { dealId, name: log.name, last: { ...last, at, changed } },
    { quiet: true })).toMatchObject({ ok: true });
  store.setPrefs({ qaSeen: { [current.id]: at, [stale.id]: last.at, removed: at } });
  expect(qaChanged(store.get(), first)).toEqual(['response']);
  markQaLogSeen(store, first.id);
  const seen = { [current.id]: at, [first.id]: at };
  expect(store.get().prefs.qaSeen).toEqual(seen);
  expect(store.services.local.read('prefs')).toMatchObject({ qaSeen: seen });
  expect(qaChanged(store.get(), first)).toEqual([]);
  expect(qaChanged(store.get(), unopened)).toEqual(['status']);
});

it('refuses two kept edits aimed at the same log row before writing or filing either', async () => {
  const { store, dealId, read, save, table } = await fixture();
  const file = '~Portfolio a1b2c3d4.old';
  const candidate = (row: number, text: string) => ({
    row, line: row + 2, steps: [cell(row + 1, 2, text)], clash: false,
  });
  const ask: (KeptAsk & { file: string })[] = [
    { file, question: QUESTIONS[20], cells: [], rows: [candidate(20, 'EPC assignment accepted')], add: [] },
    { file, question: QUESTIONS[21], cells: [], rows: [candidate(21, 'Permit issued'), candidate(20, 'Permit issued')],
      add: [] },
  ];
  const settle = vi.fn<NonNullable<QaLogFiles['settle']>>().mockResolvedValue(ok({ gone: [file] }));
  store.services.qaLogs!.settle = settle;
  const kept = { files: [{ name: file, hash: 'saved-edit' }], steps: [], clashes: [], ask };
  read.mockResolvedValue(ok({ ...table, kept }));
  expect(keptRowTaken(ask, [0, undefined], 1, 1)).toBe(true);
  expect(keptRowTaken(ask, [0, undefined], 1, 0)).toBe(false);
  expect(await updateQaLog(store, dealId, { place: async () => [0, 1] }))
    .toMatchObject({ kind: 'failed', error: { kind: 'invalid' } });
  expect(save).not.toHaveBeenCalled();
  expect(settle).not.toHaveBeenCalled();
  expect(await updateQaLog(store, dealId, { place: async () => [0, 0] })).toMatchObject({ kind: 'updated' });
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ steps: expect.arrayContaining([
    cell(21, 2, 'EPC assignment accepted'), cell(22, 2, 'Permit issued'),
  ]) }));
  expect(settle).toHaveBeenCalledTimes(1);
});

it('cancels a busy retry when the same log name is linked to another folder', async () => {
  const { store, dealId, save } = await fixture();
  const { announce } = trackNotices();
  save.mockResolvedValueOnce(BUSY);
  vi.useFakeTimers();
  const waiting = await updateQaLog(store, dealId, { announce });
  expect(waiting.kind).toBe('retrying');
  const name = logOf(store, dealId)!.name;
  expect(await store.dispatch(SetQaLogFolder, { dealId, name, folder: 'X:\\Replacement' })).toMatchObject({ ok: true });
  const linked = logOf(store, dealId);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(save).toHaveBeenCalledOnce();
  expect(logOf(store, dealId)).toEqual(linked);
  expect(announce).toHaveBeenLastCalledWith({ kind: 'canceled', logChanged: true });
  if (waiting.kind === 'retrying') expect(await waiting.retry()).toEqual({ kind: 'canceled', logChanged: true });
});

it('leaves the replacement log and app cells alone when reassociated during a save', async () => {
  const { store, dealId, read, save, table, questions } = await fixture();
  const edit = { name: 'retained.csv', hash: 'fixture-hash', left: true as const };
  read.mockResolvedValue(ok({ ...table, kept: { files: [edit], steps: [], clashes: [] } }));
  const settle = vi.fn(async () => ok({ gone: [edit.name] }));
  store.services.qaLogs!.settle = settle;
  table.rows[1][2] = 'The lender added a response.';
  const held = holdSave(save, WRITTEN);
  initializeKeptText(store.services.local);
  const { showQaLogUpdate } = await import('../../src/ui/qaLogNotice');
  const updating = showQaLogUpdate(store, dealId);
  await held.entered;
  let replacement: ReturnType<typeof logOf>;
  try {
    const name = logOf(store, dealId)!.name;
    const linked = await store.dispatch(SetQaLogFolder, { dealId, name, folder: 'X:\\Replacement' });
    expect(linked.ok).toBe(true);
    replacement = logOf(store, dealId);
  } finally {
    held.finish();
  }
  expect(await updating).toEqual({ kind: 'canceled', logChanged: true, unmerged: 1 });
  expect(settle).toHaveBeenCalledOnce();
  expect(store.get().ui.toasts).toContainEqual(expect.objectContaining({
    glyph: 'warn',
    text: 'Q&A log update stopped · the linked log changed · 1 edit not fully merged, filed in the archive',
  }));
  expect(save).toHaveBeenCalledOnce();
  expect(logOf(store, dealId)).toEqual(replacement);
  expect(store.get().questions[questions[1].id].response).toBe('');
});

it('cancels a due retry when its association changes while a direct export is still saving', async () => {
  const { store, dealId, save } = await fixture();
  const { announce } = trackNotices();
  save.mockResolvedValueOnce(BUSY);
  vi.useFakeTimers();
  expect(await updateQaLog(store, dealId, { announce })).toMatchObject({ kind: 'retrying' });
  const held = holdSave(save, BUSY);
  const direct = exportQaLog(store, dealId);
  await held.entered;
  try {
    await vi.advanceTimersByTimeAsync(30_000);
    const name = logOf(store, dealId)!.name;
    const linked = await store.dispatch(SetQaLogFolder, { dealId, name, folder: 'X:\\Replacement' });
    expect(linked.ok).toBe(true);
  } finally {
    held.finish();
    await direct;
  }
  const replacement = logOf(store, dealId);
  await vi.advanceTimersByTimeAsync(0);
  expect(save).toHaveBeenCalledTimes(2);
  expect(logOf(store, dealId)).toEqual(replacement);
  expect(announce).toHaveBeenLastCalledWith({ kind: 'canceled', logChanged: true });
});

it('never retries a newly created workbook against a replacement folder', async () => {
  const { store, dealId, save } = await fixture(2, false);
  store.services.fs.pickFolders = async () => ok(['X:/Original']);
  store.services.qaLogs!.create = async ({ file }) => ok({ file });
  const held = holdSave(save, BUSY);
  const { announce } = trackNotices();
  vi.useFakeTimers();
  const updating = updateQaLog(store, dealId, { announce });
  await Promise.race([held.entered, updating.then((outcome) => {
    throw new Error(JSON.stringify(outcome));
  })]);
  try {
    const name = logOf(store, dealId)!.name;
    expect(await store.dispatch(SetQaLogFolder, { dealId, name, folder: 'X:/Replacement' })).toMatchObject({
      ok: true,
    });
  } finally {
    held.finish();
  }
  await updating;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(save.mock.calls.map(([input]) => input.folder)).toEqual(['X:/Original']);
  expect(announce).toHaveBeenLastCalledWith({ kind: 'canceled', logChanged: true });
});
