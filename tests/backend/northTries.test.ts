// @vitest-environment node
// Editing the control file's `limits.busyTries`, `limits.dropTries` and `timings.processWait` changes how often
// North is asked again when it is busy or drops a request, and how long an uploaded file may be processed.
import { FAST_QUESTION as question } from './connectorAgentKit';
import { describe, expect, it, vi } from 'vitest';
import { northService } from '../../src/backend/north';
import { tokenHolder } from '../../src/backend/signInToken';
import { answer, json, MODELS, withoutCleanup } from './northKit';
import { modelWorkbookFixture } from './fixtures/modelWorkbook';
import { DROP_PHASES, dropReply, timedOutBody } from './fixtures/transportFailure';

const setting = vi.hoisted(() => ({ busyTries: 3, dropTries: 2, processWait: 5 * 60_000 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = {
    ...actual.control.limits,
    get busyTries() { return setting.busyTries; },
    get dropTries() { return setting.dropTries; },
  };
  const timings = { ...actual.control.timings, get processWait() { return setting.processWait; } };
  return { ...actual, control: { ...actual.control, limits, timings } };
});

const service = (fetch: typeof globalThis.fetch, more: Partial<Parameters<typeof northService>[0]> = {}) =>
  northService({
    address: 'https://north.example', token: tokenHolder({ token: 'good-token' }), models: MODELS,
    fetch: withoutCleanup(fetch),
    sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 1)), pollMs: 1, ...more,
  });

describe('a call North cannot take or loses', () => {
  it.each([1, 3, 5])('is made %i times while North says it is busy', async (tries) => {
    setting.busyTries = tries;
    let asked = 0;
    const busy = (async () => { asked++; return json({ detail: 'busy' }, 503); }) as typeof globalThis.fetch;
    await expect(service(busy).checkSignIn!()).rejects.toMatchObject({ code: 'unreachable' });
    expect(asked).toBe(tries);
    setting.busyTries = 3;
  });

  it.each([0, 2, 4])('is asked again %i times after the connection drops', async (again) => {
    setting.dropTries = again;
    let asked = 0;
    const dropped = (async () => { asked++; throw new TypeError('fetch failed'); }) as typeof globalThis.fetch;
    await expect(service(dropped).checkSignIn!()).rejects.toMatchObject({ code: 'unreachable' });
    expect(asked).toBe(again + 1);
    setting.dropTries = 2;
  });
});

describe('North error context', () => {
  it('keeps the context of a failure but never a credential echoed in it', async () => {
    const north = service(async () => json(
      { error_code: 'invalid_request', message: 'bad', context: { authorization: 'Bearer good-token' } }, 400,
    ));
    const failure = north.complete(question);
    await expect(failure).rejects.toThrow('"authorization"');
    await expect(failure).rejects.not.toThrow('good-token');
  });
});

describe('North chat error context', () => {
  it('never keeps a credential echoed in the context of a chat that did not finish', async () => {
    const north = service(async () => json({
      conversation_id: 'conv_1', finish_reason: 'ERROR', messages: [],
      error: { error_code: 'internal_error', message: 'it broke', context: { authorization: 'Bearer good-token' } },
    }));
    await expect(north.complete(question)).rejects.toThrow('"authorization"');
    await expect(north.complete(question)).rejects.not.toThrow('good-token');
  });
});

describe('North chat with no finish_reason (optional in the reference)', () => {
  const text = [{ role: 'assistant', content: 'an answer' }];

  it('is an answer when it carries no error', async () => {
    const north = service(async () => json({ conversation_id: 'conv_1', messages: text }));
    expect(await north.complete(question)).toBe('an answer');
  });

  it('is a failure naming the error it carries', async () => {
    const north = service(async () => json({
      conversation_id: 'conv_1', messages: text, error: { error_code: 'PROVIDER_API_ERROR', message: 'it broke' },
    }));
    await expect(north.complete(question)).rejects.toThrow('PROVIDER_API_ERROR: it broke');
  });
});

describe('North chat credential', () => {
  it('redacts the credential the request was sent with, not a renewed one, and never waits again', async () => {
    let gets = 0;
    const rotating = {
      ...tokenHolder({ token: 'old-token' }),
      // the cleanup of the stored conversation asks with `get(0)`; only the waiting asks are counted
      get: async (wait?: number) => (wait === 0 || ++gets > 1 ? 'new-token' : 'old-token'),
    };
    const north = northService({
      address: 'https://north.example', token: rotating, models: MODELS,
      fetch: withoutCleanup(async () => json({
        conversation_id: 'conv_1', finish_reason: 'ERROR', messages: [],
        error: {
          error_code: 'internal_error', message: 'it broke', context: { authorization: 'Bearer old-token' },
        },
      })),
    });
    await expect(north.complete(question)).rejects.not.toThrow('old-token');
    expect(gets).toBe(1);
  });
});

describe('North file deletion', () => {
  it('reports a delete receipt that says deleted: false', async () => {
    const north = service(async () => json({ id: 'file_1', deleted: false }), { sleep: async () => {} });
    await expect(north.remove!('file_1')).rejects.toThrow('did not delete file file_1');
  });
});

describe('North chat that did not finish', () => {
  it.each(['ERROR', 'ERROR_LIMIT', 'TIMEOUT', 'QUEUED', 'USER_CANCEL'])(
    'names %s with the error code and context', async (finish) => {
      const north = service(async () => json({
        conversation_id: 'conv_1', finish_reason: finish, messages: [],
        error: { error_code: 'internal_error', message: 'it broke', context: { step: 3 } },
      }));
      await expect(north.complete(question)).rejects.toThrow(
        `did not finish the reply (${finish} internal_error: it broke (context: {"step":3}))`,
      );
    },
  );
});

describe('North inference transport', () => {
  it.each([
    [408, {}], [500, { error_code: 'internal_error' }], [429, { error_code: 'rate_limit_error', is_retryable: false }],
    [502, null], [504, {}], [503, { error_code: 'internal_error' }],
  ])('does not retry status %i: only rate_limit_error and overloaded_error are retryable', async (status, body) => {
    let attempts = 0;
    const north = service(async () => {
      attempts++;
      return json(body, status);
    }, { busyTries: 3, sleep: async () => {} });
    await expect(north.complete(question)).rejects.toMatchObject({ status });
    expect(attempts).toBe(1);
  });

  it.each([
    [429, 3, { error_code: 'rate_limit_error' }], [503, 1, { error_code: 'overloaded_error' }],
  ])('reports busy status %i as unreachable after %i attempts', async (status, busyTries, body) => {
    let attempts = 0;
    const north = service(async (_url, init) => {
      expect(init?.method).toBe('POST');
      attempts++;
      return json(body, status);
    }, { busyTries, sleep: async () => {} });
    await expect(north.complete(question)).rejects.toMatchObject({ code: 'unreachable', status });
    expect(attempts).toBe(busyTries);
  });

  it.each([
    ['no guidance', null, {}, [2000, 4000]],
    ['zero seconds', '0', {}, [0, 0]],
    ['body guidance', null, { details: { retry_after_seconds: 5 } }, [5000, 5000]],
    ['invalid guidance', '-1', {}, [2000, 4000]],
    ['array guidance', null, { details: { retry_after_seconds: [] } }, [2000, 4000]],
    ['false guidance', null, { details: { retry_after_seconds: false } }, [2000, 4000]],
    ['true guidance', null, { details: { retry_after_seconds: true } }, [2000, 4000]],
    ['long guidance', '120', {}, [60_000, 60_000]],
  ])('waits between busy replies with %s', async (_label, header, body, expected) => {
    const waits: number[] = [];
    const north = service(async () => {
      const reply = json(body, 503);
      if (header !== null) reply.headers.set('Retry-After', header);
      return reply;
    }, { busyTries: 3, sleep: async (ms) => { waits.push(ms); } });
    await expect(north.complete(question)).rejects.toMatchObject({ code: 'unreachable' });
    expect(waits).toHaveLength(2);
    if (expected[0] === 2000) {
      expect(waits[0]).toBeGreaterThanOrEqual(1500);
      expect(waits[0]).toBeLessThanOrEqual(2000);
      expect(waits[1]).toBeGreaterThanOrEqual(3000);
      expect(waits[1]).toBeLessThanOrEqual(4000);
    } else {
      expect(waits).toEqual(expected);
    }
  });

  it('uses an HTTP date without jitter', async () => {
    const now = Date.UTC(2026, 0, 1);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const replies = [
        new Response(null, { status: 429, headers: { 'retry-after': new Date(now + 5000).toUTCString() } }),
        answer(),
      ];
      const waits: number[] = [];
      const north = service(async () => replies.shift()!, { sleep: async (ms) => { waits.push(ms); } });
      await expect(north.complete(question)).resolves.toBe('second answer');
      expect(waits).toEqual([5000]);
    } finally {
      clock.mockRestore();
    }
  });

  it('uses the second backoff wait when the service gives guidance only for the first retry', async () => {
    const replies = [new Response(null, { status: 429, headers: { 'Retry-After': '7' } }), json({}, 503), answer()];
    const waits: number[] = [];
    const north = service(async () => replies.shift()!, { sleep: async (ms) => { waits.push(ms); } });
    await expect(north.complete(question)).resolves.toBe('second answer');
    expect(waits).toHaveLength(2);
    expect(waits[0]).toBe(7000);
    expect(waits[1]).toBeGreaterThanOrEqual(3000);
    expect(waits[1]).toBeLessThanOrEqual(4000);
  });

  it('does not retry an ordinary 400', async () => {
    let attempts = 0;
    const north = service(async () => {
      attempts++;
      return json({ error_code: 'bad_request', message: 'invalid parameter' }, 400);
    });
    await expect(north.complete(question)).rejects.toMatchObject({ status: 400, northCode: 'bad_request' });
    expect(attempts).toBe(1);
  });

  it('does not retry or sign out on a permission refusal with a retry hint', async () => {
    const token = tokenHolder({ token: 'unchanged', waitMs: 0 });
    const credentials: (string | null)[] = [];
    const north = service(async (_url, init) => {
      credentials.push(new Headers(init?.headers).get('authorization'));
      return credentials.length === 1 ? json({ is_retryable: true }, 403) : answer();
    }, { token });
    await expect(north.complete(question)).rejects.toMatchObject({ status: 403 });
    expect(token.signedIn()).toBe(true);
    await expect(north.complete(question)).resolves.toBe('second answer');
    expect(credentials).toEqual(['Bearer unchanged', 'Bearer unchanged']);
  });

  it('keeps the North permission refusal when its error body times out', async () => {
    const token = tokenHolder({ token: 'unchanged', waitMs: 0 });
    let attempts = 0;
    const refusal = new Response(null, { status: 403, headers: { 'x-north-error-code': 'NO_ACCESS' } });
    const north = service(async () => ++attempts === 1 ? timedOutBody(refusal) : answer(), { token });
    const error = await north.complete(question).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ status: 403, northCode: 'NO_ACCESS', retryable: false });
    expect(error).not.toHaveProperty('code', 'unreachable');
    expect(attempts).toBe(1);
    expect(await token.get()).toBe('unchanged');
  });

  it('drops a credential refused by 401 even when its error body times out', async () => {
    const token = tokenHolder({ token: 'old', waitMs: 0, needed: () => token.set('new') });
    const credentials: (string | null)[] = [];
    const north = service(async (_url, init) => {
      credentials.push(new Headers(init?.headers).get('authorization'));
      return credentials.length === 1 ? timedOutBody(new Response(null, { status: 401 })) : answer();
    }, { token });
    await expect(north.complete(question)).resolves.toBe('second answer');
    expect(credentials).toEqual(['Bearer old', 'Bearer new']);
  });

  it.each(DROP_PHASES)('retries a new inference request whose reply drops %s', async (phase) => {
    let attempts = 0;
    const north = service(async () => ++attempts === 1 ? dropReply(phase, answer()) : answer());
    await expect(north.complete(question)).resolves.toBe('second answer');
    expect(attempts).toBe(2);
  });

  it('reports a dropped inference reply as unreachable after the drop budget is exhausted', async () => {
    let attempts = 0;
    const north = service(async () => {
      attempts++;
      return dropReply('in the body', answer());
    }, { dropTries: 1 });
    await expect(north.complete(question)).rejects.toMatchObject({ code: 'unreachable' });
    expect(attempts).toBe(2);
  });

  it('leaves a submitted conversation turn alone when its successful response drops', async () => {
    const messages: string[] = [];
    const north = service(async (url, init) => {
      const request = new Request(url, init);
      expect(new URL(request.url).pathname).toBe('/api/v1/chat');
      const turn = await request.json() as { conversation?: { id: string }; messages: { content: string }[] };
      if (messages.length > 0) expect(turn.conversation?.id).toBe('conv_1');
      messages.push(...turn.messages.map((message) => message.content));
      return messages.length === 2 ? dropReply('in the body', answer()) : answer();
    });
    const first = await north.converse!({ ...question, prompt: 'first' });
    const next = north.converse!({ ...question, prompt: 'second', conversation: first.conversation });
    await expect(next).rejects.toMatchObject({ code: 'unreachable' });
    expect(messages).toEqual(['first', 'second']);
  });

  it.each(DROP_PHASES)('does not create a second PDF when the upload reply drops %s', async (phase) => {
    const uploads: string[] = [];
    const north = service(async (url, init) => {
      const request = new Request(url, init);
      expect(new URL(request.url).pathname).toBe('/api/v1/files');
      expect(request.method).toBe('POST');
      const file = (await request.formData()).get('file') as File;
      uploads.push(await file.text());
      return dropReply(phase, json({ id: 'file_1', status: 'processed' }));
    });
    const file = { name: 'Memo.pdf', bytes: new TextEncoder().encode('%PDF-1.7 memo') };
    await expect(north.upload(file)).rejects.toMatchObject({ code: 'unreachable' });
    expect(uploads).toEqual(['%PDF-1.7 memo']);
  });

  it('ready waits for the status of a file someone else uploaded and never removes it', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(json({ id: 'theirs', status: 'uploaded' }))
      .mockResolvedValueOnce(json({ id: 'theirs', status: 'processed' }));
    const north = service(fetch, { sleep: async () => {} });
    await north.ready!('theirs');
    expect(fetch.mock.calls.map(([url, init]) => [init?.method, new URL(String(url)).pathname])).toEqual([
      ['GET', '/api/v1/files/theirs'],
      ['GET', '/api/v1/files/theirs'],
    ]);
  });

  it('ready throws when the file could not be processed, and removes nothing', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(json({ id: 'theirs', status: 'error', status_details: 'unreadable PDF' }));
    const north = service(fetch, { sleep: async () => {} });
    await expect(north.ready!('theirs')).rejects.toThrow('unreadable PDF');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('retries a dropped processing lookup and removes the original upload if processing fails', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(json({ id: 'original/id', status: 'processing' }))
      .mockResolvedValueOnce(dropReply('in the body', json({ id: 'original/id', status: 'processing' })))
      .mockResolvedValueOnce(json({ id: 'different-id', status: 'error', status_details: 'unreadable PDF' }))
      .mockResolvedValueOnce(json({}));
    const north = service(fetch, { dropTries: 1, sleep: async () => {} });
    const file = { name: 'Memo.pdf', bytes: new TextEncoder().encode('%PDF-1.7 memo') };

    await expect(north.upload(file)).rejects.toThrow('could not read Memo.pdf: unreadable PDF');
    expect(fetch.mock.calls.map(([url, init]) => [init?.method, new URL(String(url)).pathname])).toEqual([
      ['POST', '/api/v1/files'],
      ['GET', '/api/v1/files/original%2Fid'],
      ['GET', '/api/v1/files/original%2Fid'],
      ['DELETE', '/api/v1/files/original%2Fid'],
    ]);
  });

  it('uploads all bytes of a 2,000-row, 40-column workbook', async () => {
    const grid = Array.from({ length: 2000 }, (_, row) => [
      `Invoice ${row + 1}`,
      ...Array.from({ length: 39 }, (_, column) => ((row + 1) * (column + 1) / 100).toFixed(2)),
    ]);
    const sheets = [{ name: 'Invoice ledger', grid }];
    const bytes = modelWorkbookFixture(sheets);
    const convert = Object.assign(async () => '', { id: 'stand-in', sheets: async () => sheets });
    const north = service(async (url, init) => {
      const request = new Request(url, init);
      expect(new URL(request.url).pathname).toBe('/api/v1/files');
      const file = (await request.formData()).get('file') as File;
      expect(file.name).toBe('Model.xlsx');
      expect(Buffer.from(await file.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
      return json({ id: 'file_1', status: 'processed' });
    }, { convert });
    await expect(north.upload({ name: 'Model.xlsx', bytes })).resolves.toBe('file_1');
  });

  it.each([429, 503])('recovers after a single busy reply with status %i', async (status) => {
    let attempts = 0;
    const north = service(async () => ++attempts === 1 ? json({ message: 'try again' }, status) : answer());
    await expect(north.complete(question)).resolves.toBe('second answer');
    expect(attempts).toBe(2);
  });

  it.each([[200, 1], [429, 2], [503, 2]])('makes %i status take %i attempts when the body reports a timeout', async (
    status, expectedAttempts,
  ) => {
    const response = new Response(null, { status, headers: { 'Retry-After': '7' } });
    const fetch = vi.fn()
      .mockResolvedValueOnce(timedOutBody(response))
      .mockResolvedValueOnce(answer());
    const waits: number[] = [];
    const north = service(fetch, { sleep: async (ms) => { waits.push(ms); } });
    const pending = north.complete(question);
    if (expectedAttempts === 1) await expect(pending).rejects.toMatchObject({ code: 'unreachable' });
    else await expect(pending).resolves.toBe('second answer');
    expect(fetch).toHaveBeenCalledTimes(expectedAttempts);
    expect(waits).toEqual(expectedAttempts === 1 ? [] : [7000]);
  });

  it.each([[200, 1], [429, 2], [503, 2]])('makes %i status take %i attempts after the deadline', async (
    status, expectedAttempts,
  ) => {
    let attempts = 0;
    const north = service(async (_url, init) => {
      if (++attempts > 1) return answer();
      const signal = init?.signal;
      const body = new ReadableStream({
        start(controller) {
          signal?.addEventListener('abort', () => controller.error(new TypeError('terminated')), { once: true });
        },
      });
      return new Response(body, { status });
    }, { timeoutMs: 20 });
    const pending = north.complete(question);
    if (expectedAttempts === 1) await expect(pending).rejects.toMatchObject({ code: 'unreachable' });
    else await expect(pending).resolves.toBe('second answer');
    expect(attempts).toBe(expectedAttempts);
  });
});

it('gives up on a file still processing after timings.processWait', async () => {
  vi.useFakeTimers();
  const previous = setting.processWait;
  setting.processWait = 30;
  const requests: string[] = [];
  const processing: typeof fetch = async (url, init) => {
    requests.push(`${init?.method} ${new URL(String(url)).pathname}`);
    if (init?.method === 'DELETE') return json({});
    return json({ id: 'file_1', status: 'processing' });
  };
  const delay = 10;
  const north = service(processing, {
    pollMs: delay, sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  });
  const pending = north.upload({ name: 'Memo.pdf', bytes: new Uint8Array([1, 2, 3]) });
  const completion = Promise.allSettled([pending]);
  try {
    await vi.advanceTimersByTimeAsync(2 * delay);
    const poll = 'GET /api/v1/files/file_1';
    expect(requests).toEqual(['POST /api/v1/files', poll, poll]);
    await vi.advanceTimersByTimeAsync(delay);
    await expect(pending).rejects.toThrow(/was still processing Memo.pdf after 0 seconds/);
    expect(requests).toEqual(['POST /api/v1/files', poll, poll, poll, 'DELETE /api/v1/files/file_1']);
  } finally {
    setting.processWait = previous;
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
    await completion;
  }
});

describe('North error response fields', () => {
  // north.json NorthErrorResponse: error_type, error_code, message, request_id (required); trace_id, details (optional)
  const body = {
    error_type: 'invalid_request_error', error_code: 'invalid_request', message: 'bad', request_id: 'req_7',
    status_code: 400, is_retryable: false, trace_id: 'trace_9', details: { field: 'tools' },
  };

  it('keeps the error type, request id, trace id and details beside the code and message', async () => {
    const north = service(async () => json(body, 400));
    const failure = north.complete(question);
    await expect(failure).rejects.toThrow('said 400 invalid_request: bad');
    for (const kept of ['invalid_request_error', 'req_7', 'trace_9', '"field":"tools"']) {
      await expect(failure).rejects.toThrow(kept);
    }
  });

  it('adds nothing for a field the body does not carry', async () => {
    const north = service(async () => json({ error_code: 'invalid_request', message: 'bad' }, 400));
    await expect(north.complete(question)).rejects.toThrow(/said 400 invalid_request: bad$/);
  });
});
