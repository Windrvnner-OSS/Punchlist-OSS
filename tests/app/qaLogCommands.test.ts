// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { expectOk } from '../expectOk';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { keepImportedLog, logChoice, logOf, updateQaLog } from '../../src/app/qaLog';
import { entriesOf } from '../../src/app/commands/keptVersions';
import { KeepQaLog, TakeFromQaLog } from '../../src/app/commands/qaLogs';
import {
  CreateQuestion, EditQuestionField, SetQuestionStatus, SetQuestionsStatus, SetResponse,
} from '../../src/app/commands/questions';
import { dealQuestions } from '../../src/app/state';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import * as model from '../../src/domain/model';
import * as logPaths from '../../src/domain/qaLogPath';
import * as transitions from '../../src/domain/transitions';
import { render } from '../../src/cli/output';
import { ok, resultValue } from '../../src/domain/result';
import { emptyDeal, make } from './dealKit';
import { files, importedLog, PATH } from './qaLogFixture';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function fixture() {
  const app = make();
  const dealId = await emptyDeal(app);
  const { store } = app;
  const workbook = files();
  store.services.qaLogs = workbook.f;
  const session = createCatalogSession(store);
  cleanups.push(() => session.dispose());
  return {
    app, store, dealId, workbook,
    describe: () => session.describe(),
    call: (name: string, input: object) => session.dispatch({ name, input }),
    link: (id = dealId, path = PATH) => keepImportedLog(store, id, { ...importedLog, path }),
  };
}

it('reports the last write and exposes Undo for displaced app values', async () => {
  const { call, dealId, link, store, workbook } = await fixture();
  await call('CreateQuestion', { dealId, text: 'What is the DSCR?' });
  await link();
  const [question] = dealQuestions(store.get(), dealId);
  await store.dispatch(SetResponse, { dealId, questionId: question.id, response: 'App answer' });
  await workbook.f.save({ ...logOf(store, dealId)!, stamp: '', steps: [
    { kind: 'cell', row: 1, col: 2, value: 'Workbook answer' },
  ] });
  await updateQaLog(store, dealId);
  expect(store.get().questions[question.id].response).toBe('Workbook answer');
  expect(entriesOf(store.get(), question.id)).toMatchObject([{ snapshot: { response: 'App answer' } }]);
  const status = await call('QaLogStatus', { deal: dealId });
  expect(status).toMatchObject({
    ok: true, value: { data: {
      state: 'idle', last: { wrote: { changed: 1 }, displaced: 1 },
      undo: { command: 'undo', handle: expect.any(String), count: 1 },
    } },
  });
  if (!status.ok || status.value.kind !== 'action') throw new Error('Expected log status');
  const { undo } = status.value.data as { undo: { handle: string } };
  expect(await call('Undo', { opId: undo.handle })).toMatchObject({ ok: true });
  expect(store.get().questions[question.id].response).toBe('App answer');
  expect(entriesOf(store.get(), question.id)).toEqual([]);
  expect(await call('QaLogStatus', { deal: dealId })).toMatchObject({
    ok: true, value: { data: { undo: { handle: undo.handle } } },
  });
  await updateQaLog(store, dealId);
  const next = await call('QaLogStatus', { deal: dealId });
  expect(next).toMatchObject({ ok: true });
  expect(next).not.toHaveProperty('value.data.undo');

});

it('reports who has a busy workbook open', async () => {
  const { call, dealId, link, store, workbook } = await fixture();
  await link();
  await call('CreateQuestion', { dealId, text: 'New question?' });
  workbook.f.save = async () => ok({ status: 'later', reason: 'busy', by: 'Lender A' });
  await updateQaLog(store, dealId);
  store.closing();
  expect(await call('QaLogStatus', { deal: dealId })).toMatchObject({
    ok: true, value: { data: { state: 'waiting', waitingBy: 'Lender A' } },
  });
});

it('shows the busy workbook holder in the log command text', async () => {
  const { call, dealId, link, store, workbook } = await fixture();
  await link();
  await call('CreateQuestion', { dealId, text: 'New question?' });
  workbook.f.save = async () => ok({ status: 'later', reason: 'busy', by: 'Lender A' });
  await updateQaLog(store, dealId);
  store.closing();
  const status = await call('QaLogStatus', { deal: dealId });
  expect(render('log', null, status, 'text').text).toContain('locked for editing by Lender A.');
});

it('keeps a pending edit until the matching file and hash are placed', async () => {
  const { call, dealId, link, store, workbook } = await fixture();
  await link();
  let hash = 'first';
  let pending = true;
  const read = workbook.f.read;
  workbook.f.read = async (...args) => {
    const result = await read(...args);
    if (!result.ok || !pending) return result;
    return ok({ ...result.value, kept: {
      files: [{ name: 'kept.xlsx', hash }], steps: [], clashes: [],
      ask: [{ file: 'kept.xlsx', question: 'Kept question?', rows: [], cells: [], add: [] }],
    } });
  };
  workbook.f.settle = async () => {
    pending = false;
    return ok({ gone: ['kept.xlsx'] });
  };
  await updateQaLog(store, dealId);
  expect(await call('QaLogStatus', { deal: dealId })).toMatchObject({
    ok: true, value: { data: { needsPlacing: [{ file: 'kept.xlsx', hash: 'first' }] } },
  });
  const place = (hash: string) => call('PlaceKeptEdit', {
    dealId, choices: [{ file: 'kept.xlsx', hash, row: 'leave' }],
  });
  hash = 'second';
  expect(await place('first')).toMatchObject({ ok: false, error: { kind: 'rejected' } });
  expect(pending).toBe(true);
  expect(await place('second')).toMatchObject({ ok: true });
  expect(pending).toBe(false);
});

it('names the other deal when adopting a claimed workbook', async () => {
  const { app, dealId, link } = await fixture();
  await emptyDeal(app, 'Second borrower');
  const other = Object.keys(app.store.get().deals).find((id) => id !== dealId)!;
  expect(await link(other)).toMatchObject({ ok: true });
  // adopting takes the file as an import does: the typed path names the log, the staged file holds its rows
  const staged = { name: 'Lender A Q&A.xlsx', arrayBuffer: async () => new ArrayBuffer(0) };
  const session = createCatalogSession(app.store);
  const request = { name: 'KeepImportedLog', input: { dealId, path: PATH }, fileGrant: 'staged' };
  expect(await session.dispatch(request, () => ok(staged))).toMatchObject({
    ok: false, error: { message: expect.stringContaining('Second borrower') },
  });
  session.dispose();
});

it('refuses a folder when another deal uses the workbook there', async () => {
  const { app, call, dealId, link } = await fixture();
  await emptyDeal(app, 'Second borrower');
  const other = Object.keys(app.store.get().deals).find((id) => id !== dealId)!;
  expect(await link(other)).toMatchObject({ ok: true });
  await link(dealId, 'X:\\Other\\Lender A Q&A.xlsx');
  expect(await call('SetQaLogFolder', { dealId, name: 'Lender A Q&A', folder: 'X:\\Deals\\Proseware\\Q&A' }))
    .toMatchObject({ ok: false, error: { message: expect.stringContaining('Second borrower') } });
});

it('creates the first workbook in a typed folder and returns an undo handle', async () => {
  const { call, dealId, store, workbook } = await fixture();
  const folder = 'X:\\Typed';
  const result = await call('SetQaLogFolder', { dealId, folder });
  expect(result).toMatchObject({ ok: true, value: { data: { opId: expect.any(String) } } });
  expect(workbook.made).toMatchObject([{ folder }]);
  expect(logOf(store, dealId)?.folder).toBe(folder);
  if (!result.ok || result.value.kind !== 'action') throw new Error('Expected a folder receipt');
  const { opId } = result.value.data as { opId: string };
  expect(await call('Undo', { opId })).toMatchObject({ ok: true });
  expect(logOf(store, dealId)).toBeUndefined();
  expect(workbook.made).toHaveLength(1);
});

it('sends edits made immediately after creating the first workbook', async () => {
  const { call, dealId, store, workbook } = await fixture();
  await call('CreateQuestion', { dealId, text: 'Is consent needed?' });
  const [question] = dealQuestions(store.get(), dealId);
  await store.dispatch(SetResponse, { dealId, questionId: question.id, response: 'Original' });
  await call('SetQaLogFolder', { dealId, folder: 'X:\\Typed' });
  await store.dispatch(SetResponse, { dealId, questionId: question.id, response: 'Revised' });

  await updateQaLog(store, dealId);

  expect(dealQuestions(store.get(), dealId)[0].response).toBe('Revised');
  expect(workbook.saves).toHaveLength(1);
  expect(await call('QaLogStatus', { deal: dealId })).toMatchObject({
    ok: true, value: { data: { last: { wrote: { updated: 1 } } } },
  });
});

it('describes each new public log result in the catalog', async () => {
  const { describe } = await fixture();
  const names = ['KeepImportedLog', 'PlaceKeptEdit', 'QaLogStatus', 'SetQaLogFolder'];
  for (const name of names) {
    expect(describe().find((entry) => entry.name === name)).toMatchObject({
      outputSchema: expect.any(Object),
    });
  }
});

it('takes good workbook rows before and after an unusable row', async () => {
  const { call, dealId, store } = await fixture();
  for (const text of ['First?', 'Second?', 'Third?']) {
    expect(await call('CreateQuestion', { dealId, text })).toMatchObject({ ok: true });
  }
  const [first, bad, last] = dealQuestions(store.get(), dealId);
  const result = await store.dispatch(TakeFromQaLog, { dealId, set: {
    [first.id]: { response: 'First answer' },
    [bad.id]: { received: 'not a date' },
    [last.id]: { response: 'Third answer' },
  } });
  expect(result).toMatchObject({ ok: true });
  expect(store.get().questions[first.id].response).toBe('First answer');
  expect(store.get().questions[bad.id]).toEqual(bad);
  expect(store.get().questions[last.id].response).toBe('Third answer');
});

it('identifies the deal when its Q&A log is missing', async () => {
  const { call, dealId } = await fixture();
  expect(await call('QaLogStatus', { deal: dealId })).toMatchObject({
    ok: false, error: { kind: 'notFound', recordId: dealId },
  });
});


it('uses one linked-file identity rule for import choice and the keep command', async () => {
  const { dealId, link, store } = await fixture();
  await link();
  const path = 'x:/deals/Proseware/./Q&A/lender a q&a.xlsx';
  const place = logPaths.qaLogPlace(path)!;
  const linked = logOf(store, dealId)!;
  const sameFile = vi.spyOn(logPaths, 'sameLogFile');
  try {
    expect(logChoice(store, dealId, path)).toBe('same');
    const plan = KeepQaLog.plan(store.get(), { dealId, log: { ...linked, ...place } }, store.planContext('test'));
    expectOk(plan);
    expect(sameFile).toHaveBeenCalledTimes(2);
  } finally {
    sameFile.mockRestore();
  }
});

it('uses the question status transition for single, bulk and workbook changes', async () => {
  const { dealId, store } = await fixture();
  const created = resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Provide the agreement' }));
  const questionId = created.created!.id;
  const state = store.get();
  const ctx = store.planContext('test');
  const transition = vi.spyOn(transitions, 'setQuestionStatus');
  try {
    const status = 'closed' as const;
    const single = resultValue(SetQuestionStatus.plan(state, { dealId, questionId, status }, ctx));
    const bulk = resultValue(SetQuestionsStatus.plan(state, { dealId, set: [{ questionId, status }] }, ctx));
    const log = resultValue(TakeFromQaLog.plan(state, {
      dealId, set: { [questionId]: { status } }, displaced: {},
    }, ctx));
    expect(single.upserts).toEqual(bulk.upserts);
    expect(single.upserts).toEqual(log.upserts);
    expect(single.audit).toEqual(bulk.audit);
    expect(transition).toHaveBeenCalledTimes(3);
  } finally {
    transition.mockRestore();
  }
});


it('uses the same editable question fields for typed edits and workbook changes', async () => {
  const { dealId, store } = await fixture();
  const created = resultValue(await store.dispatch(CreateQuestion, {
    dealId, text: '  Updated question  ', askedBy: '  Lender  ',
  }));
  const questionId = created.created!.id;
  const state = store.get();
  const ctx = store.planContext('test');
  const schema = EditQuestionField.input;
  if (!(schema instanceof z.ZodObject)) throw new Error('Expected a question edit object');
  const fields = model.QuestionField.options;
  const row = {
    n: 1, text: '  Updated question  ', askedBy: '  Lender  ', received: '2024-02-29',
    workstream: 'Legal', priority: 'Medium', response: '', respondedBy: '  Team  ', responded: '2024-03-01',
    status: '',
  } as const;
  const imported = resultValue(ImportQuestions.plan(state, {
    dealId, rows: [row], answerResponded: false, accepted: [],
  }, ctx));
  const written = imported.upserts.find(({ kind, record }) => kind === 'question' && record.id === questionId);
  expect(written?.record).toMatchObject(Object.fromEntries(fields.map((field) => [field, row[field]])));
  for (const field of fields) {
    const value = field === 'text' || field === 'askedBy' ? `  New ${field}  ` : row[field];
    const input = { dealId, questionId, field, value };
    const typed = resultValue(EditQuestionField.plan(state, input, ctx));
    const log = resultValue(TakeFromQaLog.plan(state, {
      dealId, set: { [questionId]: { [field]: value } }, displaced: {},
    }, ctx));
    expect(typed.upserts).toEqual(log.upserts);
  }
});
