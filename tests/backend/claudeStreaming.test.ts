// @vitest-environment node
// The direct Claude connector streams every reply (Anthropic's Messages streaming page) and assembles it with the
// SDK's stream helper. Mid-stream failures follow the errors page: an `error` event has no HTTP status.
import { describe, expect, it, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { fakeApi } from './claudeStandIn';
import { claudeTestService as svc } from './claudeTestService';
import { curable, retrier } from '../../src/backend/retry';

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

  it('reports a body lost mid-stream as a failure the retry policy asks again, not as an outage', async () => {
    const api = fakeApi([{ text: 'lost', dropAfterDelta: true }, { text: 'whole' }]);
    const failure = await svc(api, { maxRetries: 2 }).complete(question).catch((e) => e);
    expect(api.sent).toHaveLength(1);
    expect(failure.code).toBeUndefined();
    expect(curable(failure)).toBe(true);
  });

  it('reports a stream that ends before message_stop the same way', async () => {
    const failure = await svc(fakeApi([{ text: 'cut', endEarly: true }])).complete(question).catch((e) => e);
    expect(failure.code).toBeUndefined();
    expect(curable(failure)).toBe(true);
  });

  it.each(['overloaded_error', 'api_error', 'rate_limit_error', 'timeout_error'])(
    'reads a %s event after the first delta as a failure the retry policy asks again, with its text',
    async (type) => {
      const service = svc(fakeApi([{ text: 'part', streamError: { type, message: 'Try later' } }]));
      const failure = await service.complete(question).catch((e) => e);
      expect(failure.message).toContain('Try later');
      expect(failure).toMatchObject({ providerCode: type });
      expect(failure.code).toBeUndefined();
      expect(curable(failure)).toBe(true);
    },
  );

  it('keeps the provider text of any other error event as a refusal', async () => {
    const streamError = { type: 'invalid_request_error', message: 'prompt is too weird' };
    const failure = await svc(fakeApi([{ text: 'part', streamError }])).complete(question).catch((e) => e);
    expect(failure.message).toContain('prompt is too weird');
    expect(curable(failure)).toBe(false);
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
});

describe('a failure after the first delta, through the retry policy every AI call has', () => {
  const busy = { text: 'part', streamError: { type: 'overloaded_error', message: 'Overloaded' } };
  const policy = () => retrier({ waitMs: 1, sleep: async () => undefined });

  it('is asked again quietly and returns the reply, showing nothing', async () => {
    const api = fakeApi([busy, { text: 'whole' }]);
    await expect(policy()(() => svc(api).complete(question))).resolves.toBe('whole');
    expect(api.sent).toHaveLength(2);
  });

  it('shows the provider text only once limits.aiRetries are used up', async () => {
    const api = fakeApi([busy, busy, busy, { text: 'never' }]);
    const failure = await policy()(() => svc(api).complete(question)).catch((e) => e);
    expect(failure.message).toContain('Overloaded');
    expect(api.sent).toHaveLength(3);
  });

  it('asks again for a body lost mid-stream', async () => {
    const api = fakeApi([{ text: 'lost', dropAfterDelta: true }, { text: 'whole' }]);
    await expect(policy()(() => svc(api).complete(question))).resolves.toBe('whole');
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

describe('a provider that echoes the key in a failure', () => {
  const key = 'sk-ant-echoed-key-123';
  const seen = (failure: Error) =>
    JSON.stringify([failure.message, String(failure.cause), (failure.cause as Error)?.message]);

  it('is masked in a stream error event, its message and its cause', async () => {
    const streamError = { type: 'overloaded_error', message: `busy for ${key}` };
    const failure = await svc(fakeApi([{ text: 'part', streamError }]), { key }).complete(question).catch((e) => e);
    expect(failure.message).toContain('busy for ***');
    expect(seen(failure)).not.toContain(key);
  });

  it('is masked in a proxy answer to a streamed request, message and cause', async () => {
    const fetch = (async () => Response.json({ error: `bad ${key}` })) as typeof globalThis.fetch;
    const failure = await svc({ fetch }, { key }).complete(question).catch((e) => e);
    expect(seen(failure)).not.toContain(key);
  });

  it('is masked in what the SDK logs about a malformed event', async () => {
    const logged: string[] = [];
    const spies = (['debug', 'info', 'log', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args) => void logged.push(JSON.stringify(args))));
    const bad = `event: message_start\ndata: {not json ${key}\n\n`;
    const fetch = (async () => new Response(bad, {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    })) as typeof globalThis.fetch;
    await svc({ fetch }, { key }).complete(question).catch((e) => e);
    for (const spy of spies) spy.mockRestore();
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join('\n')).not.toContain(key);
  });
});
