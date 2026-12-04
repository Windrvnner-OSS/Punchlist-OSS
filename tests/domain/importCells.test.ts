import { expect, it } from 'vitest';
import { ImportRowSchema } from '../../src/app/commands/importQuestions';
import { prepareImport, suggestMapping } from '../../src/domain/importExport';
import { readCsv } from '../../src/domain/sheets';

it('keeps verbatim number and unread cells from the CSV through row validation', () => {
  const csv = 'Number,Question,Priority,Status,Received,Date\n'
    + 'Q12,First, Urgent ,Pending,31/31/2026,02/03/2026\n'
    + '012,Second,   ,\u0001Pending,,\n'
    + '12,Third,High,Open,,\n'
    + '   ,Fourth,,,,   \n'
    + ',Fifth,constructor,__proto__,,\n';
  const file = readCsv(new TextEncoder().encode(csv));
  if (!file.ok) throw new Error(file.error.message);
  const { columns, rows } = file.value;
  const prepared = prepareImport(rows, suggestMapping(columns), undefined, { today: '2026-12-04' });
  const expected = [
    { number: 'Q12', priority: ' Urgent ', status: 'Pending', received: '31/31/2026', responded: '02/03/2026' },
    { number: '012', status: '\u0001Pending' },
    { number: '12' },
    undefined,
    { priority: 'constructor', status: '__proto__' },
  ];
  expect(prepared.rows.map((row) => row.cells)).toEqual(expected);
  expect(prepared.rows.map((row) => ImportRowSchema.parse(row).cells)).toEqual(expected);
});
