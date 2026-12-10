import { expect, it } from 'vitest';
import { flushedWritesTimeout, processTimeout } from '../deadlines';

it('scales the successive-save deadline with the number of writes', () => {
  expect(flushedWritesTimeout(1_250)).toBe(191_025);
  expect(flushedWritesTimeout(2_500)).toBe(382_050);
});

it('uses the measured batch rate for batch saves', () => {
  expect(flushedWritesTimeout(2_500, 'batch')).toBe(150_390);
});

it('keeps the process deadline as a floor for small workloads', () => {
  expect(flushedWritesTimeout(1)).toBe(processTimeout);
  expect(flushedWritesTimeout(1, 'batch')).toBe(processTimeout);
});
