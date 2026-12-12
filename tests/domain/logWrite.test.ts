// @vitest-environment node
// What the app writes back into a counterparty's own Q&A log: the questions it adds and the answers it adds, and nothing else.
import { afterEach, describe, it, expect, vi } from 'vitest';
import { logHolds, logWrite } from '../../src/domain/logWrite';
import { suggestMapping } from '../../src/domain/importExport';
import type { Question } from '../../src/domain/model';
import { writtenAsMeant } from '../../src/domain/sheets';

const q = (n: number, text: string, more: Partial<Question> = {}) => ({ id: `q${n}`, n, text, askedBy: 'Lender A', received: '', workstream: '', priority: '', response: '', respondedBy: '', ...more }) as Question;
// a log with a title in row 1, headings in row 3 and an empty column B; columns A, C, D, E of the sheet are read
const columns = ['No.', 'Question', 'Sponsor response', 'Responded by'];
const table = {
  columns, cols: [0, 2, 3, 4], lines: [4, 5, 6], lastRow: 6,
  rows: [
    ['Q1', 'What is the minimum DSCR covenant?', '1.20x', 'Sponsor'],
    ['Q2', 'Who is the EPC contractor?', '', ''],
    ['Q3', 'What insurances are in place?', 'See the advisor report', 'Sponsor'],
  ],
};
const map = suggestMapping(columns);

describe('writing back into a Q&A log', () => {
  it('adds an answer the log does not have, in its own row and columns, and leaves filled answers alone', () => {
    const w = logWrite(table, map, [
      q(1, 'What is the minimum DSCR covenant?', { response: '1.25x' }),
      q(2, 'Who is the EPC contractor?', { response: 'Fabrikam', respondedBy: 'Sponsor' }),
      q(3, 'What insurances are in place?', { response: 'See the advisor report' }),
    ]);
    expect(w.steps).toEqual([
      { kind: 'cell', row: 4, col: 3, value: 'Fabrikam' },
      { kind: 'cell', row: 4, col: 4, value: 'Sponsor' },
    ]);
    expect(w).toMatchObject({ answered: 1, added: 0, displaced: { q1: { response: '1.25x' } } });
  });
  it('adds a question the log does not have as a row below its last one, numbered in its own style', () => {
    const w = logWrite(table, map, [q(1, 'What is the minimum DSCR covenant?'), q(5, 'Is there a tax equity investor?', { response: 'No' }), q(4, 'Who is the O&M contractor?')]);
    expect(w.steps).toEqual([
      { kind: 'rows', after: 5, count: 2 },
      { kind: 'cell', row: 6, col: 0, value: 'Q4' }, { kind: 'cell', row: 6, col: 2, value: 'Who is the O&M contractor?' },
      { kind: 'cell', row: 7, col: 0, value: 'Q5' }, { kind: 'cell', row: 7, col: 2, value: 'Is there a tax equity investor?' }, { kind: 'cell', row: 7, col: 3, value: 'No' },
    ]);
    expect(w.added).toBe(2);
  });
  it('finds renumbered and reworded questions by their exact current or last-written words', () => {
    const w = logWrite(table, map, [
      q(7, 'Who is the EPC contractor?', { response: 'Fabrikam' }),
      q(3, 'What insurances are in place now?'),
    ], new Map([['q3', { text: 'What insurances are in place?' }]]));
    const row4 = w.steps.filter((s) => s.kind === 'cell' && s.row === 4);
    expect(row4).toEqual([{ kind: 'cell', row: 4, col: 3, value: 'Fabrikam' }]);
    expect(w.steps).toContainEqual({ kind: 'cell', row: 5, col: 2, value: 'What insurances are in place now?' });
    expect(w.added).toBe(0);
  });
  it('prefers current wording to a last-written match with the same number and sender', () => {
    const wording = 'Which firm is the EPC contractor?';
    const rows = [['Q2', 'Who is the EPC contractor?', '', ''], ['Q2', wording, '', '']];
    const edit = logWrite({ ...table, rows, lines: [4, 6] }, map, [q(2, wording, { response: 'Fabrikam' })],
      new Map([['q2', { text: rows[0][1] }]]));
    expect(edit.steps).toEqual([{ kind: 'cell', row: 5, col: 3, value: 'Fabrikam' }]);
    expect(edit.unread).toEqual([{ row: 4, text: rows[0][1], cells: [] }]);
  });
  it('uses last-written workbook numbers to distinguish a wording correction from another question', () => {
    const earlier = 'What is the minimum DSCR covenant?';
    const current = 'What is the loan tenor?';
    const rows = [['701', earlier, 'First answer', ''], ['1', current, 'Second answer', '']];
    const sent = new Map([['q1', { n: '701', text: earlier }], ['q2', { n: '1', text: current }]]);
    const edit = logWrite({ ...table, rows, lines: [4, 5] }, map, [q(1, current), q(2, current)], sent);
    expect(edit.added).toBe(0);
    expect(edit.unread).toEqual([]);
    expect(edit.taken).toMatchObject({ q1: { response: 'First answer' }, q2: { response: 'Second answer' } });
    expect(edit.steps).toContainEqual({ kind: 'cell', row: 3, col: 2, value: current });
  });
  it('reports a row with a typed response but no question, and skips a blank row', () => {
    const rows = [[], ['Q2', '', 'Typed answer without a question', 'Sponsor']];
    const edit = logWrite({ ...table, rows, lines: [5, 6] }, map, []);
    expect(edit.steps).toEqual([]);
    expect(edit.unread).toEqual([{ row: 6, text: '', cells: [] }]);
  });
  it('reports unmatched spaces-only questions and skips number-only spacers', () => {
    const rows = [['', '   '], ['Q2', ''], ['Q3', 'A question only in the workbook?']];
    const edit = logWrite({ ...table, rows }, map, []);
    expect(edit.unread).toEqual([
      { row: 4, text: '   ', cells: [] },
      { row: 6, text: 'A question only in the workbook?', cells: [] },
    ]);
  });
  it('writes nothing when the app has nothing the log lacks', () => {
    const plan = logWrite(table, map, [q(1, 'What is the minimum DSCR covenant?', { response: '1.20x' })]);
    expect(plan).toMatchObject({ steps: [], added: 0, answered: 0, updated: 0, displaced: {} });
  });
  it('replaces an answer that still reads as the app last sent it, once the app\'s answer has changed', () => {
    const qs = [q(1, 'What is the minimum DSCR covenant?', { response: '1.25x, stepping up to 1.30x' }), q(3, 'What insurances are in place?', { response: 'See the advisor report' })];
    const w = logWrite(table, map, qs, new Map([['q1', { response: '1.20x' }], ['q3', { response: 'See the advisor report' }]]));
    expect(w.steps).toEqual([{ kind: 'cell', row: 3, col: 3, value: '1.25x, stepping up to 1.30x' }]);
    expect(w).toMatchObject({ updated: 1, answered: 0, displaced: {} });
  });
  it('leaves an answer the counterparty changed after the app sent it', () => {
    const w = logWrite(table, map, [q(1, 'What is the minimum DSCR covenant?', { response: '1.25x' })], new Map([['q1', { response: '1.15x' }]]));
    expect(w).toMatchObject({ steps: [], displaced: { q1: { response: '1.25x' } } });
  });
});

describe('a log edit is taken exactly as written', () => {
  it('keeps a "?" or damaged characters as the log shows them, and never counts them as the app\'s text', () => {
    for (const edited of ['Caf?', 'Caf\uFFFD', 'CafÃ©', 'Café ', 'Done 👍']) {
      const response = edited.startsWith('Done') ? 'Done' : 'Café';
      const w = logWrite(
        { ...table, rows: [['Q1', 'What is the minimum DSCR covenant?', edited, 'Sponsor']], lines: [4], lastRow: 4 },
        map,
        [q(1, 'What is the minimum DSCR covenant?', { response })],
        new Map([['q1', { response }]]),
      );
      expect(w, edited).toMatchObject({ steps: [], taken: { q1: { response: edited } } });
    }
  });
});

describe('a log cell as the file holds it', () => {
  it('is still what the app sent when the file stored its line breaks or control characters its own way', () => {
    for (const [sent, held] of [['Line1\r\nLine2', 'Line1\nLine2'], ['a\u0001b', 'a b'], ['a\u0001b', 'ab'], ['a\rb', 'a\nb']]) {
      const w = logWrite(
        { ...table, rows: [['Q1', 'What is the minimum DSCR covenant?', held, 'Sponsor']], lines: [4], lastRow: 4 },
        map,
        [q(1, 'What is the minimum DSCR covenant?', { response: `${sent} more` })],
        new Map([['q1', { response: sent }]]),
      );
      expect(w.steps, sent).toEqual([{ kind: 'cell', row: 3, col: 3, value: `${sent} more` }]);
      expect(w.displaced, sent).toEqual({});
    }
  });
});

describe('the read-back check of a written log', () => {
  const before = [{ name: 'Log', grid: [['No.', 'Question', 'Response'], ['1', 'DSCR?', '']] }, { name: 'Notes', grid: [['x']] }];
  const steps = [{ kind: 'cell' as const, row: 1, col: 2, value: '1.20x' }, { kind: 'rows' as const, after: 1, count: 1 }, { kind: 'cell' as const, row: 2, col: 0, value: 2 }];
  it('passes a file that is the old one with the steps made, blank edges aside', () => {
    expect(writtenAsMeant(before, [{ name: 'Log', grid: [['No.', 'Question', 'Response', ''], ['1', 'DSCR?', '1.20x'], ['2'], []] }, { name: 'Notes', grid: [['x']] }], 'Log', steps)).toBeNull();
  });
  it('simulates the edit using a case-insensitive tab selector', () => {
    const after = [
      { name: 'Log', grid: [['No.', 'Question', 'Response'], ['1', 'DSCR?', '1.20x'], ['2']] },
      { name: 'Notes', grid: [['x']] },
    ];
    expect(writtenAsMeant(before, after, 'LOG', steps)).toBeNull();
  });
  it('names the first cell that changed when it should not have, and a sheet that went', () => {
    expect(writtenAsMeant(before, [{ name: 'Log', grid: [['No.', 'Question?', 'Response'], ['1', 'DSCR?', '1.20x'], ['2']] }, { name: 'Notes', grid: [['x']] }], 'Log', steps)).toBe('Log!B1 reads "Question?", not "Question"');
    expect(writtenAsMeant(before, [{ name: 'Log', grid: [['No.', 'Question', 'Response'], ['1', 'DSCR?', '1.20x'], ['2']] }], 'Log', steps)).toBe('the sheets are not the same');
  });
});

// Edge cases: what a log can hold that must not be overwritten or matched to the wrong row
describe('matching and keeping, in awkward logs', () => {
  const cols3 = ['No.', 'Question', 'Response']; const m3 = suggestMapping(cols3);
  const T = (rows: string[][]) => ({ columns: cols3, cols: [0, 1, 2], rows, lines: rows.map((_, i) => i + 2), lastRow: rows.length + 1 });
  it('keeps the counterparty\'s change of sign to an answer the app sent', () => {
    const w = logWrite(T([['1', 'EBITDA margin?', 'EBITDA margin: -5%']]), m3, [q(1, 'EBITDA margin?', { response: 'EBITDA margin: 5% (unaudited)' })], new Map([['q1', { response: 'EBITDA margin: 5%' }]]));
    expect(w).toMatchObject({ steps: [], taken: { q1: { response: 'EBITDA margin: -5%' } } });
  });
  it('does not take the counterparty\'s own question 4 for the app\'s question 4', () => {
    const w = logWrite(
      T([
        ['1', 'DSCR?', ''],
        ['4', 'Sponsor note: what about tax?', ''],
      ]),
      m3,
      [q(4, 'Who is the O&M contractor?', { response: 'Fabrikam' })],
    );
    expect(w.added).toBe(1); expect(w.steps.some((s) => s.kind === 'cell' && s.row === 2)).toBe(false);
  });
  it('never by number alone: the same number with other words is a row of its own', () => {
    expect(logWrite(T([['4', 'What is the tenor?', '']]), m3, [q(4, 'What is the loan tenor?', { response: '18 years' })]).added).toBe(1);
  });
  it('does not take a row of the same number that shares only filler words with the question', () => {
    const w = logWrite(T([['4', 'What is the headcount plan?', '']]), m3, [q(4, 'What is the churn?', { response: '3% a year' })]);
    expect(w.added).toBe(1); expect(w.steps.some((s) => s.kind === 'cell' && s.row === 1)).toBe(false);
  });
  it('of two rows that read the same, answers the one with the question\'s number', () => {
    const w = logWrite(T([['2', 'Any litigation?', ''], ['1', 'Any litigation?', '']]), m3, [q(1, 'Any litigation?'), q(2, 'Any litigation?', { response: 'None' })]);
    expect(w.steps).toEqual([{ kind: 'cell', row: 1, col: 2, value: 'None' }]);
  });
  it('takes a question reworded only in case for another: it gets a row of its own', () => {
    const asked = [q(2, 'Who is the EPC Contractor?', { response: 'Fabrikam' })];
    expect(logWrite(T([['7', 'Who is the EPC contractor?', '']]), m3, asked).added).toBe(1);
  });
  for (const n of ['4.', 'Q 4', 'Q-4', '#4', '004']) it(`reads "${n}" as question 4`, () => {
    const tenor = [q(4, 'What is the loan tenor?', { response: '18 years' })];
    expect(logWrite(T([[n, 'What is the loan tenor?', '']]), m3, tenor).added).toBe(0);
  });
  for (const [style, want] of [['1.', '2.'], ['A-1', 'A-2'], ['#1', '#2'], ['Q 1', 'Q 2']]) it(`numbers a new row "${want}" in a log that numbers "${style}"`, () => {
    expect(logWrite(T([[style, 'DSCR?', '']]), m3, [q(1, 'DSCR?'), q(2, 'EPC?')]).steps).toContainEqual({ kind: 'cell', row: 2, col: 0, value: want });
  });
});

// The log kept up to date as an IB Q&A log is: every column it has, nothing made up, someone's edits kept

describe('a log that writes its cells its own way', () => {
  const cols = ['No.', 'Question', 'Priority', 'Date received', 'Status', 'Response'];
  const m = suggestMapping(cols);
  // Spell out the month so the read-back fixture does not rely on the import's no-future-date rule.
  const received = 'Nov 12, 2026';
  const log = tableWithDate(received);

  function tableWithDate(value: string) {
    return {
      columns: cols,
      cols: cols.map((_, index) => index),
      rows: [['1', 'What is the minimum DSCR covenant?', '', value, 'Outstanding', '']],
      lines: [2],
      lastRow: 2,
    };
  }

  afterEach(() => vi.useRealTimers());

  it('leaves a blank Priority blank: the High a question with none came in with is the app\'s default, not a value anyone gave', () => {
    const question = q(1, 'What is the minimum DSCR covenant?', {
      priority: 'High', received: '2026-11-12', status: 'open',
    });
    const w = logWrite(log, m, [question]);
    expect(w.steps).toEqual([]);
    expect(w).toMatchObject({ updated: 0, displaced: {} });
    expect(w.sent.q1.priority).toBeUndefined();
    const lowered = logWrite(log, m, [{ ...question, priority: 'Medium' }]);
    expect(lowered.steps).toEqual([{ kind: 'cell', row: 1, col: 2, value: 'Medium' }]);
  });

  const clockDates = ['2026-12-10', '2026-12-11'];
  it.each(clockDates)('keeps a matching date and status as ours for later changes (clock %s)', (clockDate) => {
    vi.setSystemTime(new Date(clockDate + 'T12:00:00'));
    const question = q(1, 'What is the minimum DSCR covenant?', { received: '2026-11-12', status: 'open' });
    const first = logWrite(log, m, [question]);
    expect(first.steps).toEqual([]);
    expect(log.rows[0].slice(3, 5)).toEqual([received, 'Outstanding']);
    expect(first.sent.q1).toMatchObject({ received: question.received, status: question.status });
    const updated = { ...question, received: '2026-11-13', status: 'answered', response: 'Yes' } as const;
    const next = logWrite(log, m, [updated], new Map(Object.entries(first.sent)));
    expect(next.steps).toEqual([
      { kind: 'cell', row: 1, col: 3, value: '2026-11-13', date: true },
      { kind: 'cell', row: 1, col: 4, value: 'Answered' },
      { kind: 'cell', row: 1, col: 5, value: 'Yes' },
    ]);
    expect(next.displaced).toEqual({});
  });

  it.each(clockDates)('recognizes its date in the column\'s own format (clock %s)', (clockDate) => {
    vi.setSystemTime(new Date(clockDate + 'T12:00:00'));
    const question = q(1, 'What is the minimum DSCR covenant?', { received: '2026-11-14', status: 'open' });
    const sent = new Map([['q1', { received: '2026-11-12', status: 'Open' }]]);
    const w = logWrite(log, m, [question], sent);
    expect(w.steps).toEqual([{ kind: 'cell', row: 1, col: 3, value: '2026-11-14', date: true }]);
    expect(w.displaced).toEqual({});
  });

  it.each([
    ['2026-12-10', [{ kind: 'cell', row: 1, col: 3, value: '2026-11-14', date: true }]],
    ['2026-12-11', []],
  ] as const)('keeps ambiguous numeric date text once both readings are possible (clock %s)', (clockDate, steps) => {
    vi.setSystemTime(new Date(clockDate + 'T12:00:00'));
    const question = q(1, 'What is the minimum DSCR covenant?', { received: '2026-11-14', status: 'open' });
    const sent = new Map([['q1', { received: '2026-11-12', status: 'Open' }]]);
    const w = logWrite(tableWithDate('11/12/2026'), m, [question], sent);
    expect(w.steps).toEqual(steps);
  });
});

describe('every column of the log', () => {
  const cols = ['#', 'Submitted by', 'Question', 'Received', 'Status', 'Response', 'Date responded'];
  const m = suggestMapping(cols);
  const T = (rows: string[][]) => ({ columns: cols, cols: cols.map((_, i) => i), rows, lines: rows.map((_, i) => i + 2), lastRow: rows.length + 1 });
  it('fills each column of a new row the app has a value for, and leaves the others empty', () => {
    const w = logWrite(T([['1', 'Lender A', 'DSCR?', '2026-11-02', 'Open', '', '']]), m, [
      q(1, 'DSCR?', { status: 'open', received: '2026-11-02' }),
      q(2, 'Who is the EPC contractor?', {
        status: 'answered',
        askedBy: 'Bidder C',
        response: 'Fabrikam',
        responded: '2026-11-14',
      }),
    ]);
    expect(w.steps[0]).toEqual({ kind: 'rows', after: 1, count: 1 }); expect(w.steps).toContainEqual({ kind: 'cell', row: 2, col: 4, value: 'Answered' });
    expect(w.steps.filter((s) => s.kind === 'cell' && s.row === 2).map((s) => s.kind === 'cell' && s.col).sort()).toEqual([0, 1, 2, 4, 5, 6]);   // no Received: the app has none
  });
  it('fills an empty cell of an existing row, and updates one the app wrote and has since changed', () => {
    const w = logWrite(T([['1', 'Lender A', 'DSCR?', '', 'Open', '1.20x', '']]), m, [q(1, 'DSCR?', { status: 'answered', received: '2026-11-02', response: '1.20x', responded: '2026-11-14' })], new Map([['q1', { status: 'Open', response: '1.20x' }]]));
    expect(w.steps).toEqual([{ kind: 'cell', row: 1, col: 3, value: '2026-11-02', date: true }, { kind: 'cell', row: 1, col: 4, value: 'Answered' }, { kind: 'cell', row: 1, col: 6, value: '2026-11-14', date: true }]);
    expect(w).toMatchObject({ updated: 1, displaced: {} });
  });
  it('takes a cell that says what the app holds in other words ("Outstanding", 10/30/2026) for no change', () => {
    const w = logWrite(T([['1', 'Lender A', 'DSCR?', '10/30/2026', 'Outstanding', '', '']]), m, [q(1, 'DSCR?', { status: 'open', received: '2026-10-30' })]);
    expect(w).toMatchObject({ steps: [], displaced: {} });
  });
  // An edit made directly in the log wins, including when the app changed it too.
  it('takes a status only the log changed since the app wrote it', () => {
    const w = logWrite(T([['1', 'Lender A', 'DSCR?', '', 'Closed', '', '']]), m, [q(1, 'DSCR?', { status: 'open' })], new Map([['q1', { status: 'Open' }]]));
    expect(w).toMatchObject({
      steps: [], displaced: {}, taken: { q1: { status: 'Closed' } }, sent: { q1: { status: 'closed' } },
    });
  });
  it('takes the log status and sets the changed app status aside', () => {
    const w = logWrite(T([['1', 'Lender A', 'DSCR?', '', 'Closed', '', '']]), m, [q(1, 'DSCR?', { status: 'answered', response: '1.3x' })], new Map([['q1', { status: 'Open' }]]));
    expect(w).toMatchObject({ displaced: { q1: { status: 'Answered' } }, taken: { q1: { status: 'Closed' } } });
  });
});

// The worry is two people's responses to one question, one clobbering the other. The update never writes
// over a response someone else put in the log; it fills a blank one, and replaces only what the app itself wrote there.
describe('a response someone else wrote in the log', () => {
  const t = { columns: ['No.', 'Question', 'Response'], cols: [0, 1, 2], lines: [2, 3, 4, 5], lastRow: 5, rows: [
    ['1', 'What is the DSCR?', 'Colleague: 1.20x, per the model'],          // written in Excel, never by the app
    // the app wrote "Fabrikam"; a colleague rewrote it
    ['2', 'Who is the EPC contractor?', 'Colleague: Fabrikam, signed Oct 3'],
    ['3', 'What is the O&M term?', '10 years'],                                // as the app wrote it
    ['4', 'Is there a tax equity investor?', ''],                              // blank
  ] };
  const m = suggestMapping(t.columns);
  const qs = [
    q(1, 'What is the DSCR?', { response: 'Mine: 1.25x' }),
    q(2, 'Who is the EPC contractor?', { response: 'Mine: Fabrikam E&S' }),
    q(3, 'What is the O&M term?', { response: '10 years, plus two 5-year extensions' }),
    q(4, 'Is there a tax equity investor?', { response: 'No' }),
  ];
  const sent = new Map([['q2', { response: 'Fabrikam' }], ['q3', { response: '10 years' }]]);
  it('is never written over, whether the app never wrote that cell or a colleague changed what it wrote', () => {
    const w = logWrite(t, m, qs, sent); const at = (line: number) => w.steps.find((s) => s.kind === 'cell' && s.row === line - 1 && s.col === 2);   // a step's row counts from 0
    expect([at(2), at(3)]).toEqual([undefined, undefined]);
    expect(w.displaced).toEqual({ q1: { response: 'Mine: 1.25x' }, q2: { response: 'Mine: Fabrikam E&S' } });
    expect(at(4)).toEqual({ kind: 'cell', row: 3, col: 2, value: '10 years, plus two 5-year extensions' });   // still what the app wrote: updated
    expect(at(5)).toEqual({ kind: 'cell', row: 4, col: 2, value: 'No' });                                       // blank: filled
  });
});


describe('a response cleared in the app (#39)', () => {
  const columns3 = ['No.', 'Question', 'Response'];
  const map3 = suggestMapping(columns3);
  const asks = [
    'Please confirm the minimum DSCR covenant and any lock-up test',
    'Who is the EPC contractor, and what are the liquidated damages caps',
    'Provide the O&M budget against the base case',
    'Describe the insurance program, including business interruption cover',
    'Explain how the PPA tariff is indexed',
    'List the land lease terms and extension options',
    'Confirm the grid connection agreement is signed',
  ];
  const sites = ['Fabrikam North', 'Contoso Ridge', 'Proseware Flats', 'Coho Valley', 'Litware Bay'];
  const textOf = (i: number) => `${asks[i % asks.length]} at ${sites[i % sites.length]} (${i + 1})`;
  const texts = Array.from({ length: 2000 }, (_, i) => textOf(i));
  const answers = texts.map((_, i) => `See data room folder 0${(i % 9) + 1}, section ${(i % 40) + 1}`);
  const edit = (answer: string) => `${answer}; updated by the sponsor`;
  /** the log as the app last wrote it, with the first `edited` responses since changed by a colleague in the file */
  const logOf = (edited: number) => ({
    columns: columns3,
    cols: [0, 1, 2],
    lines: texts.map((_, i) => i + 2),
    lastRow: texts.length + 1,
    rows: texts.map((text, i) => [String(i + 1), text, i < edited ? edit(answers[i]) : answers[i]]),
  });
  const sent = new Map(texts.map((text, i) => [`q${i + 1}`, { text, response: answers[i] }]));
  // the first 100 questions had their response erased in the app
  const questions = texts.map((text, i) => q(i + 1, text, { response: i < 100 ? '' : answers[i] }));
  const clears = (from: number) => Array.from({ length: 100 - from }, (_, i) => ({
    kind: 'cell', row: from + i + 1, col: 2, value: '',
  }));

  it('clears the log cell that still holds what the app wrote, across a 2,000-question log', () => {
    const written = logWrite(logOf(0), map3, questions, sent);
    expect(written.steps).toEqual(clears(0));
    expect(written).toMatchObject({ updated: 100, displaced: {} });
    expect(written.sent.q1.response).toBe('');
  });
  it('keeps a colleague\'s later edit in the file rather than clearing it', () => {
    const written = logWrite(logOf(20), map3, questions, sent);
    expect(written.steps).toEqual(clears(20));
    expect(Object.keys(written.displaced)).toEqual(Array.from({ length: 20 }, (_, i) => `q${i + 1}`));
    expect(written.taken.q1.response).toBe(edit(answers[0]));
  });
  it('does not rewrite a filled cell when the app never wrote a response there', () => {
    expect(logWrite(logOf(0), map3, questions, new Map()).steps).toEqual([]);
  });
});

it('seeds last-written tracking with the log number and cells the app already holds', () => {
  const question = q(1, 'What is the minimum DSCR covenant?');
  const held = logHolds(table, map, [question]);
  expect(held[question.id]).toEqual({ n: 'Q1', text: question.text });
});

it('tracks imported whitespace as a shared response only if the app already holds it', () => {
  const question = q(1, 'What is the minimum DSCR covenant?', { response: ' \t ' });
  const matching = { ...table, rows: [['Q1', question.text, ' \t ', '']] };
  expect(logHolds(matching, map, [question])[question.id]?.response).toBe(question.response);

  const plan = logWrite(table, map, [question]);
  expect(plan).toMatchObject({
    steps: [], taken: { q1: { response: '1.20x' } }, displaced: { q1: { response: ' \t ' } },
  });
});

it('recognizes equivalent log names without writing or taking their spellings', () => {
  const columns = ['No.', 'Question', 'Submitted by', 'Responded by', 'Workstream'];
  const table = { columns, rows: [['1', 'What is due?', 'MÜLLER', 'SPONSOR', ' legal ']],
    cols: [0, 1, 2, 3, 4], lines: [2], lastRow: 2 };
  const map = suggestMapping(columns);
  const questions = [q(1, 'What is due?', { askedBy: 'Muller', respondedBy: 'Spónsor', workstream: 'Légal' })];
  expect(logHolds(table, map, questions)).toEqual({
    q1: { n: '1', text: 'What is due?', askedBy: 'MÜLLER', respondedBy: 'SPONSOR', workstream: ' legal ' },
  });
  expect(logWrite(table, map, questions)).toMatchObject({ steps: [], taken: {}, displaced: {} });
});

it('names the lost control even if a different control still reads back', () => {
  const before = [{ name: 'Log', grid: [['old']] }];
  const after = [{ name: 'Log', grid: [['a\rb\nc']] }];
  const steps = [{ kind: 'cell' as const, row: 0, col: 0, value: 'a\rb\u000bc' }];
  const refusal = writtenAsMeant(before, after, 'Log', steps);
  expect(refusal).toContain('Log!A1 did not preserve U+000B');
  expect(refusal).toContain('aU+000DbU+000Bc');
  expect(refusal).not.toMatch(/[\r\u000b]/);
});

it('writes generated answers without markers and uses those same words as the baseline', () => {
  const provenance = {
    origin: 'ai' as const,
    sources: [{ doc: 'Agreement', docId: 'agreement', loc: 'p. 1' }],
    actor: '',
    at: '2026-01-01',
  };
  const question = q(2, table.rows[1][1], {
    response: ['See [2], [2019], and $[250].', { cite: 1, before: ' ' }],
    provenance,
  });
  const plan = logWrite(table, map, [question]);
  expect(plan.steps).toContainEqual({ kind: 'cell', row: 4, col: 3, value: 'See [2], [2019], and $[250].' });
  expect(plan.sent.q2.response).toBe('See [2], [2019], and $[250].');
  const updated = { ...table, rows: table.rows.map((row, index) =>
    index === 1 ? [row[0], row[1], 'See [2], [2019], and $[250].', row[3]] : row) };
  const repeat = logWrite(updated, map, [question], new Map(Object.entries(plan.sent)));
  expect(repeat.steps).toEqual([]);
  expect(repeat.taken).toEqual({});

});

it.each([
  { origin: undefined, expected: 'Lender text [^1] [^absent]' },
  { origin: 'human' as const, expected: 'Lender text [^1] [^absent]' },
  { origin: 'ai' as const, literal: true, expected: 'Lender text [^1] [^absent]' },
  { origin: 'ai' as const, expected: 'Lender text [^1]' },
])('writes a source-free response as $expected ($origin)', ({ origin, literal, expected }) => {
  const response = origin !== 'ai' || literal
    ? 'Lender text [^1] [^absent]' : ['Lender text [^1]', { absent: true as const, before: ' ' }];
  const provenance = origin && { origin, sources: [], actor: '', at: '2026-01-01' };
  const question = q(2, table.rows[1][1], { response, provenance });
  const plan = logWrite(table, map, [question]);
  expect(plan.steps).toContainEqual({ kind: 'cell', row: 4, col: 3, value: expected });
  expect(plan.sent.q2.response).toBe(expected);
});

it('matches spaces and control-suffixed numbers on repeated plans without changing the written cells', () => {
  const rows = [['2\u0001', 'Same'], ['1\u0001', 'Same'], ['3', '   ']];
  const questions = [q(1, 'Same'), q(2, 'Same'), q(3, '   ')];
  const log = { ...table, rows };
  const first = logWrite(log, map, questions);
  const again = logWrite(log, map, questions, new Map(Object.entries(first.sent)));
  for (const plan of [first, again]) {
    expect(plan.rowOf).toEqual(new Map([['q1', 1], ['q2', 0], ['q3', 2]]));
    expect(plan.steps).toEqual([]);
    expect(plan.sent.q1.n).toBe('1\u0001');
    expect(plan.sent.q3.text).toBe('   ');
  }
});

it('uses the decoded number style when appending a question', () => {
  const log = { ...table, rows: [['Q1\u0001', 'Terms?']], lastRow: 4 };
  const plan = logWrite(log, map, [q(1, 'Terms?'), q(2, 'Date?')]);
  expect(plan.steps).toContainEqual({ kind: 'cell', row: 4, col: 0, value: 'Q2' });
});
