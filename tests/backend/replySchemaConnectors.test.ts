// @vitest-environment node
// A reply schema given to a connector goes to the service natively where the provider takes one, and is left out
// where it is not known to be taken (North, the ChatGPT account route). Stand-in servers; no network and no key.
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { openAiService } from '../../src/backend/openai';
import { cloudClaudeService } from '../../src/backend/cloudClaude';
import { northService } from '../../src/backend/north';
import { tokenHolder } from '../../src/backend/signInToken';
import { fakeServer } from './openaiStandIn';
import { planServer } from './chatgptStandIn';
import { fakeApi } from './claudeStandIn';
import { claudeTestService } from './claudeTestService';
import { northStandIn } from './northStandIn';

const contract = z.object({ ids: z.array(z.string()) });
const sentSchema = {
  type: 'object',
  properties: { ids: { type: 'array', items: { type: 'string' } } },
  required: ['ids'],
  additionalProperties: false,
};
const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };
const ask = { model: 'fast', prompt: 'Which ids?', schema: contract };
const openAi = (api: { fetch: typeof fetch }, more: Partial<Parameters<typeof openAiService>[0]> = {}) =>
  openAiService({ base: 'https://models.example/v1/', key: 'k1', models: MODELS, fetch: api.fetch, maxRetries: 0,
    retryMs: 1, ...more });

describe('an OpenAI-compatible server', () => {
  it('gets the schema as a strict json_schema text format on the Responses API', async () => {
    const api = fakeServer({ answer: () => ({ text: '{"ids": []}' }) });
    await openAi(api).complete(ask);
    await openAi(api).converse!(ask);
    const format = { type: 'json_schema', name: 'reply', strict: true, schema: expect.objectContaining(sentSchema) };
    expect(api.sent.map((request) => request.body.text)).toEqual([{ format }, { format }]);
  });

  it('gets the schema as a strict json_schema response format on chat completions', async () => {
    const api = fakeServer({ answer: () => ({ text: '{"ids": []}' }) });
    await openAi(api, { api: 'chat' }).complete(ask);
    await openAi(api, { api: 'chat' }).converse!(ask);
    const json_schema = { name: 'reply', strict: true, schema: expect.objectContaining(sentSchema) };
    const format = { type: 'json_schema', json_schema };
    expect(api.sent.map((request) => request.body.response_format)).toEqual([format, format]);
  });

  it('on the ChatGPT account route sends no schema: whether that service takes one is not yet known', async () => {
    const api = planServer([{ text: '{"ids": []}' }, { text: '{"ids": []}' }]);
    const service = openAi(fakeServer(), { route: 'chatgpt', fetch: api.fetch });
    await service.complete(ask);
    await service.converse!(ask);
    const formats = api.sent.map((request) => request.body.text ?? request.body.response_format);
    expect(formats).toEqual([undefined, undefined]);
  });
});

describe('Claude', () => {
  it('gets the schema as the output format, on a one-off call and in a conversation', async () => {
    const api = fakeApi({ replies: [{ text: '{"ids": []}' }, { text: '{"ids": []}' }] });
    await claudeTestService(api).complete(ask);
    await claudeTestService(api).converse!(ask);
    const output_config = { format: { type: 'json_schema', schema: expect.objectContaining(sentSchema) } };
    expect(api.sent.map((body) => body.output_config)).toEqual([output_config, output_config]);
  });

  it.each([{ provider: 'bedrock', region: 'us-east-1' } as const, { provider: 'vertex' } as const])(
    'on $provider gets the schema as the output format in the request body', async (route) => {
      const bodies: Record<string, unknown>[] = [];
      const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ content: [{ type: 'text', text: '{"ids": []}' }], usage: { input_tokens: 1,
          output_tokens: 1 } });
      }) as typeof globalThis.fetch;
      const service = cloudClaudeService({
        route, address: 'https://cloud.example/models', key: tokenHolder({ waitMs: 100, token: 'a-key' }),
        models: MODELS, fetch, retryMs: 1,
      });
      await service.complete(ask);
      const output_config = { format: { type: 'json_schema', schema: expect.objectContaining(sentSchema) } };
      expect(bodies.map((body) => body.output_config)).toEqual([output_config]);
    });
});

describe('North', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it('sends no schema: whether North takes one is not yet known', async () => {
    const north = await northStandIn();
    close = north.close;
    const token = tokenHolder({ waitMs: 2000, token: 'good-token' });
    const service = northService({ address: north.address, token, models: MODELS, sleep: async () => {}, pollMs: 1 });
    await service.complete(ask);
    expect(north.chats.map((body) => Object.keys(body))).toEqual([expect.not.arrayContaining(['response_format'])]);
  });
});
