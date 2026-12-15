// @vitest-environment node
import { expectOk } from '../expectOk';
import { afterEach, expect, it, vi } from 'vitest';
import { ResolveConflict } from '../../src/app/commands/conflicts';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { SetResponse } from '../../src/app/commands/questions';
import { keepImportedLog, logOf, qaLogStatus, updateQaLog } from '../../src/app/qaLog';
import { watchQaLogs } from '../../src/app/qaLogWatch';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { dealQuestions } from '../../src/app/state';
import { control } from '../../src/control';
import { prepareImport } from '../../src/domain/importExport';
import type { Question } from '../../src/domain/model';
import { fail, ok, rejected } from '../../src/domain/result';
import { diligenceQuestions } from '../backend/dealList';
import { val } from '../backend/reviewKit';
import { files, importedLog, LOG, PATH } from './qaLogFixture';
import { recoveryApp, recoveryDeal, type RecoveryApp } from './recoveryKit';

const apps: RecoveryApp[] = [];
const stops: (() => void)[] = [];
const tick = () => vi.advanceTimersByTimeAsync(control.timings.logRetryEvery);
function start(store: RecoveryApp['store']) {
  stops.push(watchQaLogs(store));
}

afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
  for (const { store, repo } of apps.splice(0)) {
    store.closing();
    await repo.close();
  }
});

async function fixture(linked = true, source = LOG, target = 0) {
  const app = recoveryApp();
  apps.push(app);
  const { store } = app;
  const dealId = await recoveryDeal(app);
  const rows = source.map((row) => [...row]);
  let stamp = 'original';
  let busy = false;
  const sheet = files({}, [importedLog.columns, ...rows]);
  const read = vi.fn(async (at: Parameters<typeof sheet.f.read>[0], options: Parameters<typeof sheet.f.read>[1]) => {
    const table = await sheet.f.read(at, options);
    return table.ok ? ok({ ...table.value, rows: rows.map((row) => [...row]), stamp }) : table;
  });
  const save = vi.fn<typeof sheet.f.save>(async (req) => {
    if (busy) return ok({ status: 'later', reason: 'busy', by: 'Lender A' });
    if (req.stamp !== stamp) return ok({ status: 'later', reason: 'conflict' });
    for (const step of req.steps) {
      if (step.kind === 'cell') rows[step.row - 1][step.col] = String(step.value);
    }
    const result = await sheet.f.save(req);
    return result.ok && result.value.status === 'written'
      ? ok({ ...result.value, stamp: (stamp += '+') }) : result;
  });
  const port = { ...sheet.f, read, save, stamp: vi.fn(async () => ok(stamp)) };
  store.services.qaLogs = port;
  const imported = prepareImport(rows, importedLog.mapping);
  expectOk(await store.dispatch(ImportQuestions, { dealId, rows: imported.rows }));
  if (linked) expectOk(await keepImportedLog(store, dealId, { ...importedLog, rows, path: PATH }));
  const question = dealQuestions(store.get(), dealId)[target];
  const edit = async (response: string) => {
    expectOk(await store.dispatch(SetResponse, { dealId, questionId: question.id, response }, { quiet: true }));
  };
  const direct = (response: string) => {
    rows[0][2] = response;
    stamp += '!';
  };
  vi.useFakeTimers();
  start(store);
  return { app, store, dealId, question, port, edit, direct, rows, sheet, setBusy: () => { busy = true; } };
}

it('settles 50 app edits into one archive and one write', async () => {
  const { edit, port, rows, sheet } = await fixture();
  for (let index = 1; index <= 50; index++) await edit(String(index));
  await tick();
  expect(port.save).toHaveBeenCalledTimes(1);
  expect(sheet.saves).toHaveLength(1);
  expect(rows[0][2]).toBe('50');
});

it('sends a response reverted to its last saved value during an in-flight save', async () => {
  const { edit, port, rows } = await fixture();
  await edit('A');
  await tick();
  expect(rows[0][2]).toBe('A');

  const save = port.save.getMockImplementation()!;
  port.save.mockImplementationOnce(async (request) => {
    await edit('A');
    return save(request);
  });
  await edit('B');
  await tick();
  expect(rows[0][2]).toBe('B');
  await tick();
  expect(rows[0][2]).toBe('A');
});

it('sends a pending app edit to the replacement log after a folder move', async () => {
  const { dealId, edit, port, rows, store } = await fixture();
  const session = createCatalogSession(store);
  const folder = 'X:\\Moved';
  await edit('Original response');
  await tick();
  expect(port.save).toHaveBeenCalledTimes(1);
  port.save.mockClear();
  await edit('Pending response');
  expect(await session.dispatch({ name: 'SetQaLogFolder', input: { dealId, folder } })).toMatchObject({ ok: true });
  session.dispose();
  await tick();
  await tick();
  expect(port.save).toHaveBeenCalledTimes(1);
  expect(port.save).toHaveBeenCalledWith(expect.objectContaining({ folder }));
  expect(rows[0][2]).toBe('Pending response');
});

it('reads once for a changed stamp and not again for the same bytes', async () => {
  const { direct, port } = await fixture();
  direct('Workbook response');
  await tick();
  await tick();
  expect(port.read).toHaveBeenCalledTimes(1);
  expect(port.stamp).toHaveBeenCalledTimes(2);
});

it('takes a response placed on an existing row on the next poll', async () => {
  const { dealId, edit, port, question, rows, store } = await fixture();
  await edit('A');
  await tick();
  expect(rows[0][2]).toBe('A');

  const read = port.read.getMockImplementation()!;
  port.read.mockImplementationOnce(async (...args) => {
    const result = await read(...args);
    if (!result.ok) return result;
    return ok({ ...result.value, kept: {
      files: [{ name: 'retained.xlsx', hash: 'retained' }], steps: [], clashes: [],
      ask: [{
        file: 'retained.xlsx', question: question.text, cells: [], add: [],
        rows: [{ row: 0, line: 2, clash: false, steps: [{ kind: 'cell', row: 1, col: 2, value: 'B' }] }],
      }],
    } });
  });
  const session = createCatalogSession(store);
  expect(await session.dispatch({
    name: 'PlaceKeptEdit', input: { dealId, choices: [{ file: 'retained.xlsx', hash: 'retained', row: 2 }] },
  })).toMatchObject({ ok: true, value: { data: { kind: 'updated' } } });
  expect(rows[0][2]).toBe('B');

  await tick();
  expect(store.get().questions[question.id].response).toBe('B');
  expect(logOf(store, dealId)?.last?.sent[question.id].response).toBe('B');
  expect(logOf(store, dealId)?.last?.stamp).toBe(val(await port.stamp()));
  expect(port.save).toHaveBeenCalledTimes(2);
});

it('takes the same workbook edit on the next poll after the converter recovers', async () => {
  const { dealId, direct, port, question, store } = await fixture();
  await tick();
  direct('Workbook response');
  port.read.mockResolvedValueOnce(fail({ kind: 'failed', message: 'Converter unavailable' }));
  await tick();
  expect(qaLogStatus(store, dealId).outcome).toMatchObject({ kind: 'failed', error: { kind: 'failed' } });
  expect(store.get().questions[question.id].response).not.toBe('Workbook response');

  await tick();
  expect(store.get().questions[question.id].response).toBe('Workbook response');
  expect(qaLogStatus(store, dealId).outcome?.kind).toBe('updated');
  await tick();
  expect(port.read).toHaveBeenCalledTimes(3);
});

it('takes a workbook edit on the next poll after its question conflict is resolved', async () => {
  const { app, dealId, direct, edit, port, question, store } = await fixture();
  const base = app.repo.peek('question', question.id)!.envelope.data as Question;
  await edit('A');
  await tick();
  const actor = { by: 'Peer', from: 'PC 2', at: store.services.clock.now() };
  expect(app.repo.peer.edit('question', question.id, { ...base, response: 'Peer response' }, actor))
    .toBe('conflict');
  await store.refreshSync();
  const conflict = store.get().conflicts[question.id];
  const keep = conflict.versions.find(({ data }) => (data as Question | null)?.response === 'A')!;

  direct('B');
  await tick();
  expect(qaLogStatus(store, dealId).outcome).toMatchObject({
    kind: 'failed', error: { kind: 'rejected', versions: true },
  });
  const reads = port.read.mock.calls.length;
  await tick();
  expect(port.read).toHaveBeenCalledTimes(reads);
  expectOk(await store.dispatch(ResolveConflict, { dealId, recordId: question.id, keep: keep.id }));
  expect(store.get().questions[question.id].response).toBe('A');
  await tick();
  expect(store.get().questions[question.id].response).toBe('B');
});

it('merges a retained edit within one poll of eligibility without a new workbook stamp', async () => {
  const { edit, port, rows } = await fixture();
  const settleDelay = 60_000;
  const eligibleAt = Date.now() + settleDelay;
  const name = 'retained.old';
  const read = port.read.getMockImplementation()!;
  const settle = vi.fn(async () => ok({ gone: [name] }));
  Object.assign(port, { settle });
  port.read.mockImplementation(async (...args) => {
    const result = await read(...args);
    if (!result.ok) return result;
    if (Date.now() < eligibleAt) return ok({ ...result.value, retainedRetryAfter: settleDelay });
    return ok({ ...result.value, retainedRetryAfter: settleDelay, kept: {
      files: [{ name, hash: 'retained', steps: true }], clashes: [],
      steps: [{ kind: 'cell' as const, row: 1, col: 2, value: 'Retained response' }],
    } });
  });

  await edit('App response');
  await tick();
  expect(rows[0][2]).toBe('App response');
  const stamp = await port.stamp();
  await vi.advanceTimersByTimeAsync(settleDelay + control.timings.logRetryEvery);
  expect(port.save).toHaveBeenLastCalledWith(expect.objectContaining({ stamp: val(stamp) }));
  expect(rows[0][2]).toBe('Retained response');
  expect(settle).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(settleDelay + control.timings.logRetryEvery);
  expect(port.read).toHaveBeenCalledTimes(2);
});

it('retries a busy workbook only up to the retry limit', async () => {
  const { dealId, edit, port, setBusy, store } = await fixture();
  setBusy();
  await edit('Pending response');
  await tick();
  expect(port.save).toHaveBeenCalledTimes(1);
  expect(qaLogStatus(store, dealId).outcome).toEqual({ kind: 'retrying', reason: 'busy', by: 'Lender A' });
  for (let retry = 0; retry <= control.limits.logRetries; retry++) await tick();
  expect(port.save).toHaveBeenCalledTimes(1 + control.limits.logRetries);
  expect(qaLogStatus(store, dealId).outcome?.kind).toBe('retryLimit');
});

it('does not write again after restarting from the same repository', async () => {
  const { app, store, dealId, edit, port } = await fixture();
  await edit('Saved response');
  await tick();
  expect(port.save).toHaveBeenCalledTimes(1);
  stops.pop()?.();
  store.closing();
  vi.useRealTimers();
  const restarted = recoveryApp(app.saved);
  apps.push(restarted);
  restarted.store.services.qaLogs = port;
  await restarted.store.boot();
  await restarted.store.loadDeal(dealId, { gaps: false });
  vi.useFakeTimers();
  start(restarted.store);
  await tick();
  expect(port.read).toHaveBeenCalledTimes(1);
  expect(port.save).toHaveBeenCalledTimes(1);
});

it('converges when two stores see the same log edit', async () => {
  const { app, dealId, direct, port, store, question } = await fixture();
  stops.pop()?.();
  vi.useRealTimers();
  const peer = recoveryApp(app.saved);
  apps.push(peer);
  peer.store.services.qaLogs = port;
  await peer.store.boot();
  await peer.store.loadDeal(dealId, { gaps: false });
  vi.useFakeTimers();
  start(store);
  start(peer.store);
  direct('Workbook response');
  await tick();
  await peer.store.loadDeal(dealId, { gaps: false });
  await tick();
  expect(store.get().questions[question.id].response).toBe('Workbook response');
  expect(peer.store.get().questions[question.id].response).toBe('Workbook response');
  expect(port.read.mock.calls.length).toBeLessThanOrEqual(2);
  expect(port.save).not.toHaveBeenCalled();
});

it('never reads a workbook for a deal without one', async () => {
  const { edit, port } = await fixture(false);
  await edit('App response');
  await tick();
  expect(port.stamp).not.toHaveBeenCalled();
  expect(port.read).not.toHaveBeenCalled();
});

it('retries a direct edit that arrives during a save and takes the workbook value', async () => {
  const { dealId, direct, edit, port, question, store } = await fixture();
  const save = port.save.getMockImplementation()!;
  port.save.mockImplementationOnce((req) => {
    direct('Workbook wins');
    return save(req);
  });
  await edit('App response');
  await tick();
  await tick();
  expect(store.get().questions[question.id].response).toBe('Workbook wins');
  expect(logOf(store, dealId)?.last?.changed[question.id]).toEqual({ response: 'App response' });
  expect(port.save).toHaveBeenCalledTimes(1);
});

it('leaves Changed marks intact on its own take and a no-op update', async () => {
  const { dealId, direct, port, question, store } = await fixture();
  direct('Workbook response');
  await tick();
  const last = logOf(store, dealId)?.last;
  expect(last?.changed[question.id]).toEqual({ response: '' });
  await tick();
  expect(port.read).toHaveBeenCalledTimes(1);
  await updateQaLog(store, dealId);
  expect(logOf(store, dealId)?.last).toEqual(last);
});

it('updates the other cells without settling an unclear retained edit', async () => {
  const { edit, port, rows } = await fixture();
  const read = port.read.getMockImplementation()!;
  port.read.mockImplementation(async (...args) => {
    const result = await read(...args);
    return result.ok ? ok({ ...result.value, kept: {
      files: [{ name: 'kept.xlsx', hash: 'kept' }], steps: [], clashes: [],
      ask: [{ file: 'kept.xlsx', question: rows[0][1], rows: [], cells: [], add: [] }],
    } }) : result;
  });
  const settle = vi.fn(async () => ok({ gone: [] }));
  Object.assign(port, { settle });
  await edit('App response');
  await tick();
  expect(rows[0][2]).toBe('App response');
  expect(settle).not.toHaveBeenCalled();
});

it('exposes a public retry that replaces the waiting attempt', async () => {
  const { dealId, edit, port, store } = await fixture();
  port.save.mockResolvedValueOnce(ok({ status: 'later', reason: 'busy', by: 'Lender A' }));
  await edit('Ready to save');
  await tick();
  const session = createCatalogSession(store);
  const retry = await session.dispatch({ name: 'RetryQaLog', input: { dealId } });
  expect(retry).toMatchObject({ ok: true, value: { kind: 'action', data: { kind: 'updated' } } });
  session.dispose();
  await tick();
  expect(port.save).toHaveBeenCalledTimes(2);
});

it('finds an unsent app edit after restarting before the debounce ended', async () => {
  const { app, store, dealId, edit, port, rows } = await fixture();
  await edit('First edit');
  await tick();
  expect(port.save).toHaveBeenCalledTimes(1);
  await edit('Unsent edit');

  stops.pop()?.();
  store.closing();
  vi.useRealTimers();
  const restarted = recoveryApp(app.saved);
  apps.push(restarted);
  restarted.store.services.qaLogs = port;
  await restarted.store.boot();
  expect(restarted.store.get().dealLoad[dealId]).not.toBe('loaded');
  vi.useFakeTimers();
  start(restarted.store);
  await tick();
  await tick();
  expect(rows[0][2]).toBe('Unsent edit');
  expect(port.save).toHaveBeenCalledTimes(2);
});

it.each(['stamp', 'app edit'])('resumes after the retry limit on a new %s', async (trigger) => {
  const { dealId, direct, edit, port, store } = await fixture();
  port.save.mockResolvedValue(ok({ status: 'later', reason: 'conflict' }));
  await edit('Pending response');
  for (let retry = 0; retry <= control.limits.logRetries; retry++) await tick();
  expect(qaLogStatus(store, dealId).outcome?.kind).toBe('retryLimit');
  const reads = port.read.mock.calls.length;
  await tick();
  expect(port.read).toHaveBeenCalledTimes(reads);
  if (trigger === 'stamp') direct('Workbook response');
  else await edit('New app response');
  await tick();
  expect(port.read).toHaveBeenCalledTimes(reads + 1);
  expect(qaLogStatus(store, dealId).outcome?.kind).toBe(trigger === 'stamp' ? 'updated' : 'retrying');
});

it('does not parse rejected workbook bytes again until the stamp or an app edit changes', async () => {
  const { dealId, direct, edit, port, store } = await fixture();
  port.read.mockResolvedValue(fail(rejected('Cannot read workbook')));
  await tick();
  expect(qaLogStatus(store, dealId).outcome?.kind).toBe('failed');
  await tick();
  expect(port.read).toHaveBeenCalledTimes(1);
  direct('New workbook bytes');
  await tick();
  expect(port.read).toHaveBeenCalledTimes(2);
  await edit('New app response');
  await tick();
  await tick();
  expect(port.read).toHaveBeenCalledTimes(3);
});

it('does not parse the same workbook again after a canceled placement', async () => {
  const { dealId, port, store } = await fixture();
  expect(await updateQaLog(store, dealId, { place: async () => null })).toEqual({ kind: 'canceled' });
  await tick();
  expect(port.read).toHaveBeenCalledTimes(1);
});

it('sends a committed edit without scanning the whole question bucket', async () => {
  const workbook = diligenceQuestions().map((text, index) => [String(index + 1), text, '']);
  const target = 1_876;
  const { edit, rows, sheet, store } = await fixture(true, workbook, target);
  expect(rows.length).toBeGreaterThanOrEqual(2_000);
  await tick();
  const values = Object.values;
  let scans = 0;
  const counted = vi.spyOn(Object, 'values').mockImplementation((record) => {
    if (record === store.get().questions) scans++;
    return values(record);
  });
  try {
    await edit('The security trustee received the executed consent on 14 October 2026.');
    expect(scans).toBe(0);
  } finally {
    counted.mockRestore();
  }
  await tick();
  const response = 'The security trustee received the executed consent on 14 October 2026.';
  expect(rows[target][2]).toBe(response);
  expect(rows.filter((row) => row[2])).toEqual([[workbook[target][0], workbook[target][1], response]]);
  expect(sheet.saves).toHaveLength(1);
  expect(sheet.saves[0].steps).toEqual([
    expect.objectContaining({ kind: 'cell', row: target + 1, col: 2, value: response }),
  ]);
});
