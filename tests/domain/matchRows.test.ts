// @vitest-environment node
// Which row of the deal's log stands for each question: the row with the same sender and exact text; of two such rows,
// the one with the question's number, whatever order the questions come in.
import { fieldReads } from '../adapters/fieldReads';
import { describe, it, expect } from 'vitest';
import { matchRows } from '../../src/domain/logWrite';
import type { Question } from '../../src/domain/model';
import type { Mapping } from '../../src/domain/importExport';
import { scaleQuestionSender, scaleQuestionText } from '../fixtures/qaScale';

const mapping = { n: 0, text: 1, askedBy: null, received: null, workstream: null, priority: null, response: null, respondedBy: null, responded: null, status: null } as Mapping;
const q = (id: string, n: number, text: string, askedBy = '') => ({ id, n, text, askedBy }) as Question;

describe('matchRows', () => {
  it('gives a question the row of the same words with its own number, even when another question of those words comes first', () => {
    const rows = [['7', 'Same words'], ['3', 'Same words']];
    expect(matchRows({ rows }, mapping, [q('a', 3, 'Same words'), q('b', 7, 'Same words')])).toEqual(new Map([['a', 1], ['b', 0]]));
  });
  it('a question with no row of its own number takes what is left of its words', () => {
    const rows = [['7', 'Same words'], ['3', 'Same words']];
    expect(matchRows({ rows }, mapping, [q('a', 1, 'Same words'), q('b', 7, 'Same words')])).toEqual(new Map([['b', 0], ['a', 1]]));
  });
  it('never by number alone, nor by similar words: another wording is no row of the question', () => {
    const rows = [['4', 'What is the DSCR in the base case?'], ['5', 'who is the EPC contractor?']];
    const asked = [q('a', 4, 'What is the DSCR for the base case?'), q('b', 5, 'Who is the EPC contractor?')];
    expect(matchRows({ rows }, mapping, asked)).toEqual(new Map());
  });
  it('of two rows that read the same, a question takes its own party\'s, so a log sorted by party never gets one party\'s response in another\'s row', () => {
    const rows = [['1', 'Provide the model.', 'Lender B'], ['2', 'Provide the model.', ' Lender A ']];
    const withParty = { ...mapping, askedBy: 2 } as Mapping;
    expect(matchRows({ rows }, withParty, [q('a', 4, 'Provide the model.', 'Lender A'), q('b', 9, 'Provide the model.', 'Lender B')])).toEqual(new Map([['a', 1], ['b', 0]]));
  });
  it('takes a row of the question\'s own party before a row naming no one, and never another party\'s row', () => {
    const rows = [['10', 'Provide the model.', ''], ['11', 'Provide the model.', 'Lender A']];
    const withParty = { ...mapping, askedBy: 2 } as Mapping;
    expect(matchRows({ rows }, withParty, [q('a', 1, 'Provide the model.', 'Lender A'), q('b', 2, 'Provide the model.', 'Lender B')])).toEqual(new Map([['a', 1], ['b', 0]]));
    expect(matchRows({ rows: [rows[1]] }, withParty, [q('b', 2, 'Provide the model.', 'Lender B')])).toEqual(new Map());
  });
  it('matches 3,000 rows to questions with the same wording and the sender the log spells its own way', () => {
    const withParty = { ...mapping, askedBy: 2 } as Mapping;
    const rows = Array.from({ length: 3000 }, (_, k) => [String(k + 5001), 'Provide the model.', k % 2 ? 'Lender A, LLC' : '']);
    const qs = Array.from({ length: 3000 }, (_, k) => q(`q${k}`, k + 1, 'Provide the model.', 'Lender A'));
    const questionsRead = fieldReads(qs, 'id', 'text', 'askedBy');
    const matched = matchRows({ rows }, withParty, qs);
    expect(matched.size).toBe(1500); // The rows naming no one. "Lender A, LLC" is another name.
    expect(questionsRead()).toBeLessThanOrEqual(68_999);
  });
});

describe('a question as its log file holds it', () => {
  it('is the row whose text has a line break as "\\n" and no control character: how the file stores it', () => {
    const rows = [['1', 'Provide the model.\nAnd the lock-up level?']];
    const multiline = [q('a', 1, 'Provide the model.\r\nAnd the lock-up level?')];
    expect(matchRows({ rows }, mapping, multiline)).toEqual(new Map([['a', 0]]));
    const withControl = [q('a', 1, 'Provide Q3\u0000forecast')];
    expect(matchRows({ rows: [['1', 'Provide Q3forecast']] }, mapping, withControl)).toEqual(new Map([['a', 0]]));
    expect(matchRows({ rows: [['1', 'Provide Q3 forecast']] }, mapping, withControl)).toEqual(new Map([['a', 0]]));
  });
});

describe('a party corrected in the app', () => {
  it('keeps the question\'s row, which still names what the app last wrote there, so the log gets no second row', () => {
    const withParty = { ...mapping, askedBy: 2 } as Mapping;
    const rows = [['1', 'Provide the model.', 'Lendr A']];
    const fixed = q('a', 1, 'Provide the model.', 'Lender A');
    expect(matchRows({ rows }, withParty, [fixed], new Map([['a', { askedBy: 'Lendr A' }]]))).toEqual(new Map([['a', 0]]));
    // and a row naming another party that the app never wrote for it is still not its row
    expect(matchRows({ rows: [['1', 'Provide the model.', 'Lender B']] }, withParty, [fixed], new Map([['a', { askedBy: 'Lendr A' }]]))).toEqual(new Map());
  });
});

describe('a party corrected in the app, beside a question still under the old name', () => {
  it('leaves the other question its own row, so no two responses are swapped', () => {
    const withParty = { ...mapping, askedBy: 2 } as Mapping;
    const rows = [['10', 'Provide the model.', 'Lendr A'], ['11', 'Provide the model.', 'Lendr A']];
    const sent = new Map([['a', { askedBy: 'Lendr A' }], ['b', { askedBy: 'Lendr A' }]]);
    expect(matchRows({ rows }, withParty, [q('a', 1, 'Provide the model.', 'Lender A'), q('b', 2, 'Provide the model.', 'Lendr A')], sent)).toEqual(new Map([['b', 0], ['a', 1]]));
  });
});

describe('the same lookup as the import (#1080)', () => {
  it('keeps each question\'s own row in a log numbered its own way ("7.", "3."): no two responses swap', () => {
    const rows = [['7.', 'Same words'], ['3.', 'Same words']];
    const asked = [q('a', 3, 'Same words'), q('b', 7, 'Same words')];
    expect(matchRows({ rows }, mapping, asked)).toEqual(new Map([['b', 0], ['a', 1]]));
  });
  it('gives a question its sender\'s row before a row naming no one under its number', () => {
    const withParty = { ...mapping, askedBy: 2 } as Mapping;
    const rows = [['9', 'X', 'Lender A'], ['5', 'X', '']];
    expect(matchRows({ rows }, withParty, [q('q5', 5, 'X', 'Lender A')])).toEqual(new Map([['q5', 0]]));
  });
  it('keeps a renumbered question\'s row from a question naming no one that took its old number', () => {
    const withParty = { ...mapping, askedBy: 2 } as Mapping;
    const rows = [['3', 'Provide the model.', 'Lender A']];
    const asked = [q('qx', 12, 'Provide the model.', 'Lender A'), q('qy', 3, 'Provide the model.')];
    expect(matchRows({ rows }, withParty, asked)).toEqual(new Map([['qx', 0]]));
  });
  it('keeps a renumbered question\'s row, under the sender the app last wrote, from one with the old sender', () => {
    const withParty = { ...mapping, askedBy: 2 } as Mapping;
    const asked = [q('a', 5, 'X', 'Lender A'), q('b', 9, 'X', 'Lendr A')];
    const sent = new Map([['a', { askedBy: 'Lendr A' }]]);
    expect(matchRows({ rows: [['5', 'X', 'Lendr A']] }, withParty, asked, sent)).toEqual(new Map([['a', 0]]));
  });
  it('matches 2,400 varied questions to the actual log rows after reordering and renumbering', () => {
    const questions = Array.from({ length: 2_400 }, (_, index) =>
      q(`q${index}`, index + 1, scaleQuestionText(index), scaleQuestionSender(index)));
    const rows: string[][] = [];
    const expected = new Map<string, number>();
    for (const [index, question] of questions.slice().reverse().entries()) {
      if (index % 100 === 0) rows.push(['', 'Section heading'], [], ['', '   ']);
      expected.set(question.id, rows.length);
      rows.push([String(question.n + 7), question.text, question.askedBy]);
    }
    expect(matchRows({ rows }, { ...mapping, askedBy: 2 }, questions)).toEqual(expected);
  });
});

it('uses the decoded prior workbook number for corrected wording', () => {
  const rows = [['72', 'Same'], ['71', 'Same']];
  const sent = new Map([['a', { text: 'Same', n: '71\u0001' }], ['b', { text: 'Same', n: '72\u0001' }]]);
  const matched = matchRows({ rows }, mapping, [q('a', 1, 'First'), q('b', 2, 'Second')], sent);
  expect(matched).toEqual(new Map([['a', 1], ['b', 0]]));
});
