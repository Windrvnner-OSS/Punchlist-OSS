// @vitest-environment node
// A paged read of one workbook (#1739): each page reads the file again, and LibreOffice converting it is the cost,
// so the same bytes are converted once however many pages or choices of sheet read them.
import { expect, it } from 'vitest';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import type { Converter } from '../../src/backend/convert';
import { resultValue } from '../../src/domain/result';

import { deferred } from '../fixtures/deferred';

const workbook = (marker: number) => new Uint8Array([0x50, 0x4b, 0x03, 0x04, marker]);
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
  const entered = deferred<void>();
  const release = deferred<void>();
  const calls: boolean[] = [];
  let failing = true;
  const convert = { sheets: async (_file: string, asShown?: boolean) => {
    calls.push(!!asShown);
    entered.resolve();
    await release.promise;
    if (failing) throw new Error('converter crashed');
    return [sheet];
  } } as unknown as Converter;
  const codec = libreOfficeSheets(convert);
  const first = codec.read(workbook(1), 'log.xlsx');
  await entered.promise;
  const overlapping = [first, codec.read(workbook(1), 'log.xlsx'), codec.read(workbook(1), 'log.xlsx')];
  const completion = Promise.all(overlapping);
  try {
    expect(calls).toEqual([false]);
  } finally {
    release.resolve();
    await completion;
  }
  const failed = await completion;
  expect(failed).toEqual([failed[0], failed[0], failed[0]]);
  expect(failed[0]).toMatchObject({ ok: false, error: { message: expect.stringContaining('converter crashed') } });
  expect(calls).toEqual([false]);
  failing = false;
  const retry = resultValue(await codec.read(workbook(1), 'log.xlsx'));
  expect(retry.rows).toEqual([['1', 'Who owns the plant?']]);
  expect(calls).toEqual([false, false, true]);
});
