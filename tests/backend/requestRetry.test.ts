import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloudClaudeService } from '../../src/backend/cloudClaude';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import { tokenHolder } from '../../src/backend/signInToken';
import { dropReply } from './fixtures/transportFailure';
import { ModelError } from '../../src/backend/modelError';
import {
  busy, readJsonBody, retryDelayMs, retryDroppedRequest, retrying, shouldRetry, unreachableError,
} from '../../src/backend/requestRetry';
import { retrier } from '../../src/backend/retry';
import { errorChainText } from '../../src/domain/result';

const setting = vi.hoisted(() => ({ aiRetryWait: undefined as number | undefined }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const timings = {
    ...actual.control.timings,
    get aiRetryWait() { return setting.aiRetryWait ?? actual.control.timings.aiRetryWait; },
  };
  return { ...actual, control: { ...actual.control, timings } };
});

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

const address = 'https://models.example';
const models = { fast: 'fast-model', standard: 'standard-model', thorough: 'thorough-model' };
const input = { model: 'fast', prompt: 'Question' };
const openAI = (fetch: typeof globalThis.fetch, retryMs?: number) =>
  openAiService({ base: address, models, fetch, key: 'test-token', retryMs });
const key = () => tokenHolder({ waitMs: 100, token: 'test-token' });
const cloud = (fetch: typeof globalThis.fetch) =>
  cloudClaudeService({ address, models, fetch, key: key(), route: { provider: 'vertex' } });
const north = (fetch: typeof globalThis.fetch) => northService({ address, models, fetch, token: key() });

describe('inference waits at the transport boundary', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const connectors = [
    { make: cloud, route: 'cloud' },
    { make: north, route: 'North' },
    { make: openAI, route: 'OpenAI' },
    { make: north, route: 'North continuation', continuation: true },
    { make: openAI, route: 'OpenAI continuation', continuation: true },
  ];

  it.each(connectors)(
    '$route makes two retries at the jittered 2s and 4s base waits', async ({ make, continuation }) => {
      const started = Date.now();
      const times: number[] = [];
      const service = make(async (_url, init) => {
        if (init?.method !== 'POST') return Response.json({ output: [] });
        times.push(Date.now() - started);
        return new Response(null, { status: 503 });
      });
      const request = continuation ? service.converse!({ ...input, conversation: 'stored-turn' })
        : service.complete(input);
      const result = expect(request).rejects.toMatchObject({ code: 'unreachable', status: 503 });
      await vi.runAllTimersAsync();
      await result;
      expect(times).toEqual([0, 1750, 5250]);
    },
  );

  it('waits for service guidance untouched before using the explicit local override', async () => {
    const started = Date.now();
    const times: number[] = [];
    const service = openAI(async () => {
      times.push(Date.now() - started);
      if (times.length === 1) return new Response(null, { status: 429, headers: { 'retry-after': '3' } });
      return new Response(null, { status: 503 });
    }, 800);
    const result = expect(service.complete(input)).rejects.toMatchObject({ status: 503 });
    await vi.runAllTimersAsync();
    await result;
    expect(times).toEqual([0, 3000, 4400]);
  });

  it('waits the control file base for a non-inference read too', async () => {
    const started = Date.now();
    const times: number[] = [];
    const service = north(async () => {
      times.push(Date.now() - started);
      return times.length === 1 ? new Response(null, { status: 503 }) : Response.json({});
    });
    const result = service.checkSignIn!();
    await vi.runAllTimersAsync();
    await result;
    expect(times).toEqual([0, 1750]);
  });

  it.each(connectors.slice(0, 3))('$route takes its base wait from timings.aiRetryWait', async ({ make }) => {
    setting.aiRetryWait = 3000;
    try {
      const started = Date.now();
      const times: number[] = [];
      const service = make(async (_url, init) => {
        if (init?.method !== 'POST') return Response.json({ output: [] });
        times.push(Date.now() - started);
        return new Response(null, { status: 503 });
      });
      const result = expect(service.complete(input)).rejects.toMatchObject({ status: 503 });
      await vi.runAllTimersAsync();
      await result;
      expect(times).toEqual([0, 2625, 7875]);
    } finally {
      setting.aiRetryWait = undefined;
    }
  });
});

it('does not replay a remote conversation turn whose response disconnects', async () => {
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method !== 'POST') return Response.json({ output: [] });
    return dropReply('in the body', Response.json({}));
  });
  await expect(openAI(fetch, 1).converse!({ ...input, conversation: 'stored-turn' }))
    .rejects.toMatchObject({ code: 'unreachable' });
  expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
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
