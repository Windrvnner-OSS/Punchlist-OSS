import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { ApplyQaImport, PreviewQaImport } from '../../src/app/actions/qaImport';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { DeleteDeal } from '../../src/app/commands/deals';
import { RevertImport, UndoLastImport } from '../../src/app/commands/importQuestions';
import { CreateQuestion, DeleteQuestion, SetResponse } from '../../src/app/commands/questions';
import { Undo } from '../../src/app/commands/undo';
import { TakeFromQaLog } from '../../src/app/commands/qaLogs';
import { Tombstone } from '../../src/domain/model';
import { entriesOf, entryId, RestoreVersion } from '../../src/app/commands/keptVersions';
import { dealQuestions } from '../../src/app/state';
import { ok, resultValue } from '../../src/domain/result';
import { createFileGrants } from '../../src/host/fileGrants';
import { freshStore } from './dealKit';
import { deal, make, sheet } from './importKit';

vi.setConfig(processDeadlines('testTimeout'));

const path = '/deal/questions.csv';
const headings = 'Number,Question,Response,Status,Priority';
const workbook = Array.from({ length: 2000 }, (_, index) => [
  String(index + 1), `Does facility clause ${index + 1} bind the borrower?`, '', 'Open', 'High',
]);

function fileImport(rows = workbook) {
  const { store, repo } = make();
  const bytes = new TextEncoder().encode([headings, ...rows.map((row) => row.join(','))].join('\n'));
  store.services.fs.readPath = async () => ok({ name: 'questions.csv', bytes });
  store.services.sheets = { ...store.services.sheets };
  const read = vi.spyOn(store.services.sheets, 'read');
  return { store, repo, read, bytes };
}

test('pages a 2,000-row workbook preview from one read and refreshes page one', async () => {
  const { store, read } = fileImport();
  const dealId = await deal(store);
  const source = { dealId, path };
  const first = resultValue(await PreviewQaImport.run(store, source));
  const lines = [...first.items];
  for (let page = 2; page <= first.pages; page++) {
    const next = resultValue(await PreviewQaImport.run(store, { ...source, page }));
    expect(next.previewId).toBe(first.previewId);
    lines.push(...next.items);
  }
  expect(lines.map((item) => typeof item === 'object' && 'line' in item ? item.line : null))
    .toEqual(workbook.map((_, index) => index + 2));
  expect(read).toHaveBeenCalledTimes(1);
  resultValue(await PreviewQaImport.run(store, source));
  expect(read).toHaveBeenCalledTimes(2);
  resultValue(await PreviewQaImport.run(store, { ...source, page: 2, mapping: { status: null } }));
  expect(read).toHaveBeenCalledTimes(3);
});

test('a later page refuses a file preview for a deleted deal', async () => {
  const { store } = fileImport(workbook.slice(0, 50));
  const dealId = await deal(store);
  const source = { dealId, path };
  resultValue(await PreviewQaImport.run(store, source));
  const typedName = store.get().deals[dealId].name;
  resultValue(await store.dispatch(DeleteDeal, { dealId, typedName }));
  expect(await PreviewQaImport.run(store, { ...source, page: 2 }))
    .toMatchObject({ ok: false, error: { kind: 'notFound' } });
});

test.each(['local', 'hosted'] as const)('a later file preview page reflects a %s apply', async (caller) => {
  const { store, bytes } = fileImport(workbook.slice(0, 50));
  const dealId = await deal(store);
  const files = createFileGrants();
  const peer = createCatalogSession(store);
  const preview = async (page: number) => {
    if (caller === 'local') return resultValue(await PreviewQaImport.run(store, { dealId, path, page }));
    const staged = resultValue(files.stage({ name: 'questions.csv', bytes }));
    if (!('fileGrant' in staged)) throw new Error('Expected a grant');
    const result = resultValue(await peer.dispatch({
      name: 'PreviewQaImport', input: { dealId, page }, fileGrant: staged.fileGrant,
    }, files.take));
    if (result.kind !== 'action') throw new Error('Expected a preview');
    return result.data;
  };
  expect(await preview(1)).toMatchObject({ created: 50 });
  if (caller === 'local') {
    expect(resultValue(await ApplyQaImport.run(store, { dealId, path }))).toMatchObject({ created: 50 });
  } else {
    const rows = sheet(headings, workbook.slice(0, 50));
    const pending = resultValue(await peer.dispatch({ name: 'ApplyQaImport', input: { dealId, rows } }));
    if (pending.kind !== 'confirmation') throw new Error('Expected a confirmation');
    expect(resultValue(await peer.confirm(pending.receipt, { kind: 'approve' })))
      .toMatchObject({ kind: 'action', data: { created: 50 } });
  }
  expect(await preview(2)).toMatchObject({ created: 0, updated: 0 });
  peer.dispose();
});

test('the hosted preview reuses a read for the same bytes, not another file with the same name', async () => {
  const { store, read, bytes } = fileImport();
  const dealId = await deal(store);
  const peer = createCatalogSession(store);
  const files = createFileGrants();
  const preview = async (page: number, source: Uint8Array) => {
    const staged = resultValue(files.stage({ name: 'questions.csv', bytes: source }));
    if (!('fileGrant' in staged)) throw new Error('Expected a grant');
    const result = resultValue(await peer.dispatch({
      name: 'PreviewQaImport', input: { dealId, page }, fileGrant: staged.fileGrant,
    }, files.take));
    if (result.kind !== 'action') throw new Error('Expected a preview');
    return result.data;
  };
  const first = await preview(1, bytes);
  expect(await preview(2, bytes)).toMatchObject({ previewId: (first as { previewId: string }).previewId });
  expect(read).toHaveBeenCalledTimes(1);
  const changed = new TextEncoder().encode(`${headings}\n1,A different workbook,,Open,High`);
  expect(await preview(2, changed)).toMatchObject({ total: 1 });
  expect(read).toHaveBeenCalledTimes(2);
  peer.dispose();
});

test('reports a Status cell that cannot be applied without blocking the other workbook cells', async () => {
  const rows = workbook.map((row) => [...row]);
  rows[39][4] = 'Urgent';
  rows[40] = [rows[40][0], rows[40][1], '', ' Answered ', 'Low'];
  rows[41] = [rows[41][0], rows[41][1], 'Signed', 'Answered', 'High'];
  const { store } = fileImport(rows);
  const dealId = await deal(store);
  const [target] = sheet(headings, [[rows[40][0], rows[40][1], '', 'Closed', 'High']]);
  resultValue(await ApplyQaImport.run(store, { dealId, rows: [target] }));
  const source = { dealId, path };
  const unread = ['Row 41 Priority: Urgent', 'Row 42 Status:  Answered '];
  expect(resultValue(await PreviewQaImport.run(store, { ...source, list: 'unread' })).items).toEqual(unread);
  expect(resultValue(await ApplyQaImport.run(store, source))).toMatchObject({ created: 1999, updated: 1, unread });
  const questions = dealQuestions(store.get(), dealId);
  expect(questions).toHaveLength(2000);
  expect(questions.find(({ text }) => text === target.text))
    .toMatchObject({ status: 'closed', priority: 'Low', importedCells: { status: ' Answered ' } });
  expect(questions.find(({ text }) => text === rows[41][1])).toMatchObject({ status: 'answered', response: 'Signed' });
});

test('reports an unusable Status in hosted confirmation and an unchanged approval', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const [row] = sheet(headings, [['1', 'Is the waiver signed?', '', 'Answered', 'High']]);
  const input = { dealId, rows: [row] };
  resultValue(await ApplyQaImport.run(store, input));
  const peer = createCatalogSession(store);
  const pending = resultValue(await peer.dispatch({ name: 'ApplyQaImport', input }));
  if (pending.kind !== 'confirmation') throw new Error('Expected a confirmation');
  const unread = ['Row 2 Status: Answered'];
  expect(pending.impact).toMatchObject({ unread, updated: 0 });
  expect(resultValue(await peer.confirm(pending.receipt, { kind: 'approve' }))).toMatchObject({
    kind: 'action', data: { unread, updated: 0 },
  });
  peer.dispose();
});

async function dealWithCompetingResponses() {
  const app = make();
  const dealId = await deal(app.store);
  const originals = sheet(headings, workbook.map((row) => [row[0], row[1], 'As signed', row[3], row[4]]));
  resultValue(await ApplyQaImport.run(app.store, { dealId, rows: originals }));
  const questions = dealQuestions(app.store.get(), dealId);
  for (const { id, n } of questions.slice(0, 120)) {
    const response = `App response for clause ${n}`;
    resultValue(await app.store.dispatch(SetResponse, { dealId, questionId: id, response }, { quiet: true }));
    originals[n - 1].response = response;
  }
  resultValue(await app.repo.transaction({
    writes: questions.slice(-100).map((question) => ({
      kind: 'question', id: question.id, expectedRev: question.rev, beside: true,
      data: { ...question, response: `Competing response for clause ${question.n}` },
    })),
  }));
  const store = await freshStore(app.store, dealId);
  return { store, dealId, originals };
}

test('keeps replaced responses in Deleted across later imports and removes the entries on Undo', async () => {
  const { store, dealId, originals } = await dealWithCompetingResponses();
  const rows = originals.map((row, index) => index < 120
    ? { ...row, response: `File response for clause ${index + 1}` } : row);
  rows[120] = { ...rows[120], response: 'As  signed' };
  const preview = resultValue(await PreviewQaImport.run(store, { dealId, rows }));
  expect(preview.waiting).toBe(100);
  const first = resultValue(await ApplyQaImport.run(store, { dealId, rows }));
  const questions = dealQuestions(store.get(), dealId);
  const saved = questions.slice(0, 120).flatMap(({ id }) => entriesOf(store.get(), id));
  expect(saved.map(({ snapshot }) => (snapshot as { response: string }).response))
    .toEqual(originals.slice(0, 120).map(({ response }) => response));
  expect(Object.values(store.get().tombstones)).toHaveLength(120);
  expect(questions[120].response).toBe('As  signed');
  resultValue(await store.dispatch(UndoLastImport, { dealId, importId: first.opId }));
  expect(Object.values(store.get().tombstones)).toEqual([]);
  expect(dealQuestions(store.get(), dealId).slice(0, 1900).map(({ response }) => response))
    .toEqual(originals.slice(0, 1900).map(({ response }) => response));
  const again = resultValue(await ApplyQaImport.run(store, { dealId, rows }));
  resultValue(await ApplyQaImport.run(store, { dealId, rows: [{ ...rows[120], priority: 'Low' }] }));
  expect(Object.values(store.get().tombstones)).toHaveLength(120);
  expect(await store.dispatch(Undo, { opId: again.opId! })).toMatchObject({ ok: false });
});

test('partial import Undo leaves the displaced text of a question changed since the import', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const rows = sheet(headings, [['1', 'Is the waiver signed?', 'Yes', 'Open', 'High']]);
  resultValue(await ApplyQaImport.run(store, { dealId, rows }));
  const [one] = dealQuestions(store.get(), dealId);
  const [row] = rows;
  const applied = resultValue(await ApplyQaImport.run(store, {
    dealId, rows: [{ ...row, response: 'No' }, { ...row, n: 2, text: 'Is the waiver filed?' }],
  }));
  resultValue(await store.dispatch(SetResponse, { dealId, questionId: one.id, response: 'Not yet' }));
  resultValue(await store.dispatch(UndoLastImport, { dealId, importId: applied.opId }));
  expect(dealQuestions(store.get(), dealId).map(({ response }) => response)).toEqual(['Not yet']);
  expect(entriesOf(store.get(), one.id)).toMatchObject([{ snapshot: { response: 'Yes' } }]);
});

test('Undo last import leaves both versions when a displaced typed response was restored beside the file response',
  async () => {
    const { store } = make();
    const dealId = await deal(store);
    const [row] = sheet(headings, [['1', 'Is the waiver signed?', '', 'Open', 'High']]);
    resultValue(await ApplyQaImport.run(store, { dealId, rows: [row] }));
    const [{ id }] = dealQuestions(store.get(), dealId);
    const typed = 'Typed response with the signing details';
    const file = 'File response from the borrower';
    resultValue(await store.dispatch(SetResponse, { dealId, questionId: id, response: typed }));
    const applied = resultValue(await ApplyQaImport.run(store, {
      dealId, rows: [{ ...row, response: file }, { ...row, n: 2, text: 'Is the waiver filed?' }],
    }));
    const entries = entriesOf(store.get(), id);
    expect(entries).toMatchObject([{ snapshot: { response: typed } }]);
    resultValue(await store.dispatch(RestoreVersion, { dealId, entryId: entries[0].id }));
    const responses = () => [
      ...(store.get().conflicts[id]?.versions ?? []).map(({ data }) => (data as { response: string }).response),
      ...entriesOf(store.get(), id).map(({ snapshot }) => (snapshot as { response: string }).response),
    ].sort();
    expect(responses()).toEqual([file, typed]);
    resultValue(await store.dispatch(UndoLastImport, { dealId, importId: applied.opId }));
    expect(responses()).toEqual([file, typed]);
    expect(dealQuestions(store.get(), dealId).map((question) => question.id)).toEqual([id]);
  });

test('a revert identifies the deleted question separately from its number', async () => {
  const fixture = make();
  const { store } = fixture;
  const dealId = await deal(store);
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Can the facility be assigned?' }));
  const [snapshot] = dealQuestions(store.get(), dealId);
  resultValue(await store.dispatch(DeleteQuestion, { dealId, questionId: snapshot.id }));
  expect(await store.dispatch(RevertImport, {
    dealId, created: [], entries: [], restore: [snapshot], findings: [],
  })).toMatchObject({
    ok: false, error: { recordId: snapshot.id, message: `Q${snapshot.n} was deleted since the import` },
  });
});

test.each(['linked log take', 'file import'] as const)(
  'preserves the original Deleted entry through a %s and its Undo',
  async (source) => {
    const { store, repo } = make();
    const dealId = await deal(store);
    const [row] = sheet(headings, [['1', 'Is the waiver signed?', 'Yes', 'Open', 'High']]);
    resultValue(await ApplyQaImport.run(store, { dealId, rows: [row] }));
    const [question] = dealQuestions(store.get(), dealId);
    const id = entryId(question.id, question);
    const note = Tombstone.parse({
      id, kind: 'question', dealId, of: question.id, at: question.updatedAt,
      actor: 'Analyst', from: 'Other PC', snapshot: question, edited: true,
    });
    resultValue(await repo.transaction({
      writes: [{ kind: 'tombstone', id, data: note, expectedRev: null }],
      index: { dealId, add: [{ kind: 'tombstone', id }] },
    }));
    const loaded = await freshStore(store, dealId);
    await loaded.loadDeal(dealId);
    const before = entriesOf(loaded.get(), question.id);
    expect(before).toMatchObject([note]);

    const opId = source === 'file import'
      ? resultValue(await ApplyQaImport.run(loaded, { dealId, rows: [{ ...row, response: 'No' }] })).opId
      : resultValue(await loaded.dispatch(TakeFromQaLog, {
        dealId, set: { [question.id]: { response: 'No' } }, displaced: { [question.id]: { response: 'Yes' } },
      })).opId;
    expect(loaded.get().questions[question.id].response).toBe('No');
    const afterTake = entriesOf(loaded.get(), question.id);
    resultValue(await loaded.dispatch(Undo, { opId: opId! }));
    expect(loaded.get().questions[question.id].response).toBe('Yes');
    expect({ afterTake, afterUndo: entriesOf(loaded.get(), question.id) }).toEqual({
      afterTake: before, afterUndo: before,
    });
  },
);
