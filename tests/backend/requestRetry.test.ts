import { describe, expect, it } from 'vitest';
import { ModelError } from '../../src/backend/modelError';
import {
  busy, readJsonBody, retryDelayMs, retryDroppedRequest, retrying, shouldRetry, unreachableError,
} from '../../src/backend/requestRetry';
import { retrier } from '../../src/backend/retry';
import { errorChainText } from '../../src/domain/result';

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
  const html = '<html>Proxy error\n</html>';
  let attempts = 0;
  const run = retrier({ retries: 2, sleep: async () => undefined });
  await expect(run(async () => {
    attempts++;
    return readJsonBody(html);
  })).rejects.toMatchObject({ cause: html });
  expect(attempts).toBe(3);
});

it.each([408, 409, 429, 500, 503, 529])('classifies %i as busy', (status) => {
  expect(busy(status)).toBe(true);
});

it.each([undefined, 200, 400, 401, 403, 407, 428, 430, 499])('does not classify %s as busy', (status) => {
  expect(busy(status)).toBe(false);
});

it('retries a POST that never connected through multiple wrappers', () => {
  const connect = { code: 'ECONNREFUSED' };
  expect(retryDroppedRequest({ code: 'unreachable', cause: { cause: connect } }, 'POST')).toBe(true);
});

it('finds a connect failure through hundreds of causes and an unrelated outer code', () => {
  const cause = Array.from({ length: 400 }).reduce<unknown>((inner) => ({ cause: inner }), { code: 'ENOTFOUND' });
  expect(retryDroppedRequest({ code: 'outer', cause }, 'POST')).toBe(true);
});

it('vetoes a retry when a nested deadline accompanies a connect failure', () => {
  const error = { code: 'ECONNREFUSED', cause: { cause: { name: 'TimeoutError' } } };
  expect(retryDroppedRequest(error, 'POST', true)).toBe(false);
});

it('repeats a disconnected inference POST but not an ordinary POST', () => {
  const error = { cause: { cause: { code: 'ECONNRESET' } } };
  expect(retryDroppedRequest(error, 'POST', true)).toBe(true);
  expect(retryDroppedRequest(error, 'POST')).toBe(false);
});

it('ends at revisited objects and does not read codes from primitive causes', () => {
  const error = { code: 'unknown', cause: {} };
  error.cause = error;
  expect(retryDroppedRequest(error, 'POST')).toBe(false);
  expect(retryDroppedRequest({ cause: 'ECONNREFUSED' }, 'POST')).toBe(false);
  expect(retryDroppedRequest({ code: 'ECONNREFUSED\n' }, 'POST')).toBe(false);
});

it('keeps primitive error text and defined terminal causes', () => {
  expect(errorChainText('plain reason')).toBe('plain reason');
  expect(errorChainText(new Error('outer', { cause: null }))).toBe('outer: null');
  expect(errorChainText(new Error('outer', { cause: 'provider detail' }))).toBe('outer: provider detail');
});

it('keeps distinct error text in chain order', () => {
  const detail = new Error('provider detail');
  const inner = new Error('request failed', { cause: detail });
  expect(errorChainText(new Error('request failed', { cause: inner }))).toBe('request failed: provider detail');
});
