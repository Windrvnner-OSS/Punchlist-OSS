// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LATE, settledWithin } from '../../src/host/boundedWait';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('gives the value of a promise that settles in time, and leaves no timer behind', async () => {
  const value = settledWithin(new Promise<number>((resolve) => setTimeout(() => resolve(7), 100)), 1_000);
  await vi.advanceTimersByTimeAsync(100);
  expect(await value).toBe(7);
  expect(vi.getTimerCount()).toBe(0);
});

it('gives LATE when the time runs out first', async () => {
  const value = settledWithin(new Promise<number>(() => undefined), 1_000);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await value).toBe(LATE);
});

it('passes on the rejection of a promise that fails in time', async () => {
  const failing = settledWithin(Promise.reject(new Error('socket reset')), 1_000);
  await expect(failing).rejects.toThrow('socket reset');
});
