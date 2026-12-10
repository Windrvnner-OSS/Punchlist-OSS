import { chained } from '../../src/domain/errors';
import { expect, it } from 'vitest';
import { ImportRowSchema } from '../../src/app/commands/importQuestions';
import { prepareImport, suggestMapping } from '../../src/domain/importExport';
import { readCsv } from '../../src/domain/sheets';

it('keeps verbatim number and mapped cells from the CSV through row validation', () => {
  const csv = 'Number,Question,Priority,Status,Received,Date responded\n'
    + 'Q12,First, Urgent ,Pending,31/31/2026,02/03/2026\n'
    + '012,Second,   ,\u0001Pending,,\n'
    + '12,Third,High,Open,,\n'
    + '   ,Fourth,,,,   \n'
    + ',Fifth,constructor,__proto__,,\n';
  const file = readCsv(new TextEncoder().encode(csv));
  if (!file.ok) throw chained(file.error.message, file.error);
  const { columns, rows } = file.value;
  const prepared = prepareImport(rows, suggestMapping(columns), undefined, { today: '2026-12-04' });
  const expected = [
    { number: 'Q12', priority: ' Urgent ', status: 'Pending', received: '31/31/2026', responded: '02/03/2026' },
    { number: '012', status: '\u0001Pending' },
    { number: '12', priority: 'High', status: 'Open' },
    undefined,
    { priority: 'constructor', status: '__proto__' },
  ];
  expect(prepared.rows.map((row) => row.cells)).toEqual(expected);
  expect(prepared.rows.map((row) => ImportRowSchema.parse(row).cells)).toEqual(expected);
});

it('keeps non-blank unmapped cells in file order through row validation', () => {
  const csv = 'Number,Question,Submitted by,Date sent, Note , Note ,\n'
    + '1,First,Firm,2026-12-01, first ,second, no heading \n'
    + '2,Second,Firm,,   ,,\n';
  const file = readCsv(new TextEncoder().encode(csv));
  if (!file.ok) throw chained(file.error.message, file.error);
  const { columns, rows } = file.value;
  const prepared = prepareImport(rows, suggestMapping(columns), undefined, { headings: columns });
  expect(prepared.rows.map((row) => ImportRowSchema.parse(row).columns)).toEqual([
    [
      { heading: 'Date sent', value: '2026-12-01' },
      { heading: ' Note ', value: ' first ' },
      { heading: ' Note ', value: 'second' },
      { heading: '', value: ' no heading ' },
    ],
    undefined,
  ]);
});

it('lists all cells on 50 skipped rows in line order among other unread cells', () => {
  const headings = ['Number', 'Question', 'Received', 'Note', ''];
  const table = Array.from({ length: 1000 }, (_, index) => {
    const number = String(index + 1);
    if (index % 20 === 0) return [number, '', '', ' check ', 'unheaded'];
    return [number, 'Confirm maturities', index === 1 ? '31/31/2026' : '', '', ''];
  });
  const lines = table.map((_, index) => index + 5);
  const prepared = prepareImport(table, suggestMapping(headings), lines, { headings });
  expect(prepared.skipped).toBe(50);
  expect(prepared.rows).toHaveLength(950);
  const skipped = Array.from({ length: 50 }, (_, index) => {
    const offset = index * 20;
    return `Row ${offset + 5} (no question) Number: ${offset + 1}; Note:  check ; 5: unheaded`;
  });
  expect(prepared.unread).toEqual([skipped[0], 'Row 6 Received: 31/31/2026', ...skipped.slice(1)]);
});
