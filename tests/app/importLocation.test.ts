import { expect, it, vi } from 'vitest';
import { checklistWorksheet, ReadChecklistImport } from '../../src/app/actions/checklistRead';
import { readQaPath } from '../../src/app/actions/qaImportPath';
import type { SpreadsheetCodec } from '../../src/ports';
import { recoveryApp } from './recoveryKit';
import { type ImportTable, validateImportLocation } from '../../src/app/transfer';
import { fail, ok, rejected, resultValue } from '../../src/domain/result';

const subjects = ['insurance renewals', 'property leases', 'supplier agreements', 'employee benefits'];
const rows = Array.from({ length: 300 }, (_, index) => [
  `Provide the last signed records for ${subjects[index % subjects.length]} at site ${index + 1}.`,
]);
const loaded = ok<ImportTable>({
  name: 'Diligence.xlsx', sheet: 'Café  Register', sheets: ['Café  Register'], headerRow: 9,
  columns: ['Question'], rows, lines: rows.map((_, index) => index + 10), lastRow: 309,
  mapping: {} as ImportTable['mapping'], bytes: new Uint8Array(), previews: [],
});

it('returns the same table for absent, exact or case-only choices', () => {
  for (const requested of [{}, { sheet: 'Café  Register', headerRow: 9 }, { sheet: 'CAFÉ  REGISTER' }]) {
    expect(validateImportLocation(loaded, requested)).toBe(loaded);
  }
});

it('refuses accent, space and explicit row mismatches without changing the read', () => {
  for (const requested of [{ sheet: 'Cafe  Register' }, { sheet: ' Café  Register' },
    { sheet: 'Café Register' }, { sheet: '' }, { headerRow: 8 }]) {
    expect(validateImportLocation(loaded, requested))
      .toEqual(fail(rejected('The selected worksheet or heading row is not in the file')));
  }
  expect(resultValue(loaded).rows).toBe(rows);
});

it('returns a reader failure unchanged even when an explicit choice was requested', () => {
  const unread = fail(rejected('The file has no rows'));
  expect(validateImportLocation(unread, { sheet: 'Missing' })).toBe(unread);
});

const path = '/diligence/Diligence.xlsx';

function importStore() {
  const { store } = recoveryApp();
  const { name, bytes, columns, sheet, headerRow, lines } = resultValue(loaded);
  store.services.fs.readPath = async () => ok({ name, bytes });
  const read = vi.fn<SpreadsheetCodec['read']>(async () => ok({ columns, rows, lines, sheet, headerRow }));
  store.services.sheets.read = read;
  const layout = vi.fn();
  const readList = vi.fn();
  store.services.ai.layout = layout;
  store.services.ai.readList = readList;
  return { store, read, layout, readList };
}

it('both import callers refuse an explicit heading mismatch before model work', async () => {
  const { store, read, layout, readList } = importStore();
  const input = { path, headerRow: 8 };
  const refusal = fail(rejected('The selected worksheet or heading row is not in the file'));
  expect(await ReadChecklistImport.run(store, input)).toEqual(refusal);
  expect(await readQaPath(store, 'deal', input)).toEqual(refusal);
  expect(read).toHaveBeenCalledTimes(2);
  // The Q&A path keeps spaces-only cells as they are (#2260); the checklist read does not.
  expect(read).toHaveBeenLastCalledWith(expect.any(Uint8Array), 'Diligence.xlsx', {
    headerRow: 8, preserveWhitespace: true,
  });
  expect(layout).not.toHaveBeenCalled();
  expect(readList).not.toHaveBeenCalled();
});

it('retains omitted heading defaults and refuses a relative Q&A path before opening it', async () => {
  const { store, read } = importStore();
  const readWithHeading = (headerRow: number | undefined, preserveWhitespace?: boolean) =>
    expect(read).toHaveBeenLastCalledWith(expect.any(Uint8Array), 'Diligence.xlsx', { headerRow, preserveWhitespace });
  expect(resultValue(await checklistWorksheet(store, { path })).headerRow).toBe(9);
  readWithHeading(1);
  expect(resultValue(await checklistWorksheet(store, { path }, true)).headerRow).toBe(9);
  readWithHeading(undefined);
  expect(resultValue(await readQaPath(store, 'deal', { path })).source.headerRow).toBe(9);
  readWithHeading(undefined, true);
  expect(await readQaPath(store, 'deal', { path: 'Diligence.xlsx' }))
    .toEqual(fail(rejected('Give the full path of the import file')));
  expect(read).toHaveBeenCalledTimes(3);
});
