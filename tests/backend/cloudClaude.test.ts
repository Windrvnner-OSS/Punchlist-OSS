// @vitest-environment node
// The cloud Claude connector uses one request budget for busy replies and drops (#1110).
import { describe, it, expect } from 'vitest';
import { cloudClaudeService } from '../../src/backend/cloudClaude';
import { tokenHolder } from '../../src/backend/signInToken';
import { DROP_PHASES, dropReply, failedBody } from './fixtures/transportFailure';

const MODELS = { fast: 'fast-model', standard: 'standard-model', thorough: 'thorough-model' };

describe('the cloud Claude connector when the service stays busy', () => {
  it.each([{ provider: 'bedrock', region: 'us-east-1' } as const, { provider: 'vertex' } as const])(
    'makes 3 requests ($provider), then reports the service unreachable', async (route) => {
      let requests = 0;
      const busy = (async () => {
        requests++;
        return new Response(null, { status: 429, headers: { 'retry-after': '0' } });
      }) as typeof fetch;
      const service = cloudClaudeService({
        route, address: 'https://cloud.example/models', key: tokenHolder({ waitMs: 100, token: 'a-key' }),
        models: MODELS, fetch: busy, retryMs: 1,
      });
      await expect(service.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ code: 'unreachable' });
      expect(requests).toBe(3);
    });
});

describe.each([{ provider: 'bedrock', region: 'us-east-1' } as const, { provider: 'vertex' } as const])(
  'the cloud Claude $provider route', (route) => {
    const service = (fetch: typeof globalThis.fetch) => cloudClaudeService({
      route, address: 'https://cloud.example/models', key: tokenHolder({ waitMs: 100, token: 'a-key' }),
      models: MODELS, fetch, retryMs: 1,
    });
    const complete = (fetch: typeof globalThis.fetch) => service(fetch).complete({ model: 'fast', prompt: 'q' });
    const answer = () => Response.json({
      content: [{ type: 'text', text: 'second answer' }], usage: { input_tokens: 11, output_tokens: 2 },
    });

    it.each(DROP_PHASES)('retries an inference request whose reply drops %s', async (phase) => {
      let attempts = 0;
      await expect(complete(async () => ++attempts === 1 ? dropReply(phase, answer()) : answer()))
        .resolves.toBe('second answer');
      expect(attempts).toBe(2);
    });

    it('uses the same retry budget for a busy reply and two drops', async () => {
      let attempts = 0;
      await expect(complete(async () => {
        if (++attempts === 1) return new Response(null, { status: 408, headers: { 'retry-after': '0' } });
        return dropReply('in the body', answer());
      })).rejects.toMatchObject({ code: 'unreachable' });
      expect(attempts).toBe(3);
    });

    it('does not retry a response body timeout', async () => {
      let attempts = 0;
      await expect(complete(async () => {
        attempts++;
        const timeout = new TypeError('terminated', { cause: { code: 'UND_ERR_BODY_TIMEOUT' } });
        return failedBody(timeout, answer());
      })).rejects.toMatchObject({ code: 'unreachable' });
      expect(attempts).toBe(1);
    });
  },
);
