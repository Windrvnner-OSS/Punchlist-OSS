import { expect, it } from 'vitest';
import { flushedWritesTimeout, processTimeout, waitForStep } from '../deadlines';
import { gate } from '../fixtures/gate';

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

it('names the stalled step when a gate never resolves', async () => {
  const lookupStarted = gate<void>();
  await expect(waitForStep(lookupStarted.promise, 'key information lookup to start', 10))
    .rejects.toThrow('Timed out after 10 ms waiting for key information lookup to start');
}, 250);
