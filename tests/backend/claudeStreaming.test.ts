// @vitest-environment node
// The direct Claude connector streams every reply (Anthropic's Messages streaming page) and assembles it with the
// SDK's stream helper. Mid-stream failures follow the errors page: an `error` event has no HTTP status.
import { describe, expect, it, vi } from 'vitest';
import { withMemoryDirectory } from '../../src/backend/memoryDirectory';
import { runMemoryConversation } from '../../src/backend/memoryLoop';
import type Anthropic from '@anthropic-ai/sdk';
import { fakeApi } from './claudeStandIn';
import { claudeTestService as svc } from './claudeTestService';
import { curable, retrier } from '../../src/backend/retry';

// a quick first wait, so the retries run at test speed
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

  it('asks again for a body lost mid-stream, then reports it unreachable once the retries are spent', async () => {
    const lost = { text: 'lost', dropAfterDelta: true };
    const api = fakeApi([lost, { text: 'whole' }]);
    await expect(svc(api, { maxRetries: 1 }).complete(question)).resolves.toBe('whole');
    expect(api.sent).toHaveLength(2);
    await expect(svc(fakeApi([lost])).complete(question)).rejects.toMatchObject({ code: 'unreachable' });
  });

  it('asks again for a stream that ends before message_stop', async () => {
    const early = { text: 'cut', endEarly: true };
    const api = fakeApi([early, { text: 'whole' }]);
    await expect(svc(api, { maxRetries: 1 }).complete(question)).resolves.toBe('whole');
    await expect(svc(fakeApi([early])).complete(question)).rejects.toMatchObject({ code: 'unreachable' });
  });

  it.each(['overloaded_error', 'api_error', 'rate_limit_error', 'timeout_error'])(
    'reads a %s event after the first delta as the service being unreachable, with its text',
    async (type) => {
      const service = svc(fakeApi([{ text: 'part', streamError: { type, message: 'Try later' } }]));
      const failure = await service.complete(question).catch((e) => e);
      expect(failure).toMatchObject({ code: 'unreachable', providerCode: type });
      expect(failure.message).toContain('Try later');
    },
  );

  it('keeps the provider text of any other error event as a refusal', async () => {
    const streamError = { type: 'invalid_request_error', message: 'prompt is too weird' };
    const failure = await svc(fakeApi([{ text: 'part', streamError }])).complete(question).catch((e) => e);
    expect(failure.message).toContain('prompt is too weird');
    expect(failure.code).toBeUndefined();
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

describe('a failure after the first delta is asked again by the connector, as the SDK does before the reply', () => {
  const busy = { text: 'part', streamError: { type: 'overloaded_error', message: 'Overloaded' } };
  const quick = { maxRetries: 2 };

  it('returns the reply, showing nothing, when a later try succeeds', async () => {
    const api = fakeApi([busy, { text: 'whole' }]);
    await expect(svc(api, quick).complete(question)).resolves.toBe('whole');
    expect(api.sent).toHaveLength(2);
  });

  it('shows the provider text only once limits.aiRetries are used up, and the app does not ask again', async () => {
    const api = fakeApi([busy, busy, busy, busy, busy, busy, { text: 'never' }]);
    const policy = retrier({ waitMs: 1, sleep: async () => undefined });
    const failure = await policy(() => svc(api, quick).complete(question)).catch((e) => e);
    expect(failure).toMatchObject({ code: 'unreachable', message: expect.stringContaining('Overloaded') });
    expect(api.sent).toHaveLength(3);
  });

  it('asks again on a follow-up turn of a kept conversation, which the app never replays', async () => {
    const api = fakeApi([{ text: 'first' }, busy, { text: 'second' }]);
    const service = svc(api, quick);
    const first = await service.converse!({ model: 'fast', prompt: 'one' });
    const second = await service.converse!({ model: 'fast', prompt: 'two', conversation: first.conversation });
    expect(second.text).toBe('second');
    expect(api.sent).toHaveLength(3);
  });

  it('reports a body that stalls past the deadline as unreachable after one attempt', async () => {
    let attempts = 0;
    const fetch = (async (_url: unknown, init?: RequestInit) => {
      attempts++;
      const head = 'event: message_start\ndata: {"type":"message_start","message":{"id":"m","type":"message",'
        + '"role":"assistant","model":"x","content":[],"stop_reason":null,'
        + '"usage":{"input_tokens":1,"output_tokens":0}}}\n\n';
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(head));
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof globalThis.fetch;
    const failure = await svc({ fetch }, { maxRetries: 2, timeoutMs: 40 }).complete(question).catch((e) => e);
    expect(failure.code).toBe('unreachable');
    expect(attempts).toBe(1);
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

describe('a failure after the stream began', () => {
  it('keeps the socket detail of a lost body in the cause chain', async () => {
    const failure = await svc(fakeApi([{ text: 'part', dropAfterDelta: true }])).complete(question).catch((e) => e);
    const chain: unknown[] = [];
    for (let at: unknown = failure; at; at = (at as Error).cause) chain.push(at);
    expect(JSON.stringify(chain.map((link) => (link as { code?: string }).code))).toContain('UND_ERR_SOCKET');
  });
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

it('streams the native memory tool and continues after a tool error without an empty text block', async () => {
  const tool = { id: 'toolu_memory', name: 'memory', input: { command: 'view', path: '/memories/missing' } };
  const api = fakeApi([{ tool }, { text: 'I can continue.' }]);
  const service = svc(api);
  await withMemoryDirectory([], (memory) => runMemoryConversation({ service, ...question, tool: memory }));
  expect(api.sent[0]).toMatchObject({
    stream: true, tools: [{ type: 'memory_20250818', name: 'memory' }], tool_choice: { type: 'auto' },
  });
  const messages = api.sent[1].messages as { role: string; content: unknown }[];
  expect(messages.at(-1)).toEqual({
    role: 'user',
    content: [{
      type: 'tool_result', tool_use_id: 'toolu_memory', is_error: true, content: expect.stringContaining('missing'),
    }],
  });
});

it('retries a lost memory continuation stream with the same results and counts only completed turns', async () => {
  const call = {
    id: 'toolu_memory', name: 'memory',
    input: { command: 'create', path: '/memories/price', file_text: 'USD 5 million' },
  };
  const api = fakeApi([
    { tool: call, usage: { input_tokens: 12, output_tokens: 7 } },
    { text: 'Partial', dropAfterDelta: true },
    { text: 'Final answer.', usage: { input_tokens: 17, output_tokens: 4 } },
  ]);
  const service = svc(api, { maxRetries: undefined });
  const reports: unknown[] = [];
  const { result, changes } = await withMemoryDirectory([], (tool) => runMemoryConversation({
    service, ...question, tool, report: (use) => reports.push(use),
  }));
  expect(result).toEqual({ text: 'Final answer.', turns: 2 });
  expect(changes).toEqual([{ topic: 'price', text: 'USD 5 million' }]);
  expect(reports).toMatchObject([{ input: 12, output: 7 }, { input: 17, output: 4 }]);
  expect(api.sent).toHaveLength(3);
  expect(api.sent[2]).toEqual(api.sent[1]);
});
