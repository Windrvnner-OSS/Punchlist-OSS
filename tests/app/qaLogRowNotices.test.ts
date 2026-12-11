import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { entriesOf } from '../../src/app/commands/keptVersions';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { EditQuestionField, SetQuestionStatus, SetResponse } from '../../src/app/commands/questions';
import { keepImportedLog, logOf, updateQaLog } from '../../src/app/qaLog';
import { dealQuestions } from '../../src/app/state';
import type { Store } from '../../src/app/store';
import { prepareImport, suggestMapping } from '../../src/domain/importExport';
import type { SheetEdit } from '../../src/domain/sheets';
import { recoveryApp, recoveryDeal } from './recoveryKit';
import { files, PATH } from './qaLogFixture';

vi.setConfig(processDeadlines('testTimeout'));

const SIZE = 2000;
const CONFLICTS = 120;
const columns = ['No.', 'Question', 'Response', 'Submitted by', 'Status', 'Priority', 'Workstream'];
const mapping = suggestMapping(columns);

function wording(index: number): string {
  const clause = Math.floor(index / 4) + 1;
  switch (index % 4) {
    case 0: return `Does clause ${clause} of the credit agreement require lender consent to an asset sale?`;
    case 1: return `Provide the list of insured assets referenced by exception ${clause} of the coverage schedule.`;
    case 2: return `Which entity guarantees the payment obligations in item ${clause} of the guarantee schedule?`;
    default: return `Confirm when the escalation in section ${clause} of the supply contract takes effect.`;
  }
}

async function linkedWorkbook(size = SIZE, numberOffset = 0) {
  const app = recoveryApp();
  const dealId = await recoveryDeal(app);
  const { store } = app;
  const rows = Array.from({ length: size }, (_, index) => [
    String(index + numberOffset + 1), wording(index), 'Original answer', 'Lender A', 'Open', 'High', 'Financing',
  ]);
  const workbook = files({}, [columns, ...rows]);
  store.services.qaLogs = workbook.f;
  const imported = prepareImport(rows, mapping);
  expect(await store.dispatch(ImportQuestions, { dealId, rows: imported.rows }, { quiet: true })).toMatchObject({
    ok: true,
  });
  expect(await keepImportedLog(store, dealId, {
    path: PATH, sheet: 'Log', headerRow: 1, columns, mapping, make: true, rows,
  })).toMatchObject({ ok: true });
  const link = logOf(store, dealId)!;
  const save = (steps: SheetEdit[]) => workbook.f.save({ ...link, stamp: '', steps });
  const read = () => workbook.f.read(link, link);
  return { store, dealId, save, read, saved: app.saved, workbook: workbook.f };
}

it('takes the response on the original row after both wording and sender were corrected', async () => {
  const { store, dealId, save, read } = await linkedWorkbook(SIZE, 7000);
  const { id: questionId } = dealQuestions(store.get(), dealId).find(({ n }) => n === 300)!;
  for (const [field, value] of [['text', 'Corrected clause 300?'], ['askedBy', 'Lender B']] as const) {
    expect(await store.dispatch(EditQuestionField, { dealId, questionId, field, value })).toMatchObject({ ok: true });
  }
  await save([{ kind: 'cell', row: 300, col: 2, value: 'Latest workbook answer' }]);
  expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { added: 0, changed: 1 } });
  expect(store.get().questions[questionId].response).toBe('Latest workbook answer');
  const book = await read();
  expect(book.ok && book.value.rows).toHaveLength(SIZE);
  expect(book.ok && book.value.rows[299]).toEqual([
    '7300', 'Corrected clause 300?', 'Latest workbook answer', 'Lender B', 'Open', 'High', 'Financing',
  ]);
});

function conflictingCells(): SheetEdit[] {
  return Array.from({ length: CONFLICTS }, (_, index) => [
    { kind: 'cell' as const, row: index + 1, col: 2, value: `Workbook answer ${index + 1}` },
    { kind: 'cell' as const, row: index + 1, col: 4, value: 'Pending lender' },
    { kind: 'cell' as const, row: index + 1, col: 5, value: 'Escalate first' },
  ]).flat();
}

async function editCompetingResponses(store: Store, dealId: string) {
  const questions = dealQuestions(store.get(), dealId).filter(({ n }) => n <= CONFLICTS);
  for (const { id: questionId } of questions) {
    expect(await store.dispatch(SetResponse, { dealId, questionId, response: 'App answer' }, { quiet: true }))
      .toMatchObject({ ok: true });
  }
  const first = questions.find(({ n }) => n === 1)!;
  expect(await store.dispatch(SetQuestionStatus, { dealId, questionId: first.id, status: 'answered' })).toMatchObject({
    ok: true,
  });
  return questions;
}

it('reports workbook-only rows and unheld cells without blocking competing responses', async () => {
  const { store, dealId, save, read, saved, workbook } = await linkedWorkbook();
  const questions = await editCompetingResponses(store, dealId);
  await save([
    ...conflictingCells(),
    { kind: 'rows', after: SIZE, count: 2 },
    { kind: 'cell', row: SIZE + 2, col: 1, value: 'Only in the workbook?' },
  ]);
  const first = {
    row: 2, text: wording(0), cells: [
      { field: 'priority', value: 'Escalate first' }, { field: 'status', value: 'Pending lender' },
    ],
  };
  const last = { row: SIZE + 3, text: 'Only in the workbook?', cells: [] };
  const updated = await updateQaLog(store, dealId);
  expect(updated).toMatchObject({ kind: 'updated', counts: { changed: CONFLICTS, unread: CONFLICTS + 1 } });
  expect(updated.kind === 'updated' && updated.unread).toHaveLength(CONFLICTS + 1);
  const outcome = await updateQaLog(store, dealId);
  expect(outcome).toMatchObject({
    kind: 'updated', counts: { changed: 0, unread: CONFLICTS + 1 }, unread: expect.arrayContaining([first, last]),
  });
  const reopened = recoveryApp(saved).store;
  reopened.services.qaLogs = workbook;
  await reopened.boot();
  const session = createCatalogSession(reopened);
  try {
    expect(await session.dispatch({ name: 'QaLogStatus', input: { deal: dealId } })).toMatchObject({
      ok: true, value: { data: { unreadCount: CONFLICTS + 1, unread: expect.arrayContaining([first, last]) } },
    });
  } finally {
    session.dispose();
  }
  for (const { id, n } of questions) {
    expect(store.get().questions[id]).toMatchObject({
      response: `Workbook answer ${n}`, status: n === 1 ? 'answered' : 'open', priority: 'High',
    });
    expect(entriesOf(store.get(), id)).toMatchObject([{ snapshot: { response: 'App answer' } }]);
  }
  const book = await read();
  expect(book.ok && book.value.rows[0].slice(4, 6)).toEqual(['Pending lender', 'Escalate first']);
});

it('does not file a displacement for a status the app cannot take', async () => {
  const { store, dealId, save } = await linkedWorkbook(1);
  const { id: questionId } = dealQuestions(store.get(), dealId).find(({ n }) => n === 1)!;
  expect(await store.dispatch(SetQuestionStatus, { dealId, questionId, status: 'answered' })).toMatchObject({
    ok: true,
  });
  await save([
    { kind: 'cell', row: 1, col: 2, value: 'Revised workbook answer' },
    { kind: 'cell', row: 1, col: 4, value: 'Pending lender' },
  ]);
  expect(await updateQaLog(store, dealId)).toMatchObject({
    kind: 'updated', counts: { changed: 1, unread: 1 },
  });
  expect(store.get().questions[questionId]).toMatchObject({
    response: 'Revised workbook answer', status: 'answered',
  });
  expect(entriesOf(store.get(), questionId)).toEqual([]);
});

it('reports a cleared response on an Answered question without overwriting it or blocking other cells', async () => {
  const { store, dealId, save, read } = await linkedWorkbook();
  const { id: questionId } = dealQuestions(store.get(), dealId).find(({ n }) => n === 1500)!;
  expect(await store.dispatch(SetQuestionStatus, { dealId, questionId, status: 'answered' })).toMatchObject({
    ok: true,
  });
  await updateQaLog(store, dealId);
  await save([
    { kind: 'cell', row: 1500, col: 2, value: '' },
    { kind: 'cell', row: 1500, col: 6, value: 'Debt covenants' },
  ]);
  expect(await updateQaLog(store, dealId)).toMatchObject({
    kind: 'updated', counts: { changed: 1, unread: 1 },
    unread: [{ row: 1501, text: wording(1499), cells: [{ field: 'response', value: '' }] }],
  });
  expect(store.get().questions[questionId]).toMatchObject({
    response: 'Original answer', status: 'answered', workstream: 'Debt covenants',
  });
  const book = await read();
  expect(book.ok && book.value.rows[1499][2]).toBe('');
});
