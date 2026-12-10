// @vitest-environment node
// Every connector tells the gate on parallel model work when the service says it is busy (parallel checks), and a
// busy reply is still asked again as many times as before.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { modelGate } from '../../src/backend/modelGate';
import { claudeService } from '../../src/backend/claude';
import { claudeTiers } from '../fixtures/claudeTiers';
import { cloudClaudeService } from '../../src/backend/cloudClaude';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import { tokenHolder } from '../../src/backend/signInToken';
import { fakeApi } from './claudeStandIn';
import { fakeServer } from './openaiStandIn';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});

afterEach(() => vi.restoreAllMocks());

describe('a busy reply is reported to the gate', () => {
  it('by the Claude connector, once for each busy attempt, with the wait the service named', async () => {
    const throttled = vi.spyOn(modelGate, 'throttled');
    const api = fakeApi();
    let asked = 0;
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (new URL(new Request(url, init).url).pathname === '/v1/messages' && asked++ < 2) {
        return new Response(null, { status: 429, headers: { 'retry-after': '0' } });
      }
      return api.fetch(url, init);
    }) as typeof globalThis.fetch;
    const service = claudeService({ key: 'test', models: claudeTiers, fetch });
    expect(await service.complete({ model: 'fast', prompt: 'q' })).toBeTruthy();
    expect(throttled.mock.calls).toEqual([[0], [0]]);
  });

  it('by the cloud connector, with the wait the service named, or none', async () => {
    const throttled = vi.spyOn(modelGate, 'throttled');
    const waits = ['0', undefined];
    let asked = 0;
    const fetch = (async () => {
      if (asked < waits.length) {
        const wait = waits[asked++];
        return new Response(null, { status: 429, headers: wait === undefined ? {} : { 'retry-after': wait } });
      }
      return json({ content: [{ type: 'text', text: 'fine' }], usage: { input_tokens: 1, output_tokens: 1 } });
    }) as typeof globalThis.fetch;
    const service = cloudClaudeService({
      route: { provider: 'bedrock', region: 'us-east-1' }, address: 'https://cloud.example/models',
      key: tokenHolder({ waitMs: 100, token: 'a-key' }), models: MODELS, fetch, retryMs: 1,
    });
    await service.complete({ model: 'fast', prompt: 'q' });
    expect(throttled.mock.calls).toEqual([[0], [undefined]]);
  });

  it.each(['responses', 'chat'] as const)('by the OpenAI-route connector on the %s API', async (api) => {
    const throttled = vi.spyOn(modelGate, 'throttled');
    const server = fakeServer({ replies: [{ status: 429 }, { status: 503 }, { text: 'fine' }] });
    const service = openAiService({
      base: 'https://models.example/v1/', key: 'k1', models: MODELS, fetch: server.fetch, api, maxRetries: 2,
      retryMs: 1,
    });
    expect(await service.complete({ model: 'fast', prompt: 'q' })).toBeTruthy();
    expect(throttled).toHaveBeenCalledTimes(2);
  });

  it('by the North connector', async () => {
    const throttled = vi.spyOn(modelGate, 'throttled');
    let asked = 0;
    const fetch = (async () => (asked++ < 2 ? json({ detail: 'busy' }, 503) : json({ ok: true }))) as
      typeof globalThis.fetch;
    const service = northService({
      address: 'https://north.example', token: tokenHolder({ token: 'good-token' }), models: MODELS, fetch,
      sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 1)), pollMs: 1,
    });
    await service.checkSignIn!();
    expect(asked).toBe(3);
    expect(throttled).toHaveBeenCalledTimes(2);
  });

  it('not for a connection that could not be made, which is retried without a busy reply', async () => {
    const throttled = vi.spyOn(modelGate, 'throttled');
    const server = fakeServer({ replies: [{ text: 'fine' }] });
    let refused = false;
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (!refused) {
        refused = true;
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      }
      return server.fetch(url, init);
    }) as typeof globalThis.fetch;
    const service = openAiService({
      base: 'https://models.example/v1/', key: 'k1', models: MODELS, fetch, maxRetries: 2, retryMs: 1,
    });
    expect(await service.complete({ model: 'fast', prompt: 'q' })).toBeTruthy();
    expect(refused).toBe(true);
    expect(throttled).not.toHaveBeenCalled();
  });

  it('not for a North reply that asks to be tried again but is not a busy status', async () => {
    const throttled = vi.spyOn(modelGate, 'throttled');
    let asked = 0;
    const fetch = (async () => (asked++ < 1
      ? json({ error_code: 'transient', is_retryable: true, message: 'try again' }, 400) : json({ ok: true }))
    ) as typeof globalThis.fetch;
    const service = northService({
      address: 'https://north.example', token: tokenHolder({ token: 'good-token' }), models: MODELS, fetch,
      sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 1)), pollMs: 1,
    });
    await service.checkSignIn!();
    expect(asked).toBe(2);
    expect(throttled).not.toHaveBeenCalled();
  });
});
