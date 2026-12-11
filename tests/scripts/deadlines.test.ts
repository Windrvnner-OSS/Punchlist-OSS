import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { flushedWritesTimeout, processTimeout, waitedTestTimeout, waitForStep } from '../deadlines';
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

it('leaves 20 seconds outside the waits in the unattached host indexing test', () => {
  const source = readFileSync(new URL('../host/hostWorkStartup.ts', import.meta.url), 'utf8');
  const indexingTest = source.split("test('unattached host finishes indexing")[1].split('\n}, waitedTestTimeout);')[0];
  const stepTimeouts = Array.from(indexingTest.matchAll(/await waitForStep\([^\n]+?(?:, ([\d_]+))?\);/g));
  const pollTimeouts = Array.from(indexingTest.matchAll(/\}, \{ timeout: ([\d_]+), message:/g));
  expect(stepTimeouts).toHaveLength(Array.from(indexingTest.matchAll(/\bwaitForStep\(/g)).length);
  expect(pollTimeouts).toHaveLength(Array.from(indexingTest.matchAll(/\bvi\.waitFor\(/g)).length);
  expect([...stepTimeouts, ...pollTimeouts]).toHaveLength(4);
  const total = [...stepTimeouts, ...pollTimeouts].reduce((sum, [, timeout]) =>
    sum + (timeout ? Number(timeout.replaceAll('_', '')) : processTimeout / 2), 0);
  expect(total).toBeLessThanOrEqual(waitedTestTimeout - 20_000);
});
