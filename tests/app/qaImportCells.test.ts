import { describe, expect, it } from 'vitest';
import { chained } from '../../src/domain/errors';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { prepareQaImport } from '../../src/app/qaImport';
import { exportQuestions, previewImport, readImportBytes } from '../../src/app/transfer';
import { ImportQuestions, UndoLastImport } from '../../src/app/commands/importQuestions';
import { CreateQuestion, DeleteQuestion, UseAsResponse } from '../../src/app/commands/questions';
import type { Store } from '../../src/app/store';
import type { ImportRow } from '../../src/domain/importExport';
import type { Question } from '../../src/domain/model';
import { deal, make, sheet } from './importKit';

const topics = ['debt maturities', 'customer concentration', 'pending litigation', 'working capital'];
const textFor = (n: number) => `Confirm ${topics[n % topics.length]} for entity ${n}.`;
const headers = 'Number,Question,Priority,Status,Received,Submitted by,Response';

function importFile(urgency = 'Urgent') {
  return sheet(headers, Array.from({ length: 1000 }, (_, index) => {
    const n = index < 500 ? index + 1 : index + 1501;
    const odd = index % 500 < 75;
    const priority = index === 0 ? urgency : 'Urgent';
    const rawNumber = ['Q001', '2.0', '3a'][index] ?? (odd ? `Q${n}` : String(n));
    return [
      rawNumber, textFor(n), odd ? priority : '',
      odd ? 'Pending' : '', odd ? '31/31/2026' : '', 'Lender', index >= 500 ? 'See Schedule 3' : '',
    ];
  }));
}

async function apply(store: Store, dealId: string, rows: ImportRow[]) {
  const result = await store.dispatch(ImportQuestions, { dealId, rows });
  if (!result.ok) throw chained(result.error.message, result.error);
  if (result.value.unchanged) return 0;
  return Object.keys(store.get().ops[result.value.opId].results ?? {}).length;
}

function plannedQuestions(store: Store, dealId: string, rows: ImportRow[]) {
  const state = store.get();
  const input = ImportQuestions.input.parse({ dealId, rows });
  const result = ImportQuestions.plan(state, input, store.planContext(''));
  if (!result.ok) throw chained(result.error.message, result.error);
  return { ...state.questions, ...Object.fromEntries(result.value.upserts.map(({ record }) => [record.id, record])) };
}

function questionFields(questions: Record<string, unknown>) {
  return Object.values(questions).map((value) => {
    const { importedCells, importedColumns, rev, updatedAt, createdAt, provenance, ...fields } = value as Question;
    return { ...fields, provenance: provenance && { ...provenance, at: '' } };
  }).sort((left, right) => left.id.localeCompare(right.id));
}

it('keeps 150 odd-cell rows at deal scale, detects cell-only changes, and restores them on undo', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const seed = sheet(headers, Array.from({ length: 2000 }, (_, index) => {
    const n = index + 1;
    return [String(n), textFor(n), '', '', '', 'Lender', ''];
  }));
  expect(await apply(store, dealId, seed)).toBe(2000);
  const firstId = Object.values(store.get().questions).find((q) => q.n === 1)!.id;
  const rows = importFile();
  const baseline = plannedQuestions(store, dealId, rows.map(({ cells, ...row }) => row));

  await apply(store, dealId, rows);
  const first = store.get().questions;
  const number = (n: number) => Object.values(first).find((q) => q.n === n)!;
  const expected = { number: 'Q001', priority: 'Urgent', status: 'Pending', received: '31/31/2026' };
  expect(number(1).importedCells).toEqual(expected);
  expect(number(1).id).toBe(firstId);
  expect(number(2).importedCells?.number).toBe('2.0');
  expect(number(3).importedCells?.number).toBe('3a');
  expect(number(2001).importedCells).toEqual({ ...expected, number: 'Q2001' });
  expect(Object.values(first).filter((q) => q.importedCells?.priority)).toHaveLength(150);
  expect(questionFields(first)).toEqual(questionFields(baseline));

  expect(await apply(store, dealId, rows)).toBe(0);
  expect(await apply(store, dealId, importFile('Critical'))).toBe(1);
  expect(store.get().questions[firstId].importedCells).toEqual({ ...expected, priority: 'Critical' });

  const undone = await store.dispatch(UndoLastImport, { dealId });
  expect(undone.ok).toBe(true);
  expect(store.get().questions[firstId].importedCells).toEqual(expected);
  expect(questionFields(store.get().questions)).toEqual(questionFields(first));
});

it('keeps cells for a repeated row according to existing matching and undoes its new question', async () => {
  const { store } = make();
  const dealId = await deal(store);
  await apply(store, dealId, sheet(headers, [['1', textFor(1)]]));
  const original = Object.values(store.get().questions)[0];
  await apply(store, dealId, sheet(headers, [
    ['1', textFor(1), 'Urgent', '', '', '.'],
    ['1', textFor(1), 'Critical'],
  ]));
  const first = store.get().questions[original.id];
  const created = Object.values(store.get().questions).find((q) => q.id !== original.id)!;
  expect(first.importedCells).toEqual({ number: '1', priority: 'Critical' });
  expect(created.n).toBe(2);
  expect(created.importedCells).toEqual({ number: '1', priority: 'Urgent' });

  const undone = await store.dispatch(UndoLastImport, { dealId });
  expect(undone.ok).toBe(true);
  expect(store.get().questions[original.id].importedCells).toEqual(original.importedCells);
  expect(store.get().questions[created.id]).toBeUndefined();
});

async function csvRows(store: Store, cells: string[][]) {
  const csv = await csvCodec.write('Q&A log', cells);
  if (!csv.ok) throw chained(csv.error.message, csv.error);
  const table = await readImportBytes(store, 'qa.csv', csv.value.bytes);
  if (!table.ok) throw chained(table.error.message, table.error);
  return prepareQaImport(table.value, table.value.mapping).rows;
}

const extraHeadings = ['Note', 'Date sent', 'Submitted by', 'Note', 'Team', 'Reference'];
const extraValues = [' urgent ', '2026-11-02', 'Agent', 'external', 'Credit', ' 001 '];

it('retains six unmapped columns at deal scale and applies only changes to those columns', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const source = Array.from({ length: 2000 }, (_, index) => {
    const n = index + 1;
    return [String(n), textFor(n), '', '', '', 'Lender', ''];
  });
  const headings = headers.split(',');
  await apply(store, dealId, await csvRows(store, [headings, ...source]));
  const data = source.slice(0, 1000).map((row) => [...row.slice(0, -1), 'See Schedule 3']);
  const baseline = plannedQuestions(store, dealId, await csvRows(store, [headings, ...data]));
  const fullHeadings = [...headings, ...extraHeadings];
  const rows = await csvRows(store, [fullHeadings, ...data.map((row) => [...row, ...extraValues])]);
  expect(await apply(store, dealId, rows)).toBe(1000);
  const first = store.get().questions;
  const question = Object.values(first).find((q) => q.n === 1)!;
  const columns = extraHeadings.map((heading, index) => ({ heading, value: extraValues[index] }));
  const retained = Object.values(first).filter((q) => q.importedColumns);
  expect(retained).toHaveLength(1000);
  for (const record of retained) {
    expect(record.importedColumns).toEqual(columns);
    expect(record.importedCells).toEqual((baseline[record.id] as Question).importedCells);
  }
  expect(questionFields(first)).toEqual(questionFields(baseline));
  expect(await apply(store, dealId, rows)).toBe(0);

  const edits = [['revised', ...extraValues.slice(1)], ...data.slice(1).map(() => extraValues)];
  const edited = await csvRows(store, [fullHeadings, ...data.map((row, index) => [...row, ...edits[index]])]);
  expect(await apply(store, dealId, edited)).toBe(1);
  expect(store.get().questions[question.id].importedColumns).toEqual([
    { ...columns[0], value: 'revised' }, ...columns.slice(1),
  ]);
  const undone = await store.dispatch(UndoLastImport, { dealId });
  expect(undone.ok).toBe(true);
  expect(store.get().questions[question.id].importedColumns).toEqual(columns);

  expect(await apply(store, dealId, await csvRows(store, [headings, data[0]]))).toBe(0);
  const originalOrder = await csvRows(store, [fullHeadings, [...data[0], ...extraValues]]);
  expect(await apply(store, dealId, originalOrder)).toBe(0);
  const reordered = await csvRows(store, [
    [...headings, ...[...extraHeadings].reverse()],
    [...data[0], ...[...extraValues].reverse()],
  ]);
  expect(await apply(store, dealId, reordered)).toBe(1);
  expect(store.get().questions[question.id].importedColumns).toEqual([...columns].reverse());
});

it('uses the file position for a heading-less cell on a skipped row', async () => {
  const { store } = make();
  const csv = new TextEncoder().encode('Number,Question,,,  \n1,Confirm maturities,,,\n2,,,unheaded,spaced\n');
  const table = await readImportBytes(store, 'qa.csv', csv);
  if (!table.ok) throw chained(table.error.message, table.error);
  const prepared = prepareQaImport(table.value, table.value.mapping);
  expect(prepared.unread).toEqual(['Row 3 (no question) Number: 2; 4: unheaded;   : spaced']);
});

it('retains file cells when the import brings a deleted question back', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const headings = ['Number', 'Question', 'Note'];
  await apply(store, dealId, await csvRows(store, [headings, ['1', textFor(1), 'Earlier']]));
  const [question] = Object.values(store.get().questions);
  const deleted = await store.dispatch(DeleteQuestion, { dealId, questionId: question.id });
  expect(deleted.ok).toBe(true);
  await apply(store, dealId, await csvRows(store, [headings, ['Q001', textFor(1), 'Current']]));
  expect(store.get().questions[question.id]).toMatchObject({
    n: 1,
    importedCells: { number: 'Q001' },
    importedColumns: [{ heading: 'Note', value: 'Current' }],
  });
  expect((await store.dispatch(UndoLastImport, { dealId })).ok).toBe(true);
  expect(store.get().questions[question.id]).toBeUndefined();
  expect(store.get().tombstones[question.id].snapshot).toEqual(question);

  await apply(store, dealId, await csvRows(store, [headings, ['1', textFor(1), '']]));
  expect(store.get().questions[question.id]).toMatchObject({
    n: 1,
    importedCells: { number: '1' },
    importedColumns: [{ heading: 'Note', value: 'Earlier' }],
  });
});

async function exportRows(store: Store, dealId: string) {
  let bytes = new Uint8Array();
  store.services.fs.writePath = async (path, file) => {
    bytes = new Uint8Array(file);
    return { ok: true, value: { path } };
  };
  const exported = await exportQuestions(store, dealId, { to: '/log.csv', from: 'Lender' });
  if (!exported.ok) throw chained(exported.error.message, exported.error);
  expect(exported.value.rows).toBe(2000);
  const table = await readImportBytes(store, exported.value.path, bytes);
  if (!table.ok) throw chained(table.error.message, table.error);
  return prepareQaImport(table.value, table.value.mapping).rows;
}

describe('a 2,000-question export stays unchanged and accepts only 150 real cell edits',
  { concurrent: false, shuffle: false }, () => {
  let app: ReturnType<typeof make>;
  let dealId: string;
  let rows: Awaited<ReturnType<typeof exportRows>>;
  let before: ReturnType<Store['get']>['questions'];
  let changed: (typeof before)[string][];

  it('opens the deal for the original questions', async () => {
    app = make();
    dealId = await deal(app.store);
  });

  const questionBatches = Array.from({ length: 8 }, (_, index) => (index + 1) * 250);
  it.each(questionBatches)('creates the lender questions through %i', async (end) => {
    for (let number = end - 249; number <= end; number++) {
      const result = await app.store.dispatch(CreateQuestion, { dealId, text: textFor(number), askedBy: 'Lender' });
      if (!result.ok) throw new Error(result.error.message);
    }
  });

  it('checks an unchanged export does not write a change', async () => {
    const { store, kv } = app;
    rows = await exportRows(store, dealId);
    before = store.get().questions;
    const beforeHistory = [...kv.shared.files];
    expect(previewImport(store, dealId, rows)).toMatchObject({
      ok: true, value: { created: 0, updated: 0, restored: 0, changes: [] },
    });
    expect(await apply(store, dealId, rows)).toBe(0);
    expect(store.get().questions).toEqual(before);
    expect([...kv.shared.files]).toEqual(beforeHistory);
  });

  it('applies exactly the changed cells', async () => {
    const { store } = app;
    const edited = await csvRows(store, [
      ['Number', 'Question', 'Note', 'Response origin'],
      ...rows.slice(0, 1000).map(({ n, text }, index) => [
        index < 100 ? `Q${n}` : String(n), text, index > 100 && index < 150 ? 'Revised' : '',
        index === 100 ? 'From conversation' : '',
      ]),
    ]);
    const preview = previewImport(store, dealId, edited);
    expect(preview).toMatchObject({ ok: true, value: { created: 0, updated: 150, restored: 0 } });
    expect(await apply(store, dealId, edited)).toBe(150);
    changed = Object.values(store.get().questions).filter((q) => q.rev !== before[q.id].rev);
    expect(changed.map((q) => q.n).sort((a, b) => a - b)).toEqual(Array.from({ length: 150 }, (_, index) => index + 1));
    expect(changed.find((q) => q.n === 101)).toMatchObject({
      importedCells: { number: '101' },
      importedColumns: [{ heading: 'Response origin', value: 'From conversation' }],
    });
  });

  it('restores all original cells and question fields on Undo', async () => {
    const { store } = app;
    expect((await store.dispatch(UndoLastImport, { dealId })).ok).toBe(true);
    for (const { id } of changed) {
      expect(store.get().questions[id].importedCells).toEqual(before[id].importedCells);
      expect(store.get().questions[id].importedColumns).toEqual(before[id].importedColumns);
    }
    expect(questionFields(store.get().questions)).toEqual(questionFields(before));
  });
});

it('stores a repeated number when a question changes or is created by import', async () => {
  const { store } = make();
  const dealId = await deal(store);
  expect((await store.dispatch(CreateQuestion, { dealId, text: textFor(1) })).ok).toBe(true);
  const rows = sheet(headers, [
    ['1', textFor(1), 'Low'],
    ['2', textFor(2)],
  ]);
  expect(await apply(store, dealId, rows)).toBe(2);
  expect(Object.values(store.get().questions)).toEqual(expect.arrayContaining([
    expect.objectContaining({ n: 1, priority: 'Low', importedCells: { number: '1', priority: 'Low' } }),
    expect.objectContaining({ n: 2, importedCells: { number: '2' } }),
  ]));
});

it('keeps the stored Response origin when an otherwise identical import omits it', async () => {
  const { store } = make();
  const dealId = await deal(store);
  expect((await store.dispatch(CreateQuestion, { dealId, text: textFor(1) })).ok).toBe(true);
  const [question] = Object.values(store.get().questions);
  const response = await store.dispatch(UseAsResponse, { dealId, questionId: question.id, text: 'See Schedule 3.' });
  expect(response.ok).toBe(true);
  const headings = ['Number', 'Question', 'Note'];
  const row = ['1', textFor(1), 'Review'];
  const withOrigin = await csvRows(store, [[...headings, 'Response origin'], [...row, 'From conversation']]);
  expect(await apply(store, dealId, withOrigin)).toBe(1);
  const before = store.get().questions[question.id];
  expect(before.importedColumns).toEqual([
    { heading: 'Note', value: 'Review' },
    { heading: 'Response origin', value: 'From conversation' },
  ]);

  expect(await apply(store, dealId, await csvRows(store, [headings, row]))).toBe(0);
  expect(store.get().questions[question.id]).toEqual(before);
});


it('preserves readable lender text across a 1,000-row import into a 2,000-question deal', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const headings = ['Number', 'Question', 'Priority', 'Status', 'Received', 'Responded'];
  const seed = Array.from({ length: 2000 }, (_, index) => [String(index + 1), textFor(index + 1)]);
  expect(await apply(store, dealId, await csvRows(store, [headings, ...seed]))).toBe(2000);
  const lenderRows = seed.slice(0, 1000).map(([n, question]) =>
    [n, question, 'high', 'Outstanding', 'Nov 2, 2026', 'Nov 3, 2026']);
  const rows = await csvRows(store, [headings, ...lenderRows]);
  expect(await apply(store, dealId, rows)).toBe(1000);
  const first = Object.values(store.get().questions).find((q) => q.n === 1);
  expect(first).toMatchObject({
    priority: 'High', status: 'open', received: '2026-11-02', responded: '2026-11-03',
    importedCells: {
      number: '1', priority: 'high', status: 'Outstanding', received: 'Nov 2, 2026', responded: 'Nov 3, 2026',
    },
  });
  expect(await apply(store, dealId, rows)).toBe(0);
  const canonical = ['1', textFor(1), 'High', 'Open', '2026-11-02', '2026-11-03'];
  expect(await apply(store, dealId, await csvRows(store, [headings, canonical]))).toBe(1);
  expect(store.get().questions[first!.id].importedCells).toEqual({
    number: '1', priority: 'High', status: 'Open', received: '2026-11-02', responded: '2026-11-03',
  });
});
