import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloudClaudeService } from '../../src/backend/cloudClaude';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import { tokenHolder } from '../../src/backend/signInToken';
import { ModelError } from '../../src/backend/modelError';
import {
  busy, readJsonBody, refusedCredential, type RetryAttempt, retryDelayMs, retryDroppedRequest, retrying,
  shouldRetry, unreachableError,
} from '../../src/backend/requestRetry';
import { auditScale } from '../fixtures/auditScale';
import { retrier } from '../../src/backend/retry';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { errorText } from '../../src/domain/result';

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

it.each([
  ['busy', 503],
  ['drop', 529],
  ['renew', 503],
] as const)('records a %s attempt with its HTTP %i diagnostic before success', async (kind, status) => {
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    const body = 'Provider diagnostic: temporarily unavailable\nPlease try again.';
    const reply = new Response(body, { status });
    const error = new ModelError(`HTTP ${reply.status}`, await reply.text(), { status });
    const outcomes = [{ kind, error }, { kind: 'done', value: 'ready' }] as const;
    let index = 0;
    await expect(retrying(async () => outcomes[index++], {
      tries: 1, firstMs: 0, wait: async () => undefined,
    })).resolves.toBe('ready');
    expect(notes).toEqual([
      { what: 'retrying a model request', text: expect.stringContaining(body) },
    ]);
  } finally {
    installErrorNotes(undefined);
  }
});

it('passes the terminal error to the caller without recording it again', async () => {
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    const first = new Error('first failure');
    const last = new Error('last failure');
    const errors = [first, last];
    let index = 0;
    await expect(retrying(async () => ({ kind: 'busy', error: errors[index++] }), {
      tries: 1, firstMs: 0, wait: async () => undefined,
    })).rejects.toBe(last);
    expect(notes).toEqual([{ what: 'retrying a model request', text: 'first failure' }]);
  } finally {
    installErrorNotes(undefined);
  }
});

it('preserves specialized terminal errors and their diagnostic fields while redacting', async () => {
  const secret = 'fixture-request-key';
  const nested = new TypeError(`TLS rejected ${secret}`);
  const aggregate = new AggregateError([nested], 'all connections failed', { cause: nested });
  const terminal = Object.assign(new ModelError(`connection failed for ${secret}`, aggregate, {
    status: 503, code: 'unreachable', retryAfterMs: 4, retryable: false, providerCode: 'network',
  }), { provider: 'test-provider', model: 'test-model', diagnostic: `request ${secret} timed out` });
  const result = retrying(async () => ({ kind: 'drop', error: terminal, secrets: [secret] }), {
    tries: 1, firstMs: 0, wait: async () => undefined,
  });
  await result.then(() => expect.unreachable('expected retries to exhaust'), (error: unknown) => {
    expect(errorText(error).includes(secret)).toBe(false);
    expect(errorText(error)).toContain('connection failed for ***');
    expect(error).toBeInstanceOf(ModelError);
    expect(error).toMatchObject({
      status: 503, code: 'unreachable', retryAfterMs: 4, retryable: false, providerCode: 'network',
      provider: 'test-provider', model: 'test-model', diagnostic: 'request *** timed out',
    });
    const cause = (error as ModelError).cause as AggregateError;
    expect(cause).toBeInstanceOf(AggregateError);
    expect(cause.cause).toBeInstanceOf(TypeError);
    expect(cause.errors[0]).toBe(cause.cause);
  });
});

it('redacts a deep terminal cause chain and preserves its cycle', async () => {
  const secret = 'fixture-request-key';
  const leaf = new Error(`network leaf ${secret}`);
  let terminal = leaf;
  for (let depth = 0; depth < 10_000; depth++) terminal = new Error('transport wrapper', { cause: terminal });
  leaf.cause = terminal;
  const result = retrying(async () => ({ kind: 'drop', error: terminal, secrets: [secret] }), {
    tries: 0, firstMs: 0,
  });
  await result.then(() => expect.unreachable('expected retries to exhaust'), (error: unknown) => {
    expect(errorText(error)).toBe('transport wrapper: network leaf ***');
    let cause = error as Error;
    for (let depth = 0; depth < 10_000; depth++) cause = cause.cause as Error;
    expect(cause.cause).toBe(error);
    expect(leaf.message).toBe(`network leaf ${secret}`);
  });
});

it('redacts displayed text from accessor-backed transport causes', async () => {
  const secret = 'fixture-request-key';
  class PeerFailure {
    #quotaReason = 'quota' as const;
    get reason() {
      return this.#quotaReason;
    }
    get message() {
      return `peer rejected ${secret} before disconnecting`;
    }
  }
  const peer = new PeerFailure();
  const nested = Object.defineProperty(new TypeError('TLS failed', { cause: peer }), 'message', {
    get: () => `TLS rejected ${secret} during handshake`,
  });
  const terminal = new AggregateError([nested], 'all connections failed');
  const result = retrying(async () => ({ kind: 'drop', error: terminal, secrets: [secret] }), {
    tries: 1, firstMs: 0, wait: async () => undefined,
  });
  await result.then(() => expect.unreachable('expected retries to exhaust'), (error: unknown) => {
    const text = errorText(error);
    expect(text.includes(secret)).toBe(false);
    expect(text).toContain('TLS rejected *** during handshake');
    expect(text).toContain('peer rejected *** before disconnecting');
    const cause = (error as AggregateError).errors[0].cause as PeerFailure;
    expect(cause).toBeInstanceOf(PeerFailure);
    expect(cause.reason).toBe('quota');
  });
});

it('redacts credential keys in the rendered text of a structured cause', async () => {
  const secret = 'fixture-request-key';
  const cause = { [secret]: 'invalid credential', attempt: 2, '***': 'already masked' };
  const terminal = new Error('peer refused connection', { cause });
  const result = retrying(async () => ({ kind: 'drop', error: terminal, secrets: [secret] }), {
    tries: 1, firstMs: 0, wait: async () => undefined,
  });
  await result.then(() => expect.unreachable('expected retries to exhaust'), (error: unknown) => {
    const text = errorText(error);
    expect(text.includes(secret)).toBe(false);
    expect(text).toContain('invalid credential');
    expect((error as Error).cause).toEqual({ '*** (1)': 'invalid credential', attempt: 2, '***': 'already masked' });
  });
});

it('redacts enumerable diagnostic getters in retry notes and terminal errors', async () => {
  const secret = 'fixture-request-key';
  const time = new Date('2026-01-01T00:00:00.000Z');
  const cause = {
    time,
    get detail() {
      return `peer echoed ${secret}`;
    },
  };
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    const terminal = new Error('socket refused', { cause });
    const result = retrying(async () => ({ kind: 'drop', error: terminal, secrets: [secret] }), {
      tries: 1, firstMs: 0, wait: async () => undefined,
    });
    const text = 'socket refused: {"time":"2026-01-01T00:00:00.000Z","detail":"peer echoed ***"}';
    await result.then(() => expect.unreachable('expected retries to exhaust'), (error: unknown) => {
      expect(errorText(error)).toBe(text);
      expect(((error as Error).cause as typeof cause).time.toISOString()).toBe(time.toISOString());
    });
    expect(notes).toEqual([{ what: 'retrying a model request', text }]);
  } finally {
    installErrorNotes(undefined);
  }
});

it('tags a retry note even when the underlying provider tag is read-only', async () => {
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    const error = new Error('socket refused');
    Object.defineProperty(error, 'provider', { value: 'transport' });
    const attempts: RetryAttempt<string>[] = [
      { kind: 'drop', error, secrets: ['fixture-request-key'] },
      { kind: 'done', value: 'ready' },
    ];
    let index = 0;
    await expect(retrying(async () => attempts[index++], {
      provider: 'test-provider', model: 'test-model', tries: 1, firstMs: 0, wait: async () => undefined,
    })).resolves.toBe('ready');
    expect(notes).toEqual([{ what: 'retrying a model request', text: 'test-provider (test-model): socket refused' }]);
  } finally {
    installErrorNotes(undefined);
  }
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

describe('a refused credential keeps the provider words', () => {
  it('records why an open body could not be read when the request is cut', async () => {
    const stop = new AbortController();
    const body = new TransformStream<Uint8Array>();
    let cause: unknown;
    const reading = refusedCredential(new Response(body.readable, { status: 401 }), [], stop.signal);
    const recorded = reading.then((error) => { cause = error.cause; });
    stop.abort(new Error('request deadline'));
    try {
      await vi.waitFor(() => expect(cause).toMatchObject({
        message: '(the reply could not be read: request deadline)',
      }));
    } finally {
      await body.writable.close();
      await recorded;
    }
  });

  it('keeps a whitespace-only body as the cause', async () => {
    const error = await refusedCredential(new Response(' \n', { status: 401 }), []);
    expect(error.cause).toMatchObject({ message: ' \n' });
  });

  it('keeps the redacted body as the cause in 2,400 refusals, and says why an unread body is missing', async () => {
    for (const index of auditScale((index) => index)) {
      const body = `  Provider says token expired at diagnostic-${index} for secret-${index % 7}\n`;
      const error = await refusedCredential(new Response(body, { status: 401 }), [`secret-${index % 7}`]);
      expect(error.message).toBe('HTTP 401: credential refused');
      expect((error.cause as Error).message).toBe(
        `  Provider says token expired at diagnostic-${index} for ***\n`,
      );
    }
    const stream = new ReadableStream({ pull: (controller) => controller.error(new Error('socket hung up')) });
    const unreadable = new Response(stream, { status: 403 });
    const error = await refusedCredential(unreadable, ['x']);
    expect((error.cause as Error).message).toContain('socket hung up');
    expect((await refusedCredential(new Response('', { status: 401 }), [])).cause).toBeUndefined();
  });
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
  expect(errorText('plain reason')).toBe('plain reason');
  expect(errorText(new Error('outer', { cause: null }))).toBe('outer: null');
  expect(errorText(new Error('outer', { cause: 'provider detail' }))).toBe('outer: provider detail');
});

it('keeps distinct error text in chain order', () => {
  const detail = new Error('provider detail');
  const inner = new Error('request failed', { cause: detail });
  expect(errorText(new Error('request failed', { cause: inner }))).toBe('request failed: provider detail');
});
