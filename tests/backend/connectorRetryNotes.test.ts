// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { claudeTestService } from './claudeTestService';
import { cloudClaudeService } from '../../src/backend/cloudClaude';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import * as signInToken from '../../src/backend/signInToken';
import { tokenHolder } from '../../src/backend/signInToken';
import { errorText } from '../../src/domain/result';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { auditScale } from '../fixtures/auditScale';
import { planServer } from './chatgptStandIn';
import { fakeApi } from './claudeStandIn';
import { withoutCleanup } from './northCleanup';
import { fakeServer } from './openaiStandIn';

const MODELS = { fast: 'audit-fast', standard: 'audit-standard', thorough: 'audit-thorough' };
const credential = 'fixture-auth-123';
const holder = () => tokenHolder({ token: credential });
const address = 'https://models.example.test/v1';
const notes: ErrorNote[] = [];
afterEach(() => {
  installErrorNotes(undefined);
  notes.length = 0;
});

function busyReply(): Response {
  return Response.json({ error: { message: 'Capacity temporarily unavailable.' } }, {
    status: 503, headers: { 'retry-after-ms': '1', 'retry-after': '0.001' },
  });
}

const northAnswer = async () => Response.json({
  conversation_id: 'chat', messages: [{ role: 'assistant', content: 'ok' }], finish_reason: 'COMPLETE',
});

const cloudAnswer = async () => Response.json({
  content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 2, output_tokens: 1 },
});

const connectors = [
  {
    provider: 'openai', answer: fakeServer().fetch,
    service: (fetch: typeof globalThis.fetch) =>
      openAiService({ base: address, key: credential, models: MODELS, fetch }),
  },
  {
    provider: 'chatgpt', answer: planServer([]).fetch,
    service: (fetch: typeof globalThis.fetch) =>
      openAiService({ base: address, key: holder(), models: MODELS, fetch, route: 'chatgpt' }),
  },
  {
    provider: 'north', answer: northAnswer,
    service: (fetch: typeof globalThis.fetch) =>
      northService({ address, token: holder(), models: MODELS, fetch: withoutCleanup(fetch) }),
  },
  {
    provider: 'vertex', answer: cloudAnswer,
    service: (fetch: typeof globalThis.fetch) =>
      cloudClaudeService({ route: { provider: 'vertex' }, address, key: holder(), models: MODELS, fetch }),
  },
  {
    provider: 'bedrock', answer: cloudAnswer,
    service: (fetch: typeof globalThis.fetch) => cloudClaudeService({
      route: { provider: 'bedrock', region: 'us-east-1' }, address, key: holder(), models: MODELS, fetch,
    }),
  },
  {
    provider: 'claude', answer: fakeApi().fetch,
    service: (fetch: typeof globalThis.fetch) =>
      claudeTestService({ fetch }, { key: credential, models: MODELS, maxRetries: undefined }),
  },
];

it.each(connectors)('$provider notes the provider, model and failure text on recovery at deal scale', async (route) => {
  let attempts = 0;
  installErrorNotes((note) => notes.push(note));
  const service = route.service(async (...args) => {
    attempts++;
    return attempts === 11 || attempts === 1201 ? busyReply() : route.answer(...args);
  });
  for (const prompt of auditScale((index) => `Question ${index}`)) {
    expect(await service.complete({ model: 'fast', prompt })).toBe('ok');
  }
  expect(notes).toHaveLength(2);
  for (const note of notes) {
    expect(note.text).toMatch(new RegExp(`^${route.provider} \\(audit-fast\\): `));
    expect(note.text).toContain('Capacity temporarily unavailable.');
  }
}, 20_000);

const openRetryReplies = [
  ...connectors.filter(({ provider }) => provider !== 'vertex' && provider !== 'bedrock').map((route) => ({
    route, status: 503,
  })),
  ...connectors.filter(({ provider }) => provider === 'claude').map((route) => ({ route, status: 429 })),
  ...connectors.filter(({ provider }) => provider === 'vertex' || provider === 'bedrock').flatMap((route) =>
    [418, 401].map((status) => ({ route, status }))),
  ...connectors.filter(({ provider }) => provider === 'bedrock').map((route) => ({ route, status: 400 })),
];

it.each(openRetryReplies)('$route.provider retries after its attempt signal cuts an open $status body', async ({
  route, status,
}) => {
  const deadline = new AbortController();
  const signal = vi.spyOn(signInToken, 'callSignal').mockReturnValueOnce(deadline.signal);
  installErrorNotes((note) => notes.push(note));
  const body = new TransformStream<Uint8Array>();
  const writer = body.writable.getWriter();
  let attempts = 0;
  const fetcher: typeof fetch = async (...args) => {
    if (++attempts > 1) return route.answer(...args);
    const headers = new Headers({ 'retry-after': '0.001' });
    if (status === 418) headers.set('x-should-retry', 'true');
    if (status === 400) headers.set('x-amzn-errortype', 'ExpiredTokenException');
    return new Response(body.readable, { status, headers });
  };
  const renews = status === 400 || status === 401;
  const service = renews ? renewingCloud(route.provider, fetcher) : route.service(fetcher);
  const result = service.complete({ model: 'fast', prompt: 'Question' }).then(
    (answer) => ({ answer }),
    (error: unknown) => ({ error }),
  );
  try {
    // Writing one chunk confirms the diagnostic read has begun, but leaves it waiting for EOF.
    await writer.write(new TextEncoder().encode('Incomplete provider response'));
    deadline.abort(new DOMException('Attempt deadline reached', 'TimeoutError'));
    await vi.waitFor(() => expect(attempts, 'retry stayed pending after abort').toBe(2));
    await expect(result).resolves.toEqual({ answer: 'ok' });
    expect(notes).toHaveLength(1);
    expect(notes[0].text).toContain(`${route.provider} (audit-fast):`);
    expect(notes[0].text).toContain('Attempt deadline reached');
  } finally {
    signal.mockRestore();
    await writer.close();
    await result;
  }
});

function renewingCloud(provider: string, fetch: typeof globalThis.fetch) {
  const key = tokenHolder({ token: credential, needed: () => key.set('replacement') });
  const route = provider === 'bedrock' ? { provider, region: 'us-east-1' } as const : { provider: 'vertex' } as const;
  return cloudClaudeService({ route, address, key, models: MODELS, fetch });
}

it('redacts the credential in nested transport causes and aggregate members without losing their text', async () => {
  installErrorNotes((note) => notes.push(note));
  const socket = Object.assign(new Error(`Socket reset for ${credential} while sending.`), { code: 'ECONNRESET' });
  const peer = new Error(`Peer echoed ${credential} before disconnecting.`);
  const aggregate = new AggregateError([peer], 'Both peers failed.', { cause: socket });
  const failure = new TypeError('Fetch failed.', { cause: aggregate });
  const answer = fakeServer().fetch;
  let attempts = 0;
  const service = openAiService({
    base: address, key: credential, models: MODELS, retryMs: 1,
    fetch: async (...args) => {
      if (++attempts === 101) throw failure;
      return answer(...args);
    },
  });
  for (const prompt of auditScale((index) => `Question ${index}`)) {
    expect(await service.complete({ model: 'fast', prompt })).toBe('ok');
  }
  expect(notes).toHaveLength(1);
  const [note] = notes;
  expect(note.text.includes(credential)).toBe(false);
  for (const text of ['Fetch failed.', 'Both peers failed.', 'Socket reset for *** while sending.',
    'Peer echoed *** before disconnecting.']) {
    expect(note.text).toContain(text);
  }
}, 20_000);

const sharedRetryRoutes = [
  ...connectors.filter(({ provider }) => provider !== 'claude'),
  ...(['azure', 'gateway'] as const).map((provider) => ({
    provider,
    service: (fetch: typeof globalThis.fetch) =>
      openAiService({ base: address, key: credential, models: MODELS, fetch, route: provider }),
  })),
];

function failedTransport(secret: string): TypeError {
  const nested = new Error(`TLS alert for ${secret} during handshake.`);
  const peer = new Error(`Peer echoed ${secret} before disconnecting.`, { cause: nested });
  const socket = Object.assign(new Error(`Socket closed for ${secret} before connecting.`), { code: 'ECONNREFUSED' });
  return new TypeError('Fetch failed.', {
    cause: new AggregateError([peer], 'Both peers failed.', { cause: socket }),
  });
}

it.each(sharedRetryRoutes)('$provider redacts exhausted transport failures at deal scale', async (route) => {
  let attempts = 0;
  vi.useFakeTimers();
  try {
    const service = route.service(async (_url, init) => {
      attempts++;
      const headers = new Headers(init?.headers);
      const secret = headers.get('api-key') ?? headers.get('x-goog-api-key')
        ?? headers.get('authorization')?.replace(/^Bearer /, '');
      expect(secret).toBe(credential);
      throw failedTransport(credential);
    });
    const failures = Promise.all(auditScale((index) => service.complete({
      model: 'fast', prompt: `Question ${index}`,
    }).then(() => '', errorText)));
    await vi.runAllTimersAsync();
    const rendered = await failures;
    expect(attempts).toBe(rendered.length * 3);
    expect(rendered.filter((text) => text.includes(credential)).length).toBe(0);
    for (const text of rendered) {
      expect(text).toContain('Fetch failed.');
      expect(text).toContain('Both peers failed.');
      expect(text).toContain('Socket closed for *** before connecting.');
      expect(text).toContain('Peer echoed *** before disconnecting.');
      expect(text).toContain('TLS alert for *** during handshake.');
    }
  } finally {
    vi.useRealTimers();
  }
}, 30_000);

const renewingRoutes = [
  {
    provider: 'chatgpt', answer: planServer([]).fetch,
    service: (key: ReturnType<typeof holder>, fetch: typeof globalThis.fetch) =>
      openAiService({ base: address, key, models: MODELS, fetch, route: 'chatgpt' }),
  },
  {
    provider: 'north', answer: northAnswer,
    service: (token: ReturnType<typeof holder>, fetch: typeof globalThis.fetch) =>
      northService({ address, token, models: MODELS, fetch: withoutCleanup(fetch) }),
  },
];

it.each(renewingRoutes)('$provider keeps the exact redacted 401 text after renewal', async (route) => {
  installErrorNotes((note) => notes.push(note));
  const key = tokenHolder({ token: credential, needed: () => key.set('replacement') });
  let attempts = 0;
  const service = route.service(key, async (...args) => {
    if (++attempts === 1201) {
      return new Response(`  Provider says token expired at diagnostic-1201 for ${credential}\n`, { status: 401 });
    }
    return route.answer(...args);
  });
  for (const prompt of auditScale((index) => `Question ${index}`)) {
    expect(await service.complete({ model: 'fast', prompt })).toBe('ok');
  }
  expect(notes).toEqual([{
    what: 'retrying a model request',
    text: `${route.provider} (audit-fast): HTTP 401: credential refused: ` +
      '  Provider says token expired at diagnostic-1201 for ***\n',
  }]);
}, 20_000);

it.each(renewingRoutes)('$provider retries with the replacement while the 401 body is still open', async (route) => {
  installErrorNotes((note) => notes.push(note));
  const key = tokenHolder({ token: credential, needed: () => key.set('replacement') });
  const body = new TransformStream<Uint8Array>();
  const writer = body.writable.getWriter();
  const credentials: (string | null)[] = [];
  const service = route.service(key, async (url, init) => {
    credentials.push(new Headers(init?.headers).get('authorization'));
    if (credentials.length === 1) return new Response(body.readable, { status: 401 });
    return route.answer(url, init);
  });
  const result = service.complete({ model: 'fast', prompt: 'Question' });
  try {
    await vi.waitFor(() => expect(credentials).toEqual([`Bearer ${credential}`, 'Bearer replacement']));
    await expect(result).resolves.toBe('ok');
  } finally {
    await writer.write(new TextEncoder().encode('Provider says token expired at diagnostic-held'));
    await writer.close();
    await result;
    await vi.waitFor(() => expect(notes).toHaveLength(1));
  }
  expect(notes[0].text).toContain('Provider says token expired at diagnostic-held');
});
