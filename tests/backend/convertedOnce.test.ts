import { expect, test } from 'vitest';
import { convertedOnce } from '../../src/backend/convertedOnce';
import { deferred } from '../fixtures/deferred';

test('an evicted conversion cannot remove its replacement when it rejects', async () => {
  const read = convertedOnce<string>(1);
  const bytes = Uint8Array.of(1);
  const first = deferred<string>();
  const second = deferred<string>();
  const stale = read(bytes, 'sheet', () => first.promise);
  await read(Uint8Array.of(2), 'sheet', async () => 'other workbook');
  const current = read(bytes, 'sheet', () => second.promise);
  first.reject(new Error('Conversion failed'));
  await expect(stale).rejects.toThrow('Conversion failed');
  expect(read(bytes, 'sheet', async () => 'unexpected retry')).toBe(current);
  second.resolve('replacement workbook');
  await expect(current).resolves.toBe('replacement workbook');
});

test('a rejection of the current entry lets the same bytes be converted again', async () => {
  const read = convertedOnce<string>(1);
  const bytes = Uint8Array.of(1);
  const failed = read(bytes, 'sheet', async () => { throw new Error('Conversion failed'); });
  await expect(failed).rejects.toThrow('Conversion failed');
  await expect(read(bytes, 'sheet', async () => 'retried workbook')).resolves.toBe('retried workbook');
});

test('a cache hit does not renew the entry’s FIFO position', async () => {
  const read = convertedOnce<string>(2);
  const bytes = Uint8Array.of(1);
  const first = read(bytes, 'sheet', async () => 'first workbook');
  await read(Uint8Array.of(2), 'sheet', async () => 'second workbook');
  expect(read(bytes, 'sheet', async () => 'unexpected retry')).toBe(first);
  await read(Uint8Array.of(3), 'sheet', async () => 'third workbook');
  await expect(read(bytes, 'sheet', async () => 'converted again')).resolves.toBe('converted again');
});
