// @vitest-environment node
import { expect, it } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { SetResponse } from '../../src/app/commands/questions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { initializeKeptText } from '../../src/app/keptText';
import { logOf } from '../../src/app/qaLog';
import { dealQuestions, qaKept } from '../../src/app/state';
import { twoVersions } from './qaLogAppFixture';
import { exportQaLog } from './qaLogWriteFixture';

initializeKeptText(new MemoryLocal());

it('requires the reviewed workbook identity at the window and outside catalog boundaries', async () => {
  const { store, dealId, q, box, at } = await twoVersions();
  const seen = logOf(store, dealId)!.last!.at;
  box.file = at('Contoso, revised by the lender');
  await exportQaLog(store, dealId);
  expect(qaKept(store.get(), q())).toEqual({ response: 'Contoso, revised by the lender' });
  const window = createCatalogSession(store, { kind: 'desktop', window: true });
  const outside = createCatalogSession(store, { kind: 'outside' });
  const input = { dealId, questionId: q().id, pick: 'log', merged: '', fields: {} };
  const request = { name: 'KeepQaLogVersion', input };
  const before = await store.services.repo.list('question', dealId);
  const journal = await store.services.repo.list('op');
  const current = logOf(store, dealId)!.last!.at;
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
      dealId, questionId, pick: 'log', merged: '', fields: {}, seen: logOf(store, dealId)!.last!.at,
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
