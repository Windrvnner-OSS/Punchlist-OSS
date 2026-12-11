// @vitest-environment node
// Previewing and applying a Q&A import are actions: the preview writes nothing, the apply reports what it did (#1627).
import { expectOk } from '../expectOk';
import { chained } from '../../src/domain/errors';
import { describe, expect, it, vi } from 'vitest';
import { resultValue } from '../../src/domain/result';
import * as qaMatch from '../../src/domain/qaMatch';
import type { Question } from '../../src/domain/model';
import { CATALOG } from '../fixtures/catalogEntries';
import { ApplyQaImport, PreviewQaImport } from '../../src/app/actions/qaImport';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { DeleteQuestion } from '../../src/app/commands/questions';
import { Undo } from '../../src/app/commands/undo';
import type { ImportRow } from '../../src/domain/importExport';
import { dealQuestions } from '../../src/app/state';
import { previewImport } from '../../src/app/transfer';
import { QUESTIONS, emptyDeal, freshStore, make, operations, refusal } from './dealKit';
import { savedLargeDeal } from './savedDealFixture';
import { scaleQuestionText } from '../fixtures/qaScale';

const NEW_ROWS = 100;
const DELETED = 50;
const CHANGED = 1000;
const MATCHING = 1850;

/** The row a Q&A log carries for question `n`, worded as `largeDeal` imported it. */
const rowFor = (n: number, response = ''): ImportRow => ({
  n,
  text: scaleQuestionText(n - 1),
  askedBy: 'Counsel',
  received: '2026-11-01',
  workstream: 'Financing',
  priority: 'High' as const,
  response,
  respondedBy: '',
  responded: '',
  status: '' as const,
});

/** 2,000 rows: 1,850 for existing questions (1,000 with a new response), 50 for deleted ones, 100 new. */
const mixedRows = () => [
  ...Array.from({ length: MATCHING }, (_, index) => rowFor(index + 1, index < CHANGED ? 'Sent.' : '')),
  ...Array.from({ length: DELETED }, (_, index) => rowFor(QUESTIONS - DELETED + index + 1)),
  ...Array.from({ length: NEW_ROWS }, (_, index) => rowFor(QUESTIONS + index + 1)),
];

/** A deal of 2,000 questions whose last 50 are deleted, so the rows above restore them. */
async function dealWithDeleted() {
  const made = await savedLargeDeal();
  const { dealId } = made;
  const questions = dealQuestions(made.store.get(), dealId);
  const last = questions.filter((question) => question.n > QUESTIONS - DELETED);
  for (const question of last) {
    await made.store.dispatch(DeleteQuestion, { dealId, questionId: question.id }, { quiet: true });
  }
  return { ...made, dealId };
}

/** A question the import gave a response to. */
const imported = (question: Question) => question.response === 'Sent.';

const input = (dealId: string, rows = mixedRows()) => ({ dealId, rows });

describe('the Q&A import actions in the catalog', () => {
  it('are both in the catalog and apply asks first', () => {
    expect(CATALOG.find((entry) => entry.name === 'PreviewQaImport')).toBe(PreviewQaImport);
    expect(CATALOG.find((entry) => entry.name === 'ApplyQaImport')).toBe(ApplyQaImport);
    expect(PreviewQaImport).toMatchObject({ kind: 'action', confirms: false });
    expect(ApplyQaImport).toMatchObject({ kind: 'action', confirms: true });
  });
});

describe('the Q&A import actions on a deal of 2,000 questions', () => {
  it('previews what 2,000 rows would do and writes no operation', async () => {
    const { store, dealId } = await dealWithDeleted();
    const before = operations(store);
    const preview = await PreviewQaImport.run(store, input(dealId));
    expect(preview.ok && preview.value).toMatchObject({ created: NEW_ROWS, restored: DELETED });
    expect(preview.ok && preview.value.updated).toBe(CHANGED);
    expect(operations(store)).toBe(before);
  });

  it('reports every row in file order with the exact changes and proposed new numbers', async () => {
    const { store, dealId } = await dealWithDeleted();
    const rows = mixedRows();
    rows[0] = { ...rows[0], line: 11, workstream: 'Legal' };
    rows[1000] = { ...rows[1000], text: rows[1000].text.toUpperCase() };
    const preview = previewImport(store, dealId, rows);
    if (!preview.ok) throw chained(preview.error.message, preview.error);
    expect(preview.value.rows).toHaveLength(2000);
    expect(preview.value.rows[0]).toMatchObject({
      line: 11, outcome: 'updated', n: 1,
      changes: [
        { field: 'Workstream', from: 'Financing', to: 'Legal' },
        { field: 'Response', from: '', to: 'Sent.' },
      ],
    });
    expect(preview.value.rows[1000]).toMatchObject({
      outcome: 'unmatched-with-suggestion', n: 2001, suggestion: { n: 1001 },
    });
    expect(preview.value.rows[1001]).toMatchObject({ outcome: 'unchanged', n: 1002 });
    expect(preview.value.rows[1850]).toMatchObject({ outcome: 'restored', n: 1951 });
    expect(preview.value.rows[1999]).toMatchObject({ outcome: 'new', n: 2101 });
    expect(preview.value.changes).toHaveLength(1001);
  });

  it('pages hosted rows and field changes at 25 and applies the same outcomes', async () => {
    const { store, dealId } = await dealWithDeleted();
    const rows = mixedRows();
    rows[24] = { ...rows[24], workstream: 'Legal' };
    const peer = createCatalogSession(store);
    const preview = (list: string, page: number) => peer.dispatch({
      name: 'PreviewQaImport', input: { ...input(dealId, rows), list, page },
    });
    const result = (data: object) => ({ ok: true, value: { kind: 'action', data } });

    expect(await preview('rows', 40)).toMatchObject(result({ page: 40, pages: 80, total: 2000 }));
    expect(await preview('rows', 81)).toMatchObject(result({ page: 81, total: 2000, items: [] }));
    const first = await preview('changes', 1);
    const second = await preview('changes', 2);
    expect(first).toMatchObject(result({ total: 1001, items: expect.arrayContaining([
      { n: 25, field: 'Workstream', from: 'Financing', to: 'Legal' },
    ]) }));
    expect(second).toMatchObject(result({ total: 1001, items: expect.arrayContaining([
      { n: 25, field: 'Response', from: '', to: 'Sent.' },
    ]) }));
    const pending = await peer.dispatch({ name: 'ApplyQaImport', input: input(dealId, rows) });
    if (!pending.ok || pending.value.kind !== 'confirmation') throw new Error('Expected confirmation');
    const applied = await peer.confirm(pending.value.receipt, { kind: 'approve' });
    expect(applied).toMatchObject(result({ created: NEW_ROWS, updated: CHANGED, restored: DELETED }));
    expect(dealQuestions(store.get(), dealId)[24]).toMatchObject({ workstream: 'Legal', response: 'Sent.' });
    peer.dispose();
  });

  it('shows only the suggested row when two incoming rows share a display line', async () => {
    const { store, dealId } = await dealWithDeleted();
    const rows = mixedRows();
    rows[0] = { ...rows[0], line: 41, text: rows[0].text.toUpperCase() };
    rows[1] = { ...rows[1], line: 41, text: 'Does the waiver cover hedging obligations?' };
    const preview = previewImport(store, dealId, rows);
    if (!preview.ok) throw chained(preview.error.message, preview.error);
    expect(preview.value.suggestions).toHaveLength(1);
    expect(preview.value.rows[0]).toMatchObject({
      line: 41, outcome: 'unmatched-with-suggestion', suggestion: { n: 1 },
    });
    expect(preview.value.rows[1]).toMatchObject({ line: 41, outcome: 'new' });
    expect(preview.value.rows[1].suggestion).toBeUndefined();
  });

  it('includes the fields a restored question receives on the hosted changes page', async () => {
    const { store, dealId } = await dealWithDeleted();
    const rows = mixedRows();
    rows[MATCHING] = { ...rows[MATCHING], response: 'Restored response.' };
    const peer = createCatalogSession(store);
    const changes = await peer.dispatch({
      name: 'PreviewQaImport', input: { dealId, rows, list: 'changes', page: 41 },
    });
    expect(changes).toMatchObject({
      ok: true, value: { kind: 'action', data: { total: 1001, items: [
        { n: 1951, field: 'Response', from: '', to: 'Restored response.' },
      ] } },
    });
    peer.dispose();
  });

  it('applies with the preview\'s counts and an operation id that Undo takes back', async () => {
    const { store, dealId } = await dealWithDeleted();
    const preview = await PreviewQaImport.run(store, input(dealId));
    const applied = await ApplyQaImport.run(store, input(dealId));
    expectOk(applied);
    if (!applied.ok || !preview.ok) return;
    const { opId, undo, rows, ...counts } = applied.value;
    expect(counts).toEqual({
      created: preview.value.created, updated: preview.value.updated, restored: DELETED, skippedRows: [],
    });
    expect(rows).toHaveLength(QUESTIONS);
    expect(rows[0]).toMatchObject({
      line: 2, rowHandle: expect.any(String), outcome: 'updated', n: 1,
    });
    expect(undo).toEqual({ command: 'undo imports', handle: opId, count: NEW_ROWS + CHANGED + DELETED });
    expect(store.get().ops[opId!]).toBeDefined();
    expect(dealQuestions(store.get(), dealId)).toHaveLength(QUESTIONS + NEW_ROWS);
    expect(dealQuestions(store.get(), dealId).filter(imported)).toHaveLength(CHANGED);
    const undone = await store.dispatch(Undo, { opId: opId! });
    expectOk(undone);
    expect(dealQuestions(store.get(), dealId)).toHaveLength(QUESTIONS - DELETED);
    expect(dealQuestions(store.get(), dealId).filter(imported)).toHaveLength(0);
  });

  it('counts what each of two merges run at once wrote, not what was there before either', async () => {
    const { store, dealId } = await dealWithDeleted();
    const [first, second] = [rowFor(QUESTIONS + 1), rowFor(QUESTIONS + 2)];
    const applied = await Promise.all([
      ApplyQaImport.run(store, input(dealId, [first])),
      ApplyQaImport.run(store, input(dealId, [first, second])),
    ]);
    const created = applied.map((result) => (result.ok ? result.value.created : Number.NaN));
    expect(created[0] + created[1]).toBe(2);
    expect(dealQuestions(store.get(), dealId)).toHaveLength(QUESTIONS - DELETED + 2);
  });

  it('creates and updates nothing when the same merge is applied again', async () => {
    const { store, dealId } = await dealWithDeleted();
    expectOk(await ApplyQaImport.run(store, input(dealId)));
    const written = operations(store);
    const again = await ApplyQaImport.run(store, input(dealId));
    expect(operations(store)).toBe(written);
    expect(again.ok && again.value).toMatchObject({ created: 0, updated: 0, restored: 0, skippedRows: [] });
    expect(again.ok && again.value.opId).toBeUndefined();
  });

  it('reports every previously imported row as unchanged without recording another operation', async () => {
    const { store, dealId } = await dealWithDeleted();
    const rows = Array.from({ length: 1000 }, (_, index) => rowFor(QUESTIONS + index + 1));
    expectOk(await ApplyQaImport.run(store, { dealId, rows }));
    const before = operations(store);
    const preview = await PreviewQaImport.run(store, { dealId, rows, page: 40 });
    expect(preview).toMatchObject({
      ok: true, value: { total: 1000, items: Array.from({ length: 25 }, () =>
        expect.objectContaining({ outcome: 'unchanged' })) },
    });
    const result = await ApplyQaImport.run(store, { dealId, rows });
    expectOk(result);
    if (!result.ok) return;
    const { rows: outcomes, ...summary } = result.value;
    expect(summary).toEqual({ created: 0, updated: 0, restored: 0, opId: undefined, undo: undefined, skippedRows: [] });
    expect(outcomes.map(({ outcome }) => outcome)).toEqual(rows.map(() => 'unchanged'));
    expect(outcomes.at(-1)).toMatchObject({
      line: 1001, rowHandle: expect.any(String), outcome: 'unchanged', n: 3000, changes: [],
    });
    expect(operations(store)).toBe(before);
  });

  it('never adds a second copy when two applications of the same 1,000 rows run at once', async () => {
    const { store, dealId } = await dealWithDeleted();
    const rows = Array.from({ length: 1000 }, (_, index) => rowFor(QUESTIONS + index + 1));
    const request = { dealId, rows };
    const both = await Promise.all([ApplyQaImport.run(store, request), ApplyQaImport.run(store, request)]);
    expect(both.map((result) => result.ok ? result.value.created : -1).sort()).toEqual([0, 1000]);
    expect(dealQuestions(store.get(), dealId)).toHaveLength(QUESTIONS - DELETED + 1000);
  });

  it('refuses no rows with the command\'s text, and writes nothing', async () => {
    const { store, dealId } = await dealWithDeleted();
    const before = operations(store);
    const apply = await ApplyQaImport.run(store, input(dealId, []));
    expect(refusal(apply)).toMatchObject({ message: 'Nothing to import' });
    const preview = await PreviewQaImport.run(store, input(dealId, []));
    expect(refusal(preview)).toMatchObject({ message: 'Nothing to import' });
    expect(operations(store)).toBe(before);
  });

  it('refuses a deal that does not exist', async () => {
    const { store } = await dealWithDeleted();
    const rows = [rowFor(1)];
    expect(refusal(await PreviewQaImport.run(store, input('deal_missing', rows)))).toMatchObject({ kind: 'notFound' });
    expect(refusal(await ApplyQaImport.run(store, input('deal_missing', rows)))).toMatchObject({ kind: 'notFound' });
  });

  it('previews and applies on a fresh store that has not loaded the deal', async () => {
    const { store, dealId } = await dealWithDeleted();
    const fresh = await freshStore(store, dealId);
    const preview = await PreviewQaImport.run(fresh, input(dealId));
    expect(preview.ok && preview.value).toMatchObject({ created: NEW_ROWS, restored: DELETED });
    const applied = await ApplyQaImport.run(fresh, input(dealId));
    expect(applied.ok && applied.value).toMatchObject({ created: NEW_ROWS, restored: DELETED });
  });
});

it('keeps the preview’s spacing, match and unaccepted suggestion in the apply result', async () => {
  const made = make();
  const { store } = made;
  const dealId = await emptyDeal(made);
  const first = { ...rowFor(1, 'Terms agreed.'), askedBy: '' };
  const second = { ...rowFor(2), text: 'Has the lender signed?' };
  resultValue(await ApplyQaImport.run(store, { dealId, rows: [first, second] }));
  const rows = [{ ...first, response: 'Terms  agreed.' }, { ...second, text: 'Has the lender signed!' }];
  const preview = resultValue(await PreviewQaImport.run(store, { dealId, rows }));
  expect(preview.items).toMatchObject([
    { match: 'same-text-and-blank-sender', changes: [{ field: 'Response', spacing: true }] },
    { outcome: 'unmatched-with-suggestion', suggestion: { questionText: second.text } },
  ]);
  const applied = resultValue(await ApplyQaImport.run(store, { dealId, rows }));
  expect(applied.rows).toMatchObject(preview.items);
  expect(applied.rows[1]).toMatchObject({ n: 3, questionId: expect.any(String), rev: expect.any(Number) });
});

it('returns successive changes and the final revision for two rows that write the same question', async () => {
  const made = make();
  const { store } = made;
  const dealId = await emptyDeal(made);
  const original = rowFor(1, 'Original.');
  resultValue(await ApplyQaImport.run(store, { dealId, rows: [original] }));
  const [before] = dealQuestions(store.get(), dealId);
  const rows = [{ ...original, response: 'First edit.' }, { ...original, response: 'Second edit.' }];

  // Normal lookup takes each destination only once. Exercise repeated writes at the matching boundary.
  const match = vi.spyOn(qaMatch, 'matchQuestions').mockReturnValue(new Map([[0, before.id], [1, before.id]]));
  try {
    const applied = resultValue(await ApplyQaImport.run(store, { dealId, rows }));
    const after = store.get().questions[before.id];
    expect(after.response).toBe('Second edit.');
    expect(after.rev).toBeGreaterThan(before.rev);
    expect(applied.updated).toBe(1);
    expect(applied.rows).toMatchObject([
      {
        line: 2, questionId: before.id, rev: after.rev, outcome: 'updated',
        changes: [{ n: before.n, field: 'Response', from: 'Original.', to: 'First edit.' }],
      },
      {
        line: 3, questionId: before.id, rev: after.rev, outcome: 'updated',
        changes: [{ n: before.n, field: 'Response', from: 'First edit.', to: 'Second edit.' }],
      },
    ]);
  } finally {
    match.mockRestore();
  }
});
