import { expect, it, onTestFinished, vi } from 'vitest';
import { watchQaLogs } from '../../src/app/qaLogWatch';
import { control } from '../../src/control';
import { EditQuestionField, UseAsResponse } from '../../src/app/commands/questions';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { keepImportedLog, logOf, updateQaLog } from '../../src/app/qaLog';
import { dealQuestions } from '../../src/app/state';
import { prepareImport, suggestMapping } from '../../src/domain/importExport';
import { resultValue } from '../../src/domain/result';
import { files, PATH } from './qaLogFixture';
import { recoveryApp, recoveryDeal } from './recoveryKit';

async function linked(rows: string[][]) {
  const app = recoveryApp();
  onTestFinished(async () => {
    app.store.closing();
    await app.repo.close();
  });
  const dealId = await recoveryDeal(app);
  const { store } = app;
  const columns = ['Question', 'Response', 'Responded by', 'Received', 'Response origin'];
  const mapping = suggestMapping(columns);
  const workbook = files({}, [columns, ...rows]);
  store.services.qaLogs = workbook.f;
  const adopt = async () => {
    resultValue(await store.dispatch(ImportQuestions, { dealId, rows: prepareImport(rows, mapping).rows }));
    resultValue(await keepImportedLog(store, dealId, {
      path: PATH, sheet: 'Log', headerRow: 1, columns, mapping, make: true, rows,
    }));
  };
  await adopt();
  const sync = async () => {
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated' });
    return dealQuestions(store.get(), dealId);
  };
  return { store, workbook, adopt, sync, log: () => logOf(store, dealId) };
}

it('takes the date settled by neighboring rows together with the edited answer', async () => {
  const middle = ['Terms?', '', '', '2025-01-03'];
  const { sync, log } = await linked([['Start?', '', '', '2025-01-01'], middle, ['End?', '', '', '2025-01-08']]);
  middle[1] = 'Agreed';
  middle[3] = '01/02/2025';
  const [, question] = await sync();
  expect(question).toMatchObject({ received: '2025-01-02', response: 'Agreed' });
  expect(middle[3]).toBe('01/02/2025');
  expect(log()?.last?.sent[question.id]).toEqual({ text: 'Terms?', received: '2025-01-02', response: 'Agreed' });
});

it('credits first and replacement answers and preserves spacing edits and withdrawals', async () => {
  const row = ['Terms?', '', '', ''];
  const { sync } = await linked([row]);
  row[1] = 'A';
  row[2] = 'Team';
  expect((await sync())[0]).toMatchObject({ response: 'A', respondedBy: 'Team', provenance: { actor: 'Team' } });
  row[1] = 'New answer';
  row[2] = 'Counsel';
  const [replacement] = await sync();
  expect(replacement).toMatchObject({ respondedBy: 'Counsel', provenance: { actor: 'Counsel' } });
  row[1] = 'New  answer';
  expect((await sync())[0]).toMatchObject({ response: row[1], provenance: replacement.provenance });
  row[1] = '';
  const [withdrawn] = await sync();
  expect(withdrawn.response).toBe('');
  expect(withdrawn.provenance).toBeUndefined();
});

it('credits an unchanged responder on a replacement and leaves an unnamed author blank', async () => {
  const rows = [['Terms?', 'A', 'Team'], ['Date?', 'B', '']];
  const { sync } = await linked(rows);
  for (const row of rows) row[1] = 'Replacement';
  expect((await sync()).map((question) => question.provenance?.actor)).toEqual(['Team', '']);
});

it('does not schedule another write for a date already settled by its neighbors', async () => {
  const rows = [['Start?', '', '', '2025-01-01'], ['Terms?', '', '', '01/02/2025'], ['End?', '', '', '2025-01-08']];
  const { store, workbook, sync } = await linked(rows);
  await sync();
  await poll(store);
  expect(workbook.reads).toHaveLength(1);
});

async function poll(store: ReturnType<typeof recoveryApp>['store']) {
  vi.useFakeTimers();
  const stop = watchQaLogs(store);
  try {
    await vi.advanceTimersByTimeAsync(control.timings.logRetryEvery);
  } finally {
    stop();
    vi.useRealTimers();
  }
}

it('does not credit the previous responder when the replacement has no author', async () => {
  const row = ['Terms?', 'Original', 'Team'];
  const { sync } = await linked([row]);
  row[1] = 'Replacement';
  row[2] = '';
  expect((await sync())[0].provenance?.actor).toBe('');
});

it('leaves the workbook alone when only the origin changes', async () => {
  const { store, workbook, sync } = await linked([['Terms?', 'A']]);
  const [{ id, dealId }] = await sync();
  resultValue(await store.dispatch(UseAsResponse, { dealId, questionId: id, text: 'A', over: 'A' }));
  await poll(store);
  expect(workbook.saves).toEqual([]);
});

it('does not count a settled date as a competing app edit', async () => {
  const middle = ['Terms?', '', '', '01/02/2025'];
  const { sync, log } = await linked([['Start?', '', '', '2025-01-01'], middle, ['End?', '', '', '2025-01-08']]);
  middle[3] = '2025-01-04';
  const [, question] = await sync();
  expect(question.received).toBe('2025-01-04');
  expect(log()?.last?.displaced).toBe(0);
});

it('keeps an app date edit when the workbook only reformats its settled date', async () => {
  const middle = ['Terms?', '', '', '01/02/2025'];
  const { store, sync } = await linked([['Start?', '', '', '2025-01-01'], middle, ['End?', '', '', '2025-01-08']]);
  const [, { id, dealId }] = await sync();
  resultValue(await store.dispatch(EditQuestionField, {
    dealId, questionId: id, field: 'received', value: '2025-01-05',
  }));
  middle[3] = '2025-01-02';
  expect((await sync())[1].received).toBe('2025-01-05');
});

it('keeps a concurrent app responder edit separate from the workbook answer author', async () => {
  const row = ['Terms?', 'Original', 'Team'];
  const { store, sync } = await linked([row]);
  const [{ id, dealId }] = await sync();
  resultValue(await store.dispatch(EditQuestionField, {
    dealId, questionId: id, field: 'respondedBy', value: 'Counsel',
  }));
  row[1] = 'Replacement';
  expect((await sync())[0]).toMatchObject({ respondedBy: 'Counsel', provenance: { actor: 'Team' } });
});

it('replaces a prior date interpretation on a second import of the same workbook', async () => {
  const middle = ['Terms?', '', '', '01/02/2025'];
  const { adopt, sync, log } = await linked([['Start?', '', '', '2025-01-01'], middle, ['End?', '', '', '2025-01-08']]);
  middle[3] = '2025-01-04';
  await adopt();
  middle[3] = '2025-01-05';
  await sync();
  expect(log()?.last?.displaced).toBe(0);
});
