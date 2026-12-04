// @vitest-environment node
import { expect, it } from 'vitest';
import { ApplyQaImport } from '../../src/app/actions/qaImport';
import { CreateDeal } from '../../src/app/commands/deals';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { CreateQuestion, DeleteQuestion, EditQuestionField } from '../../src/app/commands/questions';
import { dealQuestions } from '../../src/app/state';
import { prepareImport, questionsSheet, suggestMapping } from '../../src/domain/importExport';
import { Operation } from '../../src/domain/model';
import { resultValue } from '../../src/domain/result';
import { largeDeal, make, QUESTIONS } from './dealKit';

it('assigns new numbers in file order across ten lender logs and skips a deleted number', async () => {
  const made = make();
  const dealId = await largeDeal(made);
  const last = dealQuestions(made.store.get(), dealId).at(-1)!;
  const deleted = await made.store.dispatch(DeleteQuestion, { dealId, questionId: last.id });
  expect(deleted.ok).toBe(true);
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
    expect(result.ok).toBe(true);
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

it('reads an older interrupted import that still carries mode in the journal', async () => {
  const made = make();
  const { store, repo } = made;
  const dealId = await largeDeal(made);
  const rows = dealQuestions(store.get(), dealId).slice(0, 1000).map((question, index) => ({
    ...question, response: index < 125 ? 'Sent.' : '',
  }));
  const id = store.services.ids.next('op');
  const operation = Operation.parse({
    id, dealId, command: 'ImportQuestions', targets: [], state: 'interrupted', startedAt: store.services.clock.now(),
    input: { dealId, mode: 'merge', rows },
  });
  resultValue(await repo.transaction({ writes: [{ kind: 'op', id, data: operation, expectedRev: null }] }));
  resultValue(await store.retryOp(id));
  expect(dealQuestions(store.get(), dealId).filter(({ response }) => response === 'Sent.')).toHaveLength(125);
  const saved = Operation.parse(resultValue(await repo.get('op', id))?.envelope.data);
  expect(saved).toMatchObject({ state: 'succeeded', input: { dealId } });
  expect(saved.input).not.toHaveProperty('mode');
});

it('keeps a legacy interrupted append without replaying it as an overwrite', async () => {
  const made = make();
  const { store, repo } = made;
  const dealId = await largeDeal(made);
  const rows = dealQuestions(store.get(), dealId).slice(0, 1000).map((question, index) => ({
    ...question, response: index < 125 ? 'Import must not replace the existing response.' : '',
  }));
  const id = store.services.ids.next('op');
  const operation = Operation.parse({
    id, dealId, command: 'ImportQuestions', targets: [], state: 'interrupted', startedAt: store.services.clock.now(),
    input: { dealId, mode: 'append', rows, leftOut: rows.map((_, index) => index + 2) },
  });
  resultValue(await repo.transaction({ writes: [{ kind: 'op', id, data: operation, expectedRev: null }] }));
  const before = store.get().questions;
  expect(await store.retryOp(id)).toMatchObject({
    ok: false, error: { kind: 'rejected', message: expect.stringContaining('preview') },
  });
  expect(store.get().questions).toEqual(before);
  expect(resultValue(await repo.get('op', id))?.envelope.data).toEqual(operation);
});

// A question asked twice by one sender, numbered differently in the file than in the log, keeps its own row.
it('imports an unchanged file again without swapping the responses of repeated questions', async () => {
  const made = make();
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.values(made.store.get().deals)[0].id;
  const row = (n: number, response: string) => ({
    n, text: 'Provide the agreement.', askedBy: 'Lender', received: '', workstream: '', priority: '' as const,
    response, respondedBy: response ? 'Target' : '', responded: '', status: '' as const,
  });
  const rows = [row(2, 'First'), row(1, 'Second')];
  resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows }));
  const responses = () => dealQuestions(made.store.get(), dealId)
    .filter(({ askedBy }) => askedBy === 'Lender').map(({ n, response }) => [n, response]);
  const first = responses();
  const again = resultValue(await made.store.dispatch(ImportQuestions, { dealId, rows }));
  expect(again.unchanged).toBe(true);
  expect(responses()).toEqual(first);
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

// Identical questions from one sender match in file order, like an XLOOKUP that finds the same key twice (#1770).
const repeated = (n: number, response: string) => ({
  n, text: 'Provide the agreement.', askedBy: 'Lender', received: '', workstream: '', priority: '' as const,
  response, respondedBy: 'Target', responded: '', status: '' as const,
});

async function importedPair() {
  const made = make();
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.values(made.store.get().deals)[0].id;
  const rows = [repeated(2, 'First'), repeated(1, 'Second')];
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
