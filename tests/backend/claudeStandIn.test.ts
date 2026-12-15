// @vitest-environment node
// The stand-in answers a streamed Messages request as Anthropic's streaming page describes, so the connector's
// streamed calls can be tested without a service.
import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { fakeApi } from './claudeStandIn';

const client = (fetch: typeof globalThis.fetch) => new Anthropic({ apiKey: 'k', fetch, maxRetries: 0 });
const params = { model: 'm', max_tokens: 100, messages: [{ role: 'user' as const, content: 'q' }] };

describe('the stand-in streaming a reply', () => {
  it('assembles the scripted text, stop reason and usage through the SDK stream helper', async () => {
    const api = fakeApi([{ text: 'hello', stop: 'max_tokens', usage: { cache_read_input_tokens: 4 } }]);
    const message = await client(api.fetch).messages.stream(params).finalMessage();
    expect(message.content).toMatchObject([{ type: 'text', text: 'hello' }]);
    expect(message.stop_reason).toBe('max_tokens');
    expect(message.usage).toMatchObject({ input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 4 });
  });

  it('streams a tool call as input_json_delta', async () => {
    const tool = { id: 'toolu_1', name: 'search', input: { query: 'ratio' } };
    const message = await client(fakeApi([{ tool }]).fetch).messages.stream(params).finalMessage();
    expect(message.content).toMatchObject([{ type: 'tool_use', id: 'toolu_1', name: 'search', input: tool.input }]);
  });

  it('ends the stream with an error event after the first delta', async () => {
    const streamError = { type: 'overloaded_error', message: 'Overloaded' };
    const stream = client(fakeApi([{ text: 'part', streamError }]).fetch).messages.stream(params);
    await expect(stream.finalMessage()).rejects.toMatchObject({ type: 'overloaded_error', message: /Overloaded/ });
  });

  it('answers a request that does not stream with JSON, as before', async () => {
    const message = await client(fakeApi([{ text: 'whole' }]).fetch).messages.create(params);
    expect(message.content).toMatchObject([{ type: 'text', text: 'whole' }]);
  });
});
