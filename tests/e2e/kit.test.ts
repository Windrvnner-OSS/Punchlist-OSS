// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { until, untilIndexed, type PcApp } from './kit';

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

/** a PC whose indexing progress answers from a script, one answer per look */
const pcAnswering = (answers: unknown[]) => ({
  backend: { docs: { poll: async () => answers.shift() } },
}) as unknown as PcApp;

it('waits for indexing until the deal reports done', async () => {
  const pc = pcAnswering([
    { ok: true, value: { done: false } },
    { ok: true, value: { done: false } },
    { ok: true, value: { done: true } },
  ]);
  await expect(untilIndexed(pc, 'deal', 5000)).resolves.toBeUndefined();
});

it('fails at once with the reason when the indexing run has stopped', async () => {
  const stopped = { ok: true, value: { done: false, stopped: true, why: 'The data room stopped answering.' } };
  const pc = pcAnswering([stopped]);
  const start = Date.now();
  const failure = 'the indexing run stopped: The data room stopped answering.';
  await expect(untilIndexed(pc, 'deal', 5000)).rejects.toThrow(failure);
  expect(Date.now() - start).toBeLessThan(1000);
});

it('names a missing reason when the indexing run has stopped without one', async () => {
  const pc = pcAnswering([{ ok: true, value: { done: false, stopped: true } }]);
  await expect(untilIndexed(pc, 'deal', 5000)).rejects.toThrow('the indexing run stopped: no reason given');
});
