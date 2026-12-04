// @vitest-environment node
import { qaLogVersion } from '../../src/app/qaLogVersion';
import { expect, it, vi } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { ChooseQaVersion } from '../../src/app/commands/qaLogs';
import { SetResponse } from '../../src/app/commands/questions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { initializeKeptText } from '../../src/app/keptText';
import { chooseVersion, logOf } from '../../src/app/qaLog';
import { dealQuestions, qaKept } from '../../src/app/state';
import { twoVersions } from './qaLogAppFixture';
import { exportQaLog } from './qaLogWriteFixture';

initializeKeptText(new MemoryLocal());

it('requires the reviewed workbook identity at the window and outside catalog boundaries', async () => {
  const { store, dealId, q, box, at } = await twoVersions();
  const seen = qaLogVersion(logOf(store, dealId)?.last)!;
  box.file = at('Contoso, revised by the lender');
  await exportQaLog(store, dealId);
  expect(qaKept(store.get(), q())).toEqual({ response: 'Contoso, revised by the lender' });
  const window = createCatalogSession(store, { kind: 'desktop', window: true });
  const outside = createCatalogSession(store, { kind: 'outside' });
  const input = { dealId, questionId: q().id, pick: 'log', merged: '', fields: {} };
  const request = { name: 'KeepQaLogVersion', input };
  const before = await store.services.repo.list('question', dealId);
  const journal = await store.services.repo.list('op');
  const current = qaLogVersion(logOf(store, dealId)?.last)!;
  expect(await outside.dispatch(request)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(await outside.dispatch({ ...request, input: { ...input, seen: current } }))
    .toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(await outside.dispatch({ name: 'ChooseQaVersion', input: {
    dealId, questionId: q().id, of: current, set: { response: 'Unreviewed' }, sent: {},
  } })).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(await window.dispatch({ ...request, input: { ...input, seen } })).toMatchObject({ ok: false });
  expect(await window.dispatch(request)).toMatchObject({ ok: false });
  expect(await store.services.repo.list('question', dealId)).toEqual(before);
  expect(await store.services.repo.list('op')).toEqual(journal);
});
it('settles a reviewed choice and advances Resolve without a renderer', async () => {
  const { store, dealId, q, box, at } = await twoVersions();
  const other = dealQuestions(store.get(), dealId)[0];
  await store.dispatch(SetResponse, { dealId, questionId: other.id, response: '1.20x' });
  box.file = at('Contoso');
  box.file.rows[0][2] = '1.30x';
  await exportQaLog(store, dealId);
  expect(qaKept(store.get(), store.get().questions[other.id])).toEqual({ response: '1.30x' });

  const questionId = q().id;
  store.ui({ selectedQuestion: questionId, dialog: { kind: 'resolveQa', dealId, questionId } });
  const catalog = createCatalogSession(store, { kind: 'desktop', window: true });
  const result = await catalog.dispatch({
    name: 'KeepQaLogVersion', input: {
      dealId, questionId, pick: 'log', merged: '', fields: {}, seen: qaLogVersion(logOf(store, dealId)?.last)!,
    },
  });
  expect(result).toMatchObject({ ok: true, value: { kind: 'command' } });
  expect(q().response).toBe('Contoso');
  expect(store.get().ui.selectedQuestion).toBe(other.id);
  expect(store.get().ui.dialog).toEqual({ kind: 'resolveQa', dealId, questionId: other.id });
  expect(store.get().ui.toasts.at(-1)).toMatchObject({
    text: 'Q2: the log’s version taken', action: { label: 'Undo' },
  });
});

it('rejects a different workbook version even when the clock repeats', async () => {
  const { store, dealId, q, box, at } = await twoVersions();
  const seen = qaLogVersion(logOf(store, dealId)?.last)!;
  const atReview = logOf(store, dealId)!.last!.at;
  vi.spyOn(store.services.clock, 'now').mockReturnValue(atReview);
  try {
    box.file = at('Contoso, revised by the lender');
    expect(await exportQaLog(store, dealId)).toMatchObject({ value: { status: 'written', kept: [2] } });
    expect(logOf(store, dealId)!.last!.at).toBe(atReview);
  } finally {
    vi.restoreAllMocks();
  }
  const questionId = q().id;
  const catalog = createCatalogSession(store, { kind: 'desktop', window: true });
  const worker = await chooseVersion(store, dealId, questionId, 'log', { seen });
  const window = await catalog.dispatch({
    name: 'KeepQaLogVersion', input: { dealId, questionId, pick: 'log', merged: '', fields: {}, seen },
  });
  const command = await store.dispatch(ChooseQaVersion, {
    dealId, questionId, of: seen, set: { response: 'Unreviewed' }, sent: { response: 'Contoso' },
  });
  expect([window.ok, worker.ok, command.ok]).toEqual([false, false, false]);
  expect(q().response).toBe('Fabrikam Construction');
});

it('rejects a merge for a review that has already been resolved before calling the model', async () => {
  const { store, dealId, q } = await twoVersions();
  const seen = qaLogVersion(logOf(store, dealId)?.last)!;
  const questionId = q().id;
  const model = vi.spyOn(store.services.ai, 'merge');
  expect(await chooseVersion(store, dealId, questionId, 'app')).toMatchObject({ ok: true });
  expect(qaKept(store.get(), q())).toEqual({});
  const catalog = createCatalogSession(store, { kind: 'desktop', window: true });
  const result = await catalog.dispatch({
    name: 'SelectResponseMerge', input: { dealId, questionId, seen, rev: q().rev, again: false },
  });
  expect({ ok: result.ok, calls: model.mock.calls.length }).toEqual({ ok: false, calls: 0 });
});
