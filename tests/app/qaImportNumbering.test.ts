import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expectOk } from '../expectOk';
import { expect, it, vi } from 'vitest';
import { ApplyQaImport } from '../../src/app/actions/qaImport';
import { CreateDeal } from '../../src/app/commands/deals';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { CreateQuestion, DeleteQuestion, EditQuestionField } from '../../src/app/commands/questions';
import { dealQuestions } from '../../src/app/state';
import { prepareImport, questionsSheet, suggestMapping } from '../../src/domain/importExport';
import { Operation } from '../../src/domain/model';
import { resultValue } from '../../src/domain/result';
import { largeDeal, make, QUESTIONS } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

it('assigns new numbers in file order across ten lender logs and skips a deleted number', async () => {
  const made = make();
  const dealId = await largeDeal(made);
  const last = dealQuestions(made.store.get(), dealId).at(-1)!;
  const deleted = await made.store.dispatch(DeleteQuestion, { dealId, questionId: last.id });
  expectOk(deleted);
  const files = Array.from({ length: 10 }, (_, file) => Array.from({ length: 100 }, (_, row) => ({
    n: file === 0 && row === 0 ? 20261102 : 100 - row,
    text: `Does security item ${row + 1} require release for facility ${file + 1}?`,
    askedBy: `Lender ${file + 1}`,
    received: '',
    workstream: '',
    priority: '',
    response: '',
    respondedBy: '',
    responded: '',
    status: '',
  } as const)));
  for (const rows of files) {
    const result = await made.store.dispatch(ImportQuestions, { dealId, rows });
    expectOk(result);
  }

  const added = dealQuestions(made.store.get(), dealId).slice(QUESTIONS - 1);
  const expected = files.flat().map((row, index) => [QUESTIONS + 1 + index, row.text]);
  expect(added.map((question) => [question.n, question.text])).toEqual(expected);

  for (const rows of files) {
    const result = await made.store.dispatch(ImportQuestions, { dealId, rows });
    expect(result.ok && result.value.unchanged).toBe(true);
  }
  expect(dealQuestions(made.store.get(), dealId)).toHaveLength(QUESTIONS - 1 + 1000);
});

it('can import a lender file directly and rejects a new request carrying the removed mode', async () => {
  const made = make();
  const { store } = made;
  const dealId = await largeDeal(made);
  const rows = dealQuestions(store.get(), dealId).slice(0, 1000).map((question, index) => ({
    ...question, response: index < 125 ? 'Sent.' : '',
  }));
  expect(await ApplyQaImport.run(store, { dealId, rows })).toMatchObject({
    ok: true, value: { created: 0, updated: 125 },
  });
  const obsolete = { dealId, mode: 'append' as const, rows };
  expect(await ApplyQaImport.run(store, obsolete)).toMatchObject({ ok: false, error: { kind: 'invalid' } });
  expect(await store.dispatch(ImportQuestions, obsolete)).toMatchObject({ ok: false, error: { kind: 'invalid' } });
});

it('retries a saved import with the current input shape', async () => {
  const made = make();
  const { store, repo } = made;
  const dealId = await largeDeal(made);
  const rows = dealQuestions(store.get(), dealId).slice(0, 1000).map((question, index) => ({
    ...question, response: index < 125 ? 'Sent.' : '',
  }));
  const id = store.services.ids.next('op');
  const operation = Operation.parse({
    id, dealId, command: 'ImportQuestions', targets: [], state: 'interrupted', startedAt: store.services.clock.now(),
    input: { dealId, rows },
  });
  resultValue(await repo.transaction({ writes: [{ kind: 'op', id, data: operation, expectedRev: null }] }));
  resultValue(await store.retryOp(id));
  expect(dealQuestions(store.get(), dealId).filter(({ response }) => response === 'Sent.')).toHaveLength(125);
  const saved = Operation.parse(resultValue(await repo.get('op', id))?.envelope.data);
  expect(saved).toMatchObject({ state: 'succeeded', input: { dealId } });
});

it('keeps a malformed interrupted import without replaying it as an overwrite', async () => {
  const made = make();
  const { store, repo } = made;
  const dealId = await largeDeal(made);
  const rows = dealQuestions(store.get(), dealId).slice(0, 1000).map((question, index) => ({
    ...question, response: index < 125 ? 'Import must not replace the existing response.' : '',
  }));
  const id = store.services.ids.next('op');
  const operation = Operation.parse({
    id, dealId, command: 'ImportQuestions', targets: [], state: 'interrupted', startedAt: store.services.clock.now(),
    input: { dealId, mode: 'merge', rows, leftOut: rows.map((_, index) => index + 2) },
  });
  resultValue(await repo.transaction({ writes: [{ kind: 'op', id, data: operation, expectedRev: null }] }));
  const before = store.get().questions;
  expect(await store.retryOp(id)).toMatchObject({
    ok: false,
    error: { kind: 'invalid', fields: { mode: 'Unexpected input field', leftOut: 'Unexpected input field' } },
  });
  expect(store.get().questions).toEqual(before);
  expect(resultValue(await repo.get('op', id))?.envelope.data).toEqual(operation);
});

// #1770: The number is preferred, so a row carrying a number is the question that holds it, whatever the file's order.
it('matches a row to the question that holds its number when a sender asks the same question twice', async () => {
  const made = make();
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.values(made.store.get().deals)[0].id;
  const row = (n: number, response: string) => ({
    n, text: 'Provide the agreement.', askedBy: 'Lender', received: '', workstream: '', priority: '' as const,
    response, respondedBy: response ? 'Target' : '', responded: '', status: '' as const,
  });
  resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows: [row(2, 'First'), row(1, 'Second')] }));
  const responses = () => dealQuestions(made.store.get(), dealId).map(({ n, response }) => [n, response]);
  expect(responses()).toEqual([[1, 'First'], [2, 'Second']]);
  resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows: [row(2, 'First'), row(1, 'Second')] }));
  expect(responses()).toEqual([[1, 'Second'], [2, 'First']]);
});

it('keeps a typed edit of a repeated question when the unchanged file is imported again', async () => {
  const made = make();
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.values(made.store.get().deals)[0].id;
  const row = (n: number, response: string) => ({
    n, text: 'Provide the agreement.', askedBy: 'Lender', received: '', workstream: '', priority: '' as const,
    response, respondedBy: 'Target', responded: '', status: '' as const,
  });
  const rows = [row(2, 'First'), row(1, 'Second')];
  resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows }));
  const [edited] = dealQuestions(made.store.get(), dealId);
  resultValue(await made.store.dispatch(EditQuestionField, {
    dealId, questionId: edited.id, field: 'text', value: 'Provide the signed agreement.',
  }));
  resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows }));
  expect(made.store.get().questions[edited.id].text).toBe('Provide the signed agreement.');
});

it('updates a live question of the same words before bringing back a deleted one', async () => {
  const made = make();
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.values(made.store.get().deals)[0].id;
  const row = (response: string) => ({
    n: 5, text: 'Provide the agreement.', askedBy: 'Lender', received: '', workstream: '', priority: '' as const,
    response, respondedBy: 'Target', responded: '', status: '' as const,
  });
  resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows: [row('First')] }));
  const [imported] = dealQuestions(made.store.get(), dealId);
  resultValue(await made.store.dispatch(DeleteQuestion, { dealId, questionId: imported.id }));
  resultValue(await made.store.dispatch(CreateQuestion, {
    dealId, text: 'Provide the agreement.', askedBy: 'Lender',
  }));
  resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows: [row('Updated')] }));
  const live = dealQuestions(made.store.get(), dealId);
  expect(live.map(({ id, response }) => [id === imported.id, response])).toEqual([[false, 'Updated']]);
});

it('imports an unchanged file again when its first repeated row updated an existing question', async () => {
  const made = make();
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.values(made.store.get().deals)[0].id;
  resultValue(await made.store.dispatch(CreateQuestion, {
    dealId, text: 'Provide the agreement.', askedBy: 'Lender',
  }));
  const row = (response: string) => ({
    n: 1, text: 'Provide the agreement.', askedBy: 'Lender', received: '', workstream: '', priority: '' as const,
    response, respondedBy: 'Target', responded: '', status: '' as const,
  });
  const rows = [row('First'), row('Second')];
  resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows }));
  const responses = () => dealQuestions(made.store.get(), dealId).map(({ n, response }) => [n, response]);
  const first = responses();
  const again = resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows }));
  expect(again.unchanged).toBe(true);
  expect(responses()).toEqual(first);
});

// Identical questions from one sender: the number settles which is which, and file order settles the rest (#1770).
const repeated = (n: number, response: string) => ({
  n, text: 'Provide the agreement.', askedBy: 'Lender', received: '', workstream: '', priority: '' as const,
  response, respondedBy: 'Target', responded: '', status: '' as const,
});

async function importedPair() {
  const made = make();
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.values(made.store.get().deals)[0].id;
  const rows = [repeated(1, 'First'), repeated(2, 'Second')];
  resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows }));
  const answers = () => dealQuestions(made.store.get(), dealId).map(({ n, response }) => [n, response]);
  return { made, dealId, rows, answers };
}

it('imports the exported log of repeated questions again without swapping their responses', async () => {
  const { made, dealId, answers } = await importedPair();
  const table = questionsSheet(dealQuestions(made.store.get(), dealId));
  const rows = prepareImport(table.slice(1).map((row) => row.map(String)), suggestMapping(table[0].map(String))).rows;
  const before = answers();
  resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows }));
  expect(answers()).toEqual(before);
});

it('brings back deleted repeated questions each with its own response', async () => {
  const { made, dealId, rows, answers } = await importedPair();
  const before = answers();
  for (const { id } of dealQuestions(made.store.get(), dealId)) {
    resultValue(await made.store.dispatch(DeleteQuestion, { dealId, questionId: id }));
  }
  resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows }));
  expect(answers()).toEqual(before);
});

const lenderRow = (n: number, response: string, askedBy = 'Lender') => ({ ...repeated(n, response), askedBy });
const imported = async (rows: ReturnType<typeof lenderRow>[], then: typeof rows) => {
  const made = make();
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.values(made.store.get().deals)[0].id;
  resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows }));
  return { made, dealId, then };
};
const answersOf = (made: ReturnType<typeof make>, dealId: string) => dealQuestions(made.store.get(), dealId)
  .map(({ n, askedBy, response }) => [n, askedBy, response]);

it('brings back the deleted twin under its own number, not the live twin', async () => {
  const rows = [lenderRow(1, 'First'), lenderRow(2, 'Second')];
  const { made, dealId } = await imported(rows, rows);
  const [first] = dealQuestions(made.store.get(), dealId);
  resultValue(await made.store.dispatch(DeleteQuestion, { dealId, questionId: first.id }));
  resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows }));
  expect(answersOf(made, dealId)).toEqual([[1, 'Lender', 'First'], [2, 'Lender', 'Second']]);
});

it('keeps each twin with its number when the same rows come back in the other order', async () => {
  const rows = [lenderRow(1, 'First'), lenderRow(2, 'Second')];
  const { made, dealId } = await imported(rows, rows);
  resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows: [...rows].reverse() }));
  expect(answersOf(made, dealId)).toEqual([[1, 'Lender', 'First'], [2, 'Lender', 'Second']]);
});

it('keeps a row naming no sender on its own question when a later row from a sender repeats its words', async () => {
  const rows = [lenderRow(1, 'A', 'Lender'), lenderRow(2, 'B', '')];
  const { made, dealId } = await imported(rows, rows);
  const more = [...rows, lenderRow(3, 'C', 'Lender')];
  resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows: more }));
  expect(answersOf(made, dealId)).toEqual([[1, 'Lender', 'A'], [2, '', 'B'], [3, 'Lender', 'C']]);
});

it('keeps each twin with its number in a deal of 2,000 questions', async () => {
  const made = make();
  const dealId = await largeDeal(made);
  const rows = [lenderRow(QUESTIONS + 1, 'First'), lenderRow(QUESTIONS + 2, 'Second')];
  resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows }));
  const twinsOf = () => dealQuestions(made.store.get(), dealId).filter(({ askedBy }) => askedBy === 'Lender')
    .map(({ n, response }) => [n, response]);
  const before = twinsOf();
  expect(before).toEqual([[QUESTIONS + 1, 'First'], [QUESTIONS + 2, 'Second']]);
  const [first] = dealQuestions(made.store.get(), dealId).filter(({ askedBy }) => askedBy === 'Lender');
  resultValue(await made.store.dispatch(DeleteQuestion, { dealId, questionId: first.id }));
  resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows: [...rows].reverse() }));
  expect(twinsOf()).toEqual(before);
  expect(dealQuestions(made.store.get(), dealId)).toHaveLength(QUESTIONS + 2);
});
