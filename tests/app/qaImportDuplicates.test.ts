// @vitest-environment node
// "Append as New" raises a row that is a real duplicate of an existing question instead of adding it (#1676).
import { describe, expect, it } from 'vitest';
import { ImportQuestions, lastImport } from '../../src/app/commands/importQuestions';
import { dealQuestions } from '../../src/app/state';
import { previewImport } from '../../src/app/transfer';
import { existingDuplicates, type AcceptedMatch } from '../../src/domain/qaMatch';
import { QUESTIONS, largeDeal, make } from './dealKit';

const DUPLICATES = 50;
const NEW = 20;

/** The row for question `n` as `largeDeal` imported it, or any other asker and number. */
const rowFor = (n: number, askedBy = 'Counsel', as = n) => ({
  n,
  text: `Question ${as}: does clause ${as} of the facility agreement bind the borrower?`,
  askedBy,
  received: '2026-11-01',
  workstream: 'Financing',
  priority: 'High' as const,
  response: '',
  respondedBy: '',
  responded: '',
  status: '' as const,
});

/** 50 rows equal to existing questions, then 20 new ones. */
const mixed = () => [
  ...Array.from({ length: DUPLICATES }, (_, index) => rowFor(index + 1)),
  ...Array.from({ length: NEW }, (_, index) => rowFor(QUESTIONS + index + 1)),
];

const append = (dealId: string, rows: ReturnType<typeof mixed>, accepted: AcceptedMatch[] = []) => (
  { dealId, mode: 'append' as const, rows, accepted, answerResponded: false }
);

/** The preview's duplicates are accepted as the window does it: one entry for the row's line and text. */
const acceptedFor = (rows: ReturnType<typeof mixed>, lines: number[], questionId: string) => lines.map((line) => (
  { line, text: rows[line - 2].text, questionId }
));

/** The id of the first question of a deal, which the window sends back as the duplicate's question. */
const firstQuestion = (made: ReturnType<typeof make>, dealId: string) => dealQuestions(made.store.get(), dealId)[0].id;

describe('existingDuplicates', () => {
  const live = [
    { id: 'q1', n: 1, text: 'Who signs?', askedBy: 'Counsel' },
    { id: 'q2', n: 2, text: 'Who pays?', askedBy: '' },
  ];
  const row = (n: number | null, text: string, askedBy: string) => ({ n, text, askedBy });

  it('finds a question with the same text and sender, whatever its number', () => {
    const found = existingDuplicates([row(9, 'Who signs?', 'Counsel'), row(null, 'Who signs?', ' Counsel ')], live);
    expect([...found]).toEqual([[0, 'q1'], [1, 'q1']]);
  });

  it('lists every row that repeats a question, not only the first', () => {
    const found = existingDuplicates([row(1, 'Who signs?', 'Counsel'), row(1, 'Who signs?', 'Counsel')], live);
    expect(found.size).toBe(2);
  });

  it('does not match another sender, a blank row against a named question, or a named row against a blank one', () => {
    const rows = [row(1, 'Who signs?', 'Lender'), row(1, 'Who signs?', ''), row(2, 'Who pays?', 'Counsel')];
    expect(existingDuplicates(rows, live).size).toBe(0);
  });

  it('matches a blank sender with a blank one', () => {
    expect(existingDuplicates([row(5, 'Who pays?', '')], live).get(0)).toBe('q2');
  });
});

describe('an Append as New import of 2,000 questions plus duplicates', () => {
  it('lists the duplicates in the preview and counts only the rows it would add', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const preview = previewImport(made.store, dealId, 'append', mixed());
    if (!preview.ok) throw new Error(preview.error.message);
    expect(preview.value.created).toBe(NEW);
    expect(preview.value.duplicates).toHaveLength(DUPLICATES);
    const first = { line: 2, n: 1, questionText: expect.stringContaining('Question 1:') };
    expect(preview.value.duplicates[0]).toMatchObject(first);
  });

  it('adds the new rows only, and says how many it left out', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const done = await made.store.dispatch(ImportQuestions, append(dealId, mixed()));
    expect(done.ok).toBe(true);
    expect(dealQuestions(made.store.get(), dealId)).toHaveLength(QUESTIONS + NEW);
    expect(made.store.get().ui.toasts.at(-1)?.text).toContain(`${DUPLICATES} left out`);
  });

  it('adds a duplicate the person accepts', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const rows = mixed();
    const accepted = acceptedFor(rows, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11], firstQuestion(made, dealId));
    await made.store.dispatch(ImportQuestions, append(dealId, rows, accepted));
    expect(dealQuestions(made.store.get(), dealId)).toHaveLength(QUESTIONS + NEW + 10);
  });

  it('does not add a duplicate whose accepted wording is not the row\'s', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const other = [{ line: 2, text: 'other wording', questionId: firstQuestion(made, dealId) }];
    await made.store.dispatch(ImportQuestions, append(dealId, mixed(), other));
    expect(dealQuestions(made.store.get(), dealId)).toHaveLength(QUESTIONS + NEW);
  });

  it('leaves both copies of a repeated row out when one question already has it', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const rows = [rowFor(1), rowFor(1)];
    const preview = previewImport(made.store, dealId, 'append', rows);
    if (!preview.ok) throw new Error(preview.error.message);
    expect(preview.value).toMatchObject({ created: 0 });
    expect(preview.value.duplicates).toHaveLength(2);
  });

  it('adds a row from another sender, and a row with the same words under another number is a duplicate', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const rows = [rowFor(1, 'Lender'), rowFor(QUESTIONS + 1, 'Counsel', 1)];
    const preview = previewImport(made.store, dealId, 'append', rows);
    if (!preview.ok) throw new Error(preview.error.message);
    expect(preview.value.created).toBe(1);
    expect(preview.value.duplicates.map((d) => d.line)).toEqual([3]);
  });

  it('is an unchanged import that says so when every row is a duplicate', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const rows = mixed().slice(0, DUPLICATES);
    const done = await made.store.dispatch(ImportQuestions, append(dealId, rows));
    expect(done.ok && done.value.unchanged).toBe(true);
    expect(made.store.get().ui.toasts.at(-1)?.text).toContain(`${DUPLICATES} left out`);
    expect(dealQuestions(made.store.get(), dealId)).toHaveLength(QUESTIONS);
  });

  it('shows no duplicates in a merge, which matches those rows to their questions', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const preview = previewImport(made.store, dealId, 'merge', mixed());
    if (!preview.ok) throw new Error(preview.error.message);
    expect(preview.value.duplicates).toEqual([]);
  });

  it('leaves "Undo last import" on the earlier import when a later append is all duplicates', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const first = await made.store.dispatch(ImportQuestions, append(dealId, [rowFor(QUESTIONS + 1)]));
    expect(first.ok).toBe(true);
    const before = lastImport(made.store.get(), dealId)?.id;
    const again = await made.store.dispatch(ImportQuestions, append(dealId, mixed().slice(0, DUPLICATES)));
    expect(again.ok && again.value.unchanged).toBe(true);
    expect(before).toBeDefined();
    expect(lastImport(made.store.get(), dealId)?.id).toBe(before);
  });

  it('changes nothing in a merge for an accepted entry left over from an append', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const rows = mixed();
    const leftover = acceptedFor(rows, [2, 3], firstQuestion(made, dealId));
    const plain = previewImport(made.store, dealId, 'merge', rows, false, []);
    const withLeftover = previewImport(made.store, dealId, 'merge', rows, false, leftover);
    if (!plain.ok || !withLeftover.ok) throw new Error('preview refused');
    expect(withLeftover.value).toEqual(plain.value);
  });
});
