// @vitest-environment node
import { expectOk } from '../expectOk';
import { describe, it, expect, vi } from 'vitest';
import {
  bareDateColumns, prepareImport, suggestMapping, questionsSheet, overLimit,
} from '../../src/domain/importExport';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { readCsv } from '../../src/domain/sheets';
import { Question } from '../../src/domain/model';

const dateMapping = suggestMapping(['Question', 'Received']);

function importReceived(date: string, precedingDate?: string) {
  const table = precedingDate ? [['Earlier question', precedingDate], ['Question', date]] : [['Question', date]];
  const result = prepareImport(table, dateMapping, undefined, { today: '2026-12-31' });
  return { received: result.rows.at(-1)?.received, badDates: result.badDates };
}

describe('spreadsheet import dates', () => {
  it.each([
    ['2026-11-01', '2026-11-01'],
    ['31/12/2026', '2026-12-31'],
    ['Nov 1, 2026', '2026-11-01'],
    ['October 3, 2026', '2026-10-03'],
    ['Sept 5, 2026', '2026-09-05'],
    ['', ''],
    ['2-Nov-2026', '2026-11-02'],
    ['02-Nov-26', '2026-11-02'],
    ['2026/11/02', '2026-11-02'],
    ['2026.11.2', '2026-11-02'],
    ['Nov 2nd 2026', '2026-11-02'],
    ['November 3rd, 2026', '2026-11-03'],
    ['21st Nov 2026', '2026-11-21'],
    ['Nov-02-2026', '2026-11-02'],
    ['13/02/26', '2026-02-13'],
    ['11/14/2026 12:00:00', '2026-11-14'],
    ['11/14/2026 3:30 PM', '2026-11-14'],
    ['Nov 14, 2026 09:15', '2026-11-14'],
    ['2026/11/14 23:59:59.5', '2026-11-14'],
  ])('imports "%s" as "%s"', (raw, received) => {
    expect(importReceived(raw)).toEqual({ received, badDates: 0 });
  });

  it.each([
    ['11/02/2026', '2026-11-01', '2026-11-02'],
    ['11/02/26', '2026-11-01', '2026-11-02'],
    ['02.11.26', '2026-11-01', '2026-11-02'],
    ['02.11.2026', '2026-11-01', '2026-11-02'],
    ['1/2/99', '1999-01-15', '1999-02-01'],
  ])('uses the preceding date to settle "%s"', (raw, preceding, received) => {
    expect(importReceived(raw, preceding)).toEqual({ received, badDates: 0 });
  });

  it.each([
    '2026-99-99', '31/02/2026', 'Feb 31, 2026', 'April 31, 2026', 'Nov 1', '1 Nov', 'soon', '44866',
    '11/14/2026 25:00', '12:00:00', '11/31/2026 12:00:00',
  ])('reports "%s" as unread without changing it into a date', (raw) => {
    expect(importReceived(raw)).toEqual({ received: '', badDates: 1 });
  });
});

describe('the stand-in\'s CSV reader and writer', () => {
  it('round-trips unicode, markup-like text, line breaks and control characters', async () => {
    const text = 'Café façade — naïve £50 €100 中文 😀 & <b>literal &lt; text</b>\nsecond line';
    const w = await csvCodec.write('Q&A log', [['Question'], [text]]); if (!w.ok) throw new Error('write');
    const r = readCsv(w.value.bytes);
    expect(r.ok && r.value.rows[0][0]).toBe(text);
  });
  it('reads CSV as text: quoted commas and line breaks, no date or number guessing', () => {
    const csv = 'Number,Question,Received\n007,"Line one\nline two, with comma",11/02/2026\n';
    const r = readCsv(new TextEncoder().encode(csv));
    expect(r.ok && r.value.rows[0]).toEqual(['007', 'Line one\nline two, with comma', '11/02/2026']);
  });
  it('reports a file that is not a .csv as unreadable here', async () => {
    expect((await csvCodec.read(new Uint8Array([1, 2, 3, 4]), 'x.xlsx')).ok).toBe(false);
  });
});

describe('suggestMapping', () => {
  it('picks up a column that names who responded, however it is headed, and never takes it for the response itself', () => {
    for (const h of ['Responded by', 'Responder', 'Respondent', 'Answered by', 'Replied by', 'Response by', 'Response from', 'Responding party', 'Respondent firm', 'RESPONDED BY', 'Responded-by']) {
      const m = suggestMapping(['#', 'Question', 'Response', h, 'Date responded']);
      expect([h, m.response, m.respondedBy]).toEqual([h, 2, 3]);
      const p = prepareImport([['1', 'What is the lock-up?', '1.30x', 'Northwind Sponsor LP', '2026-11-02']], m);
      expect(p.rows[0]).toMatchObject({ response: '1.30x', respondedBy: 'Northwind Sponsor LP', responded: '2026-11-02' });
    }
    expect(suggestMapping(['#', 'Question', 'Response']).respondedBy).toBeNull();          // no such column: nobody is named
  });
});

describe('prepareImport', () => {
  it('maps columns, validates values and counts what it could not read', () => {
    const cols = ['Number', 'Question', 'Priority', 'Status', 'Received', 'Date responded'];
    const m = suggestMapping(cols);
    const p = prepareImport([['2', 'Datum', 'High', 'Closed', '2026-11-01', ''], ['', 'Coho', 'urgent', 'weird', 'Feb 31, 2026', 'April 31, 2026'], ['', '', '', '', '', '']], m);
    expect(p.rows.length).toBe(2); expect(p.skipped).toBe(1); expect(p.badDates).toBe(2); expect(p.unknownValues).toBe(2);
    // and says which, by row (the heading is row 1) and column
    expect(p.unread).toEqual([
      'Row 3 Priority: urgent', 'Row 3 Status: weird', 'Row 3 Received: Feb 31, 2026',
      'Row 3 Date responded: April 31, 2026',
    ]);
    expect(p.rows[0]).toMatchObject({ n: 2, priority: 'High', status: 'closed', received: '2026-11-01' });
    expect(p.rows[1]).toMatchObject({ n: null, priority: '', status: '', received: '', responded: '' });
  });
  it.each([['Q2', 2], ['002', 2], ['2.', 2], ['#2', 2], ['A-2', 2], ['2)', 2], ['Q1 2026', null], ['0', null], ['', null]])(
    'reads the number cell %j as the log update reads it', (cell, expected) => {
      const mapping = suggestMapping(['Number', 'Question']);
      expect(prepareImport([[cell, 'Datum']], mapping).rows[0].n).toBe(expected);
    });
  it('settles a date valid both ways by context, and leaves it blank when nothing settles it', () => {
    const m = suggestMapping(['Question', 'Received', 'Date responded']);
    const p = prepareImport([
      ['Row other date', '13.10.2026', '02.11.2026'],   // received Oct 13, so responded is Nov 2, not Feb 11
      ['Rows around', '20.10.2026', ''], ['Middle', '05.11.2026', ''], ['After', '20.11.2026', ''],   // between Oct 20 and Nov 20: Nov 5, not May 11
    ], m, undefined, { today: '2026-11-15' });
    expect(p.rows.map((r) => [r.received, r.responded])).toEqual([['2026-10-13', '2026-11-02'], ['2026-10-20', ''], ['2026-11-05', ''], ['2026-11-20', '']]);
    // no other date to go by: Dec 1 is after today, so Jan 12
    expect(prepareImport([['Not in the future', '12.01.2026', '']], m, undefined, { today: '2026-11-15' }).rows[0].received).toBe('2026-01-12');
    // nothing to go by and both readings in the past: left blank and listed
    const q = prepareImport([['Alone', '02.03.2026', '']], m, undefined, { today: '2026-11-15' });
    expect(q.rows[0].received).toBe(''); expect(q.badDates).toBe(1); expect(q.unread).toEqual(['Row 2 Received: 02.03.2026']);
  });
  it('reads back a number past Q999999, as the app numbers them', () => {
    const m = suggestMapping(['Number', 'Question']);
    expect(prepareImport([['Q1000000', 'Datum'], ['1234567890', 'Coho']], m).rows.map((r) => r.n)).toEqual([1000000, null]);
  });
  it('export → import keeps numbers, dates with their year, status and multi-line text', async () => {
    const at = '2026-11-09T10:00:00.000Z';
    const q = Question.parse({ id: 'q_01HZZZZZZZZZZZZZZZZZZZZZZZ', dealId: 'd_01HZZZZZZZZZZZZZZZZZZZZZZZ', rev: 1, createdAt: at, updatedAt: at, n: 37, text: 'First\nSecond', askedBy: 'Lender', received: '2026-11-01', workstream: 'Legal', priority: 'High', status: 'answered', response: 'Yes.', respondedBy: 'Sponsor', responded: '2026-11-02' });
    const file = await csvCodec.write('Q&A log', questionsSheet([q])); if (!file.ok) throw new Error('write');
    const t = readCsv(file.value.bytes);
    expectOk(t);
    if (!t.ok) return;
    const p = prepareImport(t.value.rows, suggestMapping(t.value.columns));
    expect(p.badDates).toBe(0);
    expect(p.rows[0]).toEqual({
      n: 37, text: 'First\nSecond', askedBy: 'Lender', received: '2026-11-01', workstream: 'Legal',
      priority: 'High', response: 'Yes.', respondedBy: 'Sponsor', responded: '2026-11-02', status: 'answered',
      line: 2, cells: {
        number: '37', priority: 'High', status: 'Answered', received: '2026-11-01', responded: '2026-11-02',
      },
    });
  });
  it('an export, and a new Q&A log, never name the person in the app who accepted a draft; who responded is kept', () => {
    // the person who wrote an answer in the app stays in the app; who responded on the outside is wanted
    const at = '2026-11-09T10:00:00.000Z';
    const q = Question.parse({
      dealId: 'd_01HZZZZZZZZZZZZZZZZZZZZZZZ',
      rev: 1,
      createdAt: at,
      updatedAt: at,
      status: 'answered',
      responded: '2026-11-02',
      id: 'q_01HZZZZZZZZZZZZZZZZZZZZZZB',
      n: 2,
      text: 'Drafted',
      response: 'No.',
      respondedBy: 'Sponsor counsel',
      provenance: { origin: 'ai', sources: [], actor: 'adoe', at },
    });
    const sheet = questionsSheet([q]);
    expect(JSON.stringify(sheet)).not.toContain('adoe');
    expect(sheet[1]).toContain('Sponsor counsel'); expect(sheet[1].at(-1)).toBe('AI draft, accepted on 2026-11-09');
  });
  it.each([
    '',
    'Schedule [^absent] applies. ',
  ])('memo and export distinguish evidence tags from literal words (%j)', (prefix) => {
    const at = '2026-11-09T10:00:00.000Z';
    const q = Question.parse({
      id: 'q_01HZZZZZZZZZZZZZZZZZZZZZZB',
      dealId: 'd_01HZZZZZZZZZZZZZZZZZZZZZZZ',
      rev: 1,
      createdAt: at,
      updatedAt: at,
      n: 2,
      text: 'What is the ratio and reset date?',
      status: 'answered',
      response: [
        prefix + 'The ratio is 1.35x.', { cite: 1, before: ' ' },
        ' The reset date is unknown.', { absent: true, before: ' ' },
      ],
      provenance: {
        origin: 'ai', actor: 'adoe', at,
        sources: [{
          doc: 'Credit Agreement.pdf', docId: 'credit', loc: 'p. 14',
        }],
      },
    });
    const [headings, row] = questionsSheet([q]);
    expect(row[headings.indexOf('Response')]).toBe(prefix + 'The ratio is 1.35x. The reset date is unknown.');
  });
  it('exports response origin in UTC in both local time zones', () => {
    const at = '2026-11-09T00:30:00.000Z';
    const dealId = 'd_01HZZZZZZZZZZZZZZZZZZZZZZZ';
    const question = Question.parse({
      id: 'q_01HZZZZZZZZZZZZZZZZZZZZZZZ', dealId, rev: 1, createdAt: at, updatedAt: at, n: 1,
      text: 'Confirm maturities',
      response: 'See Schedule 3', provenance: { origin: 'ai', sources: [], actor: '', at },
    });
    const datesIn = (localDay: number) => {
      // Auckland sees November 9 at this instant, while Los Angeles sees November 8.
      const localDate = vi.spyOn(Date.prototype, 'getDate').mockReturnValue(localDay);
      const localMonth = vi.spyOn(Date.prototype, 'getMonth').mockReturnValue(10);
      const localYear = vi.spyOn(Date.prototype, 'getFullYear').mockReturnValue(2026);
      try {
        const [questionHeadings, questionRow] = questionsSheet([question]);
        return questionRow[questionHeadings.indexOf('Response origin')];
      } finally {
        localDate.mockRestore();
        localMonth.mockRestore();
        localYear.mockRestore();
      }
    };
    const auckland = datesIn(9);
    expect(auckland).toBe('AI draft, accepted on 2026-11-09');
    expect(datesIn(8)).toEqual(auckland);
  });
  it('keeps a workstream cell as the log writes it, capitals included (#1059)', () => {
    const m = { ...suggestMapping(['Question', 'Workstream']) };
    const p = prepareImport([['Is the permit issued?', 'legal'], ['Is the PPA signed?', ' Legal ']], m);
    expect(p.rows.map((r) => r.workstream)).toEqual(['legal', ' Legal ']);
  });
  it('keeps text as written: leading spaces, trailing line breaks and a question of only spaces', () => {
    const m = suggestMapping(['Number', 'Question', 'Response', 'Submitted by', 'Priority', 'Received']);
    const p = prepareImport([[' 3 ', '  Indented question', 'Yes.\n', ' Lender A ', ' High ', ' 2026-11-02 '], ['4', '   ', '', '', '', '']], m);
    expect(p.skipped).toBe(0); expect(p.badDates).toBe(0); expect(p.unknownValues).toBe(0);
    // a name is stored as the cell gives it
    expect(p.rows[0]).toMatchObject({
      n: 3, text: '  Indented question', response: 'Yes.\n', askedBy: ' Lender A ',
      priority: 'High', received: '2026-11-02',
    });
    expect(p.rows[1]).toMatchObject({ n: 4, text: '   ' });
  });
});

describe('a month written as a word', () => {
  it('is read only as its full name or its three-letter abbreviation, as Excel takes it', () => {
    const named = ['Jun 3 2026', 'June 3, 2026', '3 Sept 2026', '3-Sep-2026'];
    for (const text of named) expect(importReceived(text).badDates, text).toBe(0);
    const notMonths = ['Junk 3 2026', 'Marching 3 2026', '3 Decimal 2026', 'Mayhem 3 2026'];
    for (const text of notMonths) expect(importReceived(text).badDates, text).toBe(1);
  });
});

describe('control characters in a cell', () => {
  it('stay in text and are ignored where the cell is read as a number, date, status or priority', () => {
    const columns = ['Number', 'Question', 'Received', 'Status', 'Priority'];
    const rows = [['12\u0000', 'Q\u0007text', '2026-09-30\u0000', 'Open\u0000', 'High\u0007']];
    const [row] = prepareImport(rows, suggestMapping(columns)).rows;
    expect(row).toMatchObject({ n: 12, text: 'Q\u0007text', received: '2026-09-30', status: 'open', priority: 'High' });
  });

  it('names an unreadable date as the cell holds it, spaces included', () => {
    const m = suggestMapping(['Question', 'Received']);
    const p = prepareImport([['Datum', ' Feb 31, 2026 ']], m);
    expect(p.unread).toEqual(['Row 2 Received:  Feb 31, 2026 ']);
  });
});

describe('a column headed only "Date"', () => {
  it('is placed by no rule: neither received nor responded, and listed for the model to settle', () => {
    const columns = ['No.', 'Question', 'Date', 'Answer'];
    const mapping = suggestMapping(columns);
    expect([mapping.received, mapping.responded]).toEqual([null, null]);
    expect(bareDateColumns(columns)).toEqual([2]);
    expect(bareDateColumns(['Date received', 'Date responded', ' DATE '])).toEqual([2]);
  });

  it('is never needed to read the app\'s own export back: it names the response date in full', () => {
    const header = questionsSheet([])[0].map(String);
    expect(header).toContain('Date responded');
    expect(bareDateColumns(header)).toEqual([]);
    expect(suggestMapping(header).responded).toBe(header.indexOf('Date responded'));
  });
});

it('keeps named and numeric spreadsheet dates on the existing year and month rules', () => {
  const table = Array.from({ length: 100 }, (_, index) => {
    const year = 1930 + index;
    const digits = String(year).slice(2);
    const day = 13 + index % 16;
    return [
      { raw: `  SePt. ${day}, ${digits}  `, expected: `${year}-09-${day}` },
      { raw: `${day}-September-${digits}`, expected: `${year}-09-${day}` },
      { raw: `sEP ${day} ${digits}`, expected: `${year}-09-${day}` },
      { raw: `9/${day}/${digits}`, expected: `${year}-09-${day}` },
      { raw: `9/${day}/${digits.padStart(4, '1')}`, expected: `11${digits}-09-${day}` },
    ];
  }).flat();
  const result = prepareImport(table.map(({ raw }, index) => [`Question ${index + 1}`, raw]),
    dateMapping, undefined, { today: '2026-12-31' });
  expect(result.badDates).toBe(0);
  expect(result.rows.map((row) => row.received)).toEqual(table.map(({ expected }) => expected));
  expect(result.rows.map((row) => row.cells?.received)).toEqual(table.map(({ raw }) => raw));
});

it('keeps invalid dates blank and reports the original cell text', () => {
  const table = Array.from({ length: 40 }, (_, index) => {
    const year = 1981 + index;
    return [`  0/4/${year}  `, `4/0/${year}`, `0/0/${year}`, `Feb 30 ${year}`, `Sep t 4 ${year}`,
      `Janu 4 ${year}`, `SÉPT 4 ${year}`, `4 Se\u0301pt ${year}`];
  }).flat().concat('0100-01-01', '0996/02/29', '4 Sep 0095');
  const result = prepareImport(table.map((raw, index) => [`Question ${index + 1}`, raw]),
    dateMapping, undefined, { today: '2026-12-31' });
  expect(result.badDates).toBe(table.length);
  expect(result.rows.map((row) => row.received)).toEqual(table.map(() => ''));
  expect(result.rows.map((row) => row.cells?.received)).toEqual(table);
  expect(result.unread).toEqual(table.map((raw, index) => `Row ${index + 2} Received: ${raw}`));
});

it('settles ambiguous spreadsheet dates only when the existing context distinguishes the readings', () => {
  const table = Array.from({ length: 24 }, (_, index) => {
    const year = 1995 + index;
    return Array.from({ length: 10 }, (_, day) => `11.${String(day + 1).padStart(2, '0')}.${String(year).slice(2)}`);
  }).flat();
  const result = prepareImport(table.map((raw, index) => [`Question ${index + 1}`, raw]),
    dateMapping, undefined, { today: '2026-12-31' });
  expect(result.badDates).toBe(table.length);
  expect(result.rows.map((row) => row.received)).toEqual(table.map(() => ''));
  expect(result.unread).toEqual(table.map((raw, index) => `Row ${index + 2} Received: ${raw}`));

  const mapping = suggestMapping(['Question', 'Received', 'Date responded']);
  const contextual = prepareImport([['Question', '11.02.95', '1995-02-12']],
    mapping, undefined, { today: '2026-12-31' });
  expect(contextual.rows[0]).toMatchObject({ received: '1995-02-11', responded: '1995-02-12' });
});

it('keeps the validation error when finding detail cannot be checked against the cell limit', () => {
  const body = [['Earlier text', { cite: 'invalid' }]];
  expect(() => overLimit('finding', { body })).toThrow(expect.objectContaining({
    message: 'Cannot check the Excel cell limit for invalid finding detail',
    cause: expect.objectContaining({ name: 'ZodError' }),
  }));
});

it('does not apply a cell limit to null or absent finding detail on a reopened version', () => {
  expect(overLimit('finding', { body: null })).toBeNull();
  expect(overLimit('finding', {})).toBeNull();
});

it('reports both past date readings as unresolved even when one is much nearer its neighbor', () => {
  const table = [['Near', '11/02/2026'], ['Next', '2026-11-03']];
  const result = prepareImport(table, dateMapping, undefined, { today: '2026-11-15' });
  expect(result.rows[0].received).toBe('');
  expect(result.unread).toEqual(['Row 2 Received: 11/02/2026']);
});

it('reads date neighbors without copying the date column for each ambiguous row', () => {
  const table = [
    ['First', '2026-11-01'],
    ...Array.from({ length: 2000 }, (_, index) => [`Question ${index}`, '11/02/2026']),
    ['Last', '2026-11-03'],
  ];
  const originalSlice = Array.prototype.slice;
  let copies = 0;
  const slice = vi.spyOn(Array.prototype, 'slice').mockImplementation(function (this: unknown[], start, end) {
    if (this.length === table.length) copies++;
    return originalSlice.call(this, start, end);
  });
  let imported: ReturnType<typeof prepareImport>;
  try {
    imported = prepareImport(table, dateMapping, undefined, { today: '2026-12-31' });
  } finally {
    slice.mockRestore();
  }
  expect(imported.rows.slice(1, -1).every((entry) => entry.received === '2026-11-02')).toBe(true);
  expect(copies).toBe(0);
});
