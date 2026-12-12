import { expect, it } from 'vitest';
import { retryDue } from '../../src/backend/documentReadRetry';

const start = Date.parse('2026-01-01T00:00:00Z');
const policy = { maxAttempts: 3, baseDelayMs: 60_000 };
const attempt = (tries: number, offset = 0) => ({ tries, at: new Date(start + offset).toISOString() });

it.each([[1, 60_000], [2, 300_000]])('waits after try %i and is ready at equality', (tries, rest) => {
  expect(retryDue(attempt(tries), policy, start + rest - 1, start)).toEqual({
    state: 'waiting', wakeAt: start + rest,
  });
  expect(retryDue(attempt(tries), policy, start + rest, start)).toEqual({ state: 'ready' });
});

it('never extends the locally bounded deadline for a future peer clock', () => {
  const ahead = attempt(2, 7_200_000);
  expect(retryDue(ahead, policy, start + 200_000, start)).toEqual({ state: 'waiting', wakeAt: start + 300_000 });
  expect(retryDue(ahead, policy, start + 300_000, start)).toEqual({ state: 'ready' });
  expect(retryDue(attempt(3, 7_200_000), policy, start, start)).toEqual({ state: 'exhausted' });
});

it('treats a credible past peer deadline as ready without a timer', () => {
  expect(retryDue(attempt(1, -30_000), policy, start + 45_000, start)).toEqual({ state: 'ready' });
});

it('ignores a peer timestamp more than one rest behind first sighting', () => {
  expect(retryDue(attempt(1, -60_001), policy, start, start)).toEqual({
    state: 'waiting', wakeAt: start + 60_000,
  });
});
