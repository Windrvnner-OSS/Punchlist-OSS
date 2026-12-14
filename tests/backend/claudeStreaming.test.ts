// @vitest-environment node
// The direct Claude connector streams every reply (Anthropic's Messages streaming page) and assembles it with the
// SDK's stream helper. Mid-stream failures follow the errors page: an `error` event has no HTTP status.
import { describe, expect, it, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { fakeApi } from './claudeStandIn';
import { claudeTestService as svc } from './claudeTestService';

// a quick first wait, so the retries of a busy event run at test speed
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  return { ...actual, control: { ...actual.control, timings: { ...actual.control.timings, aiRetryWait: 1 } } };
});


const question = { model: 'fast', prompt: 'What ratio?' };

describe('a streamed Claude call', () => {
  it('sends stream: true and the whole output limit, and returns the assembled text', async () => {
    const api = fakeApi([{ text: 'one two' }]);
    await expect(svc(api).complete(question)).resolves.toBe('one two');
    expect(api.sent).toMatchObject([{ stream: true, max_tokens: expect.any(Number) }]);
  });

  it('reports the usage the stream carried, cache tokens included', async () => {
    const api = fakeApi([{ usage: { cache_read_input_tokens: 5, cache_creation_input_tokens: 3 } }]);
    const reports: unknown[] = [];
    await svc(api).complete(question, (use) => reports.push(use));
    expect(reports).toEqual([{ input: 18, output: 2, cacheRead: 5, cacheWrite: 3 }]);
  });

  it('raises a reply cut off at max_tokens with the text received', async () => {
    const service = svc(fakeApi([{ text: 'Payment is due after', stop: 'max_tokens' }]));
    await expect(service.complete(question)).rejects.toMatchObject({ code: 'cutoff', text: 'Payment is due after' });
  });

  it('streams a tool call of a conversation', async () => {
    const tool = { id: 'toolu_1', name: 'search', input: { query: 'ratio' } };
    const service = svc(fakeApi([{ tool }]));
    const reply = await service.converse!({
      model: 'fast', prompt: 'find', tools: [{ name: 'search', description: 'd', parameters: { type: 'object' } }],
    });
    expect(reply.calls).toEqual([{ id: 'toolu_1', name: 'search', args: { query: 'ratio' } }]);
  });

  it('retries a body lost mid-stream, then returns the reply', async () => {
    const api = fakeApi([{ text: 'lost', dropAfterDelta: true }, { text: 'whole' }]);
    const service = svc(api, { maxRetries: 1 });
    await expect(service.complete(question)).resolves.toBe('whole');
    expect(api.sent).toHaveLength(2);
  });

  it('reports a body lost mid-stream as unreachable once the retries are spent', async () => {
    const api = fakeApi([{ text: 'lost', dropAfterDelta: true }]);
    await expect(svc(api).complete(question)).rejects.toMatchObject({ code: 'unreachable' });
  });

  it.each(['overloaded_error', 'api_error', 'rate_limit_error', 'timeout_error'])(
    'reads a %s event after the first delta as the service being unreachable, with its text',
    async (type) => {
      const service = svc(fakeApi([{ text: 'part', streamError: { type, message: 'Try later' } }]));
      await expect(service.complete(question)).rejects.toMatchObject({
        code: 'unreachable', message: expect.stringContaining('Try later'),
      });
    },
  );

  it('keeps the provider text of any other error event as a refusal', async () => {
    const streamError = { type: 'invalid_request_error', message: 'prompt is too weird' };
    const failure = await svc(fakeApi([{ text: 'part', streamError }])).complete(question).catch((e) => e);
    expect(failure.message).toContain('prompt is too weird');
    expect(failure.code).not.toBe('unreachable');
  });

  it('keeps the provider text of a refused HTTP status, which the stream helper rewraps', async () => {
    const body = { type: 'error', error: { type: 'permission_error', message: 'no access to this model' } };
    const failure = await svc(fakeApi([{ status: 403, body }])).complete(question).catch((e) => e);
    expect(failure.message).toContain('no access to this model');
  });

  it('keeps a proxy page that answers 200 with HTML as a failed call with the page text', async () => {
    const fetch = (async () => new Response('<html>Sign in to the proxy</html>', {
      status: 200, headers: { 'content-type': 'text/html' },
    })) as typeof globalThis.fetch;
    const failure = await svc({ fetch }).complete(question).catch((e) => e);
    expect(failure.message).toContain('Sign in to the proxy');
  });

  it('keeps the text of a JSON error a proxy answers a streamed request with', async () => {
    const fetch = (async () => Response.json({
      type: 'error', error: { type: 'authentication_error', message: 'Proxy requires sign-in' },
    })) as typeof globalThis.fetch;
    const failure = await svc({ fetch }).complete(question).catch((e) => e);
    expect(failure.message).toContain('Proxy requires sign-in');
  });

  it('retries a stream that ends cleanly before message_stop, then reports it unreachable', async () => {
    const early = { text: 'cut', endEarly: true };
    const api = fakeApi([early, { text: 'whole' }]);
    await expect(svc(api, { maxRetries: 1 }).complete(question)).resolves.toBe('whole');
    expect(api.sent).toHaveLength(2);
    await expect(svc(fakeApi([early])).complete(question)).rejects.toMatchObject({ code: 'unreachable' });
  });

  it('spends one retry budget across HTTP statuses and busy events', async () => {
    const busy = { text: 'part', streamError: { type: 'overloaded_error', message: 'Overloaded' } };
    const api = fakeApi([{ status: 529 }, busy, { text: 'never' }]);
    await expect(svc(api, { maxRetries: 1 }).complete(question)).rejects.toMatchObject({ code: 'unreachable' });
    expect(api.sent).toHaveLength(2);
  });
});

describe('a busy error event after the first delta', () => {
  const busy = { text: 'part', streamError: { type: 'overloaded_error', message: 'Overloaded' } };

  it('is retried quietly, as the same error as an HTTP status is', async () => {
    const api = fakeApi([busy, { text: 'whole' }]);
    await expect(svc(api, { maxRetries: 2 }).complete(question)).resolves.toBe('whole');
    expect(api.sent).toHaveLength(2);
  });

  it('is reported unreachable, with the provider text, once the retries are spent', async () => {
    const api = fakeApi([busy, busy, busy, { text: 'never' }]);
    const failure = await svc(api, { maxRetries: 2 }).complete(question).catch((e) => e);
    expect(failure).toMatchObject({ code: 'unreachable', message: expect.stringContaining('Overloaded') });
    expect(api.sent).toHaveLength(3);
  });

  it('is not retried when it is another kind of error event', async () => {
    const refused = { text: 'part', streamError: { type: 'invalid_request_error', message: 'no' } };
    const api = fakeApi([refused, { text: 'never' }]);
    await expect(svc(api, { maxRetries: 2 }).complete(question)).rejects.toThrow(/no/);
    expect(api.sent).toHaveLength(1);
  });
});

// A streamed reply always carries its output count; a cloud route's whole reply may lack it.
const methods = ['complete', 'converse'] as const;
it.each(methods)('does not report a Claude usage block without its output count (%s)', async (method) => {
  const reply = { id: 'm', type: 'message', role: 'assistant', model: 'x', stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10 } } as unknown as Anthropic.Message;
  const transport = {
    messages: async () => reply, parts: () => [], checkSignIn: async () => undefined,
    upload: async () => '', remove: async () => undefined, list: async () => [], prepareWorkbook: undefined,
  };
  const s = svc(undefined, { transport } as never);
  const seen: unknown[] = [];
  await s[method]!({ model: 'fast', prompt: 'q' }, (use) => seen.push(use));
  expect(seen).toEqual([]);
});
