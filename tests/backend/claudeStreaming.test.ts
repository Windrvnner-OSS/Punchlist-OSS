// @vitest-environment node
// The direct Claude connector streams every reply (Anthropic's Messages streaming page) and assembles it with the
// SDK's stream helper. Mid-stream failures follow the errors page: an `error` event has no HTTP status.
import { describe, expect, it } from 'vitest';
import { fakeApi } from './claudeStandIn';
import { claudeTestService as svc } from './claudeTestService';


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

  it('keeps the text of a 200 JSON reply that streams nothing', async () => {
    const fetch = (async () => Response.json({ id: 'msg_1', type: 'message' })) as typeof globalThis.fetch;
    const failure = await svc({ fetch }).complete(question).catch((e) => e);
    expect(failure.message).toContain('request ended without sending any chunks');
  });
});
