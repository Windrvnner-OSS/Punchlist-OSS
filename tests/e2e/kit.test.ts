// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { until } from './kit';

afterEach(() => vi.useRealTimers());

it('times out when progress stalls', async () => {
  vi.useFakeTimers();
  const start = Date.now();
  const waiting = until('a stalled step', () => false, 200, () => 1).catch((error) => {
    expect(Date.now() - start).toBe(200);
    throw error;
  });
  await Promise.all([
    expect(waiting).rejects.toThrow('timed out waiting for: a stalled step'),
    vi.advanceTimersByTimeAsync(200),
  ]);
});

it('waits beyond the stall window while progress advances', async () => {
  vi.useFakeTimers();
  const start = Date.now();
  let progress = 0;
  const waiting = until('an advancing step', () => Date.now() - start >= 600, 200, () => progress++);
  await Promise.all([expect(waiting).resolves.toBeUndefined(), vi.advanceTimersByTimeAsync(600)]);
});

it('uses a fixed deadline when there is no progress callback', async () => {
  vi.useFakeTimers();
  const start = Date.now();
  const waiting = until('a fixed step', () => Date.now() - start >= 250, 200);
  await Promise.all([
    expect(waiting).rejects.toThrow('timed out waiting for: a fixed step'),
    vi.advanceTimersByTimeAsync(200),
  ]);
});
