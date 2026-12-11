import { processDeadlines } from '../setup/processDeadlines';
// Import matching works like an XLOOKUP on the question as written: a row is the question with the same number and
// exact text, failing that the one with the exact text alone; a row that matches neither is a new question. A deleted
// question a row matches is brought back, not copied. Nothing is matched by similar words.
import { expectOk } from '../expectOk';
import { resultValue } from '../../src/domain/result';
import { chained } from '../../src/domain/errors';
import { describe, it, expect, vi } from 'vitest';
import type { Store } from '../../src/app/store';
import { CreateQuestion, DeleteQuestion, EditQuestionField, RestoreQuestion } from '../../src/app/commands/questions';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { dealQuestions } from '../../src/app/state';
import { previewImport } from '../../src/app/transfer';
import { make, deal, rowsFrom } from './importKit';

vi.setConfig(processDeadlines('testTimeout'));

const lines = (store: Store, dealId: string) =>
  dealQuestions(store.get(), dealId).map((q) => `${q.n}: ${q.text} | ${q.response}`);
const importCsv = (store: Store, dealId: string, csv: string) =>
  store.dispatch(ImportQuestions, { dealId, rows: rowsFrom(csv) });

describe('a merge matches each row to its question exactly', () => {
  it('by number and exact text first, so a list numbered its own way still finds each question', async () => {
    const { store } = make(); const dealId = await deal(store);
    const texts = ['What is the DSCR?', 'Who is the EPC contractor?', 'Is the O&M contract signed?'];
    for (const text of texts) await store.dispatch(CreateQuestion, { dealId, text });
    const ids = dealQuestions(store.get(), dealId).map((q) => q.id);
    const csv = 'No.,Question,Response\n7,Who is the EPC contractor?,Fabrikam\n8,What is the DSCR?,1.20x\n'
      + '9,Is the O&M contract signed?,Yes\n';
    expectOk(await importCsv(store, dealId, csv));
    expect(lines(store, dealId)).toEqual([
      '1: What is the DSCR? | 1.20x', '2: Who is the EPC contractor? | Fabrikam',
      '3: Is the O&M contract signed? | Yes',
    ]);
    expect(dealQuestions(store.get(), dealId).map((q) => q.id)).toEqual(ids);
  });
  it('of two questions with the same text, the one with the row\'s number', async () => {
    const { store } = make(); const dealId = await deal(store);
    await store.dispatch(CreateQuestion, { dealId, text: 'Same words' });
    await store.dispatch(CreateQuestion, { dealId, text: 'Same words' });
    expectOk(await importCsv(store, dealId, 'No.,Question,Response\n2,Same words,To two\n'));
    expect(lines(store, dealId)).toEqual(['1: Same words | ', '2: Same words | To two']);
  });
  it('never by the number alone: the same number with other words is a question of its own', async () => {
    const { store } = make(); const dealId = await deal(store);
    await store.dispatch(CreateQuestion, { dealId, text: 'What is the DSCR for the base case?' });
    const csv = 'No.,Question,Response\n1,What is the DSCR in the base case?,1.20x\n';
    expectOk(await importCsv(store, dealId, csv));
    expect(lines(store, dealId)).toEqual([
      '1: What is the DSCR for the base case? | ', '2: What is the DSCR in the base case? | 1.20x',
    ]);
  });
  it('never by similar words: a changed letter, space or case is another question', async () => {
    const { store } = make(); const dealId = await deal(store);
    await store.dispatch(CreateQuestion, { dealId, text: 'Is the O&M contract signed?' });
    const csv = 'No.,Question,Response\n1,ls the O&M contract signed?,a\n2,Is the O&M  contract signed?,b\n'
      + '3,is the O&M contract signed?,c\n';
    expectOk(await importCsv(store, dealId, csv));
    expect(lines(store, dealId)).toEqual([
      '1: Is the O&M contract signed? | ', '2: ls the O&M contract signed? | a',
      '3: Is the O&M  contract signed? | b', '4: is the O&M contract signed? | c',
    ]);
  });
  it('by exact text when the number differs, whichever party submitted it', async () => {
    const { store } = make(); const dealId = await deal(store);
    await store.dispatch(CreateQuestion, { dealId, text: 'Who is the EPC contractor?' });
    const csv = 'No.,Question,Response\n40,Who is the EPC contractor?,Fabrikam\n';
    expectOk(await importCsv(store, dealId, csv));
    expect(lines(store, dealId)).toEqual(['1: Who is the EPC contractor? | Fabrikam']);
  });
  it('takes each question once: a second row of the same text is a new question', async () => {
    const { store } = make(); const dealId = await deal(store);
    await store.dispatch(CreateQuestion, { dealId, text: 'Same words' });
    const csv = 'No.,Question,Response\n5,Same words,first\n6,Same words,second\n';
    expectOk(await importCsv(store, dealId, csv));
    expect(lines(store, dealId)).toEqual(['1: Same words | first', '2: Same words | second']);
  });
});

describe('a merge matches the sender too', () => {
  const csv = (who: string) => `No.,Question,Submitted by,Response\n1,Same words,${who},Reply\n`;
  it('the same question from another sender is a question of its own', async () => {
    const { store } = make(); const dealId = await deal(store);
    await importCsv(store, dealId, csv('Lender A'));
    expectOk(await importCsv(store, dealId, csv('Lender B')));
    const bySender = dealQuestions(store.get(), dealId).map((q) => `${q.askedBy}|${q.response}`);
    expect(bySender).toEqual(['Lender A|Reply', 'Lender B|Reply']);
  });
  it('the same sender matches across capitals and accents', async () => {
    const { store } = make(); const dealId = await deal(store);
    await importCsv(store, dealId, 'No.,Question,Submitted by\n1,Same words,Lender A\n');
    await importCsv(store, dealId, csv('Lender A'));
    expect(dealQuestions(store.get(), dealId)).toHaveLength(1);
    await importCsv(store, dealId, csv('lénder a'));
    expect(dealQuestions(store.get(), dealId)).toHaveLength(1);
    await importCsv(store, dealId, csv('\u0301'));
    expect(dealQuestions(store.get(), dealId)).toHaveLength(2);
  });
  it('a row naming no sender matches any sender; the same sender is taken first', async () => {
    const { store } = make(); const dealId = await deal(store);
    await importCsv(store, dealId, 'No.,Question,Submitted by\n1,Same words,Lender A\n');
    await importCsv(store, dealId, 'No.,Question,Response\n1,Same words,Reply\n');
    expect(dealQuestions(store.get(), dealId).map((q) => q.response)).toEqual(['Reply']);
  });
});

it('matches 150 sender spelling variants in a 2,000-question merge', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const heading = 'No.,Question,Submitted by,Response\n';
  const original = Array.from({ length: 2000 }, (_, index) =>
    `${index + 1},Confirm the terms for entity ${index + 1}.,Muller ${index + 1},`);
  const variants = original.slice(0, 150).map((line) => line.replace('Muller', 'MÜLLER') + 'Confirmed');
  await importCsv(store, dealId, heading + original.join('\n'));
  const before = dealQuestions(store.get(), dealId).map((row) => row.id);
  await importCsv(store, dealId, heading + variants.join('\n'));
  const after = dealQuestions(store.get(), dealId);
  expect(after.map((row) => row.id)).toEqual(before);
  expect(after.filter((row) => row.response === 'Confirmed')).toHaveLength(150);
});

describe('a row that matches a deleted question', () => {
  it('brings it back with the file\'s values, says so in the preview, and Undo deletes it again', async () => {
    const { store } = make(); const dealId = await deal(store);
    await store.dispatch(CreateQuestion, { dealId, text: 'What is the DSCR?' });
    await store.dispatch(CreateQuestion, { dealId, text: 'Who is the EPC contractor?' });
    const gone = dealQuestions(store.get(), dealId)[1];
    await store.dispatch(EditQuestionField, { dealId, questionId: gone.id, field: 'workstream', value: 'Technical' });
    await store.dispatch(DeleteQuestion, { dealId, questionId: gone.id });
    const rows = rowsFrom('No.,Question,Response\n7,Who is the EPC contractor?,Fabrikam\n');
    expect(previewImport(store, dealId, rows)).toEqual({
      ok: true, value: {
        created: 0, updated: 0, restored: 1, waiting: 0, changes: [], suggestions: [],
        cellChanges: [{ n: 2, field: 'Other log cells', from: '', to: 'number: 7' }],
        rows: [{
          line: 2, outcome: 'restored', n: 2, importedCells: { number: '7' },
          changes: [
            { n: 2, field: 'Response', from: '', to: 'Fabrikam' },
            { n: 2, field: 'Other log cells', from: '', to: 'number: 7' },
          ],
        }],
      },
    });
    const r = await store.dispatch(ImportQuestions, { dealId, rows });
    if (!r.ok) throw chained(r.error.message, r.error);
    expect(store.get().ui.toasts.at(-1)?.text).toBe('Imported · 0 new · 0 updated · 1 restored');
    expect(store.get().questions[gone.id]).toMatchObject({
      n: 2,
      text: 'Who is the EPC contractor?',
      response: 'Fabrikam',
      workstream: 'Technical',
    });
    expect(store.get().tombstones[gone.id]).toBeUndefined(); expect(dealQuestions(store.get(), dealId).length).toBe(2);
    await store.undo(r.value.opId);
    expect(store.get().questions[gone.id]).toBeUndefined();
    expect(store.get().tombstones[gone.id]).toMatchObject({ kind: 'question' });
    // and can still be restored from Deleted
    expectOk(await store.dispatch(RestoreQuestion, { dealId, questionId: gone.id }));
    expect(store.get().questions[gone.id]).toMatchObject({ response: '', workstream: 'Technical' });
  });
  it('keeps its own number: an import before it gave that number to no other question', async () => {
    const { store } = make(); const dealId = await deal(store);
    await store.dispatch(CreateQuestion, { dealId, text: 'Old question one' });
    const gone = dealQuestions(store.get(), dealId)[0];
    await store.dispatch(DeleteQuestion, { dealId, questionId: gone.id });
    await importCsv(store, dealId, 'No.,Question\n1,A different question\n');
    expectOk(await importCsv(store, dealId, 'No.,Question\n1,Old question one\n'));
    expect(lines(store, dealId)).toEqual(['1: Old question one | ', '2: A different question | ']);
    expect(store.get().questions[gone.id]?.n).toBe(1);
  });
  it('is not brought back by a row with different wording', async () => {
    const { store } = make(); const dealId = await deal(store);
    await store.dispatch(CreateQuestion, { dealId, text: 'Kept deleted' });
    const gone = dealQuestions(store.get(), dealId)[0];
    await store.dispatch(DeleteQuestion, { dealId, questionId: gone.id });
    await importCsv(store, dealId, 'No.,Question\n1,A different question\n');
    expect(store.get().tombstones[gone.id]).toBeTruthy();
    expect(lines(store, dealId)).toEqual(['2: A different question | ']);
  });
});

// Deals run to 2,000 questions. Importing the log of a deal that size, half of it changed, is quick.

describe('a row that matches nothing exactly', () => {
  const setup = async () => {
    const { store } = make(); const dealId = await deal(store);
    await store.dispatch(CreateQuestion, { dealId, text: 'Who is the EPC contractor?' });
    const rows = rowsFrom('No.,Question,Response\n9,who is the EPC  Contractor,Fabrikam\n');
    return { store, dealId, rows, id: dealQuestions(store.get(), dealId)[0].id };
  };
  it('is suggested the question it could be, and is added as a new question unless the person accepts', async () => {
    const { store, dealId, rows, id } = await setup();
    const preview = previewImport(store, dealId, rows);
    expect(preview.ok && preview.value.suggestions).toEqual([{
      line: 2, text: 'who is the EPC  Contractor', questionId: id, n: 1,
      questionText: 'Who is the EPC contractor?', rowHandle: expect.any(String),
    }]);
    expect(preview.ok && preview.value.created).toBe(1);
    expectOk(await store.dispatch(ImportQuestions, { dealId, rows }));
    expect(dealQuestions(store.get(), dealId)).toHaveLength(2);
  });
  it('slots in as the suggested question once accepted, and the suggestion is gone', async () => {
    const { store, dealId, rows } = await setup();
    const [{ rowHandle, questionId }] = resultValue(previewImport(store, dealId, rows)).suggestions;
    const accepted = [{ rowHandle, questionId }];
    const preview = previewImport(store, dealId, rows, false, accepted);
    expect(preview.ok && [preview.value.suggestions, preview.value.created, preview.value.updated]).toEqual([[], 0, 1]);
    expectOk(await store.dispatch(ImportQuestions, { dealId, rows, accepted }));
    const texts = dealQuestions(store.get(), dealId).map((q) => `${q.text}|${q.response}`);
    expect(texts).toEqual(['who is the EPC  Contractor|Fabrikam']);
  });
  it('refuses to apply an accepted choice made for other wording', async () => {
    const { store, dealId, rows } = await setup();
    const [{ rowHandle, questionId }] = resultValue(previewImport(store, dealId, rows)).suggestions;
    const before = store.get();
    const changed = [{ ...rows[0], text: 'WHO is the EPC contractor' }];
    const accepted = [{ rowHandle, questionId }];
    await expect(store.dispatch(ImportQuestions, { dealId, rows: changed, accepted })).resolves.toMatchObject({
      ok: false, error: { message: expect.stringContaining('accepted match') },
    });
    expect(store.get().questions).toEqual(before.questions);
    expect(store.get().ops).toEqual(before.ops);
  });
  it('is not suggested another sender\'s question, nor anything by number or other words', async () => {
    const { store, dealId } = await setup();
    const questionId = dealQuestions(store.get(), dealId)[0].id;
    await store.dispatch(EditQuestionField, { dealId, questionId, field: 'askedBy', value: 'Lender A' });
    const other = rowsFrom(
      'No.,Question,Submitted by\n1,who is the epc contractor,Lender B\n'
        + '1,Who is the contractor for the EPC?,Lender A\n',
    );
    const preview = previewImport(store, dealId, other);
    expect(preview.ok && preview.value.suggestions).toEqual([]);
  });
});

describe('a merge keeps the sender, responder and workstream cells as the file gives them', () => {
  const csv = 'No.,Question,Response,Submitted by,Responded by,Workstream\n'
    + '1,Who is the lender?, Yes ," Legal Counsel ","  Seller ", Tax diligence \n';
  it('stores each name and the workstream with its spaces, and a second import matches the question', async () => {
    const { store } = make(); const dealId = await deal(store);
    expectOk(await importCsv(store, dealId, csv));
    const [first] = dealQuestions(store.get(), dealId);
    expect(first).toMatchObject({
      askedBy: ' Legal Counsel ', respondedBy: '  Seller ', workstream: ' Tax diligence ',
    });
    expectOk(await importCsv(store, dealId, csv));
    const after = dealQuestions(store.get(), dealId);
    expect(after.map((q) => q.id)).toEqual([first!.id]);
  });
});

it('keeps equivalent names out of the merge preview and writes a real edit exactly', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const header = 'No.,Question,Submitted by,Responded by,Workstream\n';
  expectOk(await importCsv(store, dealId, header + '1,What is due?,Müller,Spónsor,Légal\n'));
  const rows = rowsFrom(header + '1,What is due?,MULLER,SPONSOR,LEGAL\n');
  const preview = previewImport(store, dealId, rows);
  expect(preview.ok && preview.value.changes).toEqual([]);
  expectOk(await store.dispatch(ImportQuestions, { dealId, rows }));
  expect(dealQuestions(store.get(), dealId)[0]).toMatchObject({
    askedBy: 'Müller', respondedBy: 'Spónsor', workstream: 'Légal',
  });
  expectOk(await importCsv(store, dealId, header + '1,What is due?,Muller, Sponsor. , Tax \n'));
  expect(dealQuestions(store.get(), dealId)[0]).toMatchObject({
    askedBy: 'Müller', respondedBy: ' Sponsor. ', workstream: ' Tax ',
  });
});

it.each([
  ['Müller Capital', 'MULLER CAPITAL', ['Müller Capital']],
  ['ヒカリ Capital', 'ひかり Capital', ['ヒカリ Capital', 'ひかり Capital']],
])('matches imported senders by the settled name rule (%j vs %j)', async (first, second, expected) => {
  const { store } = make();
  const dealId = await deal(store);
  const header = 'No.,Question,Submitted by\n';
  await importCsv(store, dealId, header + `1,What is due?,${first}\n`);
  await importCsv(store, dealId, header + `1,What is due?,${second}\n`);
  expect(dealQuestions(store.get(), dealId).map((row) => row.askedBy)).toEqual(expected);
});
