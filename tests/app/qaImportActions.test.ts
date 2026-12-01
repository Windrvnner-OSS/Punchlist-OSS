// @vitest-environment node
// Previewing and applying a Q&A import are actions: the preview writes nothing, the apply reports what it did (#1627).
import { describe, expect, it } from 'vitest';
import { CATALOG } from '../../src/app/catalog';
import { ApplyQaImport, PreviewQaImport } from '../../src/app/actions/qaImport';
import { DeleteQuestion } from '../../src/app/commands/questions';
import { Undo } from '../../src/app/commands/undo';
import { Store } from '../../src/app/store';
import { dealQuestions } from '../../src/app/state';
import { QUESTIONS, largeDeal, make, refusal } from './dealKit';

const NEW_ROWS = 100;
const DELETED = 50;
const CHANGED = 1000;
const MATCHING = 1850;

/** The row a Q&A log carries for question `n`, worded as `largeDeal` imported it. */
const rowFor = (n: number, response = '') => ({
  n,
  text: `Question ${n}: does clause ${n} of the facility agreement bind the borrower?`,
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
  const made = make();
  const dealId = await largeDeal(made);
  const questions = dealQuestions(made.store.get(), dealId);
  const last = questions.filter((question) => question.n > QUESTIONS - DELETED);
  for (const question of last) {
    await made.store.dispatch(DeleteQuestion, { dealId, questionId: question.id }, { quiet: true });
  }
  return { ...made, dealId };
}

/** A question the import gave a response to. */
const imported = (question: { response: string }) => question.response === 'Sent.';

const input = (dealId: string, rows = mixedRows()) => ({ dealId, mode: 'merge' as const, rows });

describe('the Q&A import actions in the catalog', () => {
  it('are both in the catalog and neither asks first', () => {
    expect(CATALOG.find((entry) => entry.name === 'PreviewQaImport')).toBe(PreviewQaImport);
    expect(CATALOG.find((entry) => entry.name === 'ApplyQaImport')).toBe(ApplyQaImport);
    expect(PreviewQaImport).toMatchObject({ kind: 'action', confirms: false });
    expect(ApplyQaImport).toMatchObject({ kind: 'action', confirms: false });
  });
});

describe('the Q&A import actions on a deal of 2,000 questions', { timeout: 120_000 }, () => {
  it('previews what 2,000 rows would do and writes no operation', async () => {
    const { store, dealId } = await dealWithDeleted();
    const before = Object.keys(store.get().ops).length;
    const preview = await PreviewQaImport.run(store, input(dealId));
    expect(preview.ok && preview.value).toMatchObject({ created: NEW_ROWS, restored: DELETED });
    expect(preview.ok && preview.value.updated).toBe(CHANGED);
    expect(Object.keys(store.get().ops).length).toBe(before);
  });

  it('applies with the preview\'s counts and an operation id that Undo takes back', async () => {
    const { store, dealId } = await dealWithDeleted();
    const preview = await PreviewQaImport.run(store, input(dealId));
    const applied = await ApplyQaImport.run(store, input(dealId));
    expect(applied.ok).toBe(true);
    if (!applied.ok || !preview.ok) return;
    const { opId, ...counts } = applied.value;
    expect(counts).toEqual({ created: preview.value.created, updated: preview.value.updated, restored: DELETED });
    expect(store.get().ops[opId!]).toBeDefined();
    expect(dealQuestions(store.get(), dealId)).toHaveLength(QUESTIONS + NEW_ROWS);
    expect(dealQuestions(store.get(), dealId).filter(imported)).toHaveLength(CHANGED);
    const undone = await store.dispatch(Undo, { opId: opId! });
    expect(undone.ok).toBe(true);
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
    expect((await ApplyQaImport.run(store, input(dealId))).ok).toBe(true);
    const operations = Object.keys(store.get().ops).length;
    const again = await ApplyQaImport.run(store, input(dealId));
    expect(Object.keys(store.get().ops).length).toBe(operations);
    expect(again.ok && again.value).toEqual({ created: 0, updated: 0, restored: 0 });
    expect(again.ok && again.value.opId).toBeUndefined();
  });

  it('adds the rows again when the same append is applied again', async () => {
    const { store, dealId } = await dealWithDeleted();
    const rows = [rowFor(QUESTIONS + 1)];
    const append = { dealId, mode: 'append' as const, rows };
    expect((await ApplyQaImport.run(store, append)).ok).toBe(true);
    const again = await ApplyQaImport.run(store, append);
    expect(again.ok && again.value).toMatchObject({ created: 1, updated: 0, restored: 0 });
    expect(dealQuestions(store.get(), dealId)).toHaveLength(QUESTIONS - DELETED + 2);
  });

  it('refuses no rows with the command\'s text, and writes nothing', async () => {
    const { store, dealId } = await dealWithDeleted();
    const before = Object.keys(store.get().ops).length;
    const apply = await ApplyQaImport.run(store, input(dealId, []));
    expect(refusal(apply)).toMatchObject({ message: 'Nothing to import' });
    const preview = await PreviewQaImport.run(store, input(dealId, []));
    expect(refusal(preview)).toMatchObject({ message: 'Nothing to import' });
    expect(Object.keys(store.get().ops).length).toBe(before);
  });

  it('refuses a deal that does not exist', async () => {
    const { store } = await dealWithDeleted();
    const rows = [rowFor(1)];
    expect(refusal(await PreviewQaImport.run(store, input('deal_missing', rows)))).toMatchObject({ kind: 'notFound' });
    expect(refusal(await ApplyQaImport.run(store, input('deal_missing', rows)))).toMatchObject({ kind: 'notFound' });
  });

  it('previews and applies on a fresh store that has not loaded the deal', async () => {
    const { store, dealId } = await dealWithDeleted();
    const fresh = new Store(store.services);
    await fresh.boot();
    expect(fresh.get().dealLoad[dealId]).not.toBe('loaded');
    const preview = await PreviewQaImport.run(fresh, input(dealId));
    expect(preview.ok && preview.value).toMatchObject({ created: NEW_ROWS, restored: DELETED });
    const applied = await ApplyQaImport.run(fresh, input(dealId));
    expect(applied.ok && applied.value).toMatchObject({ created: NEW_ROWS, restored: DELETED });
  });
});
