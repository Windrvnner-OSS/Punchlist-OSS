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

/** a PC whose indexing progress answers from a script, one answer per look; the last answer repeats */
const pcAnswering = (answers: unknown[]) => ({
  backend: { docs: { poll: async () => (answers.length > 1 ? answers.shift() : answers[0]) } },
}) as unknown as PcApp;

const running = { ok: true, value: { done: false } };
const finished = { ok: true, value: { done: true } };
const stopped = (why?: string) => ({ ok: true, value: { done: false, stopped: true, why } });

it('waits for indexing until the deal reports done', async () => {
  const pc = pcAnswering([running, running, finished]);
  await expect(untilIndexed(pc, 'deal', 5000)).resolves.toBeUndefined();
});

it('fails with the reason when the indexing run stays stopped', async () => {
  const pc = pcAnswering([stopped('The data room stopped answering.')]);
  const failure = 'the indexing run stopped: The data room stopped answering.';
  await expect(untilIndexed(pc, 'deal', 5000)).rejects.toThrow(failure);
});

it('names a missing reason when the indexing run stopped without one', async () => {
  const pc = pcAnswering([stopped()]);
  await expect(untilIndexed(pc, 'deal', 5000)).rejects.toThrow('the indexing run stopped: no reason given');
});

it('does not fail on one look that shows a stop between two runs', async () => {
  const pc = pcAnswering([stopped(), running, finished]);
  await expect(untilIndexed(pc, 'deal', 5000)).resolves.toBeUndefined();
});
