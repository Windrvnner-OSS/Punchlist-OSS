// @vitest-environment node
// The Messages reference: `stop_details` on a refusal and the `request-id` header of every response are kept.
import { describe, expect, it } from 'vitest';
import { claudeTestService } from './claudeTestService';
import { claudeTiers } from '../fixtures/claudeTiers';
import { fakeApi } from './claudeStandIn';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(
  JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } },
);
const serving = (reply: () => Response) => claudeTestService({ fetch: (async () => reply()) as typeof fetch });

describe('what the Claude service keeps of a response', () => {
  it('a refusal keeps stop_details', async () => {
    const s = serving(() => json({
      id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: 'refusal',
      stop_details: { type: 'refusal', category: 'cyber', explanation: 'blocked' },
      usage: { input_tokens: 1, output_tokens: 1 },
    }));
    await expect(s.complete({ model: 'fast', prompt: 'q' }))
      .rejects.toThrow(/declined to answer this.*"category":"cyber"/);
  });

  it('a failed call keeps the request-id for support', async () => {
    const s = serving(() => json(
      { type: 'error', error: { type: 'invalid_request_error', message: 'bad input' } },
      400,
      { 'request-id': 'req_011ABC' },
    ));
    await expect(s.complete({ model: 'fast', prompt: 'q' })).rejects.toThrow(/bad input.*request-id: req_011ABC/);
  });
});

describe('a model\'s own limits from the models list', () => {
  it('max_tokens and max_input_tokens lower what a call asks for and the limits it reports', async () => {
    const api = fakeApi({
      replies: [{ text: 'ok' }],
      models: [{ id: claudeTiers.fast, display_name: 'Small', max_tokens: 4096, max_input_tokens: 100000 }],
    });
    const s = claudeTestService(api);
    await s.models();
    await s.complete({ model: 'fast', prompt: 'q' });
    expect(api.sent[0]).toMatchObject({ max_tokens: 4096 });
    expect(s.outputLimit?.('fast')).toBe(4096);
    expect(s.inputLimit?.('fast')).toBeLessThanOrEqual(100000);
  });
});
