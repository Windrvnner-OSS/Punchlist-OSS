import { describe, expect, it, vi } from 'vitest';
import { ModelError } from '../../src/backend/modelError';
import { busy, readJsonBody, retryDelayMs, retrying, shouldRetry, unreachableError } from '../../src/backend/requestRetry';
import { retrier } from '../../src/backend/retry';
import { installErrorNotes } from '../../src/ports/errorNotes';

describe('connector retry policy', () => {
  const now = Date.UTC(2026, 0, 1);
  it.each([
    ['3', 3000],
    ['0', 0],
    ['Thu, 01 Jan 2026 00:00:05 GMT', 5000],
    ['Wed, 31 Dec 2025 23:59:59 GMT', undefined],
    ['3600', 60_000],
    ['invalid', undefined],
  ])('reads Retry-After %s', (header, expected) => {
    expect(retryDelayMs(new Headers({ 'retry-after': header }), now)).toBe(expected);
  });

  it('honors millisecond guidance on the route that reads it', () => {
    const headers = new Headers({ 'retry-after-ms': '123', 'retry-after': '8' });
    expect(retryDelayMs(headers, now, true)).toBe(123);
    expect(retryDelayMs(headers, now)).toBe(8000);
  });

  it.each([200, 409, 503])('honors a retry directive on HTTP %s', (status) => {
    expect(shouldRetry(status, new Headers({ 'x-should-retry': 'true' }))).toBe(true);
    expect(shouldRetry(status, new Headers({ 'x-should-retry': 'false' }))).toBe(false);
    expect(shouldRetry(status, new Headers())).toBe(status !== 200);
  });

  it('keeps the original error as the cause of an unreachable failure', () => {
    const cause = new Error('socket closed');
    const error = unreachableError('Could not reach the service', cause);
    expect(error).toBeInstanceOf(ModelError);
    expect(error).toMatchObject({ code: 'unreachable', cause });
  });
});

it('jitter shortens only backoff and preserves separate drop and busy budgets', async () => {
  const waits: number[] = [];
  const outcomes = [
    { kind: 'drop', error: new Error('socket stopped') },
    { kind: 'busy', error: new Error('rate limited'), after: 1800 },
    { kind: 'busy', error: new Error('rate limited') },
    { kind: 'done', value: 'ready' },
  ] as const;
  let index = 0;
  const result = await retrying(async () => outcomes[index++], {
    tries: 2, dropTries: 1, firstMs: 1000, random: () => 0.5,
    wait: async (ms) => { waits.push(ms); },
  });
  expect(result).toBe('ready');
  expect(waits).toEqual([875, 1800, 1750]);
});

it('keeps a successful HTML response whole and lets the outer policy retry it', async () => {
  const bodies = ['<html>Proxy error\nFirst</html>', '<html>Still down</html>', '<html>Last error</html>'];
  const record = vi.fn();
  installErrorNotes(record);
  try {
    let attempts = 0;
    const run = retrier({ retries: 2, sleep: async () => undefined });
    await expect(run(async () => readJsonBody(bodies[attempts++]))).rejects.toMatchObject({ cause: bodies[2] });
    expect(attempts).toBe(3);
    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[0][0].text).toContain(bodies[0]);
    expect(record.mock.calls[1][0].text).toContain(bodies[1]);
  } finally {
    installErrorNotes(undefined);
  }
});

it.each([408, 409, 429, 500, 503, 529])('classifies %i as busy', (status) => {
  expect(busy(status)).toBe(true);
});

it.each([undefined, 200, 400, 401, 403, 407, 428, 430, 499])('does not classify %s as busy', (status) => {
  expect(busy(status)).toBe(false);
});
