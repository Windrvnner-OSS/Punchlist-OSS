// @vitest-environment node
// A paged read of one workbook (#1739): each page reads the file again, and LibreOffice converting it is the cost,
// so the same bytes are converted once however many pages or choices of sheet read them.
import { expectOk } from '../expectOk';
import { expect, it } from 'vitest';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import type { Converter } from '../../src/backend/convert';
import { resultValue } from '../../src/domain/result';

const workbook = (marker: number) => new Uint8Array([0x50, 0x4b, marker]);
const sheet = { name: 'Q&A', grid: [['No.', 'Question'], ['1', 'Who owns the plant?']] };

function countingConverter() {
  const calls: number[] = [];
  const convert = { sheets: async (_file: string, asShown?: boolean) => {
    calls.push(asShown ? 1 : 0);
    return [sheet];
  } } as unknown as Converter;
  return { convert, calls };
}

it('converts the same workbook once, however many times it is read', async () => {
  const { convert, calls } = countingConverter();
  const codec = libreOfficeSheets(convert);
  const first = resultValue(await codec.read(workbook(1), 'log.xlsx'));
  const again = resultValue(await codec.read(workbook(1), 'log.xlsx', { sheet: 'Q&A', headerRow: 1 }));
  expect(again.rows).toEqual(first.rows);
  expect(calls).toHaveLength(2); // the plain and the as-shown reading of one conversion
});

it('converts again when the bytes are different', async () => {
  const { convert, calls } = countingConverter();
  const codec = libreOfficeSheets(convert);
  await codec.read(workbook(1), 'log.xlsx');
  await codec.read(workbook(2), 'log.xlsx');
  expect(calls).toHaveLength(4);
});

it('shares one conversion between reads that overlap, and does not keep a failed one', async () => {
  let converted = 0;
  let failing = true;
  const convert = { sheets: async () => {
    converted += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (failing) throw new Error('converter crashed');
    return [sheet];
  } } as unknown as Converter;
  const codec = libreOfficeSheets(convert);
  const together = await Promise.all([1, 2, 3].map(() => codec.read(workbook(1), 'log.xlsx')));
  expect(together.map((read) => read.ok)).toEqual([false, false, false]);
  expect(converted).toBe(1);
  failing = false;
  expectOk(await codec.read(workbook(1), 'log.xlsx'));
});
